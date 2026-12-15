import { useEffect, useMemo, useRef, useState } from 'react'
import { Pause, Play, RotateCcw, X } from 'lucide-react'
import type { StoryboardAct } from '@shared/domain/storyboard'
import { clipEnd } from '@shared/editor/query'
import { buildActPlaylist } from '@shared/util/act-playlist'
import { mediaUrl } from '../../lib/mediaUrl'
import { useOverlay } from '../../ui/kit/overlay'
import { CompositorPlaybackEngine } from '../editor/preview-engine/CompositorPlaybackEngine'
import type { TransportEngine } from '../editor/playback/transport'
import { useProjectStore } from '../project/projectStore'
import { ActPreviewRail } from './ActPreviewRail'
import type { FilmActSnapshot } from './filmActSnapshot'
import { formatRuntime } from './runtimeDisplay'

const NO_FAILURES = new Set<string>()

export function FilmActPreview({
  projectId,
  act,
  captured,
  updated,
  onReload,
  onClose,
  onRegenerate
}: {
  projectId: string
  act: StoryboardAct
  captured: FilmActSnapshot
  updated: boolean
  onReload: () => void
  onClose: () => void
  onRegenerate: (clipId: string) => Promise<boolean>
}) {
  const panelRef = useOverlay({ onDismiss: onClose })
  const surfaceRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<TransportEngine | null>(null)
  const project = useProjectStore((state) => state.snapshot)
  const [playing, setPlaying] = useState(false)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [time, setTime] = useState(captured.start)
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = useState<{ clipId: string; text: string } | null>(null)
  const playlist = useMemo(
    () =>
      buildActPlaylist({
        act,
        slotById: new Map((project?.clipSlots ?? []).map((slot) => [slot.id, slot]))
      }),
    [act, project]
  )
  const pictures = useMemo(
    () =>
      captured.document.timeline.clips
        .filter((clip) => clip.kind !== 'audio' && clip.kind !== 'text' && clip.slotId)
        .sort((a, b) => a.timelineStart - b.timelineStart),
    [captured]
  )
  const loaded = useMemo(
    () =>
      new Map(
        playlist.map((entry) => {
          const picture = pictures.find((clip) => clip.slotId === entry.slotId)
          return [entry.clipId, picture?.kind === 'video' ? picture.source.revisionId : null]
        })
      ),
    [playlist, pictures]
  )
  const currentPicture = pictures.find((clip) => clip.timelineStart <= time && clipEnd(clip) > time)
  const currentClipId =
    playlist.find((entry) => entry.slotId === currentPicture?.slotId)?.clipId ?? null

  useEffect(() => {
    const surface = surfaceRef.current
    if (!surface) return
    let live = true
    let ending = false
    const engine = new CompositorPlaybackEngine({
      getDocument: () => captured.document,
      playbackUrl: (revisionId) => mediaUrl(projectId, revisionId),
      onSettle: () => undefined,
      onError: (cause) => {
        if (live) {
          setError(cause.message)
          setPlaying(false)
        }
      },
      onReady: () => {
        if (!live) return
        setReady(true)
        engine.seek(captured.start)
        engine.play()
      }
    })
    engineRef.current = engine
    const off = engine.subscribeTime((next, running) => {
      if (!live) return
      if (next >= captured.end && running && !ending) {
        ending = true
        engine.pause()
        engine.seek(captured.end)
        ending = false
        return
      }
      setTime(Math.min(captured.end, Math.max(captured.start, next)))
      setPlaying(running)
    })
    try {
      engine.attach(surface)
    } catch (cause) {
      setError((cause as Error).message)
    }
    return () => {
      live = false
      off()
      engine.detach()
      engineRef.current = null
    }
  }, [captured, projectId])

  const toggle = () => {
    const engine = engineRef.current
    if (!engine || !ready || error) return
    if (engine.currentTime >= captured.end) engine.seek(captured.start)
    engine.togglePlay()
  }
  const select = (clipId: string) => {
    const entry = playlist.find((item) => item.clipId === clipId)
    const picture = pictures.find((item) => item.slotId === entry?.slotId)
    if (!picture || picture.timelineStart >= captured.end || clipEnd(picture) <= captured.start) {
      setNotice({
        clipId,
        text: 'This shot is not in the captured Film act. Sync Film, then reload the preview.'
      })
      return
    }
    engineRef.current?.seek(Math.max(captured.start, picture.timelineStart))
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/95">
      <div
        ref={panelRef}
        role="dialog"
        aria-label={`Film preview ${act.title}`}
        tabIndex={-1}
        className="flex h-full flex-col outline-none"
        onKeyDown={(event) => {
          if (
            event.key === ' ' &&
            !['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(
              (event.target as HTMLElement).tagName
            )
          ) {
            event.preventDefault()
            toggle()
          }
        }}
      >
        <div className="flex shrink-0 items-center gap-3 px-4 py-3">
          <h2 className="text-sm font-medium">{act.title}</h2>
          <span className="text-xs text-neutral-400">
            Film preview · revision {captured.revision ?? 'unsaved'} · all Film audio and effects
          </span>
          <button aria-label="Close preview" className="ml-auto rounded p-1.5" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        {updated && (
          <div className="flex items-center justify-center gap-3 bg-amber-500/10 p-2 text-xs text-amber-300">
            Film has changed. This preview keeps the version you opened.
            <button className="rounded border border-amber-400/30 px-2 py-1" onClick={onReload}>
              Reload Film preview
            </button>
          </div>
        )}
        <div className="relative flex min-h-0 flex-1 items-center justify-center p-3">
          <div
            ref={surfaceRef}
            className="relative h-full w-full overflow-hidden rounded bg-black"
          />
          {(!ready || error) && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-6 text-center text-sm">
              {error ? (
                <p role="alert" className="text-red-300">
                  Film preview unavailable: {error}
                </p>
              ) : (
                'Loading Film preview…'
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center justify-center gap-3 px-4 py-2">
          <button
            aria-label="Replay act"
            disabled={!ready || !!error}
            onClick={() => {
              engineRef.current?.seek(captured.start)
              engineRef.current?.play()
            }}
          >
            <RotateCcw size={16} />
          </button>
          <button
            aria-label={playing ? 'Pause' : 'Play'}
            disabled={!ready || !!error}
            onClick={toggle}
          >
            {playing ? <Pause size={18} /> : <Play size={18} />}
          </button>
          <input
            type="range"
            aria-label="Film act playhead"
            min={captured.start}
            max={captured.end}
            step={1 / captured.document.settings.fps}
            value={time}
            disabled={!ready || !!error}
            className="w-64"
            onChange={(event) => engineRef.current?.seek(Number(event.target.value))}
          />
          <span className="font-mono text-xs text-neutral-400">
            {formatRuntime(time - captured.start)} / {formatRuntime(captured.end - captured.start)}
          </span>
        </div>
        <p className="px-4 text-center text-[10px] text-neutral-500">
          Regenerated takes appear in Storyboard. Sync Film to include them, then reload this
          preview.
        </p>
        <ActPreviewRail
          projectId={projectId}
          playlist={playlist}
          currentClipId={currentClipId}
          loadedRevisionByClipId={loaded}
          failedClipIds={NO_FAILURES}
          submittingClipIds={submitting}
          newTakeHint="New storyboard take available — sync Film, then reload this preview"
          notice={notice}
          onSelect={select}
          onRegenerate={(clipId) => {
            setSubmitting((previous) => new Set(previous).add(clipId))
            void onRegenerate(clipId)
              .then((ok) => {
                if (!ok) setNotice({ clipId, text: 'Another submission is in flight. Try again.' })
              })
              .catch((cause) => setNotice({ clipId, text: (cause as Error).message }))
              .finally(() =>
                setSubmitting((previous) => {
                  const next = new Set(previous)
                  next.delete(clipId)
                  return next
                })
              )
          }}
        />
      </div>
    </div>
  )
}
