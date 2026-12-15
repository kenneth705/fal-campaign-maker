import { clsx } from 'clsx'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'

export interface InlineEditProps {
  value: string
  /** Resolves false when the save failed (the edit is then reverted on screen). */
  onCommit?: (next: string) => Promise<boolean>
  disabled?: boolean
  /** Multi-line: Enter inserts a newline and ⌘/Ctrl+Enter saves. Single-line: Enter saves. */
  multiline?: boolean
  /** Size the editor to its text (for pill-shaped copy such as a CTA). */
  fit?: boolean
  /** Typography shared by the display and the editor, so editing looks like the card. */
  className?: string
  style?: CSSProperties
  as?: 'p' | 'h3' | 'span'
  label: string
  /** Custom display (defaults to the value). */
  children?: ReactNode
}

/** Character offsets of the user's current selection inside `element`, if any. */
function selectionWithin(element: HTMLElement): [number, number] | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return null
  const before = document.createRange()
  before.selectNodeContents(element)
  before.setEnd(range.startContainer, range.startOffset)
  const start = before.toString().length
  return [start, start + range.toString().length]
}

/**
 * Text that becomes an in-place editor on double-click. Shows the saved value
 * optimistically while the save is in flight; Escape cancels, blur saves.
 */
export function InlineEdit({ value, onCommit, disabled, multiline = false, fit = false, className, style, as = 'p', label, children }: InlineEditProps) {
  const [draft, setDraft] = useState<string | null>(null)
  const [optimistic, setOptimistic] = useState<string | null>(null)
  const displayRef = useRef<HTMLElement | null>(null)
  const fieldRef = useRef<HTMLTextAreaElement & HTMLInputElement>(null)
  const initialSelection = useRef<[number, number] | null>(null)
  /** Set once the open editor has saved or cancelled, so a trailing blur is ignored. */
  const closed = useRef(false)
  const editable = Boolean(onCommit) && !disabled
  const editing = draft !== null

  // A fresh value from main supersedes whatever we were showing.
  useEffect(() => setOptimistic(null), [value])
  useEffect(() => {
    if (!editable) setDraft(null)
  }, [editable])

  useLayoutEffect(() => {
    const field = fieldRef.current
    if (!field || !editing) return
    if (!fit) {
      field.style.height = 'auto'
      field.style.height = `${field.scrollHeight}px`
    }
  }, [draft, editing, fit])

  useLayoutEffect(() => {
    const field = fieldRef.current
    if (!field || !editing) return
    field.focus()
    const [start, end] = initialSelection.current ?? [field.value.length, field.value.length]
    field.setSelectionRange(start, end)
    // Runs once per opening only.
  }, [editing])

  const open = () => {
    if (!editable) return
    const shown = optimistic ?? value
    const element = displayRef.current
    initialSelection.current = element && element.textContent === shown ? selectionWithin(element) : null
    closed.current = false
    setDraft(shown)
  }

  const commit = async () => {
    if (draft === null || closed.current) return
    closed.current = true
    const next = multiline ? draft.replace(/\s+$/, '') : draft.replace(/\s*\n\s*/g, ' ').trim()
    setDraft(null)
    const shown = optimistic ?? value
    if (!onCommit || next === shown || (!multiline && next === shown.trim())) return
    setOptimistic(next)
    if (!(await onCommit(next))) setOptimistic(null)
  }

  const cancel = () => {
    closed.current = true
    setDraft(null)
  }

  if (editing) {
    const shared = {
      ref: fieldRef,
      value: draft,
      'aria-label': label,
      onChange: (event: { target: { value: string } }) => setDraft(event.target.value),
      onBlur: () => void commit(),
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          cancel()
        } else if (event.key === 'Enter' && (!multiline || event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          void commit()
        }
      },
      style: { ...style, font: 'inherit', color: 'inherit', letterSpacing: 'inherit' },
      className: clsx(
        className,
        'm-0 rounded-sm border-0 bg-white/[0.06] p-0 outline outline-1 outline-offset-2 outline-accent/70 focus:ring-0'
      )
    }
    return fit
      ? <input {...shared} size={Math.max(draft.length, 4)} className={clsx(shared.className, 'max-w-full text-center')} />
      : <textarea {...shared} rows={1} spellCheck className={clsx(shared.className, 'block w-full resize-none overflow-hidden')} />
  }

  const Tag = as
  return (
    <Tag
      ref={(element: HTMLElement | null) => {
        displayRef.current = element
      }}
      className={clsx(
        className,
        editable && 'cursor-text rounded-sm outline-offset-2 transition-[outline-color] hover:outline hover:outline-1 hover:outline-white/20 focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent/70'
      )}
      style={style}
      title={editable ? 'Double-click to edit' : undefined}
      tabIndex={editable ? 0 : undefined}
      onDoubleClick={open}
      onKeyDown={editable ? (event) => {
        if (event.key === 'Enter' && event.target === event.currentTarget) {
          event.preventDefault()
          open()
        }
      } : undefined}
    >
      {optimistic !== null && children === undefined ? optimistic : children ?? value}
    </Tag>
  )
}
