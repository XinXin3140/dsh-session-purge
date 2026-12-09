// Smoke test 3: list route, batch route, sidebar toolbar button, batch dialog.
import { mkdtemp, mkdir, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = fileURLToPath(new URL('../source', import.meta.url)).replaceAll('\\', '/')
const results = []
const check = (name, ok, extra) => {
  results.push({ name, ok, extra })
  console.log(`[${new Date().toISOString().slice(14, 23)}] ${ok ? 'ok  ' : 'FAIL'} ${name}`)
}
process.on('unhandledRejection', (error) => { console.error('UNHANDLED', error); process.exit(1) })

// ---------------- host ----------------
const home = await mkdtemp(join(tmpdir(), 'purge3-'))
process.env.DSH_HOME = home
const sidRunning = 'session-run'
const sidIdle = 'session-idle'
const seed = async (id, title, blank) => {
  const dir = join(home, 'sessions', 'g1', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.jsonl'), '{"type":"header"}\n')
  await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  await writeFile(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), JSON.stringify({
    record: {
      identity: { cwd: 'D:\\file\\deepseek harness' },
      rows: {
        title: { val: title },
        sessionListMetadata: { val: { blank, lastPromptAt: 1796800000000 } },
      },
    },
  }))
}

const host = await import(pathToFileURL(join(PLUGIN, 'index.js')).href + `?t=${Date.now()}`)
const handlers = new Map()
let activityOf = () => []
const detached = []
const liveStore = { store: new Map() }
const workspaces = [{ title: 'deepseek harness', sessionIds: [sidIdle, sidRunning], detachSession: async (id) => { detached.push(id) } }]
host.apply({
  effect: (fn) => { fn(); return () => {} },
  get: (name) => (name === 'sessions' ? liveStore : undefined),
  webServer: { register: (route) => { handlers.set(route.path, route.handler); return () => {} } },
  connection: { requestRejection: () => undefined },
  waterfall: async (name, request, fallback) => (name === 'workspace/session-activity'
    ? activityOf(request.sessionId).map(kind => ({ kind, sessionId: request.sessionId }))
    : fallback()),
  workspaceRegistry: { list: () => workspaces },
})

const exists = async (p) => { try { await stat(p); return true } catch { return false } }
const call = async (path, payload, method = 'POST') => {
  const body = Buffer.from(payload === undefined ? '' : JSON.stringify(payload))
  const req = {
    method,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield body },
  }
  let done
  const settled = new Promise((resolve) => { done = resolve })
  const res = {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end(text) { this.body = text ? JSON.parse(text) : null; done() },
  }
  handlers.get(path)(req, res)
  await Promise.race([settled, new Promise(r => setTimeout(r, 2000))])
  return res
}

check('exports the four routes', host.PURGE_PATH === '/dsh-session-purge/delete'
  && host.PURGE_MANY_PATH === '/dsh-session-purge/delete-many'
  && host.LIST_PATH === '/dsh-session-purge/list'
  && host.CLIENT_LOG_PATH === '/dsh-session-purge/client-log', [host.PURGE_PATH, host.PURGE_MANY_PATH, host.LIST_PATH, host.CLIENT_LOG_PATH])
check('routes registered', handlers.size === 4, [...handlers.keys()])

await seed(sidIdle, '空闲会话', false)
await seed(sidRunning, '运行中会话', false)
liveStore.store.set(sidRunning, { detach: () => { liveStore.store.delete(sidRunning) } })

let res = await call(host.LIST_PATH, {})
check('list -> 200', res.statusCode === 200 && Array.isArray(res.body?.sessions), res.body)
const listed = res.body?.sessions ?? []
check('list has both sessions', listed.length === 2, listed.map(s => s.id))
check('list carries titles', listed.find(s => s.id === sidIdle)?.title === '空闲会话', listed)
check('list marks resident sessions', listed.find(s => s.id === sidRunning)?.live === true, listed)
check('list carries workspace title', listed.find(s => s.id === sidIdle)?.workspace === 'deepseek harness', listed)

