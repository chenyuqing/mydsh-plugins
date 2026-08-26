import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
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
import { describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import { discoverModels } from '../src/discovery.ts'
import { CONTEXT_1M_BETA } from '../src/config.ts'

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
  constructor(ctx: Context, private readonly events: readonly object[]) { super(ctx) }
  override resolveExecutable(command: string): Promise<string> { return Promise.resolve(command) }
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.calls.push(spec)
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

/** The rendered stdin prompt of one spawn spec, or an empty string when stdin is not inline data. */
function stdinOf(spec: SubprocessSpawnSpec): string {
  const stdin = spec.stdio.stdin
  return typeof stdin === 'object' && stdin !== null && 'data' in stdin ? stdin.data : ''
}

const events = [
  { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-sonnet-4-5', tools: [], mcp_servers: [] },
  {
    type: 'assistant',
    session_id: 'sess-1',
    message: {
      model: 'claude-sonnet-4-5',
      role: 'assistant',
      type: 'message',
      content: [
        { type: 'thinking', thinking: 'pondering' },
        { type: 'text', text: 'done' },
      ],
      usage: { input_tokens: 10, output_tokens: 3 },
    },
  },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'sess-1',
    num_turns: 1,
    usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 3 },
  },
]

const syntheticErrorEvents = [
  {
    type: 'assistant',
    session_id: 'sess-2',
    is_api_error_message: true,
    message: {
      model: '<synthetic>',
      role: 'assistant',
      type: 'message',
      content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  },
  {
    type: 'result',
    subtype: 'success',
    is_error: true,
    session_id: 'sess-2',
    result: 'Not logged in · Please run /login',
    usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
  },
]

/** One minimal valid image reference; bytes never leave the test double. */
function pngRef(id: string): ImageAttachmentRef {
  return { attachmentId: AttachmentId(id), mediaType: 'image/png', bytes: 8, width: 8, height: 8 }
}

async function boot(spawnedEvents: readonly object[] = events) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(MemoryCredentials, { CLAUDE_API_KEY: 'secret' })
  await ctx.plugin(FakeSubprocess, spawnedEvents)
  await ctx.plugin(plugin, {
    providers: {
      anthropic: {
        displayName: 'Anthropic',
        apiKeyEnv: credentialRef('CLAUDE_API_KEY'),
        baseURL: 'https://api.anthropic.example',
        models: [{
          id: 'claude-sonnet-4-5',
          contextWindow: 200_000,
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultReasoningEffort: 'high',
        }],
      },
    },
  })
  return { ctx, subprocess: ctx.subprocess as FakeSubprocess }
}

