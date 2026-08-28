/**
 * tim-input-history — host half: a no-op service anchor.
 *
 * The whole behavior lives in the browser half (client.js): one additive
 * `conversation.composer.dock` entry that installs a capture-phase keydown
 * listener and recalls previously sent prompts with ArrowUp/ArrowDown.
 * This module only gives the bundle row a host-side identity.
 */

export const name = 'tim-input-history'

export const inject = []

export function apply() {}
