import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { ActPlaylistEntry } from '@shared/util/act-playlist'
import { entryIndexByClipId } from '@shared/util/act-playlist'
import { mediaUrl, thumbUrl } from '../../lib/mediaUrl'

// The Preview Act video surface: a double-buffered <video> pair. The next clip
// preloads in the hidden element while the visible one plays, and swap happens
// on ended — so the chain is near-gapless without a compositor.
//
// Sources are assigned IMPERATIVELY via refs, never through React props: the
// playlist prop refreshes whenever a take lands (projectStore refreshes the
// snapshot on every clip-video landing), and a re-render must not touch a
// playing element's src. A landed take is picked up the next time the playhead
// ENTERS its clip — entry resolution always reads the latest playlist from a
// ref at swap time. The on-screen clip is never restarted automatically; the
// overlay offers an explicit "Play new take" instead (via jumpTo).

export interface ActPreviewPlayerHandle {
  /** Enter a clip from its start — also how "Play new take" reloads in place. */
  jumpTo: (clipId: string) => void
  next: () => void
  prev: () => void
  replay: () => void
}

export interface OverlayAudio {
  url: string
  /** Drop the take's native audio to 0.3 while this VO plays. */
  duckNative?: boolean
}

interface ActPreviewPlayerProps {
  projectId: string
  playlist: readonly ActPlaylistEntry[]
  playing: boolean
  currentClipId: string | null
  onCurrentClipChange: (clipId: string) => void
  onActEnd: () => void
  onEntryError: (clipId: string) => void
  /** What revision the surface actually has loaded per clip (null = still/empty). */
  onLoadedRevision: (clipId: string, revisionId: string | null) => void
  /** assetId → playable URL for slot replacement audio; null when unknown. */
  resolveReplacementUrl: (assetId: string) => string | null
  /** Per-clip VO overlay (fed by the monologue feature; unused until then). */
  overlayAudioForClip?: (clipId: string) => OverlayAudio | null
}

type Buffer = 'a' | 'b'

const DUCKED_VOLUME = 0.3
const ERROR_ADVANCE_MS = 1000

interface StillTimer {
  timeout: ReturnType<typeof setTimeout> | null
  remainingMs: number
  startedAt: number
}

