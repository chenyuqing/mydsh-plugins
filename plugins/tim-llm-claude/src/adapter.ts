/** Claude Code CLI request projection and stream-json adapter. @module dsh-llm-claude/adapter */

import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  INVALID_CREDENTIAL_CODE,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import {
  CLAUDE_AUTH_TOKEN_ENV,
  CLAUDE_BASE_URL_ENV,
  CONTEXT_1M_BETA,
  type ResolvedClaudeModelProfile,
  type ResolvedClaudeProviderProfile,
} from './config.ts'

interface JsonObject { [key: string]: unknown }

export interface ClaudeAdapterOptions {
  readonly ctx: Context
  readonly profiles: () => ReadonlyMap<string, ResolvedClaudeProviderProfile>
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

function renderBlock(block: ContentBlock): string | undefined {
  switch (block.type) {
    case 'text': return block.text
    case 'reasoning': return undefined
    case 'tool-call': return `[the outer harness called ${block.name} with ${block.arguments}]`
    case 'tool-result': return `[tool result${block.isError === true ? ' failed' : ''}]\n${block.content.map(entry => renderBlock(entry)).filter((entry): entry is string => entry !== undefined).join('\n')}`
    case 'image': return '[image omitted: this attachment could not be staged for this Claude provider]'
    default: return undefined
  }
}

function renderPrompt(options: GenerateOptions, messages: readonly Message[]): string {
  const sections = [
    'You are running as a delegated coding agent inside another agent harness (dsh). Complete the current task with your own tools, then return the final answer.',
  ]
  if (options.system?.trim()) sections.push(`[system]\n${options.system.trim()}`)
  const history = [...messages]
  const task = history.at(-1)?.role === 'user' ? history.pop() : undefined
  const context = history.map((message) => {
    const text = message.content.map(block => renderBlock(block)).filter((entry): entry is string => entry !== undefined).join('\n').trim()
    return text.length === 0 ? undefined : `[${message.role}]\n${text}`
  }).filter((entry): entry is string => entry !== undefined)
  if (context.length > 0) sections.push('[conversation context]', ...context)
  const taskText = task?.content.map(block => renderBlock(block)).filter((entry): entry is string => entry !== undefined).join('\n').trim()
  sections.push('[current task]', taskText?.length ? taskText : 'Continue the task established above.')
  return sections.join('\n\n')
}

function modelOf(profile: ResolvedClaudeProviderProfile, model: string): ResolvedClaudeModelProfile {
  const found = profile.models.find(candidate => candidate.id === model)
  if (found === undefined) {
    throw new LlmError(`llm-claude: provider "${profile.provider}" does not declare model "${model}"`, 'INVALID_MODEL_INFO')
  }
  return found
}

function failure(message: string): LlmError {
  if (/not logged in|authentication|unauthorized|invalid api.?key|api.?key|credential/i.test(message)) {
    return new LlmError(message, INVALID_CREDENTIAL_CODE)
  }
  if (/429|rate.?limit|too many requests|concurrency/i.test(message)) return new LlmError(message, 'RATE_LIMIT')
  if (/context.?length|context window|maximum context|token.?limit/i.test(message)) {
    return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE)
  }
  if (/timed? out|timeout/i.test(message)) return new LlmError(message, 'TIMEOUT')
  return new LlmError(message, 'SERVER')
}