activityOf = (id) => (id === sidRunning ? ['turn'] : [])
res = await call(host.PURGE_MANY_PATH, { sessionIds: [sidIdle, sidRunning, 'session-missing'] })
check('batch -> 200', res.statusCode === 200, res.body)
const batch = res.body
check('batch reports one failure per item', batch?.results?.length === 3, batch?.results)
check('batch deletes the idle session', batch?.results?.[0]?.ok === true && batch?.results?.[0]?.status === 200, batch?.results?.[0])
check('batch skips the running session', batch?.results?.[1]?.ok === false && batch?.results?.[1]?.status === 409, batch?.results?.[1])
check('batch keeps running files', await exists(join(home, 'sessions', 'g1', sidRunning)))
check('batch deletes idle files', !(await exists(join(home, 'sessions', 'g1', sidIdle))))
check('batch reports the missing session', batch?.results?.[2]?.ok === false && batch?.results?.[2]?.status === 404, batch?.results?.[2])
check('batch summary counts', batch?.deleted === 1 && batch?.ok === false, { deleted: batch?.deleted, ok: batch?.ok })
res = await call(host.PURGE_MANY_PATH, { sessionIds: [] })
check('empty batch -> 400', res.statusCode === 400)
res = await call(host.PURGE_MANY_PATH, { sessionIds: ['bad id'] })
check('batch rejects bad ids', res.statusCode === 400)

// ---------------- client ----------------
let registration
globalThis.window = { __ModuleLoader__: { load: (def) => { registration = def } } }
globalThis.location = { pathname: '/', hash: '', reload: () => { globalThis.__reloaded = true } }
globalThis.__reloaded = false

const requests = []
const listPayload = {
  sessions: [
    { id: 'session-aaa', title: '会话甲', cwd: 'D:\\x', workspace: 'deepseek harness', live: false, blank: false, at: 2 },
    { id: 'session-bbb', title: null, cwd: null, workspace: null, live: true, blank: true, at: 1 },
  ],
}
let manyPayload = { ok: true, deleted: 2, results: [{ id: 'session-aaa', ok: true, status: 200 }, { id: 'session-bbb', ok: true, status: 200 }] }
globalThis.fetch = async (url, init) => {
  requests.push({ url, init })
  if (url === '/dsh-session-purge/list') return { ok: true, status: 200, json: async () => listPayload }
  if (url === '/dsh-session-purge/delete-many') return { ok: true, status: 200, json: async () => manyPayload }
  return { ok: true, status: 200, json: async () => ({ ok: true }) }
}

// minimal DOM
const element = (tag) => {
  const node = {
    tagName: tag,
    style: {},
    listeners: {},
    children: [],
    className: '',
    innerHTML: '',
    title: '',
    attrs: {},
    parentNode: null,
    setAttribute(name, value) { this.attrs[name] = value },
    getAttribute(name) { return this.attrs[name] ?? null },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child },
    insertBefore(child, reference) {
      child.parentNode = this
      const at = this.children.indexOf(reference)
      if (at < 0) this.children.push(child)
      else this.children.splice(at, 0, child)
      return child
    },
    get firstElementChild() { return this.children[0] ?? null },
    get nextSibling() {
      if (this.parentNode === null) return null
      const siblings = this.parentNode.children
      return siblings[siblings.indexOf(this) + 1] ?? null
    },
    querySelector(selector) {
      const matches = (candidate) => {
        if (selector === 'button') return candidate.tagName === 'button'
        if (selector === '[data-dsh-session-purge-toolbar]') return candidate.attrs['data-dsh-session-purge-toolbar'] !== undefined
        return false
      }
      const walk = (node) => {
        for (const child of node.children) {
          if (matches(child)) return child
          const found = walk(child)
          if (found !== null) return found
        }
        return null
      }
      return walk(this)
    },
  }
  return node
}
const label = element('span')
const searchSlot = element('div')
const actions = element('div')
const reference = element('button')
reference.className = 'iconButton_hash'
actions.appendChild(reference)
const header = element('div')
header.attrs['data-sidebar-workspace-header'] = ''
header.appendChild(label)
header.appendChild(searchSlot)
header.appendChild(actions)
const documentStub = {
  querySelector: (selector) => (selector === '[data-sidebar-workspace-header]' ? header : null),
  createElement: element,
}
globalThis.document = documentStub

