/** Package-owned invariant companion for @deepseek-ai/dsh-llm-codex. @module @deepseek-ai/dsh-llm-codex/invariant */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = 'tim-llm-codex'
export const name = 'tim-llm-codex-invariant'
export const inject = ['invariants']
const install: InvariantInstaller = () => {}
export const apply = (ctx: Context): Promise<() => void> => Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
