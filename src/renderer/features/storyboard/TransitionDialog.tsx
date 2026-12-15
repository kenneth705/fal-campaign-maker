import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { CAMERA_MOVES, type CameraMoveId } from '@shared/domain/camera-moves'
import { ipc } from '../../lib/ipc'
import { getProjectPref, setProjectPref } from '../../lib/prefs'

// Camera-move transition between two ADJACENT clips: picking a move IS the
// action — the last frame of the first clip and the first frame of the next
// are extracted, a new clip lands between them, and generation starts
// immediately (the caller queues it). Only families whose image-to-video
// endpoint takes BOTH a first and a last frame are offered; duration is that
// endpoint's minimum, which is why it is shown but not editable.
//
// Edit mode (`edit` set): the same picker REWRITES an existing transition —
// new move and/or model, both frames re-cut from the neighbors' CURRENT
// videos — and the caller regenerates it.

type TransitionFamily = {
  familyId: string
  familyKey: string
  displayName: string
  endpointId: string
  minDurationSeconds: number
}

const DEFAULT_FAMILY_KEY = 'kling-3-v3-pro'

export interface TransitionResult {
  clipId: string
  slotId: string | null
  durationSeconds: number
  cameraMove: CameraMoveId
  moveLabel: string
  familyName: string
}

export function TransitionDialog({
  projectId,
  fromClip,
  toClip,
  edit,
  onInserted,
  onCancel
}: {
  projectId: string
  /** Insert mode: the adjacent pair being bridged. */
  fromClip?: { id: string; title: string }
  toClip?: { id: string; title: string }
  /** Edit mode: the existing transition clip being rewritten. */
  edit?: { clipId: string; slotId: string | null; title: string; familyId: string | null }
  onInserted: (result: TransitionResult) => void
  onCancel: () => void
}) {
  const [families, setFamilies] = useState<TransitionFamily[] | null>(null)
  const [familyId, setFamilyId] = useState<string | null>(null)
  const [busy, setBusy] = useState<CameraMoveId | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // No Escape while inserting: closing would hand the board back mid-flight
      // (the insert re-validates server-side, but the dialog shouldn't invite it).
      if (e.key === 'Escape' && !busy) onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel, busy])

  useEffect(() => {
    let cancelled = false
    void ipc
      .listTransitionVideoFamilies()
      .then(({ families: list }) => {
        if (cancelled) return
        setFamilies(list)
        // Edit mode preselects the transition's current model; otherwise the
        // remembered pick, if that family still qualifies; else Kling (the
        // shortest minimum), else whatever is first. Never a stale id.
        const remembered = getProjectPref('storyboardBridgeFamily', projectId)
        const pick =
          (edit?.familyId ? list.find((f) => f.familyId === edit.familyId) : undefined) ??
          list.find((f) => f.familyId === remembered) ??
          list.find((f) => f.familyKey === DEFAULT_FAMILY_KEY) ??
          list[0]
        setFamilyId(pick?.familyId ?? null)
      })
      .catch((err: Error) => {
        if (!cancelled) {
          setFamilies([])
          setError(err.message)
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectId, edit?.familyId])

  const family = families?.find((f) => f.familyId === familyId)

  const insert = async (cameraMove: CameraMoveId) => {
    if (!family || busy) return
    setBusy(cameraMove)
    setError(null)
    try {
      const moveLabel = CAMERA_MOVES.find((m) => m.id === cameraMove)?.label ?? cameraMove
      if (edit) {
        const result = await ipc.updateStoryboardTransition({
          projectId,
          clipId: edit.clipId,
          familyId: family.familyId,
          cameraMove
        })
        onInserted({
          clipId: edit.clipId,
          slotId: edit.slotId,
          durationSeconds: result.durationSeconds,
          cameraMove,
          moveLabel,
          familyName: family.displayName
        })
        return
      }
      if (!fromClip || !toClip) return
      const result = await ipc.insertStoryboardTransition({
        projectId,
        fromClipId: fromClip.id,
        toClipId: toClip.id,
        familyId: family.familyId,
        cameraMove
      })
      onInserted({
        clipId: result.clipId,
        slotId: result.slotId,
        durationSeconds: result.durationSeconds,
        cameraMove,
        moveLabel,
        familyName: family.displayName
      })
    } catch (err) {
      setError((err as Error).message)
      setBusy(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={busy ? undefined : onCancel}
      role="presentation"
    >
      <div
        className="glass-panel-raised w-[34rem] max-h-[85vh] overflow-y-auto p-5"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Insert a transition clip"
      >
        <h3 className="mb-1 text-base font-medium">
          {edit
            ? `Change “${edit.title || 'Transition'}”`
            : `Transition: “${fromClip?.title || 'Untitled clip'}” → “${toClip?.title || 'Untitled clip'}”`}
        </h3>
        <p className="mb-3 text-sm text-neutral-400">
          {edit
            ? 'Rewrites this transition: pick a new camera move (or model). Both frames are re-cut from the neighboring clips’ current videos, and generation starts right away.'
            : 'Bridges the two clips with a generated camera move — from the exact last frame of the first to the exact first frame of the next. Picking a move inserts the clip and starts generating right away.'}
        </p>
        {families === null ? (
          <p className="flex items-center gap-2 py-6 text-sm text-neutral-400">
            <Loader2 size={14} className="animate-spin" aria-hidden /> Checking which models can
            bridge…
          </p>
        ) : families.length === 0 ? (
          <p className="py-4 text-sm text-yellow-500/90">
            No enabled video model supports first+last-frame generation.
          </p>
        ) : (
          <>
            <label className="mb-3 flex items-center gap-1.5 text-xs text-neutral-500">
              Bridge model
              <select
                value={familyId ?? ''}
                onChange={(e) => {
                  setFamilyId(e.target.value)
                  setProjectPref('storyboardBridgeFamily', projectId, e.target.value)
                }}
                disabled={Boolean(busy)}
                aria-label="Video model that generates the transition"
                className="rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-xs text-neutral-200 focus:border-accent/60 focus:outline-none [&>option]:bg-neutral-900"
              >
                {families.map((f) => (
                  <option key={f.familyId} value={f.familyId}>
                    {f.displayName}
                  </option>
                ))}
              </select>
              {family && (
                <span className="font-meta text-[10px] text-neutral-600">
                  {family.minDurationSeconds}s (model minimum)
                </span>
              )}
            </label>
            <div className="grid grid-cols-2 gap-1.5">
              {CAMERA_MOVES.map((move) => (
                <button
                  key={move.id}
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void insert(move.id)}
                  className="flex items-center justify-between gap-2 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-left transition-colors hover:border-accent/50 hover:bg-white/[0.06] disabled:opacity-50"
                >
                  <span className="text-sm text-neutral-200">{move.label}</span>
                  <span className="truncate text-[10px] text-neutral-500">{move.description}</span>
                  {busy === move.id && (
                    <Loader2 size={12} className="shrink-0 animate-spin text-accent" aria-hidden />
                  )}
                </button>
              ))}
            </div>
          </>
        )}
        {error && (
          <p className="mt-3 text-sm text-red-400" role="alert">
            {error}
          </p>
        )}
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={onCancel}
            className="rounded-md border border-white/[0.08] px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
