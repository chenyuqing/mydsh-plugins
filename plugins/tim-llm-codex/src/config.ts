/** Codex CLI provider profiles and their load-time validation. @module dsh-llm-codex/config */

import z from '@deepseek-ai/schemastery'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { ModelModality, ResolvedRetryPolicy, RetryPolicyConfig } from '@deepseek-ai/dsh-llm'

/** Provider route offered before the user creates any Codex profile. */
export const DEFAULT_CODEX_PROVIDER = 'codex'
/** Environment key injected only into the spawned Codex process. */
export const CODEX_API_KEY_ENV = 'DSH_CODEX_PROVIDER_API_KEY'
/** Default interval without a Codex JSONL event before the request fails. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
/** Default process-tree termination grace. */
export const DEFAULT_DISPOSE_GRACE_MS = 3_000
/** Provider ids are also TOML dotted-key segments and credential-name stems. */
export const PROVIDER_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/**
 * The reasoning-effort ladder Codex CLI accepts, coarsest to finest. Sourced
 * from the OpenAI Responses API's `reasoning_effort`: `none → low → medium →
 * high → xhigh → max`. A model that does not disclose its own efforts is given
 * the whole ladder so the model picker can offer every level rather than none,
 * matching what the Codex backend honours; a model whose backend rejects a
 * level surfaces that refusal at dispatch, not at configuration.
 */
export const DEFAULT_REASONING_EFFORTS: readonly string[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The level a model falls back to when a request names none. `high` is a sound
 * default for reasoning models: low enough to stay responsive, high enough to
 * reason before answering rather than answer before reasoning.
 */
export const DEFAULT_REASONING_EFFORT = 'high'

/**
 * Request modalities every Codex model declares unless its entry narrows them.
 * The Codex CLI transport carries images by construction — `codex exec -i`
 * attaches files to the initial prompt — so image input is the default, and a
 * gateway whose backing model refuses vision opts out per model with
 * `input: [text]`.
 */
export const DEFAULT_CODEX_INPUT: readonly ModelModality[] = ['text', 'image']

/**
 * The window one spawned request declares through `-c model_context_window`
 * when a model opts into the larger context — the value the Models page's
 * per-model 1M switch writes.
 */
export const CONTEXT_1M_WINDOW = 1_000_000

/**
 * Default request-level bound on the accumulated base64 image payload one
 * Codex turn carries. Every admitted image rides every later request of its
 * session, and Codex forwards what it is given to the backing endpoint, so the
 * shared oldest-first offload policy trims history past this bound instead of
 * letting one image-heavy session make every turn slower and easier to refuse.
 */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024

export interface CodexModelProfile {
  id: string
  name?: string
  description?: string
  contextWindow?: number
  maxTokens?: number
  /**
   * The Models page's per-model 1M switch. Checking it spawns with
   * `-c model_context_window=1000000`, telling Codex the endpoint tolerates
   * requests sized for the larger window.
   */
  context1m?: boolean
  /** Request modalities this model accepts; omitted falls to `DEFAULT_CODEX_INPUT`. */
  input?: ModelModality[]
  reasoningEfforts?: string[]
  defaultReasoningEffort?: string
}

export interface CodexProviderProfile {
  displayName?: string
  apiKeyEnv?: string
  baseURL: string
  wireApi?: 'responses'
  models: CodexModelProfile[]
  /**
   * The Responses-native `web_search` tool. Off by default: strict
   * OpenAI-compatible gateways reject any non-`function` entry in the tools
   * array, and this tool is exactly such an entry. Enable only for endpoints
   * that accept native Responses tools.
   */
  webSearch?: boolean
  /**
   * Codex's multi-agent collaboration namespace tool. Off by default for the
   * same gateway-compatibility reason as `webSearch`; the delegated single-turn
   * contract gains nothing from it.
   */
  multiAgent?: boolean
  binary?: string
  cwd?: string
  approval?: 'approve-for-me' | 'sandbox' | 'full-access' | 'none'
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
  ignoreUserConfig?: boolean
  ephemeral?: boolean
  skipGitRepoCheck?: boolean
  includeReasoning?: boolean
  streamIdleTimeoutMs?: number
  disposeGraceMs?: number
  /** Request-level base64 image payload bound; omitted falls to `DEFAULT_MAX_REQUEST_IMAGE_BYTES`. */
  maxRequestImageBytes?: number
  retryPolicy?: RetryPolicyConfig
}

export interface Config {
  providers?: Record<string, CodexProviderProfile>
}

const modelSchema: z<CodexModelProfile> = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  context1m: z.boolean(),
  input: z.array(z.union(['text', 'image'])).default([...DEFAULT_CODEX_INPUT]),
  reasoningEfforts: z.array(z.string()).default([...DEFAULT_REASONING_EFFORTS]),
  defaultReasoningEffort: z.string().default(DEFAULT_REASONING_EFFORT),
})

const providerSchema: z<CodexProviderProfile> = z.object({
  displayName: z.string(),
  apiKeyEnv: z.string().role('credential-ref'),
  baseURL: z.string().required(),
  wireApi: z.const('responses').default('responses'),
  webSearch: z.boolean().default(false),
  multiAgent: z.boolean().default(false),
  models: z.array(modelSchema).required(),
  binary: z.string().default('codex'),
  cwd: z.string(),
  approval: z.union(['approve-for-me', 'sandbox', 'full-access', 'none']).default('approve-for-me'),
  sandbox: z.union(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write'),
  ignoreUserConfig: z.boolean().default(true),
  ephemeral: z.boolean().default(true),
  skipGitRepoCheck: z.boolean().default(true),
  includeReasoning: z.boolean().default(true),
  streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  disposeGraceMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_DISPOSE_GRACE_MS),
  maxRequestImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_REQUEST_IMAGE_BYTES),
  retryPolicy: RetryPolicySchema,
})