describe('llm-claude', () => {
  it('keeps one dormant route for UI creation and registers configured routes', async () => {
    const { ctx } = await boot()
    expect(ctx.llm.listConfigurableProviders()).toEqual([
      { provider: 'claude', displayName: 'Claude Code', settingsNs: 'llm-claude', settingsPath: ['providers', 'claude'], declared: false },
      { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-claude', settingsPath: ['providers', 'anthropic'], declared: true },
    ])
    expect(ctx.llm.listProviders()).toEqual([{ id: 'anthropic', name: 'Anthropic' }])
  })

  it('publishes every configured reasoning effort and materializes its default', async () => {
    const { ctx } = await boot()
    const model = await ctx.llm.resolveModelInfo('anthropic', 'claude-sonnet-4-5')
    expect(model.context?.contextWindow).toBe(200_000)
    expect(model.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(model.reasoning?.defaultEffort).toBe('high')
  })

  it('projects one delegated prompt, isolates settings, passes the key only through child env', async () => {
    const { ctx, subprocess } = await boot()
    const prepared = await ctx.llm.prepareCall({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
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
    expect(call.env).toEqual({ ANTHROPIC_AUTH_TOKEN: 'secret', ANTHROPIC_BASE_URL: 'https://api.anthropic.example' })
    expect(call.argv.join(' ')).not.toContain('secret')
    const sourcesAt = call.argv.indexOf('--setting-sources')
    expect(sourcesAt).toBeGreaterThanOrEqual(0)
    expect(call.argv[sourcesAt + 1]).toBe('')
    expect(call.argv).toContain('--strict-mcp-config')
    const toolsAt = call.argv.indexOf('--tools')
    expect(call.argv[toolsAt + 1]).toBe('')
    expect(call.argv).toContain('--model')
    expect(call.argv).toContain('--effort')
    // A `claude`-prefixed model carries the 1M-context opt-in automatically.
    const autoBetasAt = call.argv.indexOf('--betas')
    expect(autoBetasAt).toBeGreaterThanOrEqual(0)
    expect(call.argv[autoBetasAt + 1]).toBe(CONTEXT_1M_BETA)
    expect(call.argv).toContain('--no-session-persistence')
    const prompt = stdinOf(call)
    expect(prompt).toContain('[current task]')
    expect(prompt).toContain('work')
  })

  it('converts thinking and text blocks and maps exclusive-cache usage', async () => {
    const { ctx } = await boot()
    const prepared = await ctx.llm.prepareCall({ provider: 'anthropic', model: 'claude-sonnet-4-5' })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'work' }],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'pondering' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'pondering' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'done' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'done' } },
      { type: 'usage', usage: { inputTokens: 6, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 2 } },
      { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { kind: 'claude-cli', version: 1, sessionId: 'sess-1' } } },
    ])
  })

  it('rejects a default effort absent from the model list before registration', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(FakeSubprocess, events)
    await expect(ctx.plugin(plugin, {
      providers: {
        broken: {
          models: [{ id: 'model', reasoningEfforts: ['high'], defaultReasoningEffort: 'max' }],
        },
      },
    })).rejects.toThrow(/defaultReasoningEffort "max" is not listed/)
  })

  it('never streams the synthetic API-error answer and fails as an invalid credential', async () => {
    const { ctx } = await boot(syntheticErrorEvents)
    const prepared = await ctx.llm.prepareCall({ provider: 'anthropic', model: 'claude-sonnet-4-5' })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'work' }],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toEqual([])
    const finish = chunks.at(-1)
    expect(finish?.type).toBe('finish')
    if (finish === undefined || finish.type !== 'finish') throw new Error('missing terminal finish chunk')
    expect(finish.reason.kind).toBe('error')
    if (finish.reason.kind !== 'error') return
    expect(finish.reason.failure.message).toContain('Not logged in')
  })

  it('passes configured beta headers through as one --betas list', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(FakeSubprocess, events)
    await ctx.plugin(plugin, {
      providers: {
        any: {
          models: [{ id: 'claude-opus-5' }],
          betas: ['context-1m-2025-08-07'],
        },
      },
    })
    const subprocess = ctx.subprocess as FakeSubprocess
    const prepared = await ctx.llm.prepareCall({ provider: 'any', model: 'claude-opus-5' })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'work' }],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const argv = subprocess.calls[0]!.argv
    // The explicit entry satisfies the automatic one: one flag, one value.
    expect(argv.filter(value => value === '--betas')).toHaveLength(1)
    expect(argv.filter(value => value === CONTEXT_1M_BETA)).toHaveLength(1)
  })

  it('supports local-login mode with no injected environment and inherited user settings', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(FakeSubprocess, events)
    await ctx.plugin(plugin, {
      providers: {
        local: {
          models: [{ id: 'ox-alpha' }],
          isolateUserConfig: false,
        },
      },
    })
    const subprocess = ctx.subprocess as FakeSubprocess
    const prepared = await ctx.llm.prepareCall({ provider: 'local', model: 'ox-alpha' })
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
    expect(call.env).toEqual({})
    expect(call.argv).not.toContain('--setting-sources')
    // A non-`claude` model id carries no automatic beta either.
    expect(call.argv).not.toContain('--betas')
  })

  it('forces the 1M beta for any model whose row opts in', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemoryCredentials, {})
    await ctx.plugin(FakeSubprocess, events)
    await ctx.plugin(plugin, {
      providers: {
        forced: {
          models: [{ id: 'ox-alpha', context1m: true }],
        },
      },
    })
    const subprocess = ctx.subprocess as FakeSubprocess
    const prepared = await ctx.llm.prepareCall({ provider: 'forced', model: 'ox-alpha' })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'work' }],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(subprocess.calls[0]!.argv.filter(value => value === '--betas')).toHaveLength(1)
    expect(subprocess.calls[0]!.argv.filter(value => value === CONTEXT_1M_BETA)).toHaveLength(1)
  })

  it('interrogates an anthropic-compatible listing with both auth headers', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = []
    const fetchMock = async (url: string | URL, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({
        data: [
          { id: 'claude-sonnet-4-5', display_name: 'Sonnet 4.5', context_length: 200_000 },
          { id: '' },
        ],
      }), { status: 200 })
    }
    vi.stubGlobal('fetch', fetchMock)
    try {
      const models = await discoverModels({ baseURL: 'https://api.anthropic.example/', apiKey: 'k' })
      expect(models).toEqual([{ id: 'claude-sonnet-4-5', name: 'Sonnet 4.5', contextWindow: 200_000 }])
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe('https://api.anthropic.example/v1/models')
      const headers = new Headers(calls[0]?.init?.headers)
      expect(headers.get('x-api-key')).toBe('k')
      expect(headers.get('authorization')).toBe('Bearer k')
      expect(headers.get('anthropic-version')).toBe('2023-06-01')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('lets the shared text-only policy project images into the delegated prompt', async () => {
    const { ctx, subprocess } = await boot()
    const ref = pngRef('att-1')
    const prepared = await ctx.llm.prepareCall({ provider: 'anthropic', model: 'claude-sonnet-4-5' })
    const chunks = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', attachment: ref },
        ],
        source: { kind: 'user' },
      })],
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const prompt = stdinOf(subprocess.calls[0]!)
    expect(prompt).toContain('what is this?')
    expect(prompt).toContain('accepts text only')
  })
})