const hooks = []
let hookIndex = 0
let rerender = () => {}
const React = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
  useState(initial) {
    const index = hookIndex++
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      hooks[index] = typeof next === 'function' ? next(hooks[index]) : next
      rerender()
    }
    return [hooks[index], set]
  },
  useEffect() {},
}
await import(pathToFileURL(join(PLUGIN, 'client.js')).href + `?t=${Date.now()}`)
const boot = registration.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})
check('client module id', registration.id === 'dsh-session-purge', registration.id)

const slots = []
const effects = []
boot.apply({
  effect: (fn) => { effects.push(fn) },
  slots: {
    register: (target, component) => { slots.push({ name: target.name, id: target.id, component }); return () => {} },
    inject: (name, fn) => { fn() },
  },
})
check('registers menu + two dialogs', slots.length === 3, slots.map(s => `${s.name}#${s.id}`))
check('bulk dialog registered', slots.some(s => s.id === 'session-purge.bulk'))
for (const fn of effects) fn()

const toolbar = header.children[1]
check('toolbar button mounted after the section label', toolbar?.attrs['data-dsh-session-purge-toolbar'] !== undefined,
  header.children.map(c => c.tagName))
check('toolbar button copies the header icon styling', toolbar?.className === 'iconButton_hash', toolbar?.className)
check('toolbar button has an accessible name', toolbar?.getAttribute('aria-label') === '批量删除会话', toolbar?.attrs)

const collect = (node, out = []) => {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { node.forEach(n => collect(n, out)); return out }
  if (typeof node === 'object') {
    out.push(node)
    collect(node.props?.children, out)
  }
  return out
}
const textOf = (node) => collect(node)
  .flatMap(n => (Array.isArray(n.props?.children) ? n.props.children : [n.props?.children]))
  .filter(c => typeof c === 'string')
  .join('')
const buttonNamed = (tree, label) => collect(tree).find(n => n.props?.onClick && textOf(n).startsWith(label))
const settle = () => new Promise(r => setTimeout(r, 30))

const bulkDialog = slots.find(s => s.id === 'session-purge.bulk')
const renderBulk = () => { hookIndex = 0; return bulkDialog.component() }
check('bulk dialog idle renders nothing', renderBulk() === null)

// click the toolbar button -> list request -> rows appear
for (const fn of toolbar.listeners.click) fn({ preventDefault() {}, stopPropagation() {} })
await settle()
check('toolbar click loads the session list', requests.some(r => r.url === '/dsh-session-purge/list'), requests.map(r => r.url))
let tree = renderBulk()
const rowBoxes = (node) => collect(node).filter(n => n.type === 'input' && n.props?.type === 'checkbox' && n.props?.['aria-label'] !== '只看未分组会话')
const inputByLabel = (node, label) => collect(node).find(n => n.type === 'input' && n.props?.['aria-label'] === label)
check('bulk dialog lists one checkbox per session', rowBoxes(tree).length === 2, rowBoxes(tree).length)
check('bulk dialog shows titles', textOf(tree).includes('会话甲'), textOf(tree))
check('bulk dialog falls back to 空白会话', textOf(tree).includes('（空白会话）'), textOf(tree))
check('bulk dialog shows the ungrouped marker', textOf(tree).includes('未分组'), textOf(tree))

// ungrouped-only filter
const filter = inputByLabel(tree, '只看未分组会话')
check('bulk dialog has the ungrouped-only filter', Boolean(filter))
filter.props.onChange({ target: { value: true } })
tree = renderBulk()
check('filter keeps only ungrouped rows', rowBoxes(tree).length === 1, textOf(tree))
check('filter relabels select-all', Boolean(buttonNamed(tree, '全选（未分组）')), textOf(tree))
buttonNamed(tree, '全选（未分组）').props.onClick({ preventDefault() {}, stopPropagation() {} })
tree = renderBulk()
check('filter select-all only selects ungrouped', textOf(tree).includes('彻底删除（1）'), textOf(tree))
inputByLabel(tree, '只看未分组会话').props.onChange({ target: { value: false } })
tree = renderBulk()
check('clearing the filter keeps visible selections', textOf(tree).includes('彻底删除（1）'), textOf(tree))

