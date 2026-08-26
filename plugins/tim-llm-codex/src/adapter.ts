/** Codex CLI request projection and JSONL stream adapter. @module dsh-llm-codex/adapter */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  INVALID_CREDENTIAL_CODE,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  offloadRequestImages,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import {
  CODEX_API_KEY_ENV,
  CONTEXT_1M_WINDOW,
  type ResolvedCodexModelProfile,
  type ResolvedCodexProviderProfile,
} from './config.ts'

interface JsonObject { [key: string]: unknown }

export interface CodexAdapterOptions {
  readonly ctx: Context
  readonly profiles: () => ReadonlyMap<string, ResolvedCodexProviderProfile>
  /** Resolve the optional durable attachment service at request time. */
  readonly resolveAttachments?: () => AttachmentStore | undefined
}

/** File extension Codex CLI expects for one stored image media type. */
const IMAGE_EXTENSIONS: Record<ImageMediaType, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function tomlString(value: string): string {
  return JSON.stringify(value)
}

function configArg(key: string, value: string | boolean | number): string {
  return `${key}=${typeof value === 'boolean' || typeof value === 'number' ? String(value) : tomlString(value)}`
}

/**
 * Ordinal of every staged image occurrence by attachment id, first-seen order.
 * Duplicate references share one staged file and one ordinal.
 */
type ImageOrdinals = ReadonlyMap<string, number>

/** Images staged for one request: the temp dir, one file per unique image, and prompt ordinals. */
interface StagedImages {
  readonly dir: string
  readonly files: readonly string[]
  readonly ordinals: ImageOrdinals
}

function renderBlock(block: ContentBlock, images?: ImageOrdinals): string | undefined {
  switch (block.type) {
    case 'text': return block.text
    case 'reasoning': return undefined
    case 'tool-call': return `[the outer harness called ${block.name} with ${block.arguments}]`
    case 'tool-result': return `[tool result${block.isError === true ? ' failed' : ''}]\n${block.content.map(entry => renderBlock(entry, images)).filter((entry): entry is string => entry !== undefined).join('\n')}`
    case 'image': {
      const ordinal = images?.get(block.attachment.attachmentId)
      return ordinal === undefined
        ? '[image omitted: this attachment could not be staged for this Codex provider]'
        : `[attached image ${String(ordinal)}]`
    }
    default: return undefined
  }
}

function renderPrompt(options: GenerateOptions, messages: readonly Message[], images: ImageOrdinals): string {
  const sections = [
    'You are running as a delegated coding agent inside another agent harness (dsh). Complete the current task with your own tools, then return the final answer.',
  ]
  if (options.system?.trim()) sections.push(`[system]\n${options.system.trim()}`)
  const history = [...messages]
  const task = history.at(-1)?.role === 'user' ? history.pop() : undefined
  const context = history.map((message) => {
    const text = message.content.map(block => renderBlock(block, images)).filter((entry): entry is string => entry !== undefined).join('\n').trim()
    return text.length === 0 ? undefined : `[${message.role}]\n${text}`
  }).filter((entry): entry is string => entry !== undefined)
  if (context.length > 0) sections.push('[conversation context]', ...context)
  const taskText = task?.content.map(block => renderBlock(block, images)).filter((entry): entry is string => entry !== undefined).join('\n').trim()
  sections.push('[current task]', taskText?.length ? taskText : 'Continue the task established above.')
  return sections.join('\n\n')
}

/** Collect every image reference in request and nested-block order. */
function collectImageRefs(messages: readonly Message[]): ImageAttachmentRef[] {
  const refs: ImageAttachmentRef[] = []
  const walk = (blocks: readonly ContentBlock[]): void => {
    for (const block of blocks) {
      if (block.type === 'image') refs.push(block.attachment)
      else if (block.type === 'tool-result') walk(block.content)
    }
  }
  for (const message of messages) walk(message.content)
  return refs
}

