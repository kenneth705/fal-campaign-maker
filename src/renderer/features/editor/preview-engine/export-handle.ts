/**
 * Export handle registry (RF-EDIT W9).
 *
 * The wasm compositor runtime is a GLOBAL singleton (rust
 * `thread_local COMPOSITOR_RUNTIME` — one canvas, one surface, one texture
 * registry). A second `initCompositor` call would destroy the preview's
 * canvas, so the exporter cannot mint its own compositor: it must borrow the
 * live preview engine's, with the preview suspended for the duration.
 *
 * The engine registers a handle when it comes up ready and clears it on
 * detach. The ExportDialog SUBSCRIBES to it (W12b): a null handle means there
 * is no GPU compositor and video export is blocked — the subscription keeps
 * an already-open dialog live when the engine finishes initializing.
 */
import type { Compositor } from './compositor'

export interface CompositorExportHandle {
  compositor: Compositor
  playbackUrl: (revisionId: string) => string
  /** Pause playback and suppress ALL preview renders until resume(). The
   *  exporter then has exclusive use of the compositor (it resizes it to the
   *  export resolution). */
  suspend(): void
  /** Re-enable preview rendering and repaint at the playhead. The engine
   *  re-asserts the document's canvas size on its next frame, undoing the
   *  exporter's resize. */
  resume(): void
}

let handle: CompositorExportHandle | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

export function registerExportHandle(next: CompositorExportHandle): void {
  handle = next
  notify()
}

export function clearExportHandle(previous: CompositorExportHandle): void {
  if (handle === previous) {
    handle = null
    notify()
  }
}

export function getExportHandle(): CompositorExportHandle | null {
  return handle
}

/** useSyncExternalStore subscription for handle availability. */
export function subscribeExportHandle(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
