import { useEffect } from 'react'
import { keyboardTargetOwnsEvent } from './keyboardTarget'
import { hasOpenOverlay } from '../ui/kit/overlay'

/**
 * ⌘Z / ⇧⌘Z for the project command stack. Text fields keep their native undo —
 * without that guard, editing a prompt would roll back the whole project.
 */
export function useProjectUndoKeys(
  undo: () => void | Promise<unknown>,
  redo: () => void | Promise<unknown>
): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (!mod || e.key.toLowerCase() !== 'z') return
      if (keyboardTargetOwnsEvent(e, hasOpenOverlay())) return
      e.preventDefault()
      void (e.shiftKey ? redo() : undo())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])
}
