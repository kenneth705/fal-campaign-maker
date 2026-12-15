import { useMemo, useState } from 'react'
import { Plus, Trash2, Sparkles, Loader2 } from 'lucide-react'
import type { EntityWithViews } from '@shared/domain/entities'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { ipc } from '../../lib/ipc'
import { useProjectStore } from './projectStore'
import * as cmd from './commands'
import { PromptDialog, ConfirmDialog } from '../../ui/Dialog'

// Multi-speaker dialogue authoring (spec §9.4). Lives beside the Voice
// Library for now; it joins Gen Space's Audio mode when that mode ships.

export function DialogueSection({
  characters,
  families
}: {
  characters: EntityWithViews[]
  families: FamilyWithEndpoints[]
}) {
  const snapshot = useProjectStore((s) => s.snapshot)
  const projectId = useProjectStore((s) => s.projectId)
  const execute = useProjectStore((s) => s.execute)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'create' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)

  const scripts = snapshot?.dialogueScripts ?? []
  const selected = scripts.find((s) => s.script.id === selectedId) ?? scripts[0] ?? null

  const dialogueFamilies = useMemo(
    () =>
      families.filter((f) =>
        f.endpoints.some(
          (e) =>
            (e.capability === 'multi-speaker-dialogue' || e.capability === 'text-to-speech') &&
            e.status === 'active'
        )
      ),
    [families]
  )

  if (!snapshot || !projectId) return null

  const generate = async () => {
    if (!selected || dialogueFamilies.length === 0) return
    setGenerating(true)
    setError(null)
    try {
      const family =
        dialogueFamilies.find((f) =>
          f.endpoints.some((e) => e.capability === 'multi-speaker-dialogue')
        ) ?? dialogueFamilies[0]!
      const { mode, requests } = await ipc.prepareDialogueGeneration({
        projectId,
        scriptId: selected.script.id,
        familyId: family.id
      })
      if (requests.length === 1) {
        await ipc.submitGeneration({ request: requests[0]! })
      } else {
        await ipc.submitGenerationBatch({ requests })
      }
      setError(`Submitted ${requests.length} job(s) (${mode}). Results land in Media.`)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setGenerating(false)
    }
  }

  return (
    <section className="mt-8">
      <div className="mb-3 flex items-center gap-2">
        <h3 className="text-base font-medium">Dialogue</h3>
        {scripts.length > 0 && (
          <select
            value={selected?.script.id ?? ''}
            onChange={(e) => setSelectedId(e.target.value)}
            aria-label="Dialogue script"
            className="rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-sm [&>option]:bg-neutral-900"
          >
            {scripts.map((s) => (
              <option key={s.script.id} value={s.script.id}>
                {s.script.name}
              </option>
            ))}
          </select>
        )}
        <div className="ml-auto flex gap-2">
          {selected && (
            <>
              <button
                type="button"
                onClick={() => void generate()}
                disabled={generating || selected.lines.length === 0 || dialogueFamilies.length === 0}
                className="glass-panel-raised flex items-center gap-1.5 px-3 py-1.5 text-sm transition-colors hover:bg-white/[0.08] disabled:opacity-50"
              >
                {generating ? (
                  <Loader2 size={13} className="animate-spin" aria-hidden />
                ) : (
                  <Sparkles size={13} aria-hidden />
                )}
                Generate
              </button>
              <button
                type="button"
                onClick={() => setDialog('delete')}
                aria-label="Delete script"
                className="rounded-md p-2 text-neutral-400 hover:text-red-400"
              >
                <Trash2 size={14} aria-hidden />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setDialog('create')}
            className="glass-panel flex items-center gap-1.5 px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.08]"
          >
            <Plus size={13} aria-hidden />
            New script
          </button>
        </div>
      </div>

      {error && (
        <p className="mb-2 text-xs text-amber-300/90" role="status">
          {error}
        </p>
      )}

      {selected ? (
        <div className="glass-panel space-y-1.5 p-3">
          {selected.lines.map((line) => (
            <div key={line.id} className="flex items-start gap-2">
              <select
                value={line.characterId ?? ''}
                onChange={(e) =>
                  void execute(
                    cmd.updateDialogueLine(snapshot, line.id, {
                      characterId: e.target.value === '' ? null : e.target.value
                    })
                  )
                }
                aria-label="Line character"
                className="w-32 shrink-0 rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1.5 text-xs [&>option]:bg-neutral-900"
              >
                <option value="">— speaker —</option>
                {characters.map((c) => (
                  <option key={c.entity.id} value={c.entity.id}>
                    {c.entity.name}
                  </option>
                ))}
              </select>
              <LineText
                key={`${line.id}-${line.text}`}
                initial={line.text}
                onCommit={(text) => void execute(cmd.updateDialogueLine(snapshot, line.id, { text }))}
              />
              <LineText
                key={`${line.id}-dir-${line.direction ?? ''}`}
                initial={line.direction ?? ''}
                placeholder="direction"
                small
                onCommit={(direction) =>
                  void execute(
                    cmd.updateDialogueLine(snapshot, line.id, {
                      direction: direction === '' ? null : direction
                    })
                  )
                }
              />
              <button
                type="button"
                onClick={() => void execute(cmd.removeDialogueLine(snapshot, line.id))}
                aria-label="Remove line"
                className="mt-1 shrink-0 text-neutral-600 hover:text-red-400"
              >
                <Trash2 size={13} aria-hidden />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => void execute(cmd.addDialogueLine(selected.script.id, { text: '' }))}
            className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-neutral-500 transition-colors hover:bg-white/[0.04] hover:text-white"
          >
            <Plus size={12} aria-hidden />
            Add line
          </button>
        </div>
      ) : (
        <p className="glass-panel px-4 py-6 text-center text-sm text-neutral-500">
          Scripts assign lines to characters; assigned voices speak them. Create the first script.
        </p>
      )}

      {dialog === 'create' && (
        <PromptDialog
          title="New dialogue script"
          label="Script name"
          confirmLabel="Create"
          onCancel={() => setDialog(null)}
          onConfirm={(name) => {
            setDialog(null)
            void execute(cmd.createDialogueScript(name))
          }}
        />
      )}
      {dialog === 'delete' && selected && (
        <ConfirmDialog
          title={`Delete "${selected.script.name}"?`}
          body="Generated audio stays in Media. This can be undone with ⌘Z this session."
          confirmLabel="Delete script"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const id = selected.script.id
            setDialog(null)
            void execute(cmd.deleteDialogueScript(snapshot, id))
          }}
        />
      )}
    </section>
  )
}

function LineText({
  initial,
  onCommit,
  placeholder,
  small = false
}: {
  initial: string
  onCommit: (text: string) => void
  placeholder?: string
  small?: boolean
}) {
  const [value, setValue] = useState(initial)
  return (
    <input
      type="text"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        if (value !== initial) onCommit(value)
      }}
      placeholder={placeholder ?? 'Line text…'}
      aria-label={placeholder ?? 'Line text'}
      className={`${small ? 'w-40 shrink-0' : 'min-w-0 flex-1'} rounded-md border border-white/[0.06] bg-black/30 px-2 py-1.5 text-xs placeholder:text-neutral-600`}
    />
  )
}
