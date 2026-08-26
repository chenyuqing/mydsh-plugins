/** Package-owned invariant companion for @deepseek-ai/dsh-llm-claude. @module @deepseek-ai/dsh-llm-claude/invariant */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = 'tim-llm-claude'
export const name = 'tim-llm-claude-invariant'
export const inject = ['invariants']
// No runtime invariant: the adapter owns no registry of its own — routes and
// directory entries are re-derived from the live settings document on every
// change, so there is no stored state whose event/data relation could drift.
const install: InvariantInstaller = () => {}
export const apply = (ctx: Context): Promise<() => void> => Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
