window.__ModuleLoader__.load({
	id: "tim-input-history",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		/**
		 * tim-input-history — browser half.
		 *
		 * Mounts one additive `conversation.composer.dock` entry that renders
		 * nothing but installs a capture-phase `keydown` listener giving the
		 * composer terminal-style input history: ArrowUp recalls the previously
		 * sent prompt (older ones on repeat presses), ArrowDown walks back
		 * toward the newest and restores the draft that was in the box when the
		 * recall started. Any other key ends the recall so normal editing
		 * resumes, exactly like a shell.
		 *
		 * History source is the live session snapshot's finalized user messages
		 * (their joined text blocks); the draft is written through the public
		 * `inputActions.setDraft` path so the input machine stays the single
		 * writer. Guards: only the composer textarea (inside
		 * `[data-composer-card]`), never while a popup menu (`role="listbox"`)
		 * owns ArrowUp/Down, never during IME composition, and ArrowUp only
		 * steals the key when the caret is on the draft's first line (or a
		 * recall is already active) so caret navigation in multi-line drafts
		 * keeps working.
		 *
		 * Only `react` is required from the loader module table; every other
		 * seam arrives through the framework session kit (useSession,
		 * inputActions) and the dock slot's owner share (input).
		 */
		const React = require('react')
		const { useEffect, useRef } = React

		/** Joined user-visible text of one snapshot node list, oldest first. */
		function historyOf(nodes) {
			const out = []
			if (!Array.isArray(nodes)) return out
			for (const node of nodes) {
				if (node === null || typeof node !== 'object' || node.kind !== 'user') continue
				const content = Array.isArray(node.content) ? node.content : []
				const text = content
					.filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
					.map(block => block.text)
					.join('\n')
					.trim()
				if (text.length > 0) out.push(text)
			}
			return out
		}

		/** Move the caret to the end of the textarea once React re-renders it. */
		function caretToEnd(textarea) {
			setTimeout(() => {
				const at = textarea.value.length
				textarea.selectionStart = at
				textarea.selectionEnd = at
			}, 0)
		}

		function InputHistory(props) {
			const nodes = props.useSession(snapshot => snapshot.nodes)
			const latest = useRef({ nodes, inputActions: props.inputActions, draft: props.input?.draft })
			latest.current = { nodes, inputActions: props.inputActions, draft: props.input?.draft }
			// Recall cursor: inactive until the first ArrowUp; index points into
			// the history array; saved holds the pre-recall draft.
			const browse = useRef({ active: false, index: -1, saved: '' })

			// A different session means a different history: drop the cursor.
			useEffect(() => {
				browse.current = { active: false, index: -1, saved: '' }
			}, [props.sessionId])

			useEffect(() => {
				const onKey = (event) => {
					const up = event.key === 'ArrowUp'
					const down = event.key === 'ArrowDown'
					if (!up && !down) {
						// Any other interaction with the box ends the recall, so
						// editing a recalled line behaves like editing fresh text.
						if (browse.current.active && (event.key.length === 1 || event.key === 'Enter'
							|| event.key === 'Backspace' || event.key === 'Delete' || event.key === 'Escape')) {
							browse.current.active = false
							browse.current.index = -1
						}
						return
					}
					if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
					const target = event.target
					if (!(target instanceof HTMLTextAreaElement)) return
					if (target.closest('[data-composer-card]') === null) return
					if (target.readOnly || target.disabled) return
					// A slash/@ menu owns the arrow keys while it is open.
					if (document.querySelector('[role="listbox"]') !== null) return

					const { nodes: currentNodes, inputActions, draft } = latest.current
					if (inputActions === undefined) return
					const history = historyOf(currentNodes)
					if (history.length === 0) return
					const b = browse.current

					if (up) {
						// Caret on the first line (or an empty box): recall. A
						// caret deeper in a multi-line draft keeps its normal
						// upward navigation unless a recall is already active.
						const onFirstLine = target.value.slice(0, target.selectionStart).indexOf('\n') === -1
						if (!b.active && !onFirstLine) return
						event.preventDefault()
						event.stopPropagation()
						if (!b.active) {
							b.active = true
							b.saved = draft ?? target.value
							b.index = history.length - 1
						} else if (b.index > 0) {
							b.index -= 1
						}
						inputActions.setDraft(history[b.index])
						caretToEnd(target)
						return
					}

					if (!b.active) return
					event.preventDefault()
					event.stopPropagation()
					if (b.index < history.length - 1) {
						b.index += 1
						inputActions.setDraft(history[b.index])
					} else {
						// Past the newest entry: restore what was typed before
						// the recall started and leave recall mode.
						b.active = false
						b.index = -1
						inputActions.setDraft(b.saved)
					}
					caretToEnd(target)
				}
				document.addEventListener('keydown', onKey, true)
				return () => document.removeEventListener('keydown', onKey, true)
			}, [])

			return null
		}

		function apply(ctx) {
			ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
				{ name: 'conversation.composer.dock', id: 'tim-input-history', order: 10 },
				InputHistory,
			))
		}

		exports.name = 'tim-input-history';
		exports.inject = ['slots'];
		exports.apply = apply;
		return module.exports;
	}
});
