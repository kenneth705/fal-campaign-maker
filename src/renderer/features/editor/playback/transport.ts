import type { EditorDocument } from '@shared/editor/document'

/** Dependencies a transport engine needs from the editor session. */
export interface PlaybackEngineDeps {
  getDocument: () => EditorDocument
  onReady?: () => void
  onError?: (error: Error) => void
  playbackUrl: (revisionId: string) => string
  /** Called when the transport stops moving (pause/seek/end) — sync the store. */
  onSettle: (time: number, playing: boolean) => void
}

/**
 * The transport surface (RF-EDIT W4). Historically implemented by both the
 * DOM PlaybackEngine and the compositor engine; the DOM engine was deleted at
 * W12b, leaving preview-engine/CompositorPlaybackEngine as the only
 * implementation. Call sites keep typing against this so the engine stays
 * swappable in tests.
 */
export interface TransportEngine {
  attach(container: HTMLElement): void
  detach(): void
  subscribeTime(callback: (time: number, playing: boolean) => void): () => void
  readonly currentTime: number
  readonly isPlaying: boolean
  play(): void
  pause(): void
  togglePlay(): void
  /** J/K/L shuttle. speed 0 pauses; negative scrubs backwards (video only). */
  setShuttle(speed: number): void
  seek(time: number): void
  stepFrames(frames: number): void
}
