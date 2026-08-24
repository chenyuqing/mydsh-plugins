/**
 * tim-session-delete — host half.
 *
 * Registers one exact HTTP route, `POST /plugins/tim-session-delete/delete`,
 * that permanently deletes a session's durable JSONL artifact. Deletion is
 * UNCONDITIONAL for ordinary sessions: a live (in-memory) session is first
 * retired through layered teardown, then its log is removed.
 *
 * Retirement layers, tried in order until the identity has left both
 * in-memory registries:
 *
 * 1. **Lifecycle effect** — the agent loop registers one Cordis effect per
 *    session, labeled `agentLoop.lifecycle(<id>)`, whose dispose closure is
 *    the framework's own teardown: disposed-cause cancel, loop quiescence,
 *    agent+session deregistration, scope unwind. The wrapper is located by
 *    its public `cordis.effect` label metadata and invoked.
 * 2. **Manual teardown over public members** — `agent.cancel({kind:'disposed'})`
 *    → `whenIdle()` → `scope.dispose()`, then force-detach from the
 *    registries' internal stores (below).
 * 3. **Force detach** — remove the identity from the agent registry store
 *    (preferring its event-emitting `detachEntered`) and the session store.
 *    Only reachable when both graceful layers failed; a detached idle machine
 *    is unreachable garbage that nothing can append through anymore.
 *
 * Refusals are limited to subagent children (409 `subagent-session`: their
 * logs back the parent's delegation history) and genuine errors (unknown id,
 * unreadable storage). A live session with no durable artifact still answers
 * 200 — retirement alone removes it from every surface.
 *
 * The artifact is located through the configured persistence backend
 * (`list()` → header → `locate(header)` → path) and removed; a late
 * write-behind flush that re-materializes the file is removed once more.
 * Best-effort removes the now-empty per-session directory. No workspace
 * accounting edit is needed: membership derives from the persistence header
 * index, so the deleted session drops out of every grouping surface itself.
 *
 * The browser half (client.js) renders the right-click menu + confirm dialog
 * and calls this route; it clears the selection and refreshes the list on
 * success. Restart DSH after installing or updating this package.
 */

import { rm, rmdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Plugin name (the patch row references the package, which exports this). */
export const name = 'tim-session-delete'

/**
 * Services apply waits for: the HTTP carrier to register on, the durable
 * backend whose artifacts we delete, and the two liveness seams.
 */
export const inject = ['webServer', 'sessionPersistence', 'sessions', 'agents']

/** Exact route the browser half POSTs to. */
export const ROUTE_PATH = '/plugins/tim-session-delete/delete'

/** Hard cap on the request body: one session id needs ~40 bytes. */
const MAX_BODY_BYTES = 8 * 1024

/** Cordis attaches this metadata (label + children) to every effect wrapper. */
const CORDIS_EFFECT_META = Symbol.for('cordis.effect')

/** Traceable service proxies answer this symbol with the unwrapped instance. */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** Upper bound on waiting for one teardown layer to quiesce. */
const TEARDOWN_TIMEOUT_MS = 10_000

/** How long to wait before the re-materialization re-check after rm. */
const RESURRECTION_RECHECK_MS = 150

/**
 * Register the delete route for the plugin's lifetime.
 * @param ctx - host context with the injected services ready.
 */
export function apply(ctx) {
  const webServer = ctx.webServer
  const persistence = ctx.sessionPersistence
  const store = ctx.sessions
  const agents = ctx.agents

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: (req, res) => {
      void handleDelete(req, res, { persistence, store, agents, ctx }).catch((error) => {
        sendJson(res, 500, { ok: false, code: 'internal-error', message: errorMessage(error) })
      })
    },
  }), 'tim-session-delete: route')
}

/**
 * Serve one delete request end to end.
 * @param req - incoming request (POST JSON `{ sessionId }`).
 * @param res - response to own completely.
 * @param seams - injected service handles plus the plugin context.
 */
