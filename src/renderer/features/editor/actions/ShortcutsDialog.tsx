import { useEffect, useMemo, useState } from 'react'
import { Dialog } from '../../../ui/kit/Dialog'
import {
  SHOW_SHORTCUTS_EVENT,
  chordFromEvent,
  effectiveChords,
  loadKeybindingOverrides,
  saveKeybindingOverrides,
  type KeybindingOverrides
} from './keybindings'
import { EDITOR_ACTIONS } from './registry'

/**
 * Keyboard shortcuts viewer + remapper (RF-EDIT W7). Opened by the `?`
 * binding or the toolbar keyboard button (both dispatch SHOW_SHORTCUTS_EVENT).
 * Click a chord chip → the next keydown becomes the action's binding (an
 * override replaces ALL of the action's defaults); ✕ clears an override.
 */

function chordLabel(chord: string): string {
  return chord
    .replace('Meta+', '⌘')
    .replace('Alt+', '⌥')
    .replace('Shift+', '⇧')
    .replace('ArrowLeft', '←')
    .replace('ArrowRight', '→')
    .replace('Space', '␣')
}

export function ShortcutsDialogHost() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = (): void => setOpen(true)
    window.addEventListener(SHOW_SHORTCUTS_EVENT, show)
    return () => window.removeEventListener(SHOW_SHORTCUTS_EVENT, show)
  }, [])
  if (!open) return null
  return <ShortcutsDialog onClose={() => setOpen(false)} />
}

function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const [overrides, setOverrides] = useState<KeybindingOverrides>(() => loadKeybindingOverrides())
  const [capturingId, setCapturingId] = useState<string | null>(null)

  // Capture mode: the next non-modifier keydown becomes the binding.
  useEffect(() => {
    if (!capturingId) return
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        setCapturingId(null)
        return
      }
      const chord = chordFromEvent(event)
      if (!chord) return
      const next = { ...loadKeybindingOverrides(), [capturingId]: [chord] }
      saveKeybindingOverrides(next)
      setOverrides(next)
      setCapturingId(null)
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [capturingId])

  const groups = useMemo(() => {
    const byGroup = new Map<string, typeof EDITOR_ACTIONS>()
    for (const action of EDITOR_ACTIONS) {
      byGroup.set(action.group, [...(byGroup.get(action.group) ?? []), action])
    }
    return [...byGroup.entries()]
  }, [])

  const clearOverride = (actionId: string): void => {
    const next = { ...loadKeybindingOverrides() }
    delete next[actionId]
    saveKeybindingOverrides(next)
    setOverrides(next)
  }

  const resetAll = (): void => {
    saveKeybindingOverrides({})
    setOverrides({})
  }

  return (
    <Dialog
      title="Keyboard shortcuts"
      onClose={onClose}
      size="lg"
      showClose
      footer={
        <button
          className="rounded px-2 py-1 text-xs text-neutral-400 hover:bg-white/[0.08]"
          onClick={resetAll}
        >
          Reset all to defaults
        </button>
      }
    >
      <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1 text-sm">
        {groups.map(([group, actions]) => (
          <div key={group}>
            <div className="mb-1 text-xs font-medium uppercase tracking-wide text-neutral-500">
              {group}
            </div>
            <div className="space-y-0.5">
              {actions.map((action) => {
                const chords = effectiveChords(action.id, action.defaultBindings, overrides)
                const overridden = action.id in overrides
                const capturing = capturingId === action.id
                return (
                  <div
                    key={action.id}
                    className="flex items-center justify-between gap-3 rounded px-2 py-1 hover:bg-white/[0.04]"
                  >
                    <span className="text-neutral-300">{action.title}</span>
                    <span className="flex items-center gap-1">
                      {capturing ? (
                        <span className="rounded border border-cyan-400/60 bg-cyan-400/10 px-2 py-0.5 font-mono text-xs text-cyan-300">
                          press keys…
                        </span>
                      ) : (
                        <button
                          className={`rounded border px-2 py-0.5 font-mono text-xs hover:border-white/30 ${
                            overridden
                              ? 'border-amber-400/40 text-amber-300'
                              : 'border-white/[0.12] text-neutral-400'
                          }`}
                          title="Click to remap"
                          onClick={() => setCapturingId(action.id)}
                        >
                          {chords.map(chordLabel).join('  ·  ') || 'unbound'}
                        </button>
                      )}
                      {overridden && !capturing ? (
                        <button
                          className="text-neutral-600 hover:text-neutral-300"
                          title="Restore default"
                          onClick={() => clearOverride(action.id)}
                        >
                          ✕
                        </button>
                      ) : null}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </Dialog>
  )
}
