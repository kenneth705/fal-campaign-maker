import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReferenceEntityType } from '@shared/domain/entities'
import type { MentionDocument } from '@shared/domain/mention-document'
import { registerPendingEdit, trackOrphanCommit } from '@renderer/lib/pendingEdits'

// Prompt editor over MentionDocument (spec §5.1): mentions are atomic,
// non-editable chips; typing "@" opens entity/view completion. The document is
// the source of truth — the DOM is re-rendered only when an external value
// arrives, so the caret survives local edits.
//
// The DOM holding uncommitted text is an authoritative copy of the prompt that
// nothing else can see, so commit must be UNCONDITIONAL: on blur, on unmount,
// and on demand via the pending-edit registry, which is what generate awaits.
// Anything that can skip a commit ships the previous prompt to fal.

export interface MentionOption {
  entityType: ReferenceEntityType
  entityId: string
  entityName: string
  viewId?: string
  viewLabel?: string
}

/**
 * What a host reports back from `onCommit`.
 *
 * `false` means "this write did NOT persist" — anything else (including
 * `undefined`, for a host with nothing to write) counts as persisted. The
 * distinction has to be EXPLICIT because the production stores never reject:
 * `storyboardStore.command` and `projectStore.execute` both catch the IPC error,
 * park it in their `error` state and resolve — so awaiting `onCommit` says
 * nothing at all about whether the row was written.
 */
export type MentionCommitResult = void | boolean

interface MentionEditorProps {
  value: MentionDocument
  /**
   * May return a promise; commits are awaited so a flush means "persisted".
   *
   * Return `false` when the write failed: the editor then keeps the edit
   * pending, so a later blur/flush retries it and the external value cannot
   * re-render the user's text away. Hosts whose store swallows errors must
   * translate that into `false` (see ClipEditorPanel / LayerPanel).
   */
  onCommit: (doc: MentionDocument) => MentionCommitResult | Promise<MentionCommitResult>
  options: MentionOption[]
  placeholder?: string
  ariaLabel: string
  minRows?: number
  /** Cap growth at this many rows; the editor scrolls internally beyond it. */
  maxRows?: number
  /** Reported back by flushPendingEdits so callers can verify the write landed. */
  ownerId?: string
  /**
   * Commit this many ms after typing stops, in addition to blur. Opt-in: where
   * commits go through useProjectStore.execute this would mint an undo entry
   * per typing burst, so only editors writing draft rows or local state set it.
   */
  autoCommitMs?: number
}

/**
 * The `@query` immediately before the caret, or null.
 *
 * Multi-word by design: entity and clip names contain spaces ("Destiny Pawm"),
 * and a word-only pattern closes the menu at the first space — making those
 * names untypeable past their first word. Bounded so a paragraph of prose after
 * a stray "@" is not treated as a query.
 */
export function mentionQueryIn(textBeforeCaret: string): { start: number; query: string } | null {
  const match = /(?:^|\s)@([\w-]*(?:[ ][\w-]+){0,3})$/.exec(textBeforeCaret)
  if (!match) return null
  const query = match[1]!
  if (query.length > 40) return null
  return { start: textBeforeCaret.length - query.length - 1, query }
}

function chipLabel(opt: MentionOption): string {
  return opt.viewLabel ? `@${opt.entityName}/${opt.viewLabel}` : `@${opt.entityName}`
}

function serialize(root: HTMLElement): MentionDocument {
  const nodes: MentionDocument['nodes'] = []
  const pushText = (text: string) => {
    const last = nodes.at(-1)
    if (last && last.type === 'text') last.text += text
    else nodes.push({ type: 'text', text })
  }
  const walk = (el: Node) => {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        pushText(child.textContent ?? '')
      } else if (child instanceof HTMLElement && child.dataset['mention']) {
        nodes.push({
          type: 'mention',
          entityType: child.dataset['entityType'] as ReferenceEntityType,
          entityId: child.dataset['entityId'] as string,
          ...(child.dataset['viewId'] ? { viewId: child.dataset['viewId'] } : {})
        })
      } else if (child.nodeName === 'BR') {
        pushText('\n')
      } else if (child instanceof HTMLElement) {
        if (nodes.length > 0) pushText('\n') // block boundary (div wrapping)
        walk(child)
      }
    }
  }
  walk(root)
  return { version: 1, nodes }
}

function renderDom(root: HTMLElement, doc: MentionDocument, labelFor: (id: string, viewId?: string) => string) {
  root.textContent = ''
  for (const node of doc.nodes) {
    if (node.type === 'text') {
      root.appendChild(document.createTextNode(node.text))
    } else {
      const chip = document.createElement('span')
      chip.contentEditable = 'false'
      chip.dataset['mention'] = '1'
      chip.dataset['entityType'] = node.entityType
      chip.dataset['entityId'] = node.entityId
      if (node.viewId) chip.dataset['viewId'] = node.viewId
      chip.className =
        'mx-0.5 inline-block rounded bg-accent/25 px-1 py-px text-accent-foreground text-[0.92em] text-purple-200'
      chip.textContent = labelFor(node.entityId, node.viewId)
      root.appendChild(chip)
    }
  }
}

