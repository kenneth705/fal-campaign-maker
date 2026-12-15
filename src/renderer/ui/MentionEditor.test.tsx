import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MentionDocument } from '@shared/domain/mention-document'
import { __resetPendingEdits, flushPendingEdits } from '@renderer/lib/pendingEdits'
import { MentionEditor, mentionQueryIn, type MentionOption } from './MentionEditor'

const EMPTY: MentionDocument = { version: 1, nodes: [] }

const OPTIONS: MentionOption[] = [
  { entityType: 'character', entityId: '11111111-1111-4111-8111-111111111111', entityName: 'Rob' },
  {
    entityType: 'character',
    entityId: '22222222-2222-4222-8222-222222222222',
    entityName: 'Destiny Pawm'
  }
]

function setup(overrides: Partial<Parameters<typeof MentionEditor>[0]> = {}) {
  const onCommit = vi.fn<(doc: MentionDocument) => void | Promise<void>>()
  const view = render(
    <MentionEditor
      value={EMPTY}
      onCommit={onCommit}
      options={OPTIONS}
      ariaLabel="Video prompt"
      {...overrides}
    />
  )
  return { onCommit, view, box: view.getByRole('textbox') }
}

/** Type into the contenteditable the way the component sees it. */
function type(box: HTMLElement, text: string) {
  box.textContent = text
  const node = box.firstChild
  if (node) {
    const range = document.createRange()
    range.setStart(node, text.length)
    range.collapse(true)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  }
  fireEvent.input(box)
}

/**
 * Drain microtasks. Commits are serialized through a promise chain, so they land
 * a microtask after the event — but never behind a TIMER, which is the whole
 * point: the old editor waited 150ms and lost the race with the generate click.
 */
const microtasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const textOf = (doc: MentionDocument) =>
  doc.nodes.map((n) => (n.type === 'text' ? n.text : `@${n.entityId}`)).join('')

describe('mentionQueryIn', () => {
  it('matches a bare @ and a single word', () => {
    expect(mentionQueryIn('a @')).toEqual({ start: 2, query: '' })
    expect(mentionQueryIn('a @Ro')?.query).toBe('Ro')
  })

  it('matches multi-word names, so "Destiny Pawm" is typeable past the space', () => {
    expect(mentionQueryIn('from @Destiny Paw')?.query).toBe('Destiny Paw')
  })

  it('ignores an @ that is not at a word boundary', () => {
    expect(mentionQueryIn('email a@b')).toBeNull()
  })

  it('gives up rather than treating a paragraph as a query', () => {
    expect(mentionQueryIn(`a @${'x'.repeat(60)}`)).toBeNull()
    expect(mentionQueryIn('a @one two three four five')).toBeNull()
  })

  it('reports the start offset of the @ itself', () => {
    const found = mentionQueryIn('he sees @Rob')
    expect(found?.start).toBe(8)
    expect('he sees @Rob'[found!.start]).toBe('@')
  })
})

