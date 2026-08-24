import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, ROUTE_PATH } from '../index.js'

function createHost({ persistence, sessions, agents }) {
  const registered = []
  const effects = []
  const ctx = {
    effect(callback, label) {
      effects.push(label)
      callback()
    },
    webServer: {
      register(registration) {
        registered.push(registration)
        return () => {}
      },
    },
    sessionPersistence: persistence,
    sessions,
    agents,
  }
  apply(ctx)
  assert.deepEqual(effects, ['tim-session-delete: route'])
  assert.equal(registered.length, 1)
  assert.equal(registered[0].path, ROUTE_PATH)
  return registered[0].handler
}

function createRequest(method = 'POST', body) {
  const request = new EventEmitter()
  request.method = method
  request.destroy = () => {}
  queueMicrotask(() => {
    if (body !== undefined) request.emit('data', Buffer.from(body))
    request.emit('end')
  })
  return request
}

function createResponse() {
  const response = {
    headersSent: false,
    writableEnded: false,
    statusCode: undefined,
    headers: undefined,
    body: undefined,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      this.headersSent = true
    },
    end(body) {
      this.body = JSON.parse(body)
      this.writableEnded = true
    },
  }
  return response
}

async function waitUntilSettled(response) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (response.writableEnded) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('route handler did not finish')
}

async function invoke(handler, method, body) {
  const response = createResponse()
  const promise = handler(createRequest(method, body), response)
  await waitUntilSettled(response)
  await promise
  return response
}

function createSessionStore(liveIds = []) {
  const identities = new Set(liveIds)
  return {
    get(id) {
      return identities.has(id) ? { id } : undefined
    },
    delete(id) {
      identities.delete(id)
    },
    store: identities,
  }
}

function createAgentRegistry(liveIds = []) {
  const store = new Map()
  for (const id of liveIds) store.set(id, { id })
  return {
    get(id) {
      return store.get(id)
    },
    store,
  }
}

test('rejects non-POST requests and malformed ids', async () => {
  const handler = createHost({
    persistence: { list: async () => [] },
    sessions: createSessionStore(),
    agents: createAgentRegistry(),
  })

  const wrongMethod = await invoke(handler, 'GET', '{}')
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.body.code, 'method-not-allowed')

  const malformed = await invoke(handler, 'POST', '{bad json')
  assert.equal(malformed.statusCode, 400)
  assert.equal(malformed.body.code, 'invalid-json')

  for (const sessionId of [undefined, '', 42]) {
    const response = await invoke(handler, 'POST', JSON.stringify({ sessionId }))
    assert.equal(response.statusCode, 400)
    assert.equal(response.body.code, 'invalid-session-id')
  }
})

test('returns 404 when an identity is neither live nor persisted', async () => {
  const handler = createHost({
    persistence: { list: async () => [] },
    sessions: createSessionStore(),
    agents: createAgentRegistry(),
  })
  const response = await invoke(handler, 'POST', JSON.stringify({ sessionId: 'missing' }))
  assert.equal(response.statusCode, 404)
  assert.equal(response.body.code, 'session-not-found')
})

test('refuses subagent sessions without deleting their artifacts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tim-session-delete-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const artifact = join(directory, 'session.jsonl.zstd')
  await writeFile(artifact, 'artifact')
  const handler = createHost({
    persistence: {
      list: async () => [{ id: 'subagent-session', origin: 'subagent' }],
      locate(header) {
        return { path: artifact }
      },
    },
    sessions: createSessionStore(),
    agents: createAgentRegistry(),
  })

  const response = await invoke(
    handler,
    'POST',
    JSON.stringify({ sessionId: 'subagent-session' }),
  )
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.code, 'subagent-session')
  assert.equal(await readFile(artifact, 'utf8'), 'artifact')
})

test('deletes a cold session artifact and rechecks for resurrection', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tim-session-delete-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const artifact = join(directory, 'session.jsonl.zstd')
  await writeFile(artifact, 'cold artifact')
  const handler = createHost({
    persistence: {
      list: async () => [{ id: 'cold-session', origin: 'user' }],
      locate(header) {
        return { path: artifact }
      },
    },
    sessions: createSessionStore(),
    agents: createAgentRegistry(),
  })

  // The production recheck intentionally waits 150ms. Recreate the artifact
  // immediately to model a write-behind flush racing the first removal.
  const racePromise = writeFile(artifact, 'late flush').then(() => {
  })
  const response = await invoke(
    handler,
    'POST',
    JSON.stringify({ sessionId: 'cold-session' }),
  )
  await racePromise
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.via, 'not-live')
  assert.equal(response.body.removedArtifact, true)
  await assert.rejects(readFile(artifact), /ENOENT/)
})

test('tears down a live ordinary session before deleting its artifact', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tim-session-delete-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const artifact = join(directory, 'session.jsonl.zstd')
  await writeFile(artifact, 'live artifact')
  const sessions = createSessionStore(['live-session'])
  const agents = createAgentRegistry(['live-session'])
  const agent = {
    cancel() {},
    whenIdle: async () => {},
    scope: {
      async dispose() {
        agents.store.delete('live-session')
        sessions.delete('live-session')
      },
    },
  }
  agents.store.set('live-session', agent)
  const handler = createHost({
    persistence: {
      list: async () => [{ id: 'live-session', origin: 'user' }],
      locate(header) {
        return { path: artifact }
      },
    },
    sessions,
    agents,
  })

  const response = await invoke(
    handler,
    'POST',
    JSON.stringify({ sessionId: 'live-session' }),
  )
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.via, 'manual-teardown')
  assert.equal(response.body.removedArtifact, true)
  assert.equal(sessions.get('live-session'), undefined)
  assert.equal(agents.get('live-session'), undefined)
  await assert.rejects(readFile(artifact), /ENOENT/)
})
