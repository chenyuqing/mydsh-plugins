window.__ModuleLoader__.load({
	id: "tim-session-delete",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		/**
		 * tim-session-delete — browser half.
		 *
		 * Mounts one additive `shell.overlay` entry that installs a
		 * capture-phase `contextmenu` listener. Right-clicking a sidebar
		 * session row (`[role="treeitem"][aria-selected]`) resolves the row's
		 * session by matching its title text against the `useSessions` list
		 * snapshot (rows carry no data-session-id attribute), then offers a
		 * small "Delete session" menu. Confirming POSTs the host half's route
		 * `/plugins/tim-session-delete/delete`; success clears the selection when
		 * the deleted session was current and refreshes the session list.
		 *
		 * Only `react` is required from the loader module table (platform
		 * baseline); every other seam arrives through ctx services and the
		 * framework-supplied slot props.
		 */
		const React = require('react')
		const e = React.createElement

		/** Locale namespace owned by this plugin. */
		const NS = 'tim-session-delete'
		/** Host route served by this package's index.js. */
		const ROUTE = '/plugins/tim-session-delete/delete'
		/** Slot entry id inside shell.overlay. */
		const ENTRY_ID = 'tim-session-delete'

		const zh = {
			'menu.delete': '删除会话',
			'dialog.title': '删除会话',
			'dialog.body': '将永久删除会话「{title}」的全部本地记录，此操作不可撤销。',
			'dialog.confirm': '删除',
			'dialog.cancel': '取消',
			'dialog.deleting': '删除中…',
			'error.active': '会话已删除，但未能完全退出内存，建议重启 DSH 完成清理。',
			'error.busy': '会话正在生成回复，删除失败，请稍后重试。',
			'error.subagent': '子代理会话不支持单独删除。',
			'error.notfound': '会话不存在，可能已被删除。',
			'error.noartifact': '该会话没有可删除的本地记录文件。',
			'error.failed': '删除失败：{message}',
		}
		const en = {
			'menu.delete': 'Delete session',
			'dialog.title': 'Delete session',
			'dialog.body': 'Permanently delete all local records of "{title}"? This cannot be undone.',
			'dialog.confirm': 'Delete',
			'dialog.cancel': 'Cancel',
			'dialog.deleting': 'Deleting…',
			'error.active': 'Session deleted, but it did not fully leave host memory; restarting DSH finishes the cleanup.',
			'error.busy': 'The session was generating a reply; deletion failed, please retry shortly.',
			'error.subagent': 'Subagent sessions cannot be deleted individually.',
			'error.notfound': 'Session not found; it may already have been deleted.',
			'error.noartifact': 'This session has no local record file to delete.',
			'error.failed': 'Delete failed: {message}',
		}

		/** Theme-variable stylesheet injected once per page (plugin-css tag convention). */
		const CSS_TEXT = [
			'.tsd-menu{position:fixed;z-index:2147483000;pointer-events:auto;min-width:168px;padding:4px;',
			'background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.12));',
			'border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.16);}',
			'.tsd-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;border:0;border-radius:6px;',
			'background:transparent;cursor:pointer;font:inherit;font-size:13px;text-align:left;',
			'color:#d92d20;}',
			'.tsd-item:hover{background:var(--dsw-alias-fill-secondary,rgba(0,0,0,.06));}',
			'.tsd-backdrop{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.4);',
			'display:flex;align-items:center;justify-content:center;pointer-events:auto;}',
			'.tsd-card{width:min(420px,calc(100vw - 48px));background:var(--dsw-alias-bg-layer-1,#fff);border-radius:12px;',
			'padding:20px;box-shadow:0 16px 48px rgba(0,0,0,.24);color:var(--dsw-alias-label-primary,#1b1b1f);font-size:14px;}',
			'.tsd-title{font-size:16px;font-weight:600;margin:0 0 12px;}',
			'.tsd-body{margin:0 0 8px;line-height:1.6;overflow-wrap:anywhere;}',
			'.tsd-error{margin:0;color:#d92d20;line-height:1.5;overflow-wrap:anywhere;}',
			'.tsd-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px;}',
			'.tsd-btn{padding:6px 16px;border-radius:8px;border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.12));',
			'background:transparent;color:inherit;font:inherit;font-size:13px;cursor:pointer;}',
			'.tsd-btnDanger{background:#d92d20;border-color:#d92d20;color:#fff;}',
			'.tsd-btnDanger:disabled{opacity:.6;cursor:default;}',
			'.tsd-btn:focus-visible,.tsd-item:focus-visible{outline:2px solid var(--dsw-alias-border-focus,#7aa2ff);outline-offset:1px;}',
		].join('')

		/** Static 16px trash glyph (stroke follows currentColor). */
		const TRASH_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
			+ 'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
			+ '<path d="M2.5 4h11"/><path d="M6.5 4V2.9c0-.5.4-.9.9-.9h1.2c.5 0 .9.4.9.9V4"/>'
			+ '<path d="M4.2 4l.55 8.9c.04.6.53 1.1 1.14 1.1h4.22c.61 0 1.1-.5 1.14-1.1L11.8 4"/>'
			+ '<path d="M6.7 7v4.2M9.3 7v4.2"/></svg>'

		/** Inject the stylesheet once (same tag discipline as the build preset's CSS plugin). */
		function injectStyles() {
			if (typeof document === 'undefined') return
			const tagId = 'tim-session-delete/client.css'
			if (document.querySelector('style[data-plugin-css="' + tagId + '"]') !== null) return
			const tag = document.createElement('style')
			tag.dataset.plugin = 'tim-session-delete'
			tag.dataset.pluginCss = tagId
			tag.textContent = CSS_TEXT
			document.head.appendChild(tag)
		}

		/** Row title text: the hashed class of the title span always contains "title". */
		function rowTitleText(row) {
			const el = row.querySelector('[class*="title"]')
			return el !== null ? (el.textContent ?? '').trim() : ''
		}

		/**
		 * Resolve a session row to its list summary by display-title match.
		 * Blank rows never match (nothing durable to delete). Duplicate titles
		 * resolve to the most recently updated candidate — rows render
		 * newest-first, so this is the best available guess; the host still
		 * validates liveness and existence before deleting.
		 */
		function resolveSession(row, list) {
			const text = rowTitleText(row)
			if (text === '' || list === undefined || list.byId === undefined) return null
			let best = null
			for (const id of Object.keys(list.byId)) {
				const summary = list.byId[id]
				if (summary === undefined || summary.blank === true) continue
				const label = summary.displayTitle ?? summary.title ?? ''
				if (label !== text) continue
				if (best === null || (summary.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = summary
			}
			return best
		}

		/** Map a failed route response to localized dialog copy. */
		function describeFailure(status, payload, t) {
			const code = payload !== null && typeof payload === 'object' ? payload.code : undefined
			if (code === 'evict-failed') return t('error.active')
			if (status === 409 && code === 'session-active') return t('error.active')
			if (code === 'session-busy') return t('error.busy')
			if (code === 'subagent-session') return t('error.subagent')
			if (status === 404 || code === 'session-not-found') return t('error.notfound')
			if (code === 'no-artifact') return t('error.noartifact')
			const message = payload !== null && typeof payload === 'object' && typeof payload.message === 'string'
				? payload.message
				: 'HTTP ' + String(status)
			return t('error.failed', { message })
		}

		/**
		 * Plugin entry. The overlay component closes over the sessions service;
		 * registrations ride the standard effect/slot-inject lifetimes.
		 */
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'tim-session-delete: dictionaries')
			ctx.effect(() => injectStyles(), 'tim-session-delete: styles')

			function SessionDeleteOverlay(props) {
				const t = props.t
				const useSessions = props.useSessions
				const sessionsService = ctx.sessions
				const list = useSessions((state) => state)
				const listRef = React.useRef(list)
				listRef.current = list

				// menu: {x, y, sessionId, title}; dialog: {sessionId, title}
				const [menu, setMenu] = React.useState(null)
				const [dialog, setDialog] = React.useState(null)
				const [busy, setBusy] = React.useState(false)
				const [error, setError] = React.useState(null)
				const menuOpen = menu !== null
				const menuRef = React.useRef(null)

				// One capture-phase listener for the whole app lifetime; the
				// latest list snapshot rides a ref so re-registration is not needed.
				React.useEffect(() => {
					const onContextMenu = (event) => {
						if (event.defaultPrevented) return
						const target = event.target
						if (!(target instanceof Element)) return
						const row = target.closest('[role="treeitem"][aria-selected]')
						if (row === null) return
						const summary = resolveSession(row, listRef.current)
						if (summary === null) return // not a recognizable session row: native menu proceeds
						event.preventDefault()
						setDialog(null)
						setError(null)
						// Keyboard-invoked context menus (Menu key) report (0,0):
						// anchor to the row's top-left inset instead.
						let x = event.clientX
						let y = event.clientY
						if (x === 0 && y === 0) {
							const rect = row.getBoundingClientRect()
							x = Math.round(rect.left + 8)
							y = Math.round(rect.top + 8)
						}
						setMenu({
							x,
							y,
							sessionId: String(summary.id),
							title: rowTitleText(row),
						})
					}
					document.addEventListener('contextmenu', onContextMenu, true)
					return () => { document.removeEventListener('contextmenu', onContextMenu, true) }
				}, [])

				// Dismiss the menu on outside press, Escape, scroll, resize, or blur.
				React.useEffect(() => {
					if (!menuOpen) return
					const onPointerDown = (event) => {
						if (menuRef.current !== null && event.target instanceof Node && menuRef.current.contains(event.target)) return
						setMenu(null)
					}
					const onKeyDown = (event) => { if (event.key === 'Escape') setMenu(null) }
					const close = () => { setMenu(null) }
					document.addEventListener('pointerdown', onPointerDown, true)
					document.addEventListener('keydown', onKeyDown, true)
					window.addEventListener('scroll', close, true)
					window.addEventListener('resize', close)
					window.addEventListener('blur', close)
					return () => {
						document.removeEventListener('pointerdown', onPointerDown, true)
						document.removeEventListener('keydown', onKeyDown, true)
						window.removeEventListener('scroll', close, true)
						window.removeEventListener('resize', close)
						window.removeEventListener('blur', close)
					}
				}, [menuOpen])

				const openDialog = () => {
					const current = menu
					setMenu(null)
					if (current === null) return
					setError(null)
					setDialog({ sessionId: current.sessionId, title: current.title })
				}

				const performDelete = async () => {
					const target = dialog
					if (target === null || busy) return
					setBusy(true)
					setError(null)
					try {
						const response = await fetch(ROUTE, {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({ sessionId: target.sessionId }),
						})
						let payload = null
						try { payload = await response.json() } catch { payload = null }
						if (response.ok && payload !== null && typeof payload === 'object' && payload.ok === true) {
							setDialog(null)
							try {
								const currentId = listRef.current?.current
								if (currentId !== undefined && String(currentId) === target.sessionId) sessionsService.clear()
							} catch { /* selection already gone */ }
							try {
								// refresh() exists on the concrete service but not the ISessions face.
								if (typeof sessionsService.refresh === 'function') await sessionsService.refresh()
							} catch { /* next poll picks the deletion up */ }
						} else {
							setError(describeFailure(response.status, payload, t))
						}
					} catch (cause) {
						setError(t('error.failed', { message: cause instanceof Error ? cause.message : String(cause) }))
					} finally {
						setBusy(false)
					}
				}

				if (menu === null && dialog === null) return null

				const children = []
				if (menu !== null) {
					// Keep the small panel inside the viewport.
					const left = typeof window === 'undefined' ? menu.x : Math.min(menu.x, window.innerWidth - 184)
					const top = typeof window === 'undefined' ? menu.y : Math.min(menu.y, window.innerHeight - 56)
					children.push(e('div', {
						key: 'menu',
						ref: menuRef,
						className: 'tsd-menu',
						style: { left: left + 'px', top: top + 'px' },
						role: 'menu',
						onContextMenu: (event) => { event.preventDefault(); event.stopPropagation() },
					},
					e('button', {
						type: 'button',
						role: 'menuitem',
						className: 'tsd-item',
						onClick: openDialog,
					},
					e('span', {
						style: { display: 'inline-flex', width: '16px', height: '16px', flex: 'none' },
						dangerouslySetInnerHTML: { __html: TRASH_SVG },
					}),
					t('menu.delete'),
					)))
				}
				if (dialog !== null) {
					children.push(e('div', {
						key: 'dialog',
						className: 'tsd-backdrop',
						onPointerDown: (event) => {
							if (event.target === event.currentTarget && !busy) setDialog(null)
						},
					},
					e('div', {
						className: 'tsd-card',
						role: 'dialog',
						'aria-modal': 'true',
						'aria-label': t('dialog.title'),
					},
					e('h2', { className: 'tsd-title' }, t('dialog.title')),
					e('p', { className: 'tsd-body' }, t('dialog.body', { title: dialog.title })),
					error !== null ? e('p', { className: 'tsd-error' }, error) : null,
					e('div', { className: 'tsd-actions' },
					e('button', {
						type: 'button',
						className: 'tsd-btn',
						onClick: () => { if (!busy) setDialog(null) },
						disabled: busy,
					}, t('dialog.cancel')),
					e('button', {
						type: 'button',
						className: 'tsd-btn tsd-btnDanger',
						onClick: () => { void performDelete() },
						disabled: busy,
					}, busy ? t('dialog.deleting') : t('dialog.confirm')),
					))))
				}
				return e(React.Fragment, null, ...children)
			}

			ctx.slots.inject('shell.overlay', () => ctx.slots.register(
				{ name: 'shell.overlay', id: ENTRY_ID, locale: NS },
				SessionDeleteOverlay,
			))
		}

		exports.name = 'tim-session-delete';
		exports.inject = ['slots', 'sessions', 'locale'];
		exports.apply = apply;
		return module.exports;
	}
});