describe('MentionEditor commit semantics', () => {
  beforeEach(() => {
    __resetPendingEdits()
  })
  afterEach(() => {
    // No global RTL auto-cleanup in this vitest project, so unmount explicitly
    // or the next render finds two textboxes.
    cleanup()
    vi.useRealTimers()
  })

  it('commits on blur without waiting on any timer', async () => {
    // The old editor deferred this 150ms, so a generate click in the same tick
    // read the previous prompt. Fake timers with ZERO advancement is the exact
    // regression check: if a timer creeps back in, this fails.
    vi.useFakeTimers()
    const { onCommit, box } = setup()
    type(box, 'slow push in on the pulse')

    fireEvent.blur(box)
    await microtasks()

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(textOf(onCommit.mock.calls[0]![0])).toBe('slow push in on the pulse')
  })

  it('commits on blur even when the mention menu is open', async () => {
    // The bug that never healed: an edit ending in a hand-typed "@Name" left
    // the menu state set, the commit was skipped and never retried, so the old
    // prompt was sent on every subsequent generate.
    const { onCommit, box } = setup()
    type(box, 'he turns to @Ro')

    fireEvent.blur(box)
    await microtasks()

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(textOf(onCommit.mock.calls[0]![0])).toBe('he turns to @Ro')
  })

  it('commits on blur when the menu is open with zero matches', async () => {
    const { onCommit, box } = setup()
    type(box, 'he turns to @zzz')

    fireEvent.blur(box)
    await microtasks()

    expect(onCommit).toHaveBeenCalledTimes(1)
  })

  it('flushPendingEdits commits without a blur', async () => {
    const { onCommit, box } = setup({ ownerId: 'clip-1' })
    type(box, 'rain gets heavier')

    const { committedOwnerIds } = await flushPendingEdits()

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(textOf(onCommit.mock.calls[0]![0])).toBe('rain gets heavier')
    expect(committedOwnerIds).toEqual(['clip-1'])
  })

  it('flushPendingEdits resolves only after a slow commit has landed', async () => {
    let landed = false
    const onCommit = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10))
      landed = true
    })
    const view = render(
      <MentionEditor value={EMPTY} onCommit={onCommit} options={OPTIONS} ariaLabel="Video prompt" />
    )
    type(view.getByRole('textbox'), 'new prompt')

    await flushPendingEdits()

    expect(landed).toBe(true)
  })

  it('is idempotent: a second flush does not re-send the same document', async () => {
    const { onCommit, box } = setup()
    type(box, 'one commit only')

    await flushPendingEdits()
    await flushPendingEdits()

    expect(onCommit).toHaveBeenCalledTimes(1)
  })

  it('does not commit when nothing was typed', async () => {
    const { onCommit } = setup()

    await flushPendingEdits()

    expect(onCommit).not.toHaveBeenCalled()
  })

  it('commits on unmount, and a flush issued after unmount awaits that write', async () => {
    // Switching clips remounts the panel (keyed on clip id), so an edit in
    // flight has to survive its own component going away.
    const { onCommit, view, box } = setup({ ownerId: 'clip-1' })
    type(box, 'typed then switched away')

    view.unmount()
    const { committedOwnerIds } = await flushPendingEdits()

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(textOf(onCommit.mock.calls[0]![0])).toBe('typed then switched away')
    expect(committedOwnerIds).toEqual(['clip-1'])
  })

  it('Escape with the menu open closes it without reaching a window listener', () => {
    const onWindowEscape = vi.fn()
    window.addEventListener('keydown', onWindowEscape)
    try {
      const { box } = setup()
      type(box, 'he turns to @Ro')

      fireEvent.keyDown(box, { key: 'Escape' })

      expect(onWindowEscape).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', onWindowEscape)
    }
  })

  it('Escape with no menu commits and does not reach a window listener', async () => {
    const onWindowEscape = vi.fn()
    window.addEventListener('keydown', onWindowEscape)
    try {
      const { onCommit, box } = setup()
      type(box, 'finished typing')

      fireEvent.keyDown(box, { key: 'Escape' })
      await microtasks()

      expect(onCommit).toHaveBeenCalledTimes(1)
      expect(onWindowEscape).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', onWindowEscape)
    }
  })

  it('autoCommitMs commits after typing stops, and only once per burst', async () => {
    vi.useFakeTimers()
    const { onCommit, box } = setup({ autoCommitMs: 600 })
    type(box, 'first')
    type(box, 'first second')
    expect(onCommit).not.toHaveBeenCalled()

    vi.advanceTimersByTime(600)
    await microtasks()

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(textOf(onCommit.mock.calls[0]![0])).toBe('first second')
  })

  it('does not treat a failed commit as persisted: the next flush retries it', async () => {
    // The production stores NEVER reject — storyboardStore.command and
    // projectStore.execute both catch the IPC error, park it in their `error`
    // state and resolve — so `false` is the only failure signal there is. The
    // editor used to advance its "last committed" marker before awaiting, which
    // made the retry impossible: the next commit re-serialized the unchanged DOM
    // and matched the marker.
    const onCommit = vi.fn<(doc: MentionDocument) => boolean>(() => false)
    const view = render(
      <MentionEditor
        value={EMPTY}
        onCommit={onCommit}
        options={OPTIONS}
        ariaLabel="Video prompt"
        ownerId="clip-1"
      />
    )
    const box = view.getByRole('textbox')
    type(box, 'the rain gets heavier')

    fireEvent.blur(box)
    const { committedOwnerIds } = await flushPendingEdits()

    expect(onCommit).toHaveBeenCalledTimes(2)
    expect(textOf(onCommit.mock.calls[1]![0])).toBe('the rain gets heavier')
    // commit() must not report success when nothing persisted — BoardView scopes
    // its prompt-drift check to the owners a flush claims to have written.
    expect(committedOwnerIds).toEqual([])
  })

  it('a re-render after a failed commit does not replace the typed text', async () => {
    // Hosts rebuild their mentionOptions array on every render, so labelFor's
    // identity changes and the external-value effect re-runs constantly. With
    // the old one-way bookkeeping that effect saw (value = old, marker = new,
    // DOM = new) as "an external value arrived" and re-rendered the DOM from the
    // last-saved value — the user watched their edit vanish.
    const onCommit = vi.fn(() => false)
    const view = render(
      <MentionEditor value={EMPTY} onCommit={onCommit} options={OPTIONS} ariaLabel="Video prompt" />
    )
    const box = view.getByRole('textbox')
    type(box, 'text the user must not lose')

    fireEvent.blur(box)
    await microtasks()
    view.rerender(
      <MentionEditor
        value={EMPTY}
        onCommit={onCommit}
        options={[...OPTIONS]}
        ariaLabel="Video prompt"
      />
    )

    expect(box.textContent).toBe('text the user must not lose')
  })

  it('a successful commit is reported as written and is not retried', async () => {
    const onCommit = vi.fn(() => true)
    const view = render(
      <MentionEditor
        value={EMPTY}
        onCommit={onCommit}
        options={OPTIONS}
        ariaLabel="Video prompt"
        ownerId="clip-1"
      />
    )
    type(view.getByRole('textbox'), 'landed cleanly')

    const first = await flushPendingEdits()
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(first.committedOwnerIds).toEqual(['clip-1'])

    const second = await flushPendingEdits()
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(second.committedOwnerIds).toEqual([])
  })

  it('does not auto-commit when autoCommitMs is unset', () => {
    vi.useFakeTimers()
    const { onCommit, box } = setup()
    type(box, 'typed')

    vi.advanceTimersByTime(5_000)

    expect(onCommit).not.toHaveBeenCalled()
  })
})
