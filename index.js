/**
 * Host half of dsh-session-purge.
 *
 * DSH has no "delete session" action: the row menu only archives. This plugin
 * adds the missing capability as authenticated web routes that
 *  1. refuse sessions with running work (a turn, job, schedule wake, or live
 *     subagent would rewrite the log a moment after deletion),
 *  2. unload the session from the host store so the sidebar row disappears at
 *     once instead of being stranded under "ungrouped", and detach it from its
 *     workspace manifest so a later read can never resurrect the row,
 *  3. remove the session directory and its projection cache from disk.
 *
 * Routes:
 *   POST /dsh-session-purge/list         → every session, with title + state
 *   POST /dsh-session-purge/delete       → one session
 *   POST /dsh-session-purge/delete-many  → a list of sessions, one result each
 */
import { appendFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Route the client half posts one deletion request to. */
export const PURGE_PATH = '/dsh-session-purge/delete'
/** Route the client half posts a batch request to. */
export const PURGE_MANY_PATH = '/dsh-session-purge/delete-many'
/** Route the client half reads the session picker list from. */
export const LIST_PATH = '/dsh-session-purge/list'
/** Route the client half appends diagnostic lines to (debugging aid). */
export const CLIENT_LOG_PATH = '/dsh-session-purge/client-log'

/** Cordis plugin name. */
export const name = 'session-purge'

/** Services this plugin reads. */
export const inject = ['webServer', 'connection', 'workspaceRegistry']

const SESSION_ID_PATTERN = /^session-[A-Za-z0-9][A-Za-z0-9._-]{0,152}$/
const MAX_BODY_BYTES = 64 * 1024
const MAX_BATCH = 200
const MAX_LISTED = 500

/** DSH data directory: `$DSH_HOME` when set, else `~/.dsh`. */
function dataHome() {
  const override = process.env.DSH_HOME
  return override !== undefined && override !== '' ? override : join(homedir(), '.dsh')
}

/** @param {import('node:http').ServerResponse} res - response. @param {number} status - code. @param {unknown} body - JSON body. */
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

/** Read a bounded JSON body. @param {import('node:http').IncomingMessage} req - request. @returns {Promise<unknown>} parsed body. */
async function readJsonBody(req) {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') throw new Error('content-type must be application/json')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Collect the on-disk artifacts of one session. @param {string} sessionId - id to remove. @returns {Promise<string[]>} removed paths. */
async function removeSessionFiles(sessionId) {
  const home = dataHome()
  const removed = []
  const sessionsRoot = join(home, 'sessions')
  let groups = []
  try {
    groups = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    groups = []
  }
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const directory = join(sessionsRoot, group.name, sessionId)
    try {
      if (!(await stat(directory)).isDirectory()) continue
      await rm(directory, { recursive: true, force: true })
      removed.push(directory)
    } catch {
      // The session never existed under this workspace directory.
    }
  }
  const cache = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    await stat(cache)
    await rm(cache, { force: true })
    removed.push(cache)
  } catch {
    // No projection cache for a session that was never opened.
  }
  return removed
}

/**
 * Unload one resident session from the host store, so the sidebar stops listing
 * it. DSH keeps every session it has opened in memory (`ctx.sessions`), and the
 * session list is disk sessions UNION live sessions — deleting only the files
 * leaves the row stranded under "ungrouped". Detaching triggers the normal
 * `session/disposed` teardown, which is what closes the row in every client.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {string} sessionId - session to unload.
 * @returns {boolean} whether a resident session was unloaded.
 */
function detachLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const store = sessions?.store
  if (!(store instanceof Map)) return false
  const entry = store.get(sessionId)
  if (entry === undefined) return false
  try {
    if (typeof entry.detach === 'function') entry.detach()
    else if (typeof sessions.detachEntered === 'function') sessions.detachEntered(entry)
    else return false
    return true
  } catch {
    return false
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - plugin context. @param {string} sessionId - session id. @returns {boolean} whether the host holds it. */
function isResident(ctx, sessionId) {
  const store = ctx.get('sessions')?.store
  return store instanceof Map && store.has(sessionId)
}

/**
 * Delete one session end to end.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {string} sessionId - validated session id.
 * @returns {Promise<{status: number, body: {ok?: true, removed?: string[], unloaded?: boolean, error?: string}}>} outcome.
 */
async function purgeSession(ctx, sessionId) {
  // Residency is not activity. Leaving a conversation keeps it loaded in the
  // Host, but only real work — a running turn, a job, a schedule wake, a live
  // subagent — still owes writes to disk. That waterfall is the same one
  // archive-while-idle consults, so it answers exactly "is anything running
  // that would recreate these files a moment later".
  let activity
  try {
    activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  } catch (error) {
    return { status: 500, body: { error: `无法确认会话状态：${error instanceof Error ? error.message : String(error)}` } }
  }
  if (activity.length > 0) {
    const kinds = [...new Set(activity.map(entry => entry?.kind).filter(Boolean))].join('、')
    return {
      status: 409,
      body: {
        error: kinds
          ? `这个会话正在运行（${kinds}），等它停下来或退出 DSH 再删除。`
          : '这个会话正在运行，等它停下来或退出 DSH 再删除。',
      },
    }
  }
  // Unload first. The sidebar's session list is the union of sessions on disk
  // and sessions still held by the host store (dsh-session SessionStore), so a
  // file-only delete leaves the row behind in "ungrouped" until the app quits.
  const unloaded = detachLiveSession(ctx, sessionId)
  const workspace = ctx.workspaceRegistry.list().find(entry => entry.sessionIds.includes(sessionId))
  if (workspace !== undefined) {
    try {
      // Detach second: the manifest is rewritten from memory on every later
      // mutation, so a file-only delete would come back as a dead row.
      await workspace.detachSession(sessionId)
    } catch (error) {
      return { status: 500, body: { error: `从工作区清单移除失败：${error instanceof Error ? error.message : String(error)}` } }
    }
  }
  // Teardown of an unloaded session may still flush a closing event; let those
  // writes land so the file sweep below is the last word on disk.
  if (unloaded) await new Promise(resolve => setTimeout(resolve, 150))
  let removed
  try {
    removed = await removeSessionFiles(sessionId)
  } catch (error) {
    return { status: 500, body: { error: `清单已移除，但删除文件失败：${error instanceof Error ? error.message : String(error)}` } }
  }
  if (unloaded) {
    await new Promise(resolve => setTimeout(resolve, 150))
    const stragglers = await removeSessionFiles(sessionId).catch(() => [])
    removed = [...new Set([...removed, ...stragglers])]
  }
  if (removed.length === 0 && !unloaded) {
    return { status: 404, body: { error: '这条会话已经不在磁盘上了。' } }
  }
  return { status: 200, body: { ok: true, removed, unloaded } }
}

/** Read one projection cache file. @param {string} home - DSH data dir. @param {string} sessionId - session id. @returns {Promise<{title: string | null, blank: boolean, cwd: string | null, at: number | null} | null>} metadata. */
async function readCacheMetadata(home, sessionId) {
  const file = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const rows = parsed?.record?.rows ?? {}
    const title = typeof rows.title?.val === 'string' ? rows.title.val : null
    const list = rows.sessionListMetadata?.val ?? {}
    const cwd = typeof parsed?.record?.identity?.cwd === 'string' ? parsed.record.identity.cwd : null
    return { title, blank: list.blank === true, cwd, at: typeof list.lastPromptAt === 'number' ? list.lastPromptAt : null }
  } catch {
    return null
  }
}

