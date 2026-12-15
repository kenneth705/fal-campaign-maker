import { Pin, PinOff, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { isMediaClip } from '@shared/editor/document'
import { linkPartnerIds } from '@shared/editor/links'
import { clipDuration } from '@shared/editor/query'
import { ipc } from '../../../lib/ipc'
import { mediaUrl, thumbUrl } from '../../../lib/mediaUrl'
import { toast } from '../../../ui/kit'
import { swapGroupSource } from '../lib/takeSwap'
import { SourcePlayer } from '../components/SourcePlayer'
import { useEditor, useEditorStore } from '../store/context'
import { formatTimecode } from '../timeline/TimeRuler'

interface TakeRow {
  id: string
  assetRevisionId: string
  createdAt: string
  isActive: boolean
  durationSeconds?: number
  hasAudio?: boolean
}

/** Double-click trim pop-up — doubles as the take browser (user decision):
 *  Trim tab = big source preview + fine in/out control; Takes tab = every
 *  domain take on the bound slot with switch + pin. */
export function ClipTrimDialog() {
  const clipId = useEditor((state) => state.session.trimDialogClipId)
  const doc = useEditor((state) => state.doc)
  const projectId = useEditor((state) => state.doc.projectId)
  const mediaIndex = useEditor((state) => state.mediaIndex)
  const binding = useEditor((state) => (clipId ? state.bindings.get(clipId) : undefined))
  const store = useEditorStore()
  const [tab, setTab] = useState<'trim' | 'takes'>('trim')
  const [takes, setTakes] = useState<TakeRow[] | null>(null)
  const [playerTime, setPlayerTime] = useState(0)

  const clip = clipId ? doc.timeline.clips.find((candidate) => candidate.id === clipId) : undefined
  const close = useCallback(() => store.getState().setSession({ trimDialogClipId: null }), [store])

  useEffect(() => {
    setTab('trim')
    setTakes(null)
    if (clip && isMediaClip(clip)) setPlayerTime(clip.sourceIn)
  }, [clipId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (tab !== 'takes' || !binding || takes !== null) return
    let cancelled = false
    void ipc
      .listClipTakes({ projectId, clipSlotId: binding.slotId })
      .then((result) => {
        if (!cancelled) setTakes(result.takes)
      })
      .catch(() => {
        if (!cancelled) setTakes([])
      })
    return () => {
      cancelled = true
    }
  }, [tab, binding, takes, projectId])

  if (!clip || !isMediaClip(clip)) return null
  const media = mediaIndex.get(clip.source.revisionId)
  const sourceDuration = media?.durationSeconds
  const fps = doc.settings.fps

  const setEdge = (edge: 'start' | 'end', targetSource: number): void => {
    // Convert an absolute source in/out into the trim op's timeline-domain delta.
    const current = edge === 'start' ? clip.sourceIn : clip.sourceOut
    const delta = (targetSource - current) / clip.speed
    const clipIds = [clip.id, ...linkPartnerIds(doc.timeline.clips, clip.id)]
    try {
      store.getState().commit({ type: 'trimClips', clipIds, edge, delta, ripple: false })
    } catch {
      // clamped away — ignore
    }
  }

  const switchTake = async (take: TakeRow): Promise<void> => {
    if (!binding || take.isActive) return
    await ipc.projectCommand({
      projectId,
      command: {
        type: 'slot.setActiveRevision',
        slotId: binding.slotId,
        revisionId: take.assetRevisionId
      }
    })
    let info = store.getState().mediaIndex.get(take.assetRevisionId)
    if (!info) {
      await store.getState().refreshMediaIndex()
      info = store.getState().mediaIndex.get(take.assetRevisionId)
    }
    if (!info) throw new Error('Take media not found in the project')
    const { memberIds, outcome } = swapGroupSource(store, clip.id, take.assetRevisionId, info)
    if (outcome === 'clamped') {
      toast({
        title: 'Take was trimmed to fit',
        detail: 'A downstream clip blocked the ripple — free the space for the full length.',
        tone: 'warning',
        sticky: true
      })
    }
    if (memberIds.length > 0) {
      // Keep the assembly binding's membership truthful (audio partners can
      // appear/disappear with the take) — otherwise the next assemble
      // duplicates the partner.
      await ipc.projectCommand({
        projectId,
        command: {
          type: 'assembly.bind',
          editorDocumentId: store.getState().documentId,
          clipSlotId: binding.slotId,
          timelineItemIds: memberIds,
          pinned: binding.pinned
        }
      })
    }
    await store.getState().refreshBindings()
    setTakes(null) // reload with new active marker
  }

  const setPinned = async (pinned: boolean): Promise<void> => {
    if (!binding) return
    await ipc.projectCommand({
      projectId,
      command: {
        type: 'assembly.setPinned',
        editorDocumentId: store.getState().documentId,
        clipSlotId: binding.slotId,
        pinned
      }
    })
    await store.getState().refreshBindings()
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/60"
      onPointerDown={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Clip trim and takes"
        className="glass-panel-raised flex h-[80vh] w-[min(60rem,92vw)] flex-col gap-3 rounded-xl p-4"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex gap-1">
            {(['trim', 'takes'] as const).map((key) => (
              <button
                key={key}
                className={`rounded-md px-3 py-1 text-sm capitalize ${
                  tab === key
                    ? 'bg-white/[0.12] text-white'
                    : 'text-neutral-400 hover:bg-white/[0.06]'
                }`}
                onClick={() => setTab(key)}
                disabled={key === 'takes' && !binding}
                title={
                  key === 'takes' && !binding
                    ? 'This clip is not bound to a storyboard slot'
                    : undefined
                }
              >
                {key}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            {binding ? (
              <button
                className="flex items-center gap-1 rounded-md border border-white/[0.1] px-2 py-1 text-xs text-neutral-300 hover:bg-white/[0.08]"
                onClick={() => void setPinned(!binding.pinned)}
                title={
                  binding.pinned
                    ? 'Unpin: assembly follows the active take again'
                    : 'Pin: keep this take even when a new one lands'
                }
              >
                {binding.pinned ? (
                  <Pin className="h-3.5 w-3.5" />
                ) : (
                  <PinOff className="h-3.5 w-3.5" />
                )}
                {binding.pinned ? 'Pinned' : 'Pin take'}
              </button>
            ) : null}
            <button className="text-neutral-400 hover:text-white" onClick={close}>
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {tab === 'trim' ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <SourcePlayer
              src={mediaUrl(projectId, clip.source.revisionId)}
              time={playerTime}
              onTimeChange={setPlayerTime}
              muted={clip.kind === 'video'}
              className="min-h-0 flex-1"
            />
            <div className="flex items-center justify-center gap-4 text-xs">
              <TrimField
                label="In"
                value={clip.sourceIn}
                fps={fps}
                onSet={(value) => setEdge('start', value)}
                onFromPlayer={() => setEdge('start', playerTime)}
              />
              <div className="text-neutral-500">
                duration {formatTimecode(clipDuration(clip), fps)}
                {sourceDuration !== undefined
                  ? ` / source ${formatTimecode(sourceDuration, fps)}`
                  : ''}
              </div>
              <TrimField
                label="Out"
                value={clip.sourceOut}
                fps={fps}
                onSet={(value) => setEdge('end', value)}
                onFromPlayer={() => setEdge('end', playerTime)}
              />
            </div>
            <div className="text-center text-[10px] text-neutral-600">
              Trims are non-destructive — hidden material stays available on the handles.
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto">
            {takes === null ? (
              <div className="p-4 text-sm text-neutral-500">Loading takes…</div>
            ) : takes.length === 0 ? (
              <div className="p-4 text-sm text-neutral-500">
                No takes recorded for this slot yet.
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-3">
                {takes.map((take) => (
                  <button
                    key={take.id}
                    className={`overflow-hidden rounded-lg border text-left ${
                      take.isActive
                        ? 'border-indigo-400 ring-1 ring-indigo-400'
                        : 'border-white/[0.08] hover:border-white/[0.25]'
                    }`}
                    onClick={() => void switchTake(take)}
                  >
                    <img
                      src={thumbUrl(projectId, take.assetRevisionId)}
                      alt=""
                      className="aspect-video w-full bg-black object-cover"
                    />
                    <div className="flex items-center justify-between px-2 py-1 text-[10px] text-neutral-400">
                      <span>{new Date(take.createdAt).toLocaleString()}</span>
                      {take.isActive ? <span className="text-indigo-300">active</span> : null}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function TrimField({
  label,
  value,
  fps,
  onSet,
  onFromPlayer
}: {
  label: string
  value: number
  fps: number
  onSet: (value: number) => void
  onFromPlayer: () => void
}) {
  return (
    <label className="flex items-center gap-1.5">
      <span className="text-neutral-500">{label}</span>
      <input
        type="number"
        min={0}
        step={1 / fps}
        value={Number(value.toFixed(3))}
        onChange={(event) => {
          const next = Number(event.target.value)
          if (Number.isFinite(next) && next >= 0) onSet(next)
        }}
        className="w-24 rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1 tabular-nums"
      />
      <button
        className="rounded border border-white/[0.1] px-1.5 py-1 text-[10px] text-neutral-300 hover:bg-white/[0.08]"
        onClick={onFromPlayer}
        title={`Set ${label.toLowerCase()} point from the player position`}
      >
        set
      </button>
    </label>
  )
}
