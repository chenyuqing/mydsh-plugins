import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { name } from '../index.js'

const packageManifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const index = await readFile(new URL('../index.js', import.meta.url), 'utf8')

test('client bundle uses the normalized plugin identity', () => {
  const packageName = 'tim-input-history'
  assert.equal(packageManifest.name, packageName)
  assert.equal(name, packageName)
  assert.match(client, new RegExp(`id:\\s*"${packageName}"`))
  assert.match(client, new RegExp(`exports\\.name\\s*=\\s*'${packageName}'`))
  assert.match(index, new RegExp(`export const name = '${packageName}'`))
  assert.match(patch, new RegExp(`name: ${packageName}`))
  assert.doesNotMatch(client, /dsh-input-history/)
  assert.doesNotMatch(index, /dsh-input-history/)
})

test('client mounts an additive composer-dock ghost entry', () => {
  assert.match(client, /ctx\.slots\.inject\('conversation\.composer\.dock'/)
  assert.match(client, /name: 'conversation\.composer\.dock', id: 'tim-input-history'/)
  assert.ok(client.includes('return null'))
  assert.ok(client.includes("require('react')"))
})

test('client keeps the terminal-history guards', () => {
  // Only the composer textarea is addressed.
  assert.ok(client.includes("[data-composer-card]"))
  // Slash/@ menus own the arrow keys while open.
  assert.ok(client.includes('[role="listbox"]'))
  // IME composition is never intercepted.
  assert.ok(client.includes('event.isComposing'))
  // The draft is written through the single public path.
  assert.ok(client.includes('inputActions.setDraft'))
  // ArrowDown past the newest entry restores the pre-recall draft.
  assert.ok(client.includes('b.saved'))
})

test('package declares the web client entry and compatibility metadata', () => {
  assert.deepEqual(packageManifest.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-runtime',
  ])
  assert.equal(packageManifest.dsh.client.platform, 'web')
  assert.equal(packageManifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.deepEqual(packageManifest.dsh.compatibility.profiles, ['web'])
  assert.equal(packageManifest.dsh.compatibility.testedDshVersion, '0.1.1-rc.2')
})
