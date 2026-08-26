/** Claude Code CLI provider profiles and their load-time validation. @module dsh-llm-claude/config */

import z from '@deepseek-ai/schemastery'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { ModelModality, ResolvedRetryPolicy, RetryPolicyConfig } from '@deepseek-ai/dsh-llm'

/** Provider route offered before the user creates any Claude profile. */
export const DEFAULT_CLAUDE_PROVIDER = 'claude'
/** Environment key carrying the resolved credential into the spawned CLI only. */
export const CLAUDE_AUTH_TOKEN_ENV = 'ANTHROPIC_AUTH_TOKEN'
/** Environment key pointing the spawned CLI at the provider endpoint. */
export const CLAUDE_BASE_URL_ENV = 'ANTHROPIC_BASE_URL'
/**
 * The 1M-token-context beta. Endpoints gate requests sized past the standard
 * window behind this opt-in, so the adapter appends it automatically for every
 * model whose id starts with `claude`.
 */
export const CONTEXT_1M_BETA = 'context-1m-2025-08-07'
/** Default interval without a stream-json event before the request fails. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
/** Default process-tree termination grace. */
export const DEFAULT_DISPOSE_GRACE_MS = 3_000
/** Provider ids are also credential-name stems and settings-path segments. */
export const PROVIDER_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/**
 * The effort ladder the Claude Code CLI accepts through `--effort`, coarsest to
 * finest. A model that does not disclose its own efforts is given the whole
 * ladder so the model picker can offer every level rather than none; a level
 * the backing endpoint rejects surfaces that refusal at dispatch, not at
 * configuration.
 */
export const DEFAULT_REASONING_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * The level a model falls back to when a request names none. `high` matches the
 * other CLI-backed adapters: responsive by default, still reasoning before
 * answering.
 */
export const DEFAULT_REASONING_EFFORT = 'high'

/**
 * Request modalities every Claude model declares. Models are text-only: the
 * shared runtime policy projects image blocks into text placeholders before
 * dispatch, and the delegated prompt carries those placeholders verbatim.
 */
export const DEFAULT_CLAUDE_INPUT: readonly ModelModality[] = ['text']

/** How the spawned session may use its own built-in tools. */
export type ClaudeToolsMode = 'none' | 'default'

/** Permission modes accepted by the CLI's `--permission-mode`. */
export type ClaudePermissionMode = 'acceptEdits' | 'auto' | 'bypassPermissions' | 'manual' | 'dontAsk' | 'plan'

export interface ClaudeModelProfile {
  id: string
  name?: string
  description?: string
  contextWindow?: number
  maxTokens?: number
  /**
   * The Models page's per-model 1M switch. Checking it appends
   * {@link CONTEXT_1M_BETA} to the spawned CLI's beta list regardless of the
   * id — the opt-in endpoints demand before accepting oversized requests.
   */
  context1m?: boolean
  reasoningEfforts?: string[]
  defaultReasoningEffort?: string
}

export interface ClaudeProviderProfile {
  displayName?: string
  /** Credential reference resolved per request into {@link CLAUDE_AUTH_TOKEN_ENV}. */
  apiKeyEnv?: string
  /** Anthropic-compatible endpoint; omitted spawns the CLI with its own login. */
  baseURL?: string
  models: ClaudeModelProfile[]
  binary?: string
  cwd?: string
  /** Skip every user/project/local settings source; defaults to true. */
  isolateUserConfig?: boolean
  /** Whether the delegated session keeps its built-in tools; defaults to none. */
  toolsMode?: ClaudeToolsMode
  /** Tool allowlist passed as one comma-separated `--allowedTools` value. */
  allowedTools?: string[]
  /** Tool denylist passed as one comma-separated `--disallowedTools` value. */
  disallowedTools?: string[]
  permissionMode?: ClaudePermissionMode
  /**
   * Beta headers passed to the CLI as one `--betas` list (for example
   * `context-1m-2025-08-07`, which endpoints require before accepting
   * requests sized for the 1M-token context window).
   */
  betas?: string[]
  includeReasoning?: boolean
  streamIdleTimeoutMs?: number
  disposeGraceMs?: number
  retryPolicy?: RetryPolicyConfig
}

export interface Config {
  providers?: Record<string, ClaudeProviderProfile>
}

const modelSchema: z<ClaudeModelProfile> = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  context1m: z.boolean(),
  reasoningEfforts: z.array(z.string()).default([...DEFAULT_REASONING_EFFORTS]),
  defaultReasoningEffort: z.string().default(DEFAULT_REASONING_EFFORT),
})

const providerSchema: z<ClaudeProviderProfile> = z.object({
  displayName: z.string(),
  apiKeyEnv: z.string().role('credential-ref'),
  baseURL: z.string(),
  models: z.array(modelSchema).required(),
  binary: z.string().default('claude'),
  cwd: z.string(),
  isolateUserConfig: z.boolean().default(true),
  toolsMode: z.union(['none', 'default']).default('none'),
  allowedTools: z.array(z.string()),
  disallowedTools: z.array(z.string()),
  permissionMode: z.union(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']),
  betas: z.array(z.string()),
  includeReasoning: z.boolean().default(true),
  streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  disposeGraceMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_DISPOSE_GRACE_MS),
  retryPolicy: RetryPolicySchema,
})

