/** Configurable Claude Code CLI provider plugin. @module @deepseek-ai/dsh-llm-claude */

import type { Context } from '@deepseek-ai/cordis'
import type { LlmConfigurableProvider } from '@deepseek-ai/dsh-llm'
import { deepEqualJson, installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { ClaudeAdapter } from './adapter.ts'
import {
  assertServiceable,
  Config,
  DEFAULT_CLAUDE_PROVIDER,
  resolveProfiles,
  type ResolvedClaudeProviderProfile,
} from './config.ts'
import { discoverModels } from './discovery.ts'

export { ClaudeAdapter } from './adapter.ts'
export { Config, DEFAULT_CLAUDE_PROVIDER } from './config.ts'
export type { ClaudeModelProfile, ClaudeProviderProfile, ResolvedClaudeProviderProfile } from './config.ts'

export const name = 'llm-claude'
export const inject = ['llm', 'subprocess', 'credentials']
export const SETTINGS_NAMESPACE = settingsNamespace('llm-claude')

function registrationFacts(profiles: ReadonlyMap<string, ResolvedClaudeProviderProfile>): unknown {
  return [...profiles].map(([provider, profile]) => ({
    provider,
    displayName: profile.displayName,
    retryPolicy: profile.retryPolicy,
  })).sort((left, right) => left.provider.localeCompare(right.provider))
}

function directoryEntries(profiles: ReadonlyMap<string, ResolvedClaudeProviderProfile>): LlmConfigurableProvider[] {
  const entries = new Map<string, LlmConfigurableProvider>()
  entries.set(DEFAULT_CLAUDE_PROVIDER, {
    provider: DEFAULT_CLAUDE_PROVIDER,
    displayName: 'Claude Code',
    settingsNs: SETTINGS_NAMESPACE,
    settingsPath: ['providers', DEFAULT_CLAUDE_PROVIDER],
    declared: false,
  })
  for (const [provider, profile] of profiles) {
    entries.set(provider, {
      provider,
      displayName: profile.displayName,
      settingsNs: SETTINGS_NAMESPACE,
      settingsPath: ['providers', provider],
      declared: provider !== DEFAULT_CLAUDE_PROVIDER,
    })
  }
  return [...entries.values()]
}

/** Register the dormant configurable route and every configured Claude adapter route. */
export function apply(ctx: Context, config: Config): void {
  let current: () => Config = () => config
  let lastRaw: Config | undefined
  let memoized: ReadonlyMap<string, ResolvedClaudeProviderProfile> | undefined
  const profiles = (): ReadonlyMap<string, ResolvedClaudeProviderProfile> => {
    const raw = current()
    if (raw === lastRaw && memoized !== undefined) return memoized
    const next = resolveProfiles(raw)
    lastRaw = raw
    memoized = next
    return next
  }
  profiles()

  const adapter = new ClaudeAdapter({ ctx, profiles })
  const directory = ctx.llm.registerConfigurableProviders(directoryEntries(profiles()))
  let directoryFacts: unknown = directoryEntries(profiles())
  let registration: ReturnType<typeof ctx.llm.registerAdapter> | undefined
  let registeredFacts: unknown

  const ensureRegistration = (): void => {
    const facts = registrationFacts(profiles())
    if (deepEqualJson(facts, registeredFacts)) return
    const routes = [...profiles().keys()]
    if (registration === undefined) {
      if (routes.length > 0) registration = ctx.llm.registerAdapter(routes, adapter)
    } else {
      registration.replace(routes)
    }
    registeredFacts = facts
  }

  const ensureDirectory = (): void => {
    const entries = directoryEntries(profiles())
    if (deepEqualJson(entries, directoryFacts)) return
    directory.replace(entries)
    directoryFacts = entries
  }

  ensureRegistration()
  // Interrogating an endpoint is a configuration-time action over a draft, so
  // it is offered for the whole namespace rather than per route: the provider
  // a surface is adding does not exist yet. The draft is the whole request
  // except the credential: a configuration surface edits a redacted descriptor
  // and never holds a stored secret, so an already-configured route supplies
  // its own here rather than being interrogated unauthenticated. The Claude
  // CLI binary authenticates through its own login and the spawned process,
  // but the `baseURL` is an Anthropic-compatible endpoint whose listing is
  // what this action reads — so a route that names an `apiKeyEnv` resolves it
  // here, and one that does not is asked unauthenticated.
  const storedApiKey = async (provider: string | undefined): Promise<string | undefined> => {
    if (provider === undefined) return undefined
    const profile = profiles().get(provider)
    if (profile === undefined) return undefined
    const ref = profile.apiKeyEnv
    if (ref === undefined) return undefined
    const credentials = ctx.get('credentials')
    if (credentials === undefined) return undefined
    return (await credentials.resolve(ref))?.value
  }
  ctx.llm.registerModelDiscovery(SETTINGS_NAMESPACE, request =>
    discoverModels(request, () => storedApiKey(request.provider)))
  installSettingsSection(ctx, SETTINGS_NAMESPACE, Config, config, {
    validate: assertServiceable,
    setSource: (source) => { current = source },
    onChange: () => {
      try { ensureRegistration() } catch (error: unknown) {
        ctx.logger.error('llm-claude: keeping the previous adapter routes after a refused settings update')
        ctx.logger.error(error)
      }
      try { ensureDirectory() } catch (error: unknown) {
        ctx.logger.error('llm-claude: keeping the previous configurable-provider directory after a refused settings update')
        ctx.logger.error(error)
      }
    },
  })
}
