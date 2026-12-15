/**
 * Chord model + user remapping persistence (RF-EDIT W7).
 *
 * A chord is a canonical string like `Meta+Shift+Z`, `Space`, `ArrowLeft`,
 * `=`. Modifier order is fixed (Meta, Alt, Shift); ctrlKey maps onto `Meta`
 * (macOS-first app — the pre-registry keyboard treated them as one modifier,
 * and that behavior is characterization-pinned).
 *
 * User overrides live in localStorage as {actionId: chords[]}; an override
 * REPLACES the action's default chords entirely. `subscribeKeybindings`
 * notifies live hooks after a save (same-window custom event).
 */

const STORAGE_KEY = 'falmm.editorKeybindings'
const CHANGE_EVENT = 'falmm:keybindings-changed'

/** Same-window signal that opens the shortcuts dialog (bound to `?`). */
export const SHOW_SHORTCUTS_EVENT = 'falmm:show-shortcuts'

export function showShortcutsDialog(): void {
  window.dispatchEvent(new Event(SHOW_SHORTCUTS_EVENT))
}

export type KeybindingOverrides = Record<string, string[]>

/** Canonical chord for a keydown. Returns null for bare-modifier presses. */
export function chordFromEvent(event: KeyboardEvent): string | null {
  const key = normalizeKey(event.key)
  if (key === null) return null
  const parts: string[] = []
  if (event.metaKey || event.ctrlKey) parts.push('Meta')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

/** The same chord with `Shift+` removed — the pre-registry keyboard accepted
 *  shifted letters for letter bindings (`Shift+I` still set the in point). */
export function chordWithoutShift(chord: string): string | null {
  if (!chord.includes('Shift+')) return null
  return chord.replace('Shift+', '')
}

function normalizeKey(key: string): string | null {
  if (key === ' ') return 'Space'
  if (['Meta', 'Control', 'Alt', 'Shift'].includes(key)) return null
  return key.length === 1 ? key.toUpperCase() : key
}

export function loadKeybindingOverrides(): KeybindingOverrides {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const overrides: KeybindingOverrides = {}
    for (const [actionId, chords] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(chords) && chords.every((chord) => typeof chord === 'string')) {
        overrides[actionId] = chords
      }
    }
    return overrides
  } catch {
    return {}
  }
}

export function saveKeybindingOverrides(overrides: KeybindingOverrides): void {
  try {
    if (Object.keys(overrides).length === 0) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides))
  } catch {
    // storage unavailable — remaps just don't persist
  }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

export function subscribeKeybindings(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener)
  return () => window.removeEventListener(CHANGE_EVENT, listener)
}

/** Effective chords for one action (override wins whole). */
export function effectiveChords(
  actionId: string,
  defaults: string[],
  overrides: KeybindingOverrides
): string[] {
  return overrides[actionId] ?? defaults
}

/** chord → actionId lookup. Later actions win chord conflicts (stable order
 *  comes from the registry array; the dialog surfaces conflicts to the user). */
export function buildChordMap(
  actions: Array<{ id: string; defaultBindings: string[] }>,
  overrides: KeybindingOverrides
): Map<string, string> {
  const map = new Map<string, string>()
  for (const action of actions) {
    for (const chord of effectiveChords(action.id, action.defaultBindings, overrides)) {
      map.set(chord, action.id)
    }
  }
  return map
}