async function handleDelete(req, res, { persistence, store, agents, ctx }) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'use POST' })
    return
  }

  let raw
  try {
    raw = await readBody(req)
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === 'payload-too-large'
    sendJson(res, tooLarge ? 413 : 400, {
      ok: false,
      code: tooLarge ? 'payload-too-large' : 'unreadable-body',
    })
    return
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    sendJson(res, 400, { ok: false, code: 'invalid-json' })
    return
  }
  const sessionId = parsed !== null && typeof parsed === 'object' ? parsed.sessionId : undefined
  if (typeof sessionId !== 'string' || sessionId === '') {
    sendJson(res, 400, { ok: false, code: 'invalid-session-id' })
    return
  }

  const wasLive = agents.get(sessionId) !== undefined || store.get(sessionId) !== undefined

  let header
  try {
    header = (await persistence.list()).find((candidate) => candidate.id === sessionId)
  } catch (error) {
    sendJson(res, 500, { ok: false, code: 'list-failed', message: errorMessage(error) })
    return
  }

  if (!wasLive && header === undefined) {
    sendJson(res, 404, { ok: false, code: 'session-not-found' })
    return
  }
  if (header?.origin === 'subagent') {
    sendJson(res, 409, { ok: false, code: 'subagent-session' })
    return
  }

  // Retire the in-memory identity first so nothing can append to the artifact
  // underneath us; deletion then proceeds unconditionally.
  let via = wasLive ? await retireLiveSession(sessionId, { store, agents, ctx }) : 'not-live'
  if (wasLive && !isDetached(sessionId, { store, agents })) {
    sendJson(res, 500, { ok: false, code: 'evict-failed', message: 'session stayed attached after all teardown layers' })
    return
  }

  let artifactPath
  try {
    const location = header === undefined ? undefined : persistence.locate(header)
    artifactPath = location !== undefined && typeof location.path === 'string' ? location.path : undefined
  } catch {
    artifactPath = undefined
  }

  if (artifactPath !== undefined && artifactPath !== '') {
    try {
      await removeArtifact(artifactPath)
    } catch (error) {
      sendJson(res, 500, { ok: false, code: 'delete-failed', message: errorMessage(error) })
      return
    }
    // Best-effort: drop the per-session directory when this deletion emptied it.
    const dir = dirname(artifactPath)
    try {
      if ((await stat(dir)).isDirectory()) await rmdir(dir)
    } catch {
      /* non-empty or already gone — keep the project directory */
    }
  }

  sendJson(res, 200, { ok: true, via, removedArtifact: artifactPath !== undefined && artifactPath !== '' })
}

/**
 * Retire one live session through layered teardown until both registries have
 * dropped the identity. Never throws under normal operation; failures fall
 * through to the next layer.
 * @param sessionId - identity to retire.
 * @param seams - registry seams plus the plugin context.
 * @returns how the retirement happened (`lifecycle-effect` / `manual-teardown`
 *   / `force-detach`), for diagnostics.
 */
async function retireLiveSession(sessionId, { store, agents, ctx }) {
  const agent = unwrap(agents.get(sessionId))

  // Layer 1: the loop's own per-session lifecycle teardown.
  const disposer = findLifecycleDisposer(candidateFibers({ store, agents, ctx }), sessionId)
  if (disposer !== undefined) {
    try {
      const disposal = disposer()
      if (disposal !== undefined && typeof disposal.then === 'function') {
        await withTimeout(disposal, TEARDOWN_TIMEOUT_MS)
      }
      if (isDetached(sessionId, { store, agents })) return 'lifecycle-effect'
    } catch {
      /* fall through to the next layer */
    }
  }

  if (agent === undefined) return forceDetach(sessionId, { store, agents })

  // Layer 2: manual teardown over public members, then force-detach.
  try {
    agent.cancel?.({ kind: 'disposed' })
    await withTimeout(agent.whenIdle?.(), TEARDOWN_TIMEOUT_MS)
    await agent.scope?.dispose?.()
  } catch {
    /* layer 3 decides */
  }
  if (isDetached(sessionId, { store, agents })) return 'manual-teardown'

  // Layer 3: hard detach from the registries' stores.
  return forceDetach(sessionId, { store, agents })
}