export const ActPreviewPlayer = forwardRef<ActPreviewPlayerHandle, ActPreviewPlayerProps>(
  function ActPreviewPlayer(props, handleRef) {
    const { projectId } = props
    const videoA = useRef<HTMLVideoElement>(null)
    const videoB = useRef<HTMLVideoElement>(null)
    const replacementAudio = useRef<HTMLAudioElement>(null)
    const voAudio = useRef<HTMLAudioElement>(null)

    /** Which buffer is on screen; null = a still/empty entry is showing. */
    const [front, setFront] = useState<Buffer | null>(null)
    const frontRef = useRef<Buffer | null>(null)
    /** What each buffer has loaded — swap only reassigns src when this differs. */
    const loadedUrl = useRef<{ a: string | null; b: string | null }>({ a: null, b: null })

    const playlistRef = useRef(props.playlist)
    useEffect(() => {
      playlistRef.current = props.playlist
    }, [props.playlist])
    // Same freshness contract as playlistRef: a still-timer advance runs in the
    // closure of the render that armed it, and must not miss VO that landed since.
    const overlayAudioRef = useRef(props.overlayAudioForClip)
    useEffect(() => {
      overlayAudioRef.current = props.overlayAudioForClip
    }, [props.overlayAudioForClip])
    const playingRef = useRef(props.playing)
    const currentClipIdRef = useRef<string | null>(null)
    const stillTimer = useRef<StillTimer | null>(null)
    const errorTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    /** Rendered still/empty entry — state so the <img>/title card re-renders. */
    const [stillEntry, setStillEntry] = useState<ActPlaylistEntry | null>(null)

    const bufferEl = (buffer: Buffer) => (buffer === 'a' ? videoA : videoB).current

    const clearTimers = () => {
      if (stillTimer.current?.timeout) clearTimeout(stillTimer.current.timeout)
      stillTimer.current = null
      if (errorTimer.current) clearTimeout(errorTimer.current)
      errorTimer.current = null
    }

    const stopAudio = () => {
      for (const el of [replacementAudio.current, voAudio.current]) {
        if (!el) continue
        el.pause()
        el.removeAttribute('src')
      }
    }

    const startStillTimer = (ms: number) => {
      stillTimer.current = {
        timeout: playingRef.current ? setTimeout(() => advance(1), ms) : null,
        remainingMs: ms,
        startedAt: performance.now()
      }
    }

    const pauseStillTimer = () => {
      const timer = stillTimer.current
      if (!timer?.timeout) return
      clearTimeout(timer.timeout)
      timer.timeout = null
      timer.remainingMs = Math.max(0, timer.remainingMs - (performance.now() - timer.startedAt))
    }

    const resumeStillTimer = () => {
      const timer = stillTimer.current
      if (!timer || timer.timeout) return
      timer.startedAt = performance.now()
      timer.timeout = setTimeout(() => advance(1), timer.remainingMs)
    }

    /** A playback failure never stops the run — badge it and move on. */
    const failAndAdvance = (clipId: string) => {
      props.onEntryError(clipId)
      if (errorTimer.current) clearTimeout(errorTimer.current)
      errorTimer.current = setTimeout(() => {
        if (currentClipIdRef.current === clipId) advance(1)
      }, ERROR_ADVANCE_MS)
    }

    const preloadNextVideo = (afterIndex: number, into: Buffer) => {
      const nextVideo = playlistRef.current
        .slice(afterIndex + 1)
        .find((e) => e.kind === 'video' && e.videoRevisionId)
      const el = bufferEl(into)
      if (!nextVideo?.videoRevisionId || !el) return
      const url = mediaUrl(projectId, nextVideo.videoRevisionId)
      if (loadedUrl.current[into] === url) return
      el.pause()
      el.muted = true
      el.src = url
      el.load()
      loadedUrl.current[into] = url
    }

    const enterEntry = (index: number) => {
      const entry = playlistRef.current[index]
      if (!entry) return
      clearTimers()
      stopAudio()
      currentClipIdRef.current = entry.clipId
      props.onCurrentClipChange(entry.clipId)

      const vo = overlayAudioRef.current?.(entry.clipId) ?? null

      if (entry.kind === 'video' && entry.videoRevisionId) {
        setStillEntry(null)
        const standby: Buffer = frontRef.current === 'a' ? 'b' : 'a'
        const el = bufferEl(standby)
        if (!el) return
        const url = mediaUrl(projectId, entry.videoRevisionId)
        // The take-pickup point: the URL comes from the LATEST playlist, so a
        // take that landed after this buffer preloaded reassigns the src here.
        if (loadedUrl.current[standby] !== url) {
          el.src = url
          el.load()
          loadedUrl.current[standby] = url
        } else {
          el.currentTime = 0
        }
        el.muted = entry.audioMode === 'muted' || entry.audioMode === 'replacement'
        el.volume = vo?.duckNative ? DUCKED_VOLUME : 1
        const previousFront = frontRef.current
        frontRef.current = standby
        setFront(standby)
        // Silence the outgoing buffer, then reuse it for the preload.
        if (previousFront) {
          const old = bufferEl(previousFront)
          old?.pause()
          if (old) old.muted = true
        }
        if (playingRef.current) {
          void el.play().catch(() => failAndAdvance(entry.clipId))
        }
        props.onLoadedRevision(entry.clipId, entry.videoRevisionId)
        if (previousFront) preloadNextVideo(index, previousFront)

        if (
          (entry.audioMode === 'replacement' || entry.audioMode === 'mix') &&
          entry.replacementAudioAssetId
        ) {
          const replacementUrl = props.resolveReplacementUrl(entry.replacementAudioAssetId)
          const audio = replacementAudio.current
          if (replacementUrl && audio) {
            audio.src = replacementUrl
            audio.currentTime = 0
            if (playingRef.current) void audio.play().catch(() => undefined)
          }
        }
      } else {
        // Still / empty: hide both videos and hold on a timer.
        frontRef.current = null
        setFront(null)
        setStillEntry(entry)
        for (const buffer of ['a', 'b'] as const) {
          const el = bufferEl(buffer)
          el?.pause()
          if (el) el.muted = true
        }
        props.onLoadedRevision(entry.clipId, null)
        startStillTimer(entry.plannedSeconds * 1000)
      }

      if (vo && voAudio.current) {
        voAudio.current.src = vo.url
        voAudio.current.currentTime = 0
        if (playingRef.current) void voAudio.current.play().catch(() => undefined)
      }
    }

    const advance = (delta: -1 | 1) => {
      const list = playlistRef.current
      if (list.length === 0) return
      const at = currentClipIdRef.current
        ? entryIndexByClipId(list, currentClipIdRef.current)
        : -1
      // Current clip vanished (act revised mid-preview): re-anchor at the start.
      const next = at === -1 ? 0 : at + delta
      if (next >= list.length) {
        clearTimers()
        stopAudio()
        const el = frontRef.current ? bufferEl(frontRef.current) : null
        el?.pause()
        props.onActEnd()
        return
      }
      enterEntry(Math.max(0, next))
    }

    const handleMediaEnded = (buffer: Buffer) => {
      if (frontRef.current !== buffer) return
      advance(1)
    }

    const handleMediaError = (buffer: Buffer) => {
      // Standby preload errors surface when the buffer becomes front and
      // play() rejects — only the on-screen buffer's error acts now.
      if (frontRef.current !== buffer || !currentClipIdRef.current) return
      failAndAdvance(currentClipIdRef.current)
    }

    useImperativeHandle(handleRef, () => ({
      jumpTo: (clipId: string) => {
        const at = entryIndexByClipId(playlistRef.current, clipId)
        if (at >= 0) enterEntry(at)
      },
      next: () => advance(1),
      prev: () => advance(-1),
      replay: () => enterEntry(0)
    }))

    // Play/pause everything in lockstep with the transport.
    useEffect(() => {
      playingRef.current = props.playing
      const frontEl = frontRef.current ? bufferEl(frontRef.current) : null
      if (props.playing) {
        if (frontEl) {
          void frontEl.play().catch(() => {
            if (currentClipIdRef.current) failAndAdvance(currentClipIdRef.current)
          })
        }
        resumeStillTimer()
        for (const el of [replacementAudio.current, voAudio.current]) {
          if (el?.getAttribute('src')) void el.play().catch(() => undefined)
        }
      } else {
        frontEl?.pause()
        pauseStillTimer()
        replacementAudio.current?.pause()
        voAudio.current?.pause()
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.playing])

    // Enter the first entry once on mount; everything after rides events.
    useEffect(() => {
      const elements = [videoA.current, videoB.current]
      enterEntry(0)
      return () => {
        clearTimers()
        stopAudio()
        for (const el of elements) el?.pause()
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const videoClass = (buffer: Buffer) =>
      `absolute inset-0 h-full w-full object-contain ${front === buffer ? 'opacity-100' : 'pointer-events-none opacity-0'}`

    return (
      <div className="relative min-h-0 flex-1 bg-black">
        <video
          ref={videoA}
          preload="auto"
          playsInline
          className={videoClass('a')}
          onEnded={() => handleMediaEnded('a')}
          onError={() => handleMediaError('a')}
        />
        <video
          ref={videoB}
          preload="auto"
          playsInline
          className={videoClass('b')}
          onEnded={() => handleMediaEnded('b')}
          onError={() => handleMediaError('b')}
        />
        {front === null && stillEntry && (
          <div className="absolute inset-0 flex items-center justify-center">
            {stillEntry.kind === 'still' && stillEntry.imageRevisionId ? (
              <img
                src={thumbUrl(projectId, stillEntry.imageRevisionId)}
                alt=""
                draggable={false}
                className="h-full w-full object-contain"
              />
            ) : (
              <div className="px-8 text-center">
                <p className="text-lg text-neutral-200">
                  {stillEntry.clipTitle || 'Untitled clip'}
                </p>
                <p className="mt-1 text-xs text-neutral-500">
                  {stillEntry.sceneTitle} · no image yet
                </p>
              </div>
            )}
          </div>
        )}
        <audio ref={replacementAudio} className="hidden" />
        <audio ref={voAudio} className="hidden" />
      </div>
    )
  }
)