export function MentionEditor({
  value,
  onCommit,
  options,
  placeholder,
  ariaLabel,
  minRows = 3,
  maxRows,
  ownerId,
  autoCommitMs
}: MentionEditorProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const lastExternal = useRef<string>('')
  /** Last serialization seen while typing — survives the DOM being detached. */
  const pendingRef = useRef<MentionDocument | null>(null)
  /** Commits run one at a time, re-reading content at run time (see commit). */
  const chainRef = useRef<Promise<boolean>>(Promise.resolve(false))
  const autoCommitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [menu, setMenu] = useState<{ query: string; index: number } | null>(null)
  const menuRef = useRef(menu)
  menuRef.current = menu

  const labelFor = useCallback(
    (entityId: string, viewId?: string) => {
      const opt =
        options.find((o) => o.entityId === entityId && (o.viewId ?? undefined) === viewId) ??
        options.find((o) => o.entityId === entityId && !o.viewId)
      return opt ? chipLabel({ ...opt, ...(viewId ? {} : { viewId: undefined, viewLabel: undefined }) }) : '@missing'
    },
    [options]
  )

  // Re-render DOM when an external value differs from our serialization, or
  // when options arrive after chips were rendered without labels (async entity
  // load) — but never while the user is typing in the editor.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const incoming = JSON.stringify(value)
    const editing = document.activeElement === root
    const staleChips = !editing && root.querySelector('[data-mention]')?.textContent === '@missing'
    if ((incoming !== lastExternal.current && incoming !== JSON.stringify(serialize(root))) || staleChips) {
      renderDom(root, value, labelFor)
      // The DOM no longer holds what pendingRef remembers, so an unmount commit
      // reading it would resurrect text this value just replaced.
      pendingRef.current = null
    }
    lastExternal.current = incoming
  }, [value, labelFor])

  /**
   * Persist the current content. Resolves true if it wrote.
   *
   * Serialized through a promise chain that re-reads the content at RUN time,
   * not enqueue time: a flush queued behind an in-flight commit therefore picks
   * up the newest text, and a redundant flush is a no-op. Reads `pendingRef`
   * when the DOM is already gone, so an unmounting editor still owes — and
   * pays — its last edit.
   *
   * The optimistic bookkeeping is ROLLED BACK when the host reports failure. It
   * used to be one-way, which made a failed write permanent in two ways: the
   * idempotence guard below saw the unchanged DOM as already-committed so
   * nothing ever retried, and the external-value effect saw (value = old,
   * lastExternal = new, DOM = new) as "an external value arrived" and replaced
   * the user's text with the last-saved one on the next parent render — which
   * hosts trigger constantly, since they rebuild `options` every render.
   */
  const commit = useCallback((): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      const root = rootRef.current
      const doc = root ? serialize(root) : pendingRef.current
      if (!doc) return false
      const serialized = JSON.stringify(doc)
      if (serialized === lastExternal.current) return false
      // Optimistic: a second flush must not re-send the same document, and the
      // store's echo of this value must not read as "external" and re-render the
      // DOM out from under the caret.
      const previousExternal = lastExternal.current
      lastExternal.current = serialized
      pendingRef.current = null
      const persisted = (await onCommit(doc)) !== false
      if (!persisted) {
        // Undo the optimism, but never step on newer state: an external value
        // that arrived while this was in flight owns `lastExternal`, and text
        // typed since then owns `pendingRef`.
        if (lastExternal.current === serialized) lastExternal.current = previousExternal
        if (pendingRef.current === null) pendingRef.current = doc
        return false
      }
      return true
    }
    chainRef.current = chainRef.current.then(run, run)
    return chainRef.current
  }, [onCommit])

  useEffect(() => registerPendingEdit(() => commit(), ownerId), [commit, ownerId])

  // An edit in flight when the component goes away still has to land: the panel
  // is keyed on clip id, so switching clips unmounts mid-edit, and a generate
  // click racing that switch must await the write rather than read stale state.
  useEffect(
    () => () => {
      if (autoCommitTimer.current) clearTimeout(autoCommitTimer.current)
      trackOrphanCommit(commit(), ownerId)
    },
    // Deliberately mount-only: re-running this on every `commit` identity change
    // would fire a commit on each keystroke-driven re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )

  const currentMentionQuery = (): { node: Text; start: number; query: string } | null => {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null
    const node = sel.anchorNode
    if (!node || node.nodeType !== Node.TEXT_NODE) return null
    if (!rootRef.current?.contains(node)) return null
    const text = (node.textContent ?? '').slice(0, sel.anchorOffset)
    const found = mentionQueryIn(text)
    if (!found) return null
    return { node: node as Text, start: found.start, query: found.query }
  }

  const filtered = menu
    ? options.filter((o) =>
        `${o.entityName} ${o.viewLabel ?? ''}`.toLowerCase().includes(menu.query.toLowerCase())
      )
    : []

  const insertMention = (opt: MentionOption) => {
    const ctx = currentMentionQuery()
    const root = rootRef.current
    if (!root) return
    if (ctx) {
      const { node, start } = ctx
      const after = node.splitText(start)
      after.textContent = (after.textContent ?? '').slice(1 + (menuRef.current?.query.length ?? 0))
      const chip = document.createElement('span')
      chip.contentEditable = 'false'
      chip.dataset['mention'] = '1'
      chip.dataset['entityType'] = opt.entityType
      chip.dataset['entityId'] = opt.entityId
      if (opt.viewId) chip.dataset['viewId'] = opt.viewId
      chip.className =
        'mx-0.5 inline-block rounded bg-accent/25 px-1 py-px text-[0.92em] text-purple-200'
      chip.textContent = chipLabel(opt)
      const space = document.createTextNode(' ')
      node.parentNode?.insertBefore(chip, after)
      node.parentNode?.insertBefore(space, after)
      const sel = window.getSelection()
      const range = document.createRange()
      range.setStartAfter(space)
      range.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
    setMenu(null)
    if (rootRef.current) pendingRef.current = serialize(rootRef.current)
    void commit()
  }

  return (
    <div className="relative">
      <div
        ref={rootRef}
        contentEditable
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel}
        data-placeholder={placeholder}
        suppressContentEditableWarning
        onInput={() => {
          const root = rootRef.current
          if (root) pendingRef.current = serialize(root)
          const ctx = currentMentionQuery()
          setMenu(ctx ? { query: ctx.query, index: 0 } : null)
          if (autoCommitMs !== undefined) {
            if (autoCommitTimer.current) clearTimeout(autoCommitTimer.current)
            autoCommitTimer.current = setTimeout(() => {
              autoCommitTimer.current = null
              void commit()
            }, autoCommitMs)
          }
        }}
        onBlur={() => {
          // Unconditional and synchronous. The old version deferred 150ms and
          // skipped entirely while the mention menu was open — so a generate
          // click submitted the previous prompt, and an edit ending in a
          // hand-typed "@Name" was never persisted at all. The delay was also
          // moot: the menu options use onMouseDown + preventDefault, so
          // clicking one never blurs the field in the first place.
          setMenu(null)
          void commit()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            // Innermost layer first, like the panel's own Escape ladder: clear
            // the menu, else commit and leave the field. Stop propagation either
            // way so the window-level panel-close handler cannot discard an edit.
            e.stopPropagation()
            if (menu) {
              e.preventDefault()
              setMenu(null)
            } else {
              void commit()
              rootRef.current?.blur()
            }
            return
          }
          if (!menu || filtered.length === 0) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setMenu({ ...menu, index: (menu.index + 1) % filtered.length })
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setMenu({ ...menu, index: (menu.index - 1 + filtered.length) % filtered.length })
          } else if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault()
            const opt = filtered[menu.index]
            if (opt) insertMention(opt)
          } else if (e.key === 'Escape') {
            setMenu(null)
          }
        }}
        className="w-full whitespace-pre-wrap rounded-md border border-white/[0.06] bg-black/30 px-3 py-2 text-sm leading-relaxed outline-none empty:before:text-neutral-600 empty:before:content-[attr(data-placeholder)] focus:border-accent/40"
        style={{
          minHeight: `${minRows * 1.5}rem`,
          ...(maxRows !== undefined
            ? { maxHeight: `${maxRows * 1.5}rem`, overflowY: 'auto' as const }
            : {})
        }}
      />
      {menu && filtered.length > 0 && (
        <ul
          role="listbox"
          className="glass-panel-raised absolute left-2 top-full z-20 mt-1 max-h-56 w-72 overflow-auto py-1 text-sm"
        >
          {filtered.slice(0, 12).map((opt, i) => (
            <li key={`${opt.entityId}-${opt.viewId ?? 'default'}`} role="option" aria-selected={i === menu.index}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault()
                  insertMention(opt)
                }}
                className={`flex w-full items-center gap-2 px-3 py-1.5 text-left ${
                  i === menu.index ? 'bg-white/[0.08] text-white' : 'text-neutral-300'
                }`}
              >
                <span className="text-purple-300">{chipLabel(opt)}</span>
                <span className="ml-auto text-[11px] uppercase text-neutral-500">
                  {opt.viewLabel ? 'view' : opt.entityType}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