function usageChunk(value: unknown): StreamChunk {
  const usage = object(value) ?? {}
  const input = number(usage.input_tokens)
  const cacheRead = number(usage.cache_read_input_tokens)
  return {
    type: 'usage',
    usage: {
      inputTokens: Math.max(0, input - cacheRead),
      outputTokens: number(usage.output_tokens),
      ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
      ...(number(usage.cache_creation_input_tokens) === 0 ? {} : { cacheWriteTokens: number(usage.cache_creation_input_tokens) }),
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

/**
 * The beta list one request carries: the configured entries, plus the 1M-context
 * opt-in for every `claude`-prefixed model and for any row whose Models-page 1M
 * switch is checked — unless the configuration already names the beta. Every
 * other row carries only what was configured.
 */
function effectiveBetas(
  configured: readonly string[],
  modelId: string,
  forceContext1m: boolean,
): readonly string[] {
  if ((!modelId.startsWith('claude') && !forceContext1m) || configured.includes(CONTEXT_1M_BETA)) {
    return configured
  }
  return [...configured, CONTEXT_1M_BETA]
}

function argv(
  profile: ResolvedClaudeProviderProfile,
  options: GenerateOptions,
  model: ResolvedClaudeModelProfile,
): string[] {
  const args = [
    profile.binary,
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
  ]
  if (profile.isolateUserConfig) args.push('--setting-sources', '')
  args.push('--strict-mcp-config')
  switch (profile.toolsMode) {
    case 'none': args.push('--tools', ''); break
    case 'default': break
  }
  if (profile.allowedTools.length > 0) args.push('--allowedTools', profile.allowedTools.join(','))
  if (profile.disallowedTools.length > 0) args.push('--disallowedTools', profile.disallowedTools.join(','))
  args.push('--model', options.model)
  if (options.reasoningEffort !== undefined) args.push('--effort', String(options.reasoningEffort))
  // One variadic flag carrying every beta; the values end either at argv's end
  // or at the next option, so nothing can swallow them into a prompt.
  const betas = effectiveBetas(profile.betas, model.id, model.context1m)
  if (betas.length > 0) args.push('--betas', ...betas)
  if (profile.permissionMode !== undefined) args.push('--permission-mode', profile.permissionMode)
  return args
}

function stderrTail(child: SubprocessHandle): Promise<string> {
  return Promise.resolve(child.collected.stderr?.readFrom(0).text.trim().slice(-4_096) ?? '')
}

/**
 * One content block of a stream-json `assistant` message, already narrowed to
 * the shapes this adapter consumes.
 */
interface AssistantContent {
  readonly kind: 'text' | 'thinking'
  readonly text: string
}

function assistantContent(raw: unknown): AssistantContent | undefined {
  const block = object(raw)
  if (block === undefined) return undefined
  const text = string(block.text)
  if (block.type === 'text' && text !== undefined) return { kind: 'text', text }
  const thinking = string(block.thinking)
  if (block.type === 'thinking' && thinking !== undefined) return { kind: 'thinking', text: thinking }
  return undefined
}

/** Adapter whose provider profiles are complete Claude Code CLI configurations owned by dsh. */
export class ClaudeAdapter extends LlmAdapter {
  constructor(private readonly options: ClaudeAdapterOptions) {
    super()
  }

  private profile(provider: string): ResolvedClaudeProviderProfile {
    const found = this.options.profiles().get(provider)
    if (found === undefined) throw new LlmError(`llm-claude: provider "${provider}" is not configured`, 'NO_ADAPTER')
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
      inputModalities: ['text'],
    })))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const found = modelOf(this.profile(provider), model)
    return Promise.resolve({
      provider,
      id: model,
      name: found.name,
      ...(found.description === undefined ? {} : { description: found.description }),
      inputModalities: ['text'],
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
    const found = modelOf(profile, options.model)
    const ref = profile.apiKeyEnv
    const credential = ref === undefined ? undefined : await this.options.ctx.credentials.resolve(ref)
    if (ref !== undefined && credential === undefined) {
      throw new LlmError(`llm-claude: credential ${String(ref)} is not configured for provider "${profile.provider}"`, 'MISSING_CREDENTIAL')
    }

    const idle = new AbortController()
    const signal = options.signal === undefined ? idle.signal : AbortSignal.any([options.signal, idle.signal])
    let timer: NodeJS.Timeout | undefined
    const arm = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        idle.abort(new LlmError(`llm-claude: Claude emitted no stream-json event for ${String(profile.streamIdleTimeoutMs)} ms`, 'TIMEOUT'))
      }, profile.streamIdleTimeoutMs)
      timer.unref()
    }

    try {
      const child = this.options.ctx.subprocess.spawn({
        argv: argv(profile, options, found),
        cwd: profile.cwd,
        stdio: {
          stdin: { data: renderPrompt(options, options.messages) },
          stdout: 'pipe',
          stderr: { maxBytes: 4_096 },
        },
        graceMs: profile.disposeGraceMs,
        signal,
        env: {
          ...(profile.baseURL === undefined ? {} : { [CLAUDE_BASE_URL_ENV]: profile.baseURL }),
          ...(credential === undefined ? {} : { [CLAUDE_AUTH_TOKEN_ENV]: credential.value }),
        },
      })
      const stdout = child.stdout
      if (stdout === undefined) throw new LlmError('llm-claude: subprocess provider did not expose Claude stdout', 'TRANSPORT')

      let outcome: SubprocessOutcome | undefined
      let terminalFailure: string | undefined
      let sessionId: string | undefined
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
            case 'system':
              sessionId ??= string(event.session_id)
              break
            case 'assistant': {
              // API failures arrive as a fabricated `<synthetic>` assistant
              // message whose text is the error; never stream it as an answer.
              const message = object(event.message)
              if (message === undefined) break
              const synthetic = event.is_api_error_message === true || message.model === '<synthetic>'
              const content = Array.isArray(message.content) ? message.content : []
              if (synthetic) {
                const text = content.map(entry => assistantContent(entry))
                  .filter((entry): entry is AssistantContent => entry?.kind === 'text')
                  .map(entry => entry.text).join('\n').trim()
                terminalFailure = text.length > 0 ? text : 'Claude reported an API error'
                break
              }
              for (const raw of content) {
                const entry = assistantContent(raw)
                if (entry === undefined) continue
                if (entry.kind === 'text') {
                  if (entry.text.trim().length === 0) continue
                  sawAnswer = true
                  yield* blockChunks(index++, 'text', entry.text)
                } else if (profile.includeReasoning && entry.text.trim().length > 0) {
                  yield* blockChunks(index++, 'reasoning', entry.text)
                }
              }
              break
            }
            case 'result': {
              sessionId ??= string(event.session_id)
              if (event.is_error === true) {
                const text = string(event.result)?.trim()
                terminalFailure = text !== undefined && text.length > 0 ? text : terminalFailure ?? 'Claude reported a failed turn'
              } else {
                if (object(event.usage) !== undefined) yield usageChunk(event.usage)
                const subtype = string(event.subtype)
                if (subtype?.startsWith('error')) {
                  terminalFailure ??= `Claude ended the turn with result subtype "${subtype}"`
                }
              }
              break
            }
          }
        }
        outcome = await child.done
      } catch (error: unknown) {
        if (idle.signal.aborted) throw idle.signal.reason
        if (options.signal?.aborted === true) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the Claude request was aborted', code: 'ABORTED' } } }
          return
        }
        throw error
      } finally {
        clearTimeout(timer)
      }

      if (options.signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the Claude request was aborted', code: 'ABORTED' } } }
        return
      }
      if (terminalFailure !== undefined) throw failure(terminalFailure)
      if (outcome.exitCode !== 0) {
        const tail = await stderrTail(child)
        throw failure(tail.length > 0 ? tail : `Claude exited with code ${String(outcome.exitCode)} and signal ${String(outcome.signal)}`)
      }
      if (!sawAnswer) throw new LlmError('llm-claude: Claude completed without a final answer', EMPTY_RESPONSE_CODE)
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: { response: { kind: 'claude-cli', version: 1, ...(sessionId === undefined ? {} : { sessionId }) } },
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