export const Config: z<Config> = z.object({ providers: z.dict(providerSchema).default({}) })

export interface ResolvedClaudeModelProfile {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly context1m: boolean
  readonly reasoningEfforts: readonly string[]
  readonly defaultReasoningEffort: string
}

export interface ResolvedClaudeProviderProfile {
  readonly provider: string
  readonly displayName: string
  readonly apiKeyEnv?: CredentialRef
  readonly baseURL?: string
  readonly models: readonly ResolvedClaudeModelProfile[]
  readonly binary: string
  readonly cwd: string
  readonly isolateUserConfig: boolean
  readonly toolsMode: ClaudeToolsMode
  readonly allowedTools: readonly string[]
  readonly disallowedTools: readonly string[]
  readonly permissionMode: ClaudePermissionMode | undefined
  readonly betas: readonly string[]
  readonly includeReasoning: boolean
  readonly streamIdleTimeoutMs: number
  readonly disposeGraceMs: number
  readonly retryPolicy: ResolvedRetryPolicy
}

function nonEmpty(value: string, label: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new Error(`llm-claude: ${label} must be non-empty`)
  return trimmed
}

function resolveModel(provider: string, source: ClaudeModelProfile, seen: Set<string>): ResolvedClaudeModelProfile {
  const id = nonEmpty(source.id, `provider "${provider}" model id`)
  if (seen.has(id)) throw new Error(`llm-claude: provider "${provider}" declares model "${id}" more than once`)
  seen.add(id)
  const efforts = (source.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS).map((effort, index) =>
    nonEmpty(effort, `provider "${provider}" model "${id}" reasoningEfforts[${String(index)}]`))
  if (new Set(efforts).size !== efforts.length) {
    throw new Error(`llm-claude: provider "${provider}" model "${id}" has duplicate reasoning efforts`)
  }
  const defaultEffort = source.defaultReasoningEffort ?? DEFAULT_REASONING_EFFORT
  if (!efforts.includes(defaultEffort)) {
    throw new Error(`llm-claude: provider "${provider}" model "${id}" defaultReasoningEffort "${defaultEffort}" is not listed in reasoningEfforts`)
  }
  return {
    id,
    name: source.name === undefined ? id : nonEmpty(source.name, `provider "${provider}" model "${id}" name`),
    ...(source.description === undefined ? {} : { description: source.description }),
    ...(source.contextWindow === undefined ? {} : { contextWindow: source.contextWindow }),
    ...(source.maxTokens === undefined ? {} : { maxTokens: source.maxTokens }),
    context1m: source.context1m === true,
    reasoningEfforts: efforts,
    defaultReasoningEffort: defaultEffort,
  }
}

/** Resolve all provider profiles; invalid settings fail before registration or dispatch. */
export function resolveProfiles(config: Config): ReadonlyMap<string, ResolvedClaudeProviderProfile> {
  const profiles = new Map<string, ResolvedClaudeProviderProfile>()
  for (const [provider, source] of Object.entries(config.providers ?? {})) {
    if (!PROVIDER_PATTERN.test(provider)) {
      throw new Error(`llm-claude: provider "${provider}" must match ${String(PROVIDER_PATTERN)}`)
    }
    const seen = new Set<string>()
    const models = source.models.map(model => resolveModel(provider, model, seen))
    if (models.length === 0) throw new Error(`llm-claude: provider "${provider}" must declare at least one model`)
    const apiKeyEnv = source.apiKeyEnv === undefined ? undefined : credentialRef(source.apiKeyEnv)
    profiles.set(provider, {
      provider,
      displayName: source.displayName === undefined ? provider : nonEmpty(source.displayName, `provider "${provider}" displayName`),
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      ...(source.baseURL === undefined ? {} : { baseURL: nonEmpty(source.baseURL, `provider "${provider}" baseURL`) }),
      models,
      binary: nonEmpty(source.binary ?? 'claude', `provider "${provider}" binary`),
      cwd: source.cwd === undefined ? process.cwd() : nonEmpty(source.cwd, `provider "${provider}" cwd`),
      isolateUserConfig: source.isolateUserConfig ?? true,
      toolsMode: source.toolsMode ?? 'none',
      allowedTools: (source.allowedTools ?? []).map((tool, index) =>
        nonEmpty(tool, `provider "${provider}" allowedTools[${String(index)}]`)),
      disallowedTools: (source.disallowedTools ?? []).map((tool, index) =>
        nonEmpty(tool, `provider "${provider}" disallowedTools[${String(index)}]`)),
      permissionMode: source.permissionMode,
      betas: (source.betas ?? []).map((beta, index) =>
        nonEmpty(beta, `provider "${provider}" betas[${String(index)}]`)),
      includeReasoning: source.includeReasoning ?? true,
      streamIdleTimeoutMs: source.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      disposeGraceMs: source.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
      retryPolicy: resolveRetryPolicy(source.retryPolicy, `llm-claude: provider "${provider}" retryPolicy`),
    })
  }
  return profiles
}

/** Settings validator used by the live namespace. */
export function assertServiceable(config: Config): void {
  resolveProfiles(config)
}
