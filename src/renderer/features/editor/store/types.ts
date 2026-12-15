import type { EditorDocument } from '@shared/editor/document'
import type { TimelineOp } from '@shared/editor/ops'

export interface EditorSaveState {
  revision: number | null
  dirty: boolean
  saving: boolean
  conflict: boolean
  error: string | null
}

export interface EditorSessionState {
  selection: ReadonlySet<string>
  tool: 'select' | 'ripple' | 'razor' | 'slip' | 'roll'
  currentTime: number
  isPlaying: boolean
  zoom: { pxPerSecond: number; scrollLeft: number }
  snapEnabled: boolean
  inPoint: number | null
  outPoint: number | null
  trimDialogClipId: string | null
  /** Selected empty gap on a track — Delete ripple-closes it (Premiere behavior). */
  selectedGap: { trackId: string; start: number; end: number } | null
}

export interface MediaInfo {
  revisionId: string
  assetId: string
  assetName: string
  kind: 'video' | 'image' | 'audio'
  durationSeconds?: number
  fps?: number
  hasAudio?: boolean
  width?: number
  height?: number
}

export interface ClipBindingInfo {
  slotId: string
  pinned: boolean
}

export interface SemanticHistoryAction {
  undo: () => Promise<void>
  redo: () => Promise<void>
}
export type EditorHistoryEntry = EditorDocument & { historyAction?: SemanticHistoryAction }

export interface EditorStoreState {
  documentId: string
  doc: EditorDocument
  history: { past: EditorHistoryEntry[]; future: EditorHistoryEntry[] }
  gestureBase: EditorDocument | null
  /** A coordinated save/landing owns the document until its atomic write settles. */
  transactionBusy: boolean
  save: EditorSaveState
  session: EditorSessionState
  mediaIndex: Map<string, MediaInfo>
  bindings: Map<string, ClipBindingInfo>
  commit: (op: TimelineOp) => void
  transient: (op: TimelineOp) => void
  /** Transient batch: ops apply sequentially from the gesture base (roll = two trims). */
  transientMany: (ops: TimelineOp[]) => void
  endGesture: () => void
  applyExternal: (mutate: (doc: EditorDocument) => EditorDocument) => void
  adoptPersisted: (doc: EditorDocument, revision: number) => void
  recordSemantic: (action: SemanticHistoryAction) => void
  undo: () => void | Promise<void>
  redo: () => void | Promise<void>
  setSession: (patch: Partial<EditorSessionState>) => void
  select: (clipIds: Iterable<string>, mode?: 'replace' | 'toggle' | 'add') => void
  refreshMediaIndex: () => Promise<void>
  refreshBindings: () => Promise<void>
  flushSave: () => Promise<void>
  resolveConflict: (choice: 'reload' | 'keepMine') => Promise<void>
  destroy: () => void
}
