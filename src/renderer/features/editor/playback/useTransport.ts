import { useEffect, useMemo } from 'react'
import { mediaUrl } from '../../../lib/mediaUrl'
import { CompositorPlaybackEngine } from '../preview-engine/CompositorPlaybackEngine'
import { useEditor, useEditorStore } from '../store/context'
import type { TransportEngine } from './transport'

/**
 * One engine per mounted editor — the WebGPU compositor, unconditionally
 * (the DOM fallback engine was deleted at W12b). A failed compositor init
 * marks the support store 'failed'; PreviewPanel shows the loud unsupported
 * state (spec §12: no silent fallbacks) while the engine stays inert.
 *
 * The engine owns time while playing; the store session only learns
 * currentTime when the transport settles (pause/seek/end). Seeks INTO the
 * engine flow through session.currentTime changes (ruler scrub, frame-step
 * buttons) — the hook reconciles the two without feedback loops.
 */
export function useTransport(): TransportEngine {
  const store = useEditorStore()
  const projectId = useEditor((state) => state.doc.projectId)

  const engine = useMemo<TransportEngine>(() => {
    const deps = {
      getDocument: () => store.getState().doc,
      playbackUrl: (revisionId: string) => mediaUrl(projectId, revisionId),
      onSettle: (time: number, playing: boolean) => {
        const state = store.getState()
        if (state.session.currentTime !== time || state.session.isPlaying !== playing) {
          state.setSession({ currentTime: time, isPlaying: playing })
        }
      }
    }
    return new CompositorPlaybackEngine(deps)
  }, [store, projectId])

  // Store → engine: external seeks and play/pause requests.
  useEffect(() => {
    let lastTime = store.getState().session.currentTime
    let lastPlaying = store.getState().session.isPlaying
    // A remounted engine must resume at the session's playhead, not 0. Runs
    // post-attach: the child PreviewPanel's attach effect fires before this
    // parent effect.
    if (!engine.isPlaying && Math.abs(engine.currentTime - lastTime) > 1e-6) {
      engine.seek(lastTime)
    }
    const unsubscribe = store.subscribe((state) => {
      const { currentTime, isPlaying } = state.session
      if (currentTime !== lastTime) {
        lastTime = currentTime
        if (!engine.isPlaying && Math.abs(engine.currentTime - currentTime) > 1e-6) {
          engine.seek(currentTime)
        }
      }
      if (isPlaying !== lastPlaying) {
        lastPlaying = isPlaying
        if (isPlaying && !engine.isPlaying) engine.play()
        if (!isPlaying && engine.isPlaying) engine.pause()
      }
    })
    return unsubscribe
  }, [store, engine])

  // Doc edits while paused: re-render the current frame.
  useEffect(() => {
    let lastDoc = store.getState().doc
    return store.subscribe((state) => {
      if (state.doc !== lastDoc) {
        lastDoc = state.doc
        if (!engine.isPlaying) engine.seek(engine.currentTime)
      }
    })
  }, [store, engine])

  useEffect(() => () => engine.detach(), [engine])

  return engine
}
