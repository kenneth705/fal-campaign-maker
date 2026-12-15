import { AudioLines, Import, Music, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AudioClip, EditorTrack, ImageClip, VideoClip } from '@shared/editor/document'
import { applyOp, type TimelineOp } from '@shared/editor/ops'
import { collectSnapCandidates, resolveSnap } from '@shared/editor/snap'
import { ipc } from '../../../lib/ipc'
import { thumbUrl } from '../../../lib/mediaUrl'
import { useEditor, useEditorStore } from '../store/context'
import { resolveTrackPlacement, type PlacementResult } from '../timeline/placement'
import { TRACK_HEIGHT_PX } from '../timeline/TrackHeaderColumn'

const TIMELINE_HEADER_PX = 20 + 24

/** Image clips carry an explicit duration (imageClipSchema) — this is the
 *  drop-in default; trims adjust it like any other clip afterwards. */
const IMAGE_DROP_DURATION_SECONDS = 5

interface BrowserRevision {
  revisionId: string
  assetId: string
  assetName: string
  kind: 'video' | 'image' | 'audio'
  durationSeconds?: number
  hasAudio?: boolean
  createdAt: string
  isActive: boolean
}

type Filter = 'all' | 'video' | 'image' | 'audio'

/**
 * Project media browser (WP-E7): every revision ever generated or imported in
 * this project — including abandoned ones — draggable onto the timeline.
 * The waveform handle (or Option-drag) pulls JUST the audio out of a video.
 */