/**
 * Stage every unique image into one private temp directory for `codex exec -i`.
 * Codex attaches files to the initial prompt by path, so durable attachment
 * bytes are materialized once per request and the directory is removed when
 * the turn ends. Occurrence ordinals mark where each image sat in the prompt.
 */
async function stageImages(
  attachments: AttachmentStore,
  refs: readonly ImageAttachmentRef[],
  signal: AbortSignal | undefined,
): Promise<StagedImages> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-images-'))
  try {
    const files: string[] = []
    const ordinals = new Map<string, number>()
    let next = 0
    for (const ref of refs) {
      if (ordinals.has(ref.attachmentId)) continue
      next += 1
      ordinals.set(ref.attachmentId, next)
      const stored = await attachments.readImage(ref, signal)
      const file = join(dir, `image-${String(next)}${IMAGE_EXTENSIONS[stored.ref.mediaType]}`)
      await writeFile(file, stored.data)
      files.push(file)
    }
    return { dir, files, ordinals }
  } catch (error: unknown) {
    await rm(dir, { recursive: true, force: true })
    if (error instanceof LlmError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new LlmError(`llm-codex: failed to stage ${String(refs.length)} attached image(s) for Codex: ${detail}`, 'SERVER')
  }
}

function modelOf(profile: ResolvedCodexProviderProfile, model: string): ResolvedCodexModelProfile {
  const found = profile.models.find(candidate => candidate.id === model)
  if (found === undefined) {
    throw new LlmError(`llm-codex: provider "${profile.provider}" does not declare model "${model}"`, 'INVALID_MODEL_INFO')
  }
  return found
}

function failure(message: string): LlmError {
  if (/429|rate.?limit|too many requests|concurrency/i.test(message)) return new LlmError(message, 'RATE_LIMIT')
  if (/context.?length|context window|maximum context|token.?limit/i.test(message)) {
    return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE)
  }
  if (/auth|login|unauthorized|credential|api.?key/i.test(message)) return new LlmError(message, INVALID_CREDENTIAL_CODE)
  if (/timed? out|timeout/i.test(message)) return new LlmError(message, 'TIMEOUT')
  return new LlmError(message, 'SERVER')
}

function usageChunk(value: unknown): StreamChunk {
  const usage = object(value) ?? {}
  const input = number(usage.input_tokens)
  const cacheRead = number(usage.cached_input_tokens)
  return {
    type: 'usage',
    usage: {
      inputTokens: Math.max(0, input - cacheRead),
      outputTokens: number(usage.output_tokens),
      ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
      ...(number(usage.cache_write_input_tokens) === 0 ? {} : { cacheWriteTokens: number(usage.cache_write_input_tokens) }),
      ...(number(usage.reasoning_output_tokens) === 0 ? {} : { reasoningTokens: number(usage.reasoning_output_tokens) }),
    },
  }
}

function blockChunks(index: number, type: 'text' | 'reasoning', text: string): StreamChunk[] {
  return [
    { type: 'block-start', index, blockType: type },
    type === 'reasoning' ? { type: 'reasoning-delta', index, text } : { type: 'text-delta', index, text },
    { type: 'block-end', index, block: { type, text } },
  ]
}

