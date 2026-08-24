import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { ROUTE_PATH } from '../index.js'

const packageManifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const index = await readFile(new URL('../index.js', import.meta.url), 'utf8')

test('client bundle uses the normalized plugin identity', () => {
  const packageName = 'tim-session-delete'
  assert.equal(packageManifest.name, packageName)
  assert.match(client, new RegExp(`id:\\s*"${packageName}"`))
  assert.match(client, new RegExp(`exports\\.name\\s*=\\s*'${packageName}'`))
  assert.match(index, new RegExp(`export const name = '${packageName}'`))
  assert.match(patch, new RegExp(`name: ${packageName}`))
  assert.doesNotMatch(client, /dsh-plugin-session-delete/)
  assert.doesNotMatch(index, /dsh-plugin-session-delete/)
})

test('browser route and host route agree', () => {
  assert.equal(ROUTE_PATH, '/plugins/tim-session-delete/delete')
  assert.ok(client.includes(`const ROUTE = '${ROUTE_PATH}'`))
})

test('client declares its runtime dependencies and destructive UI contract', () => {
  assert.deepEqual(packageManifest.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-runtime',
  ])
  assert.equal(packageManifest.dsh.client.platform, 'web')
  assert.ok(client.includes("require('react')"))
  assert.ok(client.includes('[role="treeitem"][aria-selected]'))
  assert.ok(client.includes('contextmenu'))
  assert.ok(client.includes('.tsd-menu'))
  assert.ok(client.includes('.tsd-backdrop'))
  assert.ok(client.includes('pointer-events:auto;'))
})