export function MediaBrowser({
  timelineScrollRef
}: {
  timelineScrollRef: React.MutableRefObject<HTMLDivElement | null>
}) {
  const projectId = useEditor((state) => state.doc.projectId)
  const store = useEditorStore()
  const [rows, setRows] = useState<BrowserRevision[] | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const ghostRef = useRef<HTMLDivElement | null>(null)

  const [dropActive, setDropActive] = useState(false)
  const [importing, setImporting] = useState(false)

  const reload = useCallback(async () => {
    const { assets } = await ipc.listAssets({ projectId })
    const collected: BrowserRevision[] = []
    for (const item of assets) {
      for (const revision of item.revisions) {
        collected.push({
          revisionId: revision.id,
          assetId: item.asset.id,
          assetName: item.asset.displayName,
          kind: item.asset.kind,
          ...(revision.durationSeconds != null ? { durationSeconds: revision.durationSeconds } : {}),
          ...(revision.hasAudio != null ? { hasAudio: revision.hasAudio } : {}),
          createdAt: revision.createdAt,
          isActive: item.activeRevision?.id === revision.id
        })
      }
    }
    collected.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    setRows(collected)
  }, [projectId])

  useEffect(() => {
    void reload()
  }, [reload])

  const afterImport = useCallback(async () => {
    // New revisions must be playable/labelled everywhere, not just in this list.
    await Promise.all([reload(), store.getState().refreshMediaIndex()])
  }, [reload, store])

  const importViaDialog = useCallback(async () => {
    setImporting(true)
    try {
      await ipc.importMediaDialog({ projectId })
      await afterImport()
    } finally {
      setImporting(false)
    }
  }, [projectId, afterImport])

  const importDroppedFiles = useCallback(
    async (fileList: FileList) => {
      const paths = [...fileList]
        .map((file) => window.falmm.pathForFile(file))
        .filter((path) => path !== '')
      if (paths.length === 0) return
      setImporting(true)
      try {
        await ipc.registerDroppedPaths({ paths })
        await ipc.importMediaPaths({ projectId, paths })
        await afterImport()
      } finally {
        setImporting(false)
      }
    },
    [projectId, afterImport]
  )

  const visible = useMemo(() => {
    if (!rows) return []
    const q = query.trim().toLowerCase()
    return rows.filter(
      (row) =>
        (filter === 'all' || row.kind === filter) &&
        (q === '' || row.assetName.toLowerCase().includes(q))
    )
  }, [rows, filter, query])

  /** Images carry no media duration — they drop with an explicit default. */
  const dropDuration = (row: BrowserRevision): number | undefined =>
    row.kind === 'image' ? IMAGE_DROP_DURATION_SECONDS : row.durationSeconds

  const beginDrag = (
    event: React.PointerEvent,
    row: BrowserRevision,
    audioOnly: boolean
  ): void => {
    if (event.button !== 0) return
    const duration = dropDuration(row)
    if (duration === undefined || duration <= 0) return
    if (row.kind === 'image' && audioOnly) audioOnly = false
    event.preventDefault()
    const ghost = ghostRef.current
    const moveGhost = (x: number, y: number): void => {
      if (!ghost) return
      ghost.style.display = 'block'
      ghost.style.transform = `translate(${x + 8}px, ${y + 8}px)`
      ghost.textContent = audioOnly ? `${row.assetName} (audio)` : row.assetName
    }
    moveGhost(event.clientX, event.clientY)

    const onMove = (move: PointerEvent): void => moveGhost(move.clientX, move.clientY)
    const onUp = (up: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      if (ghost) ghost.style.display = 'none'
      drop(up.clientX, up.clientY, row, audioOnly)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /**
   * Drop landing (RF-EDIT W5 unification): every drop resolves through
   * placement.ts — hovered row when it FITS, otherwise a new track at the
   * hover edge (media drops never carve existing clips; the drag gesture is
   * the carving path). Track creation + insert land as ONE undo entry.
   */
  const drop = (
    clientX: number,
    clientY: number,
    row: BrowserRevision,
    audioOnly: boolean
  ): void => {
    const container = timelineScrollRef.current
    const duration = dropDuration(row)
    if (!container || duration === undefined) return
    const rect = container.getBoundingClientRect()
    if (
      clientX < rect.left ||
      clientX > rect.right ||
      clientY < rect.top ||
      clientY > rect.bottom
    ) {
      return
    }
    const state = store.getState()
    const zoom = state.session.zoom
    const rawTime = Math.max(0, (clientX - rect.left + container.scrollLeft) / zoom.pxPerSecond)
    const time = state.session.snapEnabled
      ? resolveSnap(
          rawTime,
          collectSnapCandidates(state.doc, {}),
          8 / zoom.pxPerSecond
        ).time
      : rawTime

    // The header chrome is FROZEN (sticky) — a pointer inside that viewport band
    // sits over the ruler, not over the track scrolled beneath it. Treat it as
    // "above all rows": -TRACK_HEIGHT_PX yields trackIndex -1 + hover 'above',
    // which placement resolves to a new track at insertIndex 0.
    const viewportY = clientY - rect.top
    const rowY =
      viewportY < TIMELINE_HEADER_PX
        ? -TRACK_HEIGHT_PX
        : viewportY + container.scrollTop - TIMELINE_HEADER_PX
    const trackIndex = Math.floor(rowY / TRACK_HEIGHT_PX)
    const hoverDirection: 'above' | 'below' =
      rowY - trackIndex * TRACK_HEIGHT_PX < TRACK_HEIGHT_PX / 2 ? 'above' : 'below'
    const insideRows = trackIndex >= 0 && trackIndex < state.doc.timeline.tracks.length
    const wantsAudioClip = row.kind !== 'image' && (audioOnly || row.kind === 'audio')
    const timeSpans = [{ start: time, duration }]

    // Resolve the full plan on a scratch doc FIRST (partner placement must see
    // any track the main placement creates), then commit it in one entry.
    let scratch = state.doc
    const ops: TimelineOp[] = []
    const apply = (op: TimelineOp): void => {
      scratch = applyOp(scratch, op)
      ops.push(op)
    }
    const landPlacement = (placement: PlacementResult): string => {
      if (placement.kind === 'existingTrack') return placement.trackId
      const track: EditorTrack = {
        id: globalThis.crypto.randomUUID(),
        type: placement.trackType,
        name: placement.trackType === 'audio' ? 'A+' : 'V+',
        muted: false,
        locked: false,
        assemblyManaged: false
      }
      apply({ type: 'addTrack', track, index: placement.insertIndex })
      return track.id
    }

    const mainPlacement = resolveTrackPlacement({
      document: scratch,
      clipKind: wantsAudioClip ? 'audio' : row.kind === 'image' ? 'image' : 'video',
      timeSpans,
      strategy: {
        type: 'preferIndex',
        trackIndex,
        hoverDirection,
        // A drop outside the rows is an explicit "give it a new track".
        createNewTrackOnly: !insideRows
      }
    })
    if (!mainPlacement) return
    const mainTrackId = landPlacement(mainPlacement)

    const clips: Array<VideoClip | AudioClip | ImageClip> = []
    const makeAudio = (trackId: string, linkId: string | null): AudioClip => ({
      kind: 'audio',
      id: globalThis.crypto.randomUUID(),
      trackId,
      timelineStart: time,
      linkId,
      slotId: null,
      source: { revisionId: row.revisionId },
      sourceIn: 0,
      sourceOut: duration,
      speed: 1,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      muted: false,
      segmentId: null
    })
    if (wantsAudioClip) {
      clips.push(makeAudio(mainTrackId, null))
    } else if (row.kind === 'image') {
      // First visible v2-schema feature (RF-EDIT W8): stills land on video
      // tracks as image clips with an explicit duration; no audio partner.
      clips.push({
        kind: 'image',
        id: globalThis.crypto.randomUUID(),
        trackId: mainTrackId,
        timelineStart: time,
        linkId: null,
        slotId: null,
        source: { revisionId: row.revisionId },
        duration,
        videoFadeIn: 0,
        videoFadeOut: 0,
        opacity: 1,
        flipH: false,
        flipV: false,
        colorCorrection: null,
        masks: []
      })
    } else {
      const linkId = row.hasAudio ? globalThis.crypto.randomUUID() : null
      clips.push({
        kind: 'video',
        id: globalThis.crypto.randomUUID(),
        trackId: mainTrackId,
        timelineStart: time,
        linkId,
        slotId: null,
        source: { revisionId: row.revisionId },
        sourceIn: 0,
        sourceOut: duration,
        speed: 1,
        videoFadeIn: 0,
        videoFadeOut: 0,
        opacity: 1,
        flipH: false,
        flipV: false,
        colorCorrection: null,
        masks: []
      })
      if (row.hasAudio && linkId) {
        const partnerPlacement = resolveTrackPlacement({
          document: scratch,
          clipKind: 'audio',
          timeSpans,
          strategy: { type: 'firstAvailable' }
        })
        if (partnerPlacement) clips.push(makeAudio(landPlacement(partnerPlacement), linkId))
      }
    }
    apply({ type: 'insertClips', clips, overwrite: false })

    try {
      // scratch was derived synchronously from state.doc — commit it whole.
      state.applyExternal(() => scratch)
      state.select(clips.map((clip) => clip.id), 'replace')
    } catch {
      // reducer refused (should be unreachable — placement pre-validated)
    }
  }

  return (
    <div
      className={`relative flex h-full min-h-0 w-full flex-col border-r bg-white/[0.02] ${
        dropActive ? 'border-cyan-400/60' : 'border-white/[0.08]'
      }`}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault()
          setDropActive(true)
        }
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(event) => {
        event.preventDefault()
        setDropActive(false)
        if (event.dataTransfer.files.length > 0) void importDroppedFiles(event.dataTransfer.files)
      }}
    >
      {dropActive ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center border-2 border-dashed border-cyan-400/70 bg-cyan-950/40 text-sm text-cyan-200">
          Drop to import into this project
        </div>
      ) : null}
      <div className="flex items-center gap-2 p-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-neutral-500" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search media"
            className="w-full rounded-md border border-white/[0.08] bg-white/[0.06] py-1 pl-7 pr-2 text-xs"
          />
        </div>
        {(['all', 'video', 'image', 'audio'] as const).map((key) => (
          <button
            key={key}
            className={`rounded px-1.5 py-1 text-[10px] uppercase ${
              filter === key ? 'bg-white/[0.12] text-white' : 'text-neutral-500 hover:text-neutral-300'
            }`}
            onClick={() => setFilter(key)}
          >
            {key}
          </button>
        ))}
        <button
          className="rounded border border-white/[0.1] p-1 text-neutral-400 hover:bg-white/[0.08] disabled:opacity-40"
          onClick={() => void importViaDialog()}
          disabled={importing}
          title="Import video/audio files into this project (or drop files here)"
        >
          <Import className="h-3.5 w-3.5" />
        </button>
      </div>
      {importing ? (
        <div className="px-2 pb-1 text-[10px] text-neutral-500">Importing…</div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto p-2 pt-0">
        {rows === null ? (
          <div className="p-3 text-xs text-neutral-500">Loading media…</div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {visible.map((row) => (
              <div
                key={row.revisionId}
                className="group relative cursor-grab overflow-hidden rounded-md border border-white/[0.08] hover:border-white/[0.25]"
                onPointerDown={(event) => beginDrag(event, row, event.altKey)}
                title={`${row.assetName}${row.isActive ? '' : ' (older revision)'} — drag to timeline; Option-drag for audio only`}
              >
                {row.kind === 'audio' ? (
                  // Audio has no thumbnail — an icon tile instead of a broken <img>.
                  <div className="flex aspect-video w-full items-center justify-center bg-emerald-950/40">
                    <AudioLines className="h-6 w-6 text-emerald-300/80" />
                  </div>
                ) : (
                  <img
                    src={thumbUrl(projectId, row.revisionId)}
                    alt=""
                    draggable={false}
                    className="aspect-video w-full bg-black object-cover"
                  />
                )}
                <div className="truncate px-1.5 py-1 text-[10px] text-neutral-300">
                  {row.assetName}
                  {row.durationSeconds !== undefined ? (
                    <span className="text-neutral-500"> · {row.durationSeconds.toFixed(1)}s</span>
                  ) : null}
                </div>
                {row.kind === 'video' && row.hasAudio ? (
                  <button
                    className="absolute right-1 top-1 hidden rounded bg-black/70 p-1 text-emerald-300 hover:bg-black/90 group-hover:block"
                    title="Drag just the audio"
                    onPointerDown={(event) => {
                      event.stopPropagation()
                      beginDrag(event, row, true)
                    }}
                  >
                    <Music className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
      <div
        ref={ghostRef}
        className="pointer-events-none fixed left-0 top-0 z-50 hidden rounded bg-indigo-500/90 px-2 py-1 text-[11px] text-white"
      />
    </div>
  )
}
