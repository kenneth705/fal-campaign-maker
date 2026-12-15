import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw, X } from 'lucide-react'
import type { StoryboardAct } from '@shared/domain/storyboard'
import {
  buildActPlaylist,
  entryIndexByClipId,
  plannedTotalSeconds
} from '@shared/util/act-playlist'
import { ipc } from '../../lib/ipc'
import { mediaUrl } from '../../lib/mediaUrl'
import { getProjectPref } from '../../lib/prefs'
import { toast } from '../../ui/kit'
import { useOverlay } from '../../ui/kit/overlay'
import { listMonologuePlacements } from '../assembly/insertMonologue'
import { useQueueStore } from '../generation/queueStore'
import { useProjectStore } from '../project/projectStore'
import { documentCoordinator } from '../editor/store/documentCoordinator'
import { captureFilmAct, type FilmActSnapshot } from './filmActSnapshot'
import { FilmActPreview } from './FilmActPreview'
import { ActPreviewPlayer, type ActPreviewPlayerHandle } from './ActPreviewPlayer'
import { ActPreviewRail } from './ActPreviewRail'
import { useMonologueStore, type MonologueClipStatus } from './monologueStore'
import { formatRuntime } from './runtimeDisplay'

// Preview Act: the whole act back-to-back, with regenerate available WHILE it
// plays. State lives here and dies with the overlay — nothing outside reads it.
// The playlist recomputes off the project snapshot, which projectStore already
// refreshes on every clip-video landing, so regenerated takes reach the player
// for free; the player decides when to actually pick them up.

const NOTICE_MS = 3000

interface ActPreviewOverlayProps {
  projectId: string
  act: StoryboardAct
  onClose: () => void
  /** BoardView's generateVideos([clipId], {silent:true}); false = busy guard. */
  onRegenerate: (clipId: string) => Promise<boolean>
}