/**
 * Remove the identity from the in-memory registries directly. Prefers the
 * agent registry's event-emitting detach so `agent/disposed` /
 * `session/disposed` observers stay consistent; plain store deletes otherwise.
 * @param sessionId - identity to detach.
 * @param seams - registry seams.
 * @returns how the detachment happened.
 */
function forceDetach(sessionId, { store, agents }) {
  const rawAgents = unwrap(agents)
  const entry = rawAgents?.store?.get(sessionId)
  if (entry !== undefined) {
    if (typeof rawAgents.detachEntered === 'function') {
      try {
        // May defer when an announce dispatch is still unwinding; verified below.
        rawAgents.detachEntered(entry)
      } catch {
        /* fall through to the direct delete */
      }
    }
    if (rawAgents.store.get(sessionId) === entry) rawAgents.store.delete(sessionId)
  }
  const rawStore = unwrap(store)
  const entries = rawStore?.store
  if (entries instanceof Map || entries instanceof Set) entries.delete(sessionId)
  else if (typeof rawStore?.delete === 'function') {
    try {
      rawStore.delete(sessionId)
    } catch {
      /* best effort */
    }
  }
  return 'force-detach'
}

/** Whether both registries have dropped the identity. */
function isDetached(sessionId, { store, agents }) {
  return agents.get(sessionId) === undefined && store.get(sessionId) === undefined
}

/** Unwrap a traceable cordis service proxy to its original instance. */
function unwrap(service) {
  if (service === undefined || service === null) return service
  try {
    const original = service[CORDIS_ORIGINAL]
    return original !== undefined && original !== null ? original : service
  } catch {
    return service
  }
}

/**
 * Fibers whose disposable lists may hold the per-session lifecycle effect:
 * the agent registry's ORIGINAL context fiber (traceable proxies rebind `.ctx`
 * to the caller, so the unwrap is load-bearing), the session store's origin
 * fiber, and the plugin's own ancestor chain as a final fallback.
 * @param seams - registry seams plus the plugin context.
 * @returns candidate fibers, best match first.
 */
function candidateFibers({ store, agents, ctx }) {
  const fibers = []
  const seen = new Set()
  const push = (fiber) => {
    if (fiber !== undefined && !seen.has(fiber)) {
      seen.add(fiber)
      fibers.push(fiber)
    }
  }
  push(unwrap(agents)?.ctx?.fiber)
  push(unwrap(store)?.ctx?.fiber)
  let fiber = ctx.fiber
  while (fiber !== undefined) {
    push(fiber)
    const parentFiber = fiber.parent?.fiber
    if (parentFiber === undefined || parentFiber === fiber) break
    fiber = parentFiber
  }
  return fibers
}

/**
 * Locate the agent loop's per-session lifecycle teardown by its effect label.
 * @param fibers - candidate fibers to scan.
 * @param sessionId - identity whose teardown label to match.
 * @returns the effect's Disposable, or undefined when not found.
 */
function findLifecycleDisposer(fibers, sessionId) {
  const label = `agentLoop.lifecycle(${sessionId})`
  for (const fiber of fibers) {
    const list = fiber?._disposables
    if (list === undefined) continue
    for (const disposable of list) {
      const meta = disposable?.[CORDIS_EFFECT_META]
      if (meta !== undefined && meta.label === label) return disposable
    }
  }
  return undefined
}

/** Await a promise with a deadline; resolves undefined on timeout. */
function withTimeout(promise, ms) {
  if (promise === undefined || promise === null || typeof promise.then !== 'function') {
    return Promise.resolve()
  }
  return Promise.race([
    promise,
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
    }),
  ])
}

/**
 * Remove the artifact, then re-check once: a write-behind flush that raced the
 * teardown could re-materialize the file milliseconds later.
 * @param path - the durable log file to remove.
 */
async function removeArtifact(path) {
  await rm(path, { force: true })
  await new Promise((resolve) => {
    setTimeout(resolve, RESURRECTION_RECHECK_MS)
  })
  await rm(path, { force: true })
}

/** Read the whole request body, refusing anything over the cap. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('payload-too-large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', reject)
  })
}

/** Write one JSON response and finish it (idempotent past the first write). */
function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** Human-readable message from an unknown throw site. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
