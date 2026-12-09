/**
 * Client half of dsh-session-purge.
 *
 * Two surfaces:
 *  1. a "彻底删除…" entry in every session row menu, with a confirmation dialog;
 *  2. a trash button mounted into the sidebar's "工作区" header (right after the
 *     section label, next to the search icon) that opens a multi-select dialog.
 *
 * Both post to the host routes and then reload the page: the sidebar list is a
 * host snapshot, so reloading is the only way to be certain the deleted rows are
 * gone instead of lingering under "未分组".
 *
 * Plugins may not import Harness client packages, so everything is plain DOM /
 * React elements styled from `--dsw-alias-*` theme variables.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-purge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ENDPOINT = '/dsh-session-purge/delete'
    const MANY_ENDPOINT = '/dsh-session-purge/delete-many'
    const LIST_ENDPOINT = '/dsh-session-purge/list'
    const LOG_ENDPOINT = '/dsh-session-purge/client-log'
    const TOOLBAR_ATTR = 'data-dsh-session-purge-toolbar'
    /** Typed to arm the batch confirm button. */
    const CONFIRM_WORD = '删除'

    /**
     * Report one diagnostic line to the host, which appends it to
     * `<DSH_HOME>/storages/session-purge-client.log`. Fire-and-forget: a failed
     * report must never disturb the action it is describing.
     * @param {string} event - short event name.
     * @param {unknown} [detail] - extra payload.
     */
    function report(event, detail) {
      try {
        void fetch(LOG_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event, detail: detail === undefined ? null : detail }),
        }).catch(() => {})
      } catch {
        // ignore
      }
    }

    // ---------------------------------------------------------------- state

    /** Single-delete dialog state. */
    let state = { target: null, working: false, error: null }
    const listeners = new Set()

    /** Batch dialog state. */
    let bulk = {
      open: false,
      loading: false,
      sessions: [],
      selected: new Set(),
      working: false,
      error: null,
      note: null,
      ungroupedOnly: false,
      confirmText: '',
      nudge: false,
    }
    const bulkListeners = new Set()

    /** @param {object} next - partial single state. */
    function patch(next) {
      state = { ...state, ...next }
      for (const listener of listeners) listener()
    }

    /** @param {object} next - partial batch state. */
    function patchBulk(next) {
      bulk = { ...bulk, ...next }
      for (const listener of bulkListeners) listener()
    }

    /** @param {Set<unknown>} set - subscription set. @param {() => void} listener - subscriber. @returns {() => void} unsubscribe. */
    function subscribeTo(set, listener) {
      set.add(listener)
      return () => { set.delete(listener) }
    }

    /** @returns {{target: null | {sessionId: string, displayTitle: string}, working: boolean, error: null | string}} current state. */
    function useRequest() {
      const [, setTick] = React.useState(0)
      React.useEffect(() => subscribeTo(listeners, () => { setTick(value => value + 1) }), [])
      return state
    }

    /** @returns {typeof bulk} current batch state. */
    function useBulk() {
      const [, setTick] = React.useState(0)
      React.useEffect(() => subscribeTo(bulkListeners, () => { setTick(value => value + 1) }), [])
      return bulk
    }

    /** Reload the shell so host-pushed lists drop deleted rows for good. */
    function reloadShell() {
      globalThis.location?.reload?.()
    }

    // -------------------------------------------------------- single delete

    /** @param {{sessionId: string, displayTitle: string}} target - session to delete. */
    function ask(target) {
      patch({ target, working: false, error: null })
    }

    function cancel() {
      if (state.working) return
      patch({ target: null, working: false, error: null })
    }

    async function confirmDelete() {
      const target = state.target
      if (target === null || state.working) return
      patch({ working: true, error: null })
      try {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: target.sessionId }),
        })
        let detail = null
        try { detail = await response.json() } catch { detail = null }
        // 404 means the files were already gone; the row the user just asked to
        // remove is satisfied too, so treat it as success and refresh.
        if (!response.ok && response.status !== 404) {
          throw new Error((detail && detail.error) || `删除失败（HTTP ${response.status}）`)
        }
        patch({ target: null, working: false, error: null })
        reloadShell()
      } catch (error) {
        patch({ working: false, error: error instanceof Error ? error.message : String(error) })
      }
    }

    // --------------------------------------------------------- batch delete

    /** Sessions matching the current filter. @param {typeof bulk} current - batch state. @returns {Array<object>} rows to show. */
    function visibleSessions(current) {
      return current.ungroupedOnly
        ? current.sessions.filter(session => session.workspace === null)
        : current.sessions
    }

    /** Load the picker list and open the dialog. */
    async function openBulk() {
      report('openBulk.enter')
      patchBulk({
        open: true,
        loading: true,
        sessions: [],
        selected: new Set(),
        working: false,
        error: null,
        note: null,
        ungroupedOnly: false,
        confirmText: '',
        nudge: false,
      })
      try {
        const response = await fetch(LIST_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
        let detail = null
        try { detail = await response.json() } catch { detail = null }
        if (!response.ok) throw new Error((detail && detail.error) || `读取会话列表失败（HTTP ${response.status}）`)
        const sessions = Array.isArray(detail?.sessions) ? detail.sessions : []
        patchBulk({ loading: false, sessions })
        report('openBulk.loaded', sessions.length)
      } catch (error) {
        patchBulk({ loading: false, error: error instanceof Error ? error.message : String(error) })
        report('openBulk.error', error instanceof Error ? error.message : String(error))
      }
    }

    function closeBulk() {
      if (bulk.working) return
      const changed = bulk.note !== null
      patchBulk({ open: false, sessions: [], selected: new Set(), error: null, note: null, ungroupedOnly: false, confirmText: '', nudge: false })
      if (changed) reloadShell()
    }

    /** @param {string} id - session id. */
    function toggleOne(id) {
      const next = new Set(bulk.selected)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      patchBulk({ selected: next })
    }

    function toggleAll() {
      const shown = visibleSessions(bulk)
      if (shown.length > 0 && shown.every(session => bulk.selected.has(session.id))) {
        patchBulk({ selected: new Set() })
        return
      }
      patchBulk({ selected: new Set(shown.map(session => session.id)) })
    }

    /** @param {boolean} next - whether to show ungrouped sessions only. */
    function setUngroupedOnly(next) {
      const shown = visibleSessions({ ...bulk, ungroupedOnly: next })
      const kept = new Set([...bulk.selected].filter(id => shown.some(session => session.id === id)))
      patchBulk({ ungroupedOnly: next, selected: kept })
    }

    async function confirmBulk() {
      if (bulk.working || bulk.selected.size === 0 || bulk.confirmText.trim() !== CONFIRM_WORD) return
      const ids = [...bulk.selected]
      patchBulk({ working: true, error: null, note: null })
      try {
        const response = await fetch(MANY_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionIds: ids }),
        })
        let detail = null
        try { detail = await response.json() } catch { detail = null }
        if (!response.ok) throw new Error((detail && detail.error) || `删除失败（HTTP ${response.status}）`)
        const results = Array.isArray(detail?.results) ? detail.results : []
        const failed = results.filter(result => !result.ok)
        if (failed.length === 0) {
          patchBulk({ working: false, open: false })
          reloadShell()
          return
        }
        const lines = failed
          .slice(0, 5)
          .map((result) => {
            const id = String(result.id).replace(/^session-/, '').slice(0, 8)
            return `${id}：${result.error ?? '删除失败'}`
          })
          .join('\n')
        patchBulk({
          working: false,
          confirmText: '',
          note: `已删除 ${results.length - failed.length} 个，${failed.length} 个未删除。`,
          error: lines,
        })
      } catch (error) {
        patchBulk({ working: false, error: error instanceof Error ? error.message : String(error) })
      }
    }

    // ------------------------------------------------------------- render

    const itemStyle = {
      display: 'flex',
      alignItems: 'center',
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 10px',
      border: 'none',
      borderRadius: '6px',
      background: 'transparent',
      color: 'var(--dsw-alias-state-error-primary)',
      font: 'inherit',
      fontSize: '13px',
      lineHeight: '20px',
      textAlign: 'left',
      cursor: 'pointer',
    }

    /** One Session row menu entry. @param {object} props - slot props. @returns {object} element. */
    function PurgeMenuItem({ sessionId, displayTitle, useMenuOpenState }) {
      const [, setMenuOpen] = useMenuOpenState()
      return h('button', {
        type: 'button',
        role: 'menuitem',
        style: itemStyle,
        onMouseEnter: (event) => { event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)' },
        onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
        onClick: (event) => {
          event.preventDefault()
          event.stopPropagation()
          setMenuOpen(false)
          ask({ sessionId, displayTitle })
        },
      }, '彻底删除…')
    }

    const maskStyle = {
      position: 'fixed',
      inset: 0,
      zIndex: 60,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '24px',
      boxSizing: 'border-box',
      background: 'var(--dsw-alias-bg-overlay)',
      pointerEvents: 'auto',
    }

    const cardStyle = {
      width: 'min(440px, 100%)',
      boxSizing: 'border-box',
      padding: '20px 22px 16px',
      borderRadius: '14px',
      border: '1px solid var(--dsw-alias-border-l4)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      boxShadow: '0 18px 48px rgba(0, 0, 0, 0.28)',
      font: 'inherit',
    }

    const titleStyle = { fontSize: '15px', fontWeight: 600, lineHeight: '22px' }
    const bodyStyle = { marginTop: '10px', fontSize: '13px', lineHeight: '21px', color: 'var(--dsw-alias-label-secondary)' }
    const nameStyle = { color: 'var(--dsw-alias-label-primary)', fontWeight: 600, wordBreak: 'break-all' }
    const warnStyle = { marginTop: '8px', color: 'var(--dsw-alias-state-error-primary)' }
    const footerStyle = { marginTop: '18px', display: 'flex', justifyContent: 'flex-end', gap: '8px' }

    /** @param {object} input - button look. @returns {object} style. */
    function buttonStyle({ primary }) {
      return {
        padding: '7px 16px',
        borderRadius: '8px',
        border: primary ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l4)',
        background: primary ? 'var(--dsw-alias-state-error-primary)' : 'transparent',
        color: primary ? '#fff' : 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: '13px',
        lineHeight: '20px',
        cursor: 'pointer',
      }
    }

    /** The single-session confirmation dialog; renders nothing while idle. @returns {object | null} element. */
    function PurgeDialog() {
      const current = useRequest()
      if (current.target === null) return null
      const title = current.target.displayTitle.trim() === '' ? '（无标题会话）' : current.target.displayTitle
      return h('div', {
        style: maskStyle,
        role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget) cancel() },
      }, h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '彻底删除会话',
        style: cardStyle,
        onMouseDown: (event) => { event.stopPropagation() },
      },
      h('div', { style: titleStyle }, '彻底删除这个会话？'),
      h('div', { style: bodyStyle },
        h('div', null, h('span', { style: nameStyle }, title)),
        h('div', { style: warnStyle }, '会话记录、会话缓存和清单条目都会从磁盘移除，无法恢复。归档（Archive）只是隐藏，这个不是。'),
        current.error === null ? null : h('div', { style: { ...warnStyle, fontWeight: 600 }, role: 'alert' }, current.error),
      ),
      h('div', { style: footerStyle },
        h('button', {
          type: 'button',
          style: buttonStyle({ primary: false }),
          disabled: current.working,
          onClick: cancel,
        }, '取消'),
        h('button', {
          type: 'button',
          style: buttonStyle({ primary: true }),
          disabled: current.working,
          onClick: () => { void confirmDelete() },
        }, current.working ? '删除中…' : '彻底删除'),
      )))
    }

    /** @param {string} text - row label. @returns {string} display text. */
    function rowLabel(session) {
      if (typeof session.title === 'string' && session.title.trim() !== '') return session.title
      if (session.blank === true) return '（空白会话）'
      return String(session.id).replace(/^session-/, '').slice(0, 8)
    }

    const rowStyle = {
      display: 'flex',
      alignItems: 'flex-start',
      gap: '8px',
      padding: '7px 8px',
      borderRadius: '8px',
      cursor: 'pointer',
      fontSize: '13px',
      lineHeight: '19px',
    }

    const metaStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px', lineHeight: '16px' }

    /** Guards the one-time "dialog opened" diagnostic per open. */
    let bulkRenderAnnounced = false

    /** The multi-select dialog. @returns {object | null} element. */
    function BulkDialog() {
      const current = useBulk()
      if (!current.open) {
        bulkRenderAnnounced = false
        return null
      }
      if (!bulkRenderAnnounced) {
        bulkRenderAnnounced = true
        report('bulk.render')
      }
      const selectedCount = current.selected.size
      const shown = visibleSessions(current)
      const allSelected = shown.length > 0 && shown.every(session => current.selected.has(session.id))
      const armed = current.confirmText.trim() === CONFIRM_WORD
      const ungroupedCount = current.sessions.filter(session => session.workspace === null).length
      return h('div', {
        style: maskStyle,
        role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget) closeBulk() },
      }, h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '批量删除会话',
        style: { ...cardStyle, width: 'min(560px, 100%)', display: 'flex', flexDirection: 'column', maxHeight: 'min(680px, 100%)' },
        onMouseDown: (event) => { event.stopPropagation() },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
        h('div', { style: titleStyle }, '批量删除会话'),
        h('button', {
          type: 'button',
          style: { ...buttonStyle({ primary: false }), padding: '4px 10px', fontSize: '12px' },
          disabled: current.loading || shown.length === 0,
          onClick: toggleAll,
        }, allSelected ? '取消全选' : `全选${current.ungroupedOnly ? '（未分组）' : ''}`),
      ),
      h('div', { style: { ...bodyStyle, marginTop: '6px' } },
        '勾选后从磁盘彻底删除，无法恢复。运行中的会话会被跳过。',
      ),
      h('label', {
        style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', ...bodyStyle, cursor: 'pointer' },
      },
      h('input', {
        type: 'checkbox',
        checked: current.ungroupedOnly,
        'aria-label': '只看未分组会话',
        onChange: () => { setUngroupedOnly(!current.ungroupedOnly) },
        style: { cursor: 'pointer', margin: 0 },
      }),
      h('span', null, `只看未分组会话（${ungroupedCount} 个）`),
      ),
      current.note === null ? null : h('div', { style: { ...bodyStyle, marginTop: '6px', color: 'var(--dsw-alias-label-primary)' } }, current.note),
      current.error === null ? null : h('div', {
        style: { ...warnStyle, whiteSpace: 'pre-wrap', fontFamily: 'inherit' },
        role: 'alert',
      }, current.error),
      h('div', {
        style: {
          marginTop: '10px',
          overflowY: 'auto',
          border: '1px solid var(--dsw-alias-border-l4)',
          borderRadius: '10px',
          padding: '4px',
          minHeight: '80px',
        },
      },
      current.loading
        ? h('div', { style: { ...bodyStyle, margin: '12px' } }, '读取会话列表…')
        : shown.length === 0
          ? h('div', { style: { ...bodyStyle, margin: '12px' } }, current.ungroupedOnly ? '没有未分组的会话。' : '没有可删除的会话。')
          : shown.map(session => h('label', {
            key: session.id,
            style: { ...rowStyle, background: current.selected.has(session.id) ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent' },
          },
          h('input', {
            type: 'checkbox',
            checked: current.selected.has(session.id),
            onChange: () => { toggleOne(session.id) },
            style: { marginTop: '2px', cursor: 'pointer' },
          }),
          h('span', { style: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 } },
            h('span', { style: { wordBreak: 'break-all' } }, rowLabel(session)),
            h('span', { style: metaStyle },
              [
                session.workspace === null ? '未分组' : session.workspace,
                session.live ? '内存中' : null,
                session.cwd === null ? null : session.cwd,
              ].filter(Boolean).join(' · '),
            ),
          ))),
      ),
      h('div', { style: { marginTop: '10px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', ...bodyStyle } },
        '最后确认：输入',
        h('code', { style: { fontFamily: 'inherit', color: 'var(--dsw-alias-label-primary)' } }, CONFIRM_WORD),
        '后按钮才会可用',
        h('input', {
          type: 'text',
          value: current.confirmText,
          placeholder: CONFIRM_WORD,
          'aria-label': '删除确认词',
          autoComplete: 'off',
          disabled: current.working,
          autoFocus: true,
          onChange: (event) => { patchBulk({ confirmText: event.target.value, nudge: false }) },
          style: {
            flex: '0 0 90px',
            padding: '4px 8px',
            borderRadius: '8px',
            border: `1px solid ${current.nudge ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-border-l4)'}`,
            outline: current.nudge ? '1px solid var(--dsw-alias-state-error-primary)' : 'none',
            background: 'transparent',
            color: 'inherit',
            fontFamily: 'inherit',
            fontSize: '13px',
          },
        }),
        current.nudge
          ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' }, role: 'alert' }, `先输入「${CONFIRM_WORD}」，再点删除。`)
          : null,
      ),
      h('div', { style: footerStyle },
        h('button', {
          type: 'button',
          style: buttonStyle({ primary: false }),
          disabled: current.working,
          onClick: closeBulk,
        }, '取消'),
        h('button', {
          type: 'button',
          style: { ...buttonStyle({ primary: true }), opacity: armed && !current.working ? 1 : 0.55 },
          'aria-disabled': current.working || selectedCount === 0 || !armed ? 'true' : 'false',
          disabled: current.working || selectedCount === 0,
          onClick: () => {
            if (!armed) {
              // A dead button is the worst UX; explain the gate instead of ignoring the click.
              patchBulk({ nudge: true })
              globalThis.document?.querySelector?.('[aria-label="删除确认词"]')?.focus?.()
              return
            }
            void confirmBulk()
          },
        }, current.working ? '删除中…' : `彻底删除${selectedCount > 0 ? `（${selectedCount}）` : ''}`),
      )))
    }

    // -------------------------------------------------- sidebar toolbar hook

    /**
     * Mount a trash button into the sidebar's workspace section header, right
     * after the "工作区" label (the slot API has no hook there, so this edits the
     * header that carries `data-sidebar-workspace-header`). Re-mounts if React
     * replaces the header's children.
     */
    function mountToolbarButton() {
      const document = globalThis.document
      if (!document) return
      const header = document.querySelector('[data-sidebar-workspace-header]')
      if (!header) return
      if (header.querySelector(`[${TOOLBAR_ATTR}]`) !== null) return
      const label = header.firstElementChild
      const reference = header.querySelector('button')
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute(TOOLBAR_ATTR, '')
      button.title = '批量删除会话…'
      button.setAttribute('aria-label', '批量删除会话')
      if (reference !== null) button.className = reference.className
      report('toolbar.mount')
      button.style.cssText = [
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'flex:0 0 auto',
        'width:22px',
        'height:22px',
        'padding:0',
        'margin:0 2px',
        'border:none',
        'border-radius:6px',
        'background:transparent',
        'color:inherit',
        'cursor:pointer',
        'opacity:0.75',
      ].join(';')
      button.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M3 4h10M6.5 4V3.1a.6.6 0 0 1 .6-.6h1.8a.6.6 0 0 1 .6.6V4M5 4l.55 8.3a.9.9 0 0 0 .9.84h3.1a.9.9 0 0 0 .9-.84L11 4" '
        + 'stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      button.addEventListener('mouseenter', () => {
        button.style.background = 'var(--dsw-alias-interactive-bg-hover)'
        button.style.opacity = '1'
      })
      button.addEventListener('mouseleave', () => {
        button.style.background = 'transparent'
        button.style.opacity = '0.75'
      })
      button.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        report('toolbar.click')
        try {
          // Prefer the bridge: a stale module instance's interval may own this
          // element, and its closure would patch a store nobody renders.
          const bridge = globalThis.__dshSessionPurgeOpenBulk
          if (typeof bridge === 'function') bridge()
          else void openBulk()
        } catch (error) {
          report('toolbar.click.throw', error instanceof Error ? error.message : String(error))
        }
      })
      if (label === null) header.appendChild(button)
      else header.insertBefore(button, label.nextSibling)
    }

    // ---------------------------------------------------------------- apply

    return {
      inject: ['slots'],
      apply(ctx) {
        report('apply.start')
        // The toolbar button lives in DOM we do not own; if React ever keeps an
        // element across a module reload, its old closure would target a dead
        // store. The bridge always points at the newest instance's dialog.
        globalThis.__dshSessionPurgeOpenBulk = () => { void openBulk() }
        globalThis.addEventListener?.('error', (event) => {
          report('window.error', String(event?.message ?? event))
        })
        globalThis.addEventListener?.('unhandledrejection', (event) => {
          report('window.rejection', String(event?.reason?.message ?? event?.reason))
        })
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'session-purge',
          order: 550,
        }, PurgeMenuItem))
        ctx.slots.inject('shell.overlay', () => {
          // One inject call for both dialogs: a second inject into the same slot
          // is asking for a registration collision, and several DSH builds keep
          // only the newest declaration per slot.
          const disposers = [
            ctx.slots.register({ name: 'shell.overlay', id: 'session-purge.confirm', order: 80 }, PurgeDialog),
            ctx.slots.register({ name: 'shell.overlay', id: 'session-purge.bulk', order: 81 }, BulkDialog),
          ]
          report('overlay.registered')
          return () => {
            for (const dispose of disposers) if (typeof dispose === 'function') dispose()
          }
        })

        /** Keep the toolbar button mounted across React re-renders. */
        const keepToolbarButton = () => {
          mountToolbarButton()
        }
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => {
            keepToolbarButton()
            const timer = globalThis.setInterval(keepToolbarButton, 700)
            return () => { globalThis.clearInterval(timer) }
          })
        } else {
          keepToolbarButton()
          globalThis.setInterval(keepToolbarButton, 700)
        }
        report('apply.done')
      },
    }
  },
})
