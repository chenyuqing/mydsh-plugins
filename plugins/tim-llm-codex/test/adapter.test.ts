import { existsSync, readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import { CredentialProvider, credentialRef } from '@deepseek-ai/dsh-credentials'
import type {
  CredentialInfo,
  CredentialKey,
  CredentialRecord,
  CredentialRecordEntry,
  CredentialRecordInfo,
  CredentialRef,
  ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import { createUserMessage, LlmRuntime, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.ts'

class MemoryCredentials extends CredentialProvider {
  constructor(ctx: Context, private readonly values: Readonly<Record<string, string>>) { super(ctx) }
  override resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const value = this.values[ref]
    return Promise.resolve(value === undefined ? undefined : { value, source: 'memory' })
  }
  override describe(ref: CredentialRef): Promise<CredentialInfo> {
    return Promise.resolve({ configured: this.values[ref] !== undefined, writable: true })
  }
  override set(): Promise<void> { return Promise.resolve() }
  override unset(): Promise<void> { return Promise.resolve() }

  // The record half has no face in this adapter, so the double answers the
  // empty store rather than modelling storage the tests never exercise.
  override readRecord(): Promise<CredentialRecord | undefined> { return Promise.resolve(undefined) }
  override describeRecord(): Promise<CredentialRecordInfo> { return Promise.resolve({ configured: false, writable: true }) }
  override listRecords(): Promise<readonly CredentialRecordEntry[]> { return Promise.resolve([]) }
  override modifyRecord(
    _key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    return mutate(undefined)
  }
  override deleteRecord(): Promise<void> { return Promise.resolve() }
}

class FakeSubprocess extends SubprocessRuntime {
  readonly calls: SubprocessSpawnSpec[] = []
  /** Bytes of the first `--image` file at spawn time, proving it existed before cleanup. */
  stagedImage: Uint8Array | undefined
  constructor(ctx: Context, private readonly events: readonly object[]) { super(ctx) }
  override resolveExecutable(command: string): Promise<string> { return Promise.resolve(command) }
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.calls.push(spec)
    const marker = spec.argv.indexOf('--image')
    if (marker >= 0) this.stagedImage = readFileSync(spec.argv[marker + 1]!)
    const stdout = new PassThrough()
    queueMicrotask(() => stdout.end(`${this.events.map(event => JSON.stringify(event)).join('\n')}\n`))
    return {
      pid: 1,
      stdin: undefined,
      stdout,
      stderr: undefined,
      collected: { stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } },
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: () => {},
      waitForExit: () => Promise.resolve(true),
    }
  }
  override spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new Error('unused'))
  }
}

class FakeAttachments extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 10 * 1024 * 1024,
    maxImagesPerMessage: 20,
    maxMessageImageBytes: 100 * 1024 * 1024,
    maxImagePixels: 40_000_000,
    maxImageDimension: 2000,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  }

  constructor(ctx: Context, private readonly store: ReadonlyMap<string, StoredImageAttachment>) { super(ctx) }
  override validateImage(_input: SaveImageAttachment): Promise<void> { return Promise.resolve() }
  override saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> { return Promise.reject(new Error('unused')) }
  override async readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    const hit = this.store.get(ref.attachmentId)
    if (hit === undefined) throw new Error(`missing attachment ${ref.attachmentId}`)
    return hit
  }
}

const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function pngRef(id: string): ImageAttachmentRef {
  return { attachmentId: AttachmentId(id), mediaType: 'image/png', bytes: pngBytes.byteLength, width: 8, height: 8 }
}

/** The rendered stdin prompt of one spawn spec, or an empty string when stdin is not inline data. */
function stdinOf(spec: SubprocessSpawnSpec): string {
  const stdin = spec.stdio.stdin
  return typeof stdin === 'object' && stdin !== null && 'data' in stdin ? stdin.data : ''
}

const events = [
  { type: 'thread.started', thread_id: 'thread-1' },
  { type: 'item.completed', item: { id: 'reasoning', type: 'reasoning', text: 'thinking' } },
  { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'done' } },
  { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } },
]

async function boot() {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(MemoryCredentials, { SOL_API_KEY: 'secret' })
  await ctx.plugin(FakeSubprocess, events)
  await ctx.plugin(plugin, {
    providers: {
      sol: {
        displayName: 'Sol',
        apiKeyEnv: credentialRef('SOL_API_KEY'),
        baseURL: 'https://provider.example/v1',
        models: [{
          id: 'gpt-5.6-sol',
          contextWindow: 400_000,
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'ultra', 'max'],
          defaultReasoningEffort: 'high',
        }],
      },
    },
  })
  return { ctx, subprocess: ctx.subprocess as FakeSubprocess }
}