const selectAll = buttonNamed(tree, '全选')
check('bulk dialog has select-all', Boolean(selectAll))
selectAll.props.onClick({ preventDefault() {}, stopPropagation() {} })
tree = renderBulk()
const confirmBulk = buttonNamed(tree, '彻底删除（2）')
check('bulk confirm counts the selection', Boolean(confirmBulk), textOf(tree))
check('bulk confirm is aria-locked before typing', confirmBulk.props['aria-disabled'] === 'true' && confirmBulk.props.disabled === false)

// clicking the locked button must explain, not silently ignore
await confirmBulk.props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle()
check('locked confirm explains instead of deleting', !requests.some(r => r.url === '/dsh-session-purge/delete-many') && textOf(renderBulk()).includes('先输入「删除」'), textOf(renderBulk()))

// second confirmation: typed word
const confirmInput = inputByLabel(tree, '删除确认词')
check('bulk dialog has a typed confirmation field', Boolean(confirmInput))
confirmInput.props.onChange({ target: { value: '删' } })
tree = renderBulk()
check('partial word keeps the button locked', buttonNamed(tree, '彻底删除（2）').props['aria-disabled'] === 'true')
inputByLabel(tree, '删除确认词').props.onChange({ target: { value: '删除' } })
tree = renderBulk()
check('typed word arms the button', buttonNamed(tree, '彻底删除（2）').props['aria-disabled'] === 'false')
await buttonNamed(tree, '彻底删除（2）').props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle()
const sent = requests.find(r => r.url === '/dsh-session-purge/delete-many')
check('bulk posts to the batch route', Boolean(sent), requests.map(r => r.url))
check('bulk posts both ids', sent?.init?.body === JSON.stringify({ sessionIds: ['session-aaa', 'session-bbb'] }), sent?.init?.body)
check('bulk reloads after a full success', globalThis.__reloaded === true)

// partial failure keeps the dialog and lists the reasons
globalThis.__reloaded = false
manyPayload = {
  ok: false,
  deleted: 1,
  results: [
    { id: 'session-aaa', ok: true, status: 200 },
    { id: 'session-bbb', ok: false, status: 409, error: '这个会话正在运行（turn），等它停下来或退出 DSH 再删除。' },
  ],
}
for (const fn of toolbar.listeners.click) fn({ preventDefault() {}, stopPropagation() {} })
await settle()
tree = renderBulk()
buttonNamed(tree, '全选').props.onClick({ preventDefault() {}, stopPropagation() {} })
tree = renderBulk()
check('reopened dialog asks for the word again', buttonNamed(tree, '彻底删除（2）').props['aria-disabled'] === 'true')
inputByLabel(tree, '删除确认词').props.onChange({ target: { value: '删除' } })
tree = renderBulk()
await buttonNamed(tree, '彻底删除（2）').props.onClick({ preventDefault() {}, stopPropagation() {} })
await settle()
const after = textOf(renderBulk())
check('partial failure keeps the dialog', after.includes('批量删除会话'), after)
check('partial failure summarizes', after.includes('已删除 1 个，1 个未删除'), after)
check('partial failure explains why', after.includes('这个会话正在运行'), after)
check('partial failure does not reload yet', globalThis.__reloaded === false)
check('partial failure clears the typed word', buttonNamed(renderBulk(), '彻底删除（2）')?.props['aria-disabled'] === 'true')

const bad = results.filter(r => !r.ok)
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : ` => ${JSON.stringify(r.extra)}`}`)
console.log(bad.length === 0 ? '\nsmoke ok' : `\n${bad.length} failure(s)`)
process.exit(bad.length === 0 ? 0 : 1)