export const Config: z<Config> = z.object({ providers: z.dict(providerSchema).default({}) })

export interface ResolvedCodexModelProfile {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly context1m: boolean
  readonly inputModalities: readonly ModelModality[]
  readonly reasoningEfforts: readonly string[]
  readonly defaultReasoningEffort: string
}

export interface ResolvedCodexProviderProfile {
  readonly provider: string
  readonly displayName: string
  readonly apiKeyEnv?: CredentialRef
  readonly baseURL: string
  readonly wireApi: 'responses'
  readonly webSearch: boolean
  readonly multiAgent: boolean
  readonly models: readonly ResolvedCodexModelProfile[]
  readonly binary: string
  readonly cwd: string
  readonly approval: 'approve-for-me' | 'sandbox' | 'full-access' | 'none'
  readonly sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly ignoreUserConfig: boolean
  readonly ephemeral: boolean
  readonly skipGitRepoCheck: boolean
  readonly includeReasoning: boolean
  readonly streamIdleTimeoutMs: number
  readonly disposeGraceMs: number
  readonly maxRequestImageBytes: number
  readonly retryPolicy: ResolvedRetryPolicy
}

function nonEmpty(value: string, label: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new Error(`llm-codex: ${label} must be non-empty`)
  return trimmed
}

function resolveModel(provider: string, source: CodexModelProfile, seen: Set<string>): ResolvedCodexModelProfile {
  const id = nonEmpty(source.id, `provider "${provider}" model id`)
  if (seen.has(id)) throw new Error(`llm-codex: provider "${provider}" declares model "${id}" more than once`)
  seen.add(id)
  const efforts = (source.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS).map((effort, index) =>
    nonEmpty(effort, `provider "${provider}" model "${id}" reasoningEfforts[${String(index)}]`))
  if (new Set(efforts).size !== efforts.length) {
    throw new Error(`llm-codex: provider "${provider}" model "${id}" has duplicate reasoning efforts`)
  }
  const defaultEffort = source.defaultReasoningEffort ?? DEFAULT_REASONING_EFFORT
  if (!efforts.includes(defaultEffort)) {
    throw new Error(`llm-codex: provider "${provider}" model "${id}" defaultReasoningEffort "${defaultEffort}" is not listed in reasoningEfforts`)
  }
  if (source.input !== undefined && source.input.length === 0) {
    throw new Error(`llm-codex: provider "${provider}" model "${id}" declares an empty input modality list; omit input for the [text, image] default or name at least one modality`)
  }
  return {
    id,
    name: source.name === undefined ? id : nonEmpty(source.name, `provider "${provider}" model "${id}" name`),
    ...(source.description === undefined ? {} : { description: source.description }),
    ...(source.contextWindow === undefined ? {} : { contextWindow: source.contextWindow }),
    ...(source.maxTokens === undefined ? {} : { maxTokens: source.maxTokens }),
    inputModalities: source.input ?? DEFAULT_CODEX_INPUT,
    context1m: source.context1m === true,
    reasoningEfforts: efforts,
    defaultReasoningEffort: defaultEffort,
  }
}

/** Resolve all provider profiles; invalid settings fail before registration or dispatch. */
export function resolveProfiles(config: Config): ReadonlyMap<string, ResolvedCodexProviderProfile> {
  const profiles = new Map<string, ResolvedCodexProviderProfile>()
  for (const [provider, source] of Object.entries(config.providers ?? {})) {
    if (!PROVIDER_PATTERN.test(provider)) {
      throw new Error(`llm-codex: provider "${provider}" must match ${String(PROVIDER_PATTERN)}`)
    }
    const seen = new Set<string>()
    const models = source.models.map(model => resolveModel(provider, model, seen))
    if (models.length === 0) throw new Error(`llm-codex: provider "${provider}" must declare at least one model`)
    const apiKeyEnv = source.apiKeyEnv === undefined ? undefined : credentialRef(source.apiKeyEnv)
    profiles.set(provider, {
      provider,
      displayName: source.displayName === undefined ? provider : nonEmpty(source.displayName, `provider "${provider}" displayName`),
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      baseURL: nonEmpty(source.baseURL, `provider "${provider}" baseURL`),
      wireApi: source.wireApi ?? 'responses',
      webSearch: source.webSearch ?? false,
      multiAgent: source.multiAgent ?? false,
      models,
      binary: nonEmpty(source.binary ?? 'codex', `provider "${provider}" binary`),
      cwd: source.cwd === undefined ? process.cwd() : nonEmpty(source.cwd, `provider "${provider}" cwd`),
      approval: source.approval ?? 'approve-for-me',
      sandbox: source.sandbox ?? 'workspace-write',
      ignoreUserConfig: source.ignoreUserConfig ?? true,
      ephemeral: source.ephemeral ?? true,
      skipGitRepoCheck: source.skipGitRepoCheck ?? true,
      includeReasoning: source.includeReasoning ?? true,
      streamIdleTimeoutMs: source.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      disposeGraceMs: source.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
      maxRequestImageBytes: source.maxRequestImageBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES,
      retryPolicy: resolveRetryPolicy(source.retryPolicy, `llm-codex: provider "${provider}" retryPolicy`),
    })
  }
  return profiles
}

/** Settings validator used by the live namespace. */
export function assertServiceable(config: Config): void {
  resolveProfiles(config)
}
