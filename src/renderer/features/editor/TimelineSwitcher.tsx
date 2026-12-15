import { useEffect, useState } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { ConfirmDialog } from '../../ui/Dialog'

// The timeline picker in the editor header. Selection switches documents
// (the parent flushes the open document's edits first); New/Rename/Delete are
// the whole management surface. The Film timeline is minted by the
// Storyboard's Sync chip; everything else here is a scratch (custom) timeline.

export type TimelineScope = 'film' | 'act' | 'custom'

export interface TimelineControls {
  documents: Array<{ id: string; name: string; scopeType: TimelineScope }>
  activeId: string
  onSelect: (id: string) => void
  /** Resolve to an error message to keep the prompt open, or null on success. */
  onCreate: (name: string) => Promise<string | null>
  onRename: (id: string, name: string) => Promise<string | null>
  onDelete: (id: string) => void
}

export function TimelineSwitcher({
  documents,
  activeId,
  onSelect,
  onCreate,
  onRename,
  onDelete
}: TimelineControls) {
  const [prompt, setPrompt] = useState<'create' | 'rename' | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const active = documents.find((d) => d.id === activeId)
  // Film first — it is THE synced timeline; everything after is scratch.
  const ordered = [
    ...documents.filter((d) => d.scopeType === 'film'),
    ...documents.filter((d) => d.scopeType !== 'film')
  ]

  return (
    <div className="flex items-center gap-1">
      <select
        value={activeId}
        onChange={(e) => {
          if (e.target.value !== activeId) onSelect(e.target.value)
        }}
        aria-label="Timeline"
        title="Switch timeline (edits are saved first)"
        className="max-w-48 rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-xs text-neutral-200 focus:border-accent/60 focus:outline-none [&>option]:bg-neutral-900"
      >
        {ordered.map((d) => (
          <option key={d.id} value={d.id}>
            {d.scopeType === 'film' ? `${d.name} · Film` : d.name}
          </option>
        ))}
      </select>
      {active && active.scopeType !== 'film' && (
        <span
          className="whitespace-nowrap text-[10px] text-neutral-600"
          title="Only the Film timeline receives storyboard syncs; this one is yours alone."
        >
          not synced from the storyboard
        </span>
      )}
      <button
        type="button"
        aria-label="New timeline"
        title="New empty timeline"
        onClick={() => setPrompt('create')}
        className="rounded p-1 text-neutral-500 hover:bg-white/[0.08] hover:text-neutral-200"
      >
        <Plus size={12} aria-hidden />
      </button>
      <button
        type="button"
        aria-label="Rename this timeline"
        title="Rename this timeline"
        onClick={() => setPrompt('rename')}
        className="rounded p-1 text-neutral-500 hover:bg-white/[0.08] hover:text-neutral-200"
      >
        <Pencil size={12} aria-hidden />
      </button>
      <button
        type="button"
        aria-label="Delete this timeline"
        title="Delete this timeline"
        onClick={() => setConfirmDelete(true)}
        className="rounded p-1 text-neutral-500 hover:bg-white/[0.08] hover:text-red-400"
      >
        <Trash2 size={12} aria-hidden />
      </button>
      {prompt && (
        <NamePrompt
          title={prompt === 'create' ? 'New timeline' : 'Rename timeline'}
          submitLabel={prompt === 'create' ? 'Create' : 'Rename'}
          initial={prompt === 'rename' ? (active?.name ?? '') : ''}
          onSubmit={async (name) =>
            prompt === 'create' ? onCreate(name) : onRename(activeId, name)
          }
          onDone={() => setPrompt(null)}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete “${active?.name ?? 'this timeline'}”?`}
          body={
            active?.scopeType === 'film'
              ? "The Film timeline's clips and bindings are removed. Your media, takes, and the storyboard are untouched — the next Sync rebuilds it from scratch."
              : "The timeline's clips and bindings are removed. Your media, takes, and the storyboard are untouched."
          }
          confirmLabel="Delete"
          danger
          onConfirm={() => {
            setConfirmDelete(false)
            onDelete(activeId)
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  )
}

function NamePrompt({
  title,
  submitLabel,
  initial,
  onSubmit,
  onDone
}: {
  title: string
  submitLabel: string
  initial: string
  onSubmit: (name: string) => Promise<string | null>
  onDone: () => void
}) {
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onDone()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onDone, busy])

  const submit = async () => {
    const trimmed = name.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    const failure = await onSubmit(trimmed)
    if (failure) {
      setError(failure)
      setBusy(false)
      return
    }
    onDone()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={busy ? undefined : onDone}
      role="presentation"
    >
      <div
        className="glass-panel-raised w-80 p-4"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={title}
      >
        <h3 className="mb-2 text-sm font-medium">{title}</h3>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit()
          }}
          autoFocus
          maxLength={120}
          aria-label="Timeline name"
          placeholder="e.g. Act II"
          className="mb-3 w-full rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-sm placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
        />
        {error && (
          <p className="mb-3 text-xs text-red-400" role="alert">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onDone}
            className="rounded-md border border-white/[0.08] px-3 py-1 text-xs text-neutral-300 hover:bg-white/[0.06] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !name.trim()}
            onClick={() => void submit()}
            className="rounded-md bg-accent/90 px-3 py-1 text-xs font-medium text-white hover:bg-accent disabled:opacity-40"
          >
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