function argv(profile: ResolvedCodexProviderProfile, options: GenerateOptions, images: readonly string[]): string[] {
  const providerKey = `model_providers.${profile.provider}`
  const args = [profile.binary, 'exec', '--json']
  if (profile.ignoreUserConfig) args.push('--ignore-user-config')
  if (profile.ephemeral) args.push('--ephemeral')
  if (profile.skipGitRepoCheck) args.push('--skip-git-repo-check')
  switch (profile.approval) {
    case 'approve-for-me': args.push('--approve-for-me'); break
    case 'sandbox': args.push('--sandbox', profile.sandbox); break
    case 'full-access': args.push('--dangerously-bypass-approvals-and-sandbox'); break
    case 'none': break
  }
  args.push(
    '--model', options.model,
    '--config', configArg('model_provider', profile.provider),
    '--config', configArg(`${providerKey}.name`, profile.displayName),
    '--config', configArg(`${providerKey}.base_url`, profile.baseURL),
    '--config', configArg(`${providerKey}.env_key`, CODEX_API_KEY_ENV),
    '--config', configArg(`${providerKey}.wire_api`, profile.wireApi),
    '--config', configArg(`${providerKey}.requires_openai_auth`, false),
  )
  // Strict OpenAI-compatible gateways reject every non-`function` entry in the
  // tools array; Codex's native `web_search` and multi-agent namespace tools
  // are exactly such entries. Both stay off unless the provider opts in.
  if (!profile.multiAgent) args.push('--config', configArg('features.multi_agent', false))
  if (!profile.webSearch) args.push('--config', configArg('web_search', 'disabled'))
  if (options.reasoningEffort !== undefined) {
    args.push('--config', configArg('model_reasoning_effort', String(options.reasoningEffort)))
  }
  // The Models page's per-model 1M switch: declare the window this model
  // tolerates so Codex's own limit handling matches the endpoint's opt-in.
  if (modelOf(profile, options.model).context1m) {
    args.push('--config', configArg('model_context_window', CONTEXT_1M_WINDOW))
  }
  // `-i` attaches images to the initial prompt; the trailing `-` reads that prompt from stdin.
  for (const image of images) args.push('--image', image)
  args.push('-')
  return args
}

function stderrTail(child: SubprocessHandle): Promise<string> {
  return Promise.resolve(child.collected.stderr?.readFrom(0).text.trim().slice(-4_096) ?? '')
}

/** Adapter whose provider profiles are complete Codex CLI configurations owned by dsh. */
export class CodexAdapter extends LlmAdapter {
  constructor(private readonly options: CodexAdapterOptions) {
    super()
  }

  private profile(provider: string): ResolvedCodexProviderProfile {
    const found = this.options.profiles().get(provider)
    if (found === undefined) throw new LlmError(`llm-codex: provider "${provider}" is not configured`, 'NO_ADAPTER')
    return found
  }

  override providerInfo(provider: string) {
    return { id: provider, name: this.profile(provider).displayName }
  }