export function ActPreviewOverlay(props: ActPreviewOverlayProps) {
  const { projectId, act, onClose } = props
  const [loadVersion, setLoadVersion] = useState(0)
  const [updated, setUpdated] = useState(false)
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'storyboard' }
    | { kind: 'error'; error: string }
    | { kind: 'film'; captured: FilmActSnapshot }
  >({ kind: 'loading' })
  useEffect(() => {
    let active = true
    let unsubscribe: (() => void) | undefined
    setState({ kind: 'loading' })
    setUpdated(false)
    void (async () => {
      const { documents } = await ipc.listEditorDocuments({ projectId })
      if (!active) return
      const film = documents.find((document) => document.scopeType === 'film')
      if (!film) {
        setState({ kind: 'storyboard' })
        return
      }
      const store = await documentCoordinator.open({ projectId, documentId: film.id })
      if (!active) return
      const source = store.getState()
      const captured = captureFilmAct(source.doc, act.appliedActId, film.id, source.save.revision)
      if (!captured) {
        setState({ kind: 'storyboard' })
        return
      }
      setState({ kind: 'film', captured })
      unsubscribe = store.subscribe((next) => {
        if (active && next.doc !== source.doc) setUpdated(true)
      })
    })().catch((cause) => {
      if (active) setState({ kind: 'error', error: (cause as Error).message })
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [projectId, act.appliedActId, loadVersion])

  if (state.kind === 'film')
    return (
      <FilmActPreview
        {...props}
        captured={state.captured}
        updated={updated}
        onReload={() => setLoadVersion((value) => value + 1)}
      />
    )
  if (state.kind === 'storyboard') return <StoryboardActPreviewOverlay {...props} />
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-black/95">
      <p role={state.kind === 'error' ? 'alert' : undefined} className="text-sm text-neutral-300">
        {state.kind === 'error'
          ? `Film preview could not be loaded: ${state.error}`
          : 'Loading Film…'}
      </p>
      <button className="rounded border border-white/20 px-3 py-1.5 text-sm" onClick={onClose}>
        Close preview
      </button>
    </div>
  )
}

function StoryboardActPreviewOverlay({
  projectId,
  act,
  onClose,
  onRegenerate
}: ActPreviewOverlayProps) {
  const snapshot = useProjectStore((s) => s.snapshot)
  const storeProjectId = useProjectStore((s) => s.projectId)
  const panelRef = useOverlay({ onDismiss: onClose })
  const playerRef = useRef<ActPreviewPlayerHandle>(null)

  const playlist = useMemo(() => {
    const slotById = new Map((snapshot?.clipSlots ?? []).map((s) => [s.id, s]))
    return buildActPlaylist({ act, slotById })
  }, [act, snapshot])

  const [currentClipId, setCurrentClipId] = useState<string | null>(null)
  const [playing, setPlaying] = useState(true)
  const [ended, setEnded] = useState(false)
  const [loadedRevisionByClipId, setLoadedRevisionByClipId] = useState<
    ReadonlyMap<string, string | null>
  >(new Map())
  const [failedClipIds, setFailedClipIds] = useState<ReadonlySet<string>>(new Set())
  const [submittingClipIds, setSubmittingClipIds] = useState<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = useState<{ clipId: string; text: string } | null>(null)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Slot replacement audio is an assetId; playback needs its active revision.
  // Fetched once per open — stale if replaced mid-preview, accepted for v1.
  const [replacementRevisionByAssetId, setReplacementRevisionByAssetId] = useState<
    ReadonlyMap<string, string>
  >(new Map())
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { assets } = await ipc.listAssets({ projectId })
        if (cancelled) return
        setReplacementRevisionByAssetId(
          new Map(
            assets
              .filter(({ asset }) => asset.kind === 'audio')
              .map(({ asset }) => [asset.id, asset.activeRevisionId])
          )
        )
      } catch {
        // Replacement audio stays silent; the preview itself is unaffected.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId])

  // ---- Inner voice (C2) ----------------------------------------------------
  // Clips whose story carries an inner voice; with none, everything below is
  // inert and the preview behaves exactly as it did before VO existed.
  const monologueClips = useMemo(
    () => act.scenes.flatMap((s) => s.clips).filter((c) => Boolean(c.monologue?.trim())),
    [act]
  )
  const slotIdByClipId = useMemo(
    () =>
      new Map(playlist.filter((e) => e.slotId !== null).map((e) => [e.clipId, e.slotId as string])),
    [playlist]
  )
  const monologueStatus = useMonologueStore((s) => s.status)
  const [voRevisionBySlotId, setVoRevisionBySlotId] = useState<ReadonlyMap<string, string>>(
    new Map()
  )
  // Landed-but-unplaceable audio (film/act never synced) previews straight from
  // the generated asset — the edit is missing it, the preview is not.
  const [voFallbackRevisionByClipId, setVoFallbackRevisionByClipId] = useState<
    ReadonlyMap<string, string>
  >(new Map())
  const [voPlacementsLoaded, setVoPlacementsLoaded] = useState(false)
  const [voNeedsModel, setVoNeedsModel] = useState(false)
  const voFetchFailed = useRef(false)

  // Placed count is the refresh signal: each landing the store places bumps it,
  // and the re-read picks the new audio up on the clip's next entry — the same
  // pickup policy takes use, never interrupting the on-screen clip.
  const voTerminalCount = useMemo(
    () =>
      Object.values(monologueStatus).filter(
        (s) => s.phase === 'placed' || s.phase === 'no-anchor' || s.phase === 'no-film'
      ).length,
    [monologueStatus]
  )
  useEffect(() => {
    if (monologueClips.length === 0) return
    let cancelled = false
    void (async () => {
      try {
        const placements = await listMonologuePlacements(projectId)
        if (cancelled) return
        setVoRevisionBySlotId(new Map([...placements].map(([slotId, p]) => [slotId, p.revisionId])))
        setVoPlacementsLoaded(true)
      } catch (err) {
        if (!voFetchFailed.current) {
          voFetchFailed.current = true
          toast({
            title: 'Inner-voice audio could not be loaded for the preview',
            detail: (err as Error).message,
            tone: 'error'
          })
        }
      }
      const jobs = useQueueStore.getState().jobs
      const status = useMonologueStore.getState().status
      const unplaceable: Array<[string, string]> = []
      for (const clip of monologueClips) {
        const st = status[clip.id]
        if (!st || (st.phase !== 'no-anchor' && st.phase !== 'no-film') || !st.jobId) continue
        const job = jobs[st.jobId]
        if (job?.state === 'succeeded' && job.resultAssetId) {
          unplaceable.push([clip.id, job.resultAssetId])
        }
      }
      if (unplaceable.length === 0 || cancelled) return
      try {
        const { assets } = await ipc.listAssets({ projectId })
        if (cancelled) return
        const lastRevisionByAssetId = new Map(
          assets.map((a) => [a.asset.id, a.revisions.at(-1)?.id])
        )
        setVoFallbackRevisionByClipId(
          new Map(
            unplaceable.flatMap(([clipId, assetId]) => {
              const revisionId = lastRevisionByAssetId.get(assetId)
              return revisionId ? [[clipId, revisionId] as [string, string]] : []
            })
          )
        )
      } catch {
        // The fallback map stays empty; placed audio (if any) still plays.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId, voTerminalCount, monologueClips])

  // Auto-generate whatever inner voice the act is missing — once per open, and
  // only after the placement read (an unknown placement state must not trigger
  // duplicate audio). No speech model chosen yet ⇒ tell, never auto-open panels.
  const autoStarted = useRef(false)
  useEffect(() => {
    if (autoStarted.current || !voPlacementsLoaded) return
    autoStarted.current = true
    const status = useMonologueStore.getState().status
    const missing = monologueClips.filter((clip) => {
      const slotId = slotIdByClipId.get(clip.id)
      if (!slotId || voRevisionBySlotId.has(slotId)) return false
      const st = status[clip.id]
      return !st || st.phase === 'failed' || st.phase === 'skipped'
    })
    if (missing.length === 0) return
    const familyId = getProjectPref('monologueFamily', projectId)
    if (!familyId) {
      setVoNeedsModel(true)
      return
    }
    const fallback = getProjectPref('monologueFallback', projectId) ?? ''
    useMonologueStore
      .getState()
      .start({
        projectId,
        clipIds: missing.map((clip) => clip.id),
        familyId,
        ...(fallback.startsWith('voice:')
          ? { fallbackVoiceId: fallback.slice('voice:'.length) }
          : {}),
        ...(fallback.startsWith('preset:')
          ? { fallbackPresetVoice: fallback.slice('preset:'.length) }
          : {})
      })
      .catch(() => {
        // Per-clip failures already landed in the status map the rail dots read.
      })
  }, [voPlacementsLoaded, monologueClips, slotIdByClipId, voRevisionBySlotId, projectId])

  const voUrlByClipId = useMemo(() => {
    const map = new Map<string, string>()
    for (const clip of monologueClips) {
      const slotId = slotIdByClipId.get(clip.id)
      const placed = slotId ? voRevisionBySlotId.get(slotId) : undefined
      const revisionId = placed ?? voFallbackRevisionByClipId.get(clip.id)
      if (revisionId) map.set(clip.id, mediaUrl(projectId, revisionId))
    }
    return map
  }, [monologueClips, slotIdByClipId, voRevisionBySlotId, voFallbackRevisionByClipId, projectId])

  const voStatusByClipId = useMemo(() => {
    const map = new Map<string, MonologueClipStatus>()
    for (const clip of monologueClips) {
      const st = monologueStatus[clip.id]
      if (st) map.set(clip.id, st)
    }
    return map
  }, [monologueClips, monologueStatus])

  const voNeedsSync =
    voFallbackRevisionByClipId.size > 0 ||
    monologueClips.some((clip) => {
      const st = monologueStatus[clip.id]
      return st?.phase === 'no-anchor' || st?.phase === 'no-film'
    })
  // --------------------------------------------------------------------------

  // Belt-and-braces: opening another project unmounts BoardView anyway, but a
  // stale overlay must never keep playing another project's media.
  useEffect(() => {
    if (storeProjectId !== null && storeProjectId !== projectId) onClose()
  }, [storeProjectId, projectId, onClose])

  // Revise-accept can replace the act's clips mid-preview: when the playing
  // clip vanishes from the playlist, re-anchor at the start, paused.
  useEffect(() => {
    if (!currentClipId || playlist.length === 0) return
    if (entryIndexByClipId(playlist, currentClipId) !== -1) return
    setPlaying(false)
    setEnded(false)
    playerRef.current?.jumpTo(playlist[0]!.clipId)
  }, [playlist, currentClipId])

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
    },
    []
  )

  const showNotice = (clipId: string, text: string) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    setNotice({ clipId, text })
    noticeTimer.current = setTimeout(() => setNotice(null), NOTICE_MS)
  }

  const regenerate = (clipId: string) => {
    setSubmittingClipIds((prev) => new Set(prev).add(clipId))
    void (async () => {
      try {
        const ran = await onRegenerate(clipId)
        if (!ran) showNotice(clipId, 'Another submission is in flight — try again')
      } finally {
        setSubmittingClipIds((prev) => {
          const next = new Set(prev)
          next.delete(clipId)
          return next
        })
      }
    })()
  }

  const jumpTo = (clipId: string) => {
    setEnded(false)
    playerRef.current?.jumpTo(clipId)
  }

  const currentIndex = currentClipId ? entryIndexByClipId(playlist, currentClipId) : -1
  const currentEntry = currentIndex >= 0 ? playlist[currentIndex] : undefined
  const plannedElapsed = playlist
    .slice(0, Math.max(0, currentIndex))
    .reduce((total, entry) => total + entry.plannedSeconds, 0)
  const newTakeReady = Boolean(
    currentEntry &&
    currentEntry.videoRevisionId !== null &&
    loadedRevisionByClipId.has(currentEntry.clipId) &&
    loadedRevisionByClipId.get(currentEntry.clipId) !== currentEntry.videoRevisionId
  )

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement
    const interactive = ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
    if (e.key === ' ' && !interactive) {
      e.preventDefault()
      setPlaying((p) => !p)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      setEnded(false)
      playerRef.current?.next()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setEnded(false)
      playerRef.current?.prev()
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/95">
      <div
        ref={panelRef}
        role="dialog"
        aria-label={`Preview ${act.title}`}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="flex h-full flex-col outline-none"
      >
        <div className="flex shrink-0 items-center gap-3 px-4 py-2.5">
          <h2 className="text-sm font-medium text-neutral-200">{act.title}</h2>
          <span className="font-meta text-[10px] text-neutral-600">
            Storyboard preview · act not synced to Film · {playlist.length} clips ·{' '}
            {formatRuntime(plannedTotalSeconds(playlist))} planned
          </span>
          <span className="ml-auto" />
          <button
            type="button"
            aria-label="Close preview"
            onClick={onClose}
            className="rounded-md p-1.5 text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <X size={16} aria-hidden />
          </button>
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col">
          <ActPreviewPlayer
            ref={playerRef}
            projectId={projectId}
            playlist={playlist}
            playing={playing && !ended}
            currentClipId={currentClipId}
            onCurrentClipChange={setCurrentClipId}
            onActEnd={() => {
              setEnded(true)
              setPlaying(false)
            }}
            onEntryError={(clipId) => setFailedClipIds((prev) => new Set(prev).add(clipId))}
            onLoadedRevision={(clipId, revisionId) =>
              setLoadedRevisionByClipId((prev) => new Map(prev).set(clipId, revisionId))
            }
            resolveReplacementUrl={(assetId) => {
              const revisionId = replacementRevisionByAssetId.get(assetId)
              return revisionId ? mediaUrl(projectId, revisionId) : null
            }}
            overlayAudioForClip={(clipId) => {
              const url = voUrlByClipId.get(clipId)
              return url ? { url, duckNative: true } : null
            }}
          />
          {newTakeReady && currentEntry && !ended && (
            <div className="absolute right-4 top-4 flex items-center gap-2 rounded-full bg-black/80 py-1 pl-3 pr-1 text-xs text-neutral-200">
              New take ready
              <button
                type="button"
                onClick={() => jumpTo(currentEntry.clipId)}
                className="rounded-full bg-accent/90 px-2.5 py-0.5 text-xs font-medium text-white transition-colors hover:bg-accent"
              >
                Play new take
              </button>
            </div>
          )}
          {ended && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70">
              <p className="text-sm text-neutral-300">End of {act.title}</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEnded(false)
                    setPlaying(true)
                    playerRef.current?.replay()
                  }}
                  className="flex items-center gap-1.5 rounded-md bg-accent/90 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-accent"
                >
                  <RotateCcw size={13} aria-hidden /> Replay
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-md border border-white/[0.12] px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06]"
                >
                  Close
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-center gap-2 px-4 py-2">
          <button
            type="button"
            aria-label="Previous clip"
            onClick={() => {
              setEnded(false)
              playerRef.current?.prev()
            }}
            className="rounded-md p-1.5 text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <ChevronLeft size={16} aria-hidden />
          </button>
          <button
            type="button"
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={() => {
              if (ended) {
                setEnded(false)
                playerRef.current?.replay()
              }
              setPlaying((p) => !p)
            }}
            className="rounded-md bg-white/[0.08] p-2 text-white transition-colors hover:bg-white/[0.15]"
          >
            {playing && !ended ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
          </button>
          <button
            type="button"
            aria-label="Next clip"
            onClick={() => {
              setEnded(false)
              playerRef.current?.next()
            }}
            className="rounded-md p-1.5 text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <ChevronRight size={16} aria-hidden />
          </button>
          <span className="ml-3 font-meta text-[10px] tabular-nums text-neutral-500">
            {currentIndex >= 0 ? `Clip ${currentIndex + 1}/${playlist.length}` : ''}
            {currentIndex >= 0 &&
              ` · ${formatRuntime(plannedElapsed)} / ${formatRuntime(plannedTotalSeconds(playlist))} planned`}
          </span>
        </div>

        {(voNeedsModel || voNeedsSync) && (
          <p className="shrink-0 px-4 pb-1 text-center text-[10px] text-amber-400/90">
            {voNeedsModel
              ? 'Inner voice audio needs a speech model — open Inner voice on this act to choose one'
              : 'Sync the film to keep the inner-voice audio in the edit.'}
          </p>
        )}
        <ActPreviewRail
          projectId={projectId}
          playlist={playlist}
          currentClipId={currentClipId}
          loadedRevisionByClipId={loadedRevisionByClipId}
          failedClipIds={failedClipIds}
          submittingClipIds={submittingClipIds}
          voStatusByClipId={voStatusByClipId}
          notice={notice}
          onSelect={jumpTo}
          onRegenerate={regenerate}
        />
      </div>
    </div>
  )
}