describe('llm-codex', () => {
  it('keeps one dormant route for UI creation and registers configured routes', async () => {
    const { ctx } = await boot()
    expect(ctx.llm.listConfigurableProviders()).toEqual([
      { provider: 'codex', displayName: 'Codex CLI', settingsNs: 'llm-codex', settingsPath: ['providers', 'codex'], declared: false },
      { provider: 'sol', displayName: 'Sol', settingsNs: 'llm-codex', settingsPath: ['providers', 'sol'], declared: true },
    ])
    expect(ctx.llm.listProviders()).toEqual([{ id: 'sol', name: 'Sol' }])
  })

  it('publishes every configured reasoning effort and materializes its default', async () => {
    const { ctx } = await boot()
    const model = await ctx.llm.resolveModelInfo('sol', 'gpt-5.6-sol')
    expect(model.context?.contextWindow).toBe(400_000)
    expect(model.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'ultra', 'max'])
    expect(model.reasoning?.defaultEffort).toBe('high')
  })

  it('defines the Codex provider from dsh settings and passes the key only through child env', async () => {
    const { ctx, subprocess } = await boot()
    const prepared = await ctx.llm.prepareCall({
      provider: 'sol',
      model: 'gpt-5.6-sol',
      reasoningEffort: ReasoningEffortId('xhigh'),
    })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'work' }],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const call = subprocess.calls[0]!
    expect(call.env).toEqual({ DSH_CODEX_PROVIDER_API_KEY: 'secret' })
    expect(call.argv.join(' ')).not.toContain('secret')
    expect(call.argv).toContain('--ignore-user-config')
    expect(call.argv).toContain('model_provider="sol"')
    expect(call.argv).toContain('model_providers.sol.base_url="https://provider.example/v1"')
    expect(call.argv).toContain('model_reasoning_effort="xhigh"')
    // No row opts in here, so no window override is declared either.
    expect(call.argv.join(' ')).not.toContain('model_context_window')
  })

  it('declares the 1M window for a model whose row opts in', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(FakeSubprocess, events)
    await ctx.plugin(plugin, {
      providers: {
        wide: {
          baseURL: 'https://provider.example/v1',
          models: [{ id: 'gpt-wide', context1m: true }],
        },
      },
    })
    const subprocess = ctx.subprocess as FakeSubprocess
    const prepared = await ctx.llm.prepareCall({ provider: 'wide', model: 'gpt-wide' })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'work' }],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(subprocess.calls[0]!.argv).toContain('model_context_window=1000000')
  })

  it('disables the non-function tools by default and honors a provider opt-in', async () => {
    const boot = async (provider: string, extra: Record<string, unknown>): Promise<FakeSubprocess> => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(MemoryCredentials, {})
      await ctx.plugin(FakeSubprocess, events)
      await ctx.plugin(plugin, {
        providers: {
          [provider]: {
            baseURL: 'https://provider.example/v1',
            models: [{ id: 'gpt-5.6-sol' }],
            ...extra,
          },
        },
      })
      const subprocess = ctx.subprocess as FakeSubprocess
      const prepared = await ctx.llm.prepareCall({ provider, model: 'gpt-5.6-sol' })
      const chunks = []
      for await (const chunk of prepared.stream({
        ...prepared.config,
        messages: [createUserMessage({
          content: [{ type: 'text', text: 'work' }],
          source: { kind: 'user' },
        })],
      })) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      return subprocess
    }
    const strict = await boot('strict', {})
    // Strict gateways reject every non-`function` entry in the tools array.
    expect(strict.calls[0]!.argv).toContain('features.multi_agent=false')
    expect(strict.calls[0]!.argv).toContain('web_search="disabled"')
    const open = await boot('open', { webSearch: true, multiAgent: true })
    expect(open.calls[0]!.argv).not.toContain('features.multi_agent=false')
    expect(open.calls[0]!.argv.join(' ')).not.toContain('web_search=')
  })

  it('rejects a default effort absent from the model list before registration', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(FakeSubprocess, events)
    await expect(ctx.plugin(plugin, {
      providers: {
        broken: {
          baseURL: 'https://provider.example/v1',
          models: [{ id: 'model', reasoningEfforts: ['high'], defaultReasoningEffort: 'max' }],
        },
      },
    })).rejects.toThrow(/defaultReasoningEffort "max" is not listed/)
  })

  it('declares text and image input by default and honors a per-model narrowing', async () => {
    const { ctx } = await boot()
    expect((await ctx.llm.resolveModelInfo('sol', 'gpt-5.6-sol')).inputModalities).toEqual(['text', 'image'])
    const narrowed = new Context()
    await narrowed.plugin(LlmRuntime)
    await narrowed.plugin(MemoryCredentials, {})
    await narrowed.plugin(FakeSubprocess, events)
    await narrowed.plugin(plugin, {
      providers: {
        sol: {
          baseURL: 'https://provider.example/v1',
          models: [{ id: 'gpt-5.6-sol', input: ['text'] }],
        },
      },
    })
    expect((await narrowed.llm.resolveModelInfo('sol', 'gpt-5.6-sol')).inputModalities).toEqual(['text'])
  })

  it('stages history images as codex --image files, marks them in the prompt, and cleans up', async () => {
    const ref = pngRef('att-1')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(FakeSubprocess, events)
    await ctx.plugin(FakeAttachments, new Map([[ref.attachmentId, { ref, data: pngBytes }]]))
    await ctx.plugin(plugin, {
      providers: {
        sol: {
          displayName: 'Sol',
          baseURL: 'https://provider.example/v1',
          models: [{ id: 'gpt-5.6-sol' }],
        },
      },
    })
    const subprocess = ctx.subprocess as FakeSubprocess
    const prepared = await ctx.llm.prepareCall({ provider: 'sol', model: 'gpt-5.6-sol' })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', attachment: ref },
          { type: 'image', attachment: ref },
        ],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })

    const call = subprocess.calls[0]!
    const images = call.argv.flatMap((arg, position) => arg === '--image' ? [call.argv[position + 1]!] : [])
    expect(images).toHaveLength(1)
    expect(subprocess.stagedImage).toEqual(Buffer.from(pngBytes))
    const prompt = stdinOf(call)
    expect(prompt).toContain('what is this?')
    expect(prompt.match(/\[attached image 1\]/g)).toHaveLength(2)
    expect(existsSync(images[0]!)).toBe(false)
  })

  it('refuses image content when the durable attachment service is absent', async () => {
    const ref = pngRef('att-1')
    const { ctx } = await boot()
    const prepared = await ctx.llm.prepareCall({ provider: 'sol', model: 'gpt-5.6-sol' })
    // The final adapter boundary converts the refusal into one terminal error chunk.
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: ref }],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'UNSUPPORTED_CONTENT' } },
    })
  })
})