  override providerRetryPolicy(provider: string) {
    return this.profile(provider).retryPolicy
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const profile = this.profile(provider)
    return Promise.resolve(profile.models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      ...(model.description === undefined ? {} : { description: model.description }),
      inputModalities: model.inputModalities,
    })))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const found = modelOf(this.profile(provider), model)
    return Promise.resolve({
      provider,
      id: model,
      name: found.name,
      ...(found.description === undefined ? {} : { description: found.description }),
      inputModalities: found.inputModalities,
      ...(found.contextWindow === undefined ? {} : { context: { contextWindow: found.contextWindow } }),
      ...(found.maxTokens === undefined ? {} : { defaultMaxTokens: found.maxTokens }),
      ...(found.reasoningEfforts.length === 0 ? {} : {
        reasoning: {
          efforts: found.reasoningEfforts.map(id => ({ id: ReasoningEffortId(id), name: id })),
          defaultEffort: ReasoningEffortId(found.defaultReasoningEffort),
        },
      }),
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const profile = this.profile(options.provider)
    modelOf(profile, options.model)
    const ref = profile.apiKeyEnv
    const credential = ref === undefined ? undefined : await this.options.ctx.credentials.resolve(ref)
    if (ref !== undefined && credential === undefined) {
      throw new LlmError(`llm-codex: credential ${String(ref)} is not configured for provider "${profile.provider}"`, 'MISSING_CREDENTIAL')
    }

    // Apply the shared oldest-first image offload policy, then materialize
    // whatever survives into Codex's file-based `-i` attachments.
    const messages = offloadRequestImages(options.messages, profile.maxRequestImageBytes)
    const refs = collectImageRefs(messages)
    let staged: StagedImages | undefined
    if (refs.length > 0) {
      const attachments = this.options.resolveAttachments?.()
      if (attachments === undefined) {
        throw new LlmError('llm-codex: image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      staged = await stageImages(attachments, refs, options.signal)
    }

    const idle = new AbortController()
    const signal = options.signal === undefined ? idle.signal : AbortSignal.any([options.signal, idle.signal])
    let timer: NodeJS.Timeout | undefined
    const arm = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        idle.abort(new LlmError(`llm-codex: Codex emitted no JSONL event for ${String(profile.streamIdleTimeoutMs)} ms`, 'TIMEOUT'))
      }, profile.streamIdleTimeoutMs)
      timer.unref()
    }

    try {
      const child = this.options.ctx.subprocess.spawn({
        argv: argv(profile, options, staged?.files ?? []),
        cwd: profile.cwd,
        stdio: {
          stdin: { data: renderPrompt(options, messages, staged?.ordinals ?? new Map()) },
          stdout: 'pipe',
          stderr: { maxBytes: 4_096 },
        },
        graceMs: profile.disposeGraceMs,
        signal,
        env: credential === undefined ? {} : { [CODEX_API_KEY_ENV]: credential.value },
      })
      const stdout = child.stdout
      if (stdout === undefined) throw new LlmError('llm-codex: subprocess provider did not expose Codex stdout', 'TRANSPORT')

      let outcome: SubprocessOutcome | undefined
      let terminalFailure: string | undefined
      let threadId: string | undefined
      let sawAnswer = false
      let index = 0
      arm()
      try {
        const lines = createInterface({ input: stdout, crlfDelay: Infinity })
        for await (const line of lines) {
          arm()
          if (!line.startsWith('{')) continue
          let event: JsonObject
          try {
            event = object(JSON.parse(line)) ?? {}
          } catch {
            continue
          }
          switch (event.type) {
            case 'thread.started':
              threadId = string(event.thread_id)
              break
            case 'item.completed': {
              const item = object(event.item)
              const text = string(item?.text)?.trim()
              if (text === undefined || text.length === 0) break
              if (item?.type === 'agent_message') {
                sawAnswer = true
                yield* blockChunks(index++, 'text', text)
              } else if (item?.type === 'reasoning' && profile.includeReasoning) {
                yield* blockChunks(index++, 'reasoning', text)
              }
              break
            }
            case 'turn.completed':
              yield usageChunk(event.usage)
              break
            case 'turn.failed':
              terminalFailure = string(object(event.error)?.message) ?? 'Codex reported a failed turn'
              break
            case 'error':
              terminalFailure = string(event.message) ?? terminalFailure
              break
          }
        }
        outcome = await child.done
      } catch (error: unknown) {
        if (idle.signal.aborted) throw idle.signal.reason
        if (options.signal?.aborted === true) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the Codex request was aborted', code: 'ABORTED' } } }
          return
        }
        throw error
      } finally {
        clearTimeout(timer)
      }

      if (options.signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the Codex request was aborted', code: 'ABORTED' } } }
        return
      }
      if (terminalFailure !== undefined) throw failure(terminalFailure)
      if (outcome.exitCode !== 0) {
        const tail = await stderrTail(child)
        throw failure(tail.length > 0 ? tail : `Codex exited with code ${String(outcome.exitCode)} and signal ${String(outcome.signal)}`)
      }
      if (!sawAnswer) throw new LlmError('llm-codex: Codex completed without a final answer', EMPTY_RESPONSE_CODE)
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: { response: { kind: 'codex-cli', version: 1, ...(threadId === undefined ? {} : { threadId }) } },
      }
    } finally {
      if (staged !== undefined) await rm(staged.dir, { recursive: true, force: true })
    }
  }
}