/** Every session id that exists on disk. @param {string} home - DSH data dir. @returns {Promise<string[]>} ids. */
async function diskSessionIds(home) {
  const sessionsRoot = join(home, 'sessions')
  const ids = new Set()
  let groups = []
  try {
    groups = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  for (const group of groups) {
    if (!group.isDirectory()) continue
    let entries = []
    try {
      entries = await readdir(join(sessionsRoot, group.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory() && SESSION_ID_PATTERN.test(entry.name)) ids.add(entry.name)
    }
  }
  return [...ids]
}

/**
 * Build the picker list: every session on disk or in the host store, with the
 * sidebar's title when the projection cache has one.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {Promise<Array<{id: string, title: string | null, cwd: string | null, workspace: string | null, live: boolean, blank: boolean, at: number | null}>>} sessions.
 */
async function collectSessions(ctx) {
  const home = dataHome()
  const ids = new Set(await diskSessionIds(home))
  const store = ctx.get('sessions')?.store
  if (store instanceof Map) for (const id of store.keys()) ids.add(id)
  let workspaces = []
  try {
    workspaces = ctx.workspaceRegistry.list()
  } catch {
    workspaces = []
  }
  for (const workspace of workspaces) for (const id of workspace.sessionIds ?? []) ids.add(id)
  /** @param {string} id - session id. */
  const workspaceOf = (id) => {
    const owner = workspaces.find(workspace => (workspace.sessionIds ?? []).includes(id))
    return owner === undefined ? null : (owner.title ?? owner.path ?? null)
  }
  const items = []
  for (const id of [...ids].slice(0, MAX_LISTED)) {
    const meta = await readCacheMetadata(home, id)
    items.push({
      id,
      title: meta?.title ?? null,
      cwd: meta?.cwd ?? null,
      workspace: workspaceOf(id),
      live: isResident(ctx, id),
      blank: meta?.blank ?? false,
      at: meta?.at ?? null,
    })
  }
  // Newest activity first, then a stable fallback on the id.
  items.sort((left, right) => (right.at ?? 0) - (left.at ?? 0) || left.id.localeCompare(right.id))
  return items
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - plugin context. @param {import('node:http').IncomingMessage} req - request. @param {import('node:http').ServerResponse} res - response. */
async function handleList(ctx, req, res) {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    res.statusCode = rejection
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'POST only' })
    return
  }
  try {
    sendJson(res, 200, { sessions: await collectSessions(ctx) })
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}

/** Append one diagnostic line the browser half sent. @param {string} line - already JSON-serialized entry. */
async function appendClientLog(line) {
  const dir = join(dataHome(), 'storages')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'session-purge-client.log')
  const existing = await stat(file).catch(() => null)
  if (existing !== null && existing.size > 256 * 1024) await rm(file, { force: true })
  await appendFile(file, `${line}\n`, 'utf8')
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - plugin context. @param {import('node:http').IncomingMessage} req - request. @param {import('node:http').ServerResponse} res - response. */
async function handleClientLog(ctx, req, res) {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    res.statusCode = rejection
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'POST only' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : 'bad request body' })
    return
  }
  const event = typeof body === 'object' && body !== null && typeof body.event === 'string'
    ? body.event.slice(0, 120)
    : ''
  if (event === '') {
    sendJson(res, 400, { error: 'event required' })
    return
  }
  const detail = typeof body === 'object' && body !== null ? body.detail : null
  const entry = JSON.stringify({
    t: new Date().toISOString(),
    event,
    detail: typeof detail === 'string' ? detail.slice(0, 2000) : (detail ?? null),
  })
  try {
    await appendClientLog(entry)
  } catch {
    // Diagnostics must never break the action being diagnosed.
  }
  sendJson(res, 200, { ok: true })
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - plugin context. @param {import('node:http').IncomingMessage} req - request. @param {import('node:http').ServerResponse} res - response. */
async function handleDelete(ctx, req, res) {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    res.statusCode = rejection
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'POST only' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : 'bad request body' })
    return
  }
  const sessionId = typeof body === 'object' && body !== null && typeof body.sessionId === 'string'
    ? body.sessionId
    : ''
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    sendJson(res, 400, { error: 'invalid session id' })
    return
  }
  const outcome = await purgeSession(ctx, sessionId)
  sendJson(res, outcome.status, outcome.body)
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - plugin context. @param {import('node:http').IncomingMessage} req - request. @param {import('node:http').ServerResponse} res - response. */
async function handleDeleteMany(ctx, req, res) {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    res.statusCode = rejection
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'POST only' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : 'bad request body' })
    return
  }
  const raw = typeof body === 'object' && body !== null && Array.isArray(body.sessionIds) ? body.sessionIds : []
  const ids = [...new Set(raw.filter(value => typeof value === 'string' && SESSION_ID_PATTERN.test(value)))]
  if (ids.length === 0) {
    sendJson(res, 400, { error: 'invalid session ids' })
    return
  }
  if (ids.length > MAX_BATCH) {
    sendJson(res, 400, { error: `一次最多删除 ${MAX_BATCH} 个会话` })
    return
  }
  const results = []
  for (const sessionId of ids) {
    const outcome = await purgeSession(ctx, sessionId)
    results.push({
      id: sessionId,
      ok: outcome.status === 200,
      status: outcome.status,
      error: outcome.status === 200 ? undefined : outcome.body.error,
    })
  }
  const failed = results.filter(result => !result.ok)
  sendJson(res, 200, {
    ok: failed.length === 0,
    deleted: results.length - failed.length,
    results,
  })
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - plugin context. */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PURGE_PATH,
    handler: (req, res) => handleDelete(ctx, req, res),
  }), 'session-purge: delete endpoint')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PURGE_MANY_PATH,
    handler: (req, res) => handleDeleteMany(ctx, req, res),
  }), 'session-purge: batch delete endpoint')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: LIST_PATH,
    handler: (req, res) => handleList(ctx, req, res),
  }), 'session-purge: session list endpoint')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CLIENT_LOG_PATH,
    handler: (req, res) => handleClientLog(ctx, req, res),
  }), 'session-purge: client diagnostics endpoint')
}
