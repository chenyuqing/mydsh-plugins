#!/usr/bin/env node
/**
 * Resolve the collection plugin directory named by a `<plugin>-v<version>`
 * release tag and verify that the tag matches the registered version.
 */
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tag = process.argv[2]

/** @returns {never} */
function fail(message) {
  console.error(`get-release-plugin: ${message}`)
  process.exit(1)
}

if (typeof tag !== 'string' || tag === '') fail('usage: get-release-plugin.mjs <plugin-vversion>')
const separator = tag.lastIndexOf('-v')
if (separator <= 0) fail(`invalid release tag: ${tag}`)

const name = tag.slice(0, separator)
const version = tag.slice(separator + 2)
const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
if (!semverPattern.test(version)) fail(`invalid semantic version in release tag: ${tag}`)

const catalogPath = join(root, 'plugin-collection.json')
const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
const entry = catalog.plugins.find((candidate) => candidate.name === name)
if (entry === undefined) fail(`release tag names an unregistered plugin: ${name}`)
if (entry.version !== version) {
  fail(`release tag version ${version} does not match registered version ${entry.version}`)
}
if (entry.status !== 'available') fail(`plugin is not available for release: ${name}`)

process.stdout.write(`${entry.path}\n`)
