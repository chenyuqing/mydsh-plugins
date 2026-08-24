#!/usr/bin/env node
/**
 * Validate that every registered plugin exposes the DSH environment and
 * version metadata required by this collection.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const catalogPath = join(root, 'plugin-collection.json')
const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))

/** @returns {never} */
function fail(message) {
  console.error(`check-plugins: ${message}`)
  process.exit(1)
}

if (catalog.formatVersion !== 1) fail(`unsupported formatVersion ${catalog.formatVersion}`)
if (!Array.isArray(catalog.plugins) || catalog.plugins.length === 0) fail('catalog has no plugins')

const seen = new Set()
for (const entry of catalog.plugins) {
  if (!entry.name || seen.has(entry.name)) fail(`invalid or duplicate plugin name: ${entry.name ?? '<empty>'}`)
  seen.add(entry.name)
  if (!entry.path) fail(`missing plugin path for ${entry.name}`)
  const dir = join(root, entry.path)
  const manifestPath = join(dir, 'package.json')
  for (const relative of [entry.path, join(entry.path, 'cordis.patch.yml'), join(entry.path, 'README.md')]) {
    if (!existsSync(join(root, relative))) fail(`missing file: ${relative}`)
  }
  const pkg = JSON.parse(await readFile(manifestPath, 'utf8'))
  const compatibility = pkg.dsh?.compatibility
  if (pkg.name !== entry.name) fail(`${entry.path}: package name mismatch`)
  if (pkg.version !== entry.version) fail(`${entry.path}: version mismatch`)
  if (pkg.engines?.node !== entry.node) fail(`${entry.path}: Node range mismatch`)
  if (compatibility.node !== pkg.engines.node) {
    fail(`${entry.path}: package and dsh compatibility Node ranges differ`)
  }
  if (pkg.dsh?.bundle?.patch === undefined) fail(`${entry.path}: missing dsh.bundle.patch`)
  if (compatibility === undefined) fail(`${entry.path}: missing dsh.compatibility`)
  if (JSON.stringify(compatibility.profiles) !== JSON.stringify(entry.profiles)) {
    fail(`${entry.path}: profile metadata mismatch`)
  }
  if (compatibility.minimumDshVersion !== entry.minimumDshVersion) {
    fail(`${entry.path}: minimum DSH version mismatch`)
  }
  if (compatibility.testedDshVersion !== entry.testedDshVersion) {
    fail(`${entry.path}: tested DSH version mismatch`)
  }
  const supported = compatibility.verificationStatus ?? {}
  for (const platform of entry.platforms?.supported ?? []) {
    if (supported[platform] === undefined) {
      fail(`${entry.path}: missing verification status for supported platform ${platform}`)
    }
  }
  for (const platform of entry.platforms?.verified ?? []) {
    if (supported[platform] !== 'verified') {
      fail(`${entry.path}: catalog marks ${platform} verified, but package does not`)
    }
  }
}

console.log(`check-plugins: validated ${String(catalog.plugins.length)} plugin(s)`)
