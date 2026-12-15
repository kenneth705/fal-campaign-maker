import { memo, useCallback, useRef } from 'react'
import { hexToRgba } from '@shared/domain/character-colors'
import type { EditorClip } from '@shared/editor/document'
import { clipDuration } from '@shared/editor/query'
import { isJobActive, useQueueStore } from '../../generation/queueStore'
import { useEditor, useEditorStore } from '../store/context'
import { thumbUrl } from '../../../lib/mediaUrl'
import { AudioWaveform } from './waveform/AudioWaveform'
import { Filmstrip } from './filmstrip/Filmstrip'

const KIND_CLASSES = {
  video: 'bg-indigo-500/25 border-indigo-400/50 hover:bg-indigo-500/35',
  image: 'bg-sky-500/25 border-sky-400/50 hover:bg-sky-500/35',
  audio: 'bg-emerald-500/25 border-emerald-400/50 hover:bg-emerald-500/35',
  text: 'bg-violet-500/25 border-violet-400/50 hover:bg-violet-500/35',
  placeholder: 'border-dashed border-neutral-500/70 bg-neutral-700/20 hover:bg-neutral-700/30'
}

export const ClipView = memo(function ClipView({
  clip,
  pxPerSecond,
  label,
  tint,
  projectId,
  scrollRef,
  onPointerDown,
  onDoubleClick,
  onContextMenu
}: {
  clip: EditorClip
  pxPerSecond: number
  label: string
  /** Character color (#rrggbb) — overrides the kind hue at the same alphas. */
  tint?: string | null
  projectId: string
  scrollRef: React.RefObject<HTMLDivElement | null>
  onPointerDown?: (event: React.PointerEvent, clip: EditorClip) => void
  onDoubleClick?: (clip: EditorClip) => void
  onContextMenu?: (event: React.MouseEvent, clip: EditorClip) => void
}) {
  const selected = useEditor((state) => state.session.selection.has(clip.id))
  const binding = useEditor((state) => state.bindings.get(clip.id))
  const generating = useQueueStore((state) =>
    binding ? isJobActive(state.jobForOwner(binding.slotId)) : false
  )
  const duration = clipDuration(clip)
  const width = Math.max(2, duration * pxPerSecond)
  const left = clip.timelineStart * pxPerSecond

  const fadeIn =
    clip.kind === 'video' || clip.kind === 'image'
      ? clip.videoFadeIn
      : clip.kind === 'audio'
        ? clip.fadeIn
        : 0
  const fadeOut =
    clip.kind === 'video' || clip.kind === 'image'
      ? clip.videoFadeOut
      : clip.kind === 'audio'
        ? clip.fadeOut
        : 0

  return (
    <div
      data-clip-id={clip.id}
      onPointerDown={(event) => onPointerDown?.(event, clip)}
      onDoubleClick={() => onDoubleClick?.(clip)}
      onContextMenu={(event) => onContextMenu?.(event, clip)}
      className={`absolute top-1 bottom-1 select-none overflow-hidden rounded border text-[11px] leading-tight text-neutral-100 ${KIND_CLASSES[clip.kind]} ${
        selected ? 'ring-2 ring-white/80' : ''
      } ${clip.kind === 'audio' && clip.muted ? 'opacity-40' : ''}`}
      style={{
        left,
        width,
        // Inline styles beat the Tailwind kind classes, so a character tint
        // replaces the hue while keeping the card's alpha treatment.
        ...(tint
          ? { backgroundColor: hexToRgba(tint, 0.25), borderColor: hexToRgba(tint, 0.5) }
          : {})
      }}
      title={label}
    >
      {clip.kind === 'video' ? (
        <Filmstrip clip={clip} projectId={projectId} pxPerSecond={pxPerSecond} />
      ) : null}
      {clip.kind === 'image' ? (
        // A still is its own filmstrip: one thumbnail tiled across the clip.
        <div
          className="pointer-events-none absolute inset-0 bg-repeat-x"
          style={{
            backgroundImage: `url(${thumbUrl(projectId, clip.source.revisionId)})`,
            backgroundSize: 'auto 100%'
          }}
          aria-hidden
        />
      ) : null}
      {clip.kind === 'audio' ? (
        <AudioWaveform
          clip={clip}
          projectId={projectId}
          pxPerSecond={pxPerSecond}
          scrollRef={scrollRef}
        />
      ) : null}

      {/* Fade ramps (fades are timeline seconds — scheduler compares local time). */}
      {fadeIn > 0 ? <FadeShade side="in" px={fadeIn * pxPerSecond} /> : null}
      {fadeOut > 0 ? <FadeShade side="out" px={fadeOut * pxPerSecond} /> : null}

      {/* Label row — gradient backing keeps text readable over the filmstrip. */}
      <div className="pointer-events-none relative flex items-center gap-1 bg-gradient-to-b from-black/55 to-transparent px-1.5 py-0.5">
        {generating ? (
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-fuchsia-400" title="Generating…" />
        ) : null}
        {binding?.pinned ? <span title="Pinned take">📌</span> : null}
        {clip.linkId !== null ? <span className="opacity-60" title="Linked A/V">⛓</span> : null}
        {clip.kind === 'audio' && clip.muted ? <span title="Muted — not audible">🔇</span> : null}
        {clip.kind === 'text' ? (
          <span
            className="shrink-0 rounded-sm bg-violet-400/30 px-0.5 text-[9px] font-bold uppercase"
            title={clip.role === 'caption' ? 'Caption' : 'Title'}
          >
            {clip.role === 'caption' ? 'CC' : 'T'}
          </span>
        ) : null}
        <span className="truncate drop-shadow">{label}</span>
      </div>
      {clip.kind === 'placeholder' ? (
        <div className="pointer-events-none mt-0.5 truncate px-1.5 text-[10px] italic text-neutral-400">
          no video yet
        </div>
      ) : null}

      {(clip.kind === 'video' || clip.kind === 'audio') && width > 40 ? (
        <>
          <FadeHandle clip={clip} side="in" pxPerSecond={pxPerSecond} />
          <FadeHandle clip={clip} side="out" pxPerSecond={pxPerSecond} />
        </>
      ) : null}

      {/* Trim handles — the gesture machine classifies via data-edge. */}
      <div data-edge="start" className="absolute inset-y-0 left-0 w-1.5 cursor-col-resize hover:bg-white/30" />
      <div data-edge="end" className="absolute inset-y-0 right-0 w-1.5 cursor-col-resize hover:bg-white/30" />
    </div>
  )
})

/** Translucent wedge visualizing a fade window. */
function FadeShade({ side, px }: { side: 'in' | 'out'; px: number }) {
  const width = Math.max(2, px)
  return (
    <div
      className="pointer-events-none absolute inset-y-0"
      style={{
        [side === 'in' ? 'left' : 'right']: 0,
        width,
        background:
          side === 'in'
            ? 'linear-gradient(to right, rgba(0,0,0,0.55), transparent)'
            : 'linear-gradient(to left, rgba(0,0,0,0.55), transparent)'
      }}
      aria-hidden
    />
  )
}

/**
 * Draggable fade dot at a top corner: horizontal drag sets the fade duration
 * (transient setClipProps re-derived from gestureBase → one undo entry).
 */
function FadeHandle({
  clip,
  side,
  pxPerSecond
}: {
  clip: Extract<EditorClip, { kind: 'video' | 'audio' }>
  side: 'in' | 'out'
  pxPerSecond: number
}) {
  const store = useEditorStore()
  const startRef = useRef<{ pointerId: number; clientX: number; base: number } | null>(null)

  const currentFade =
    clip.kind === 'video'
      ? side === 'in'
        ? clip.videoFadeIn
        : clip.videoFadeOut
      : side === 'in'
        ? clip.fadeIn
        : clip.fadeOut

  const onPointerDown = useCallback(
    (event: React.PointerEvent) => {
      if (event.button !== 0) return
      event.stopPropagation()
      event.preventDefault()
      ;(event.target as HTMLElement).setPointerCapture(event.pointerId)
      startRef.current = { pointerId: event.pointerId, clientX: event.clientX, base: currentFade }
    },
    [currentFade]
  )

  const onPointerMove = useCallback(
    (event: React.PointerEvent) => {
      const start = startRef.current
      if (!start || event.pointerId !== start.pointerId) return
      // Fades are timeline seconds (scheduler compares clip-local time).
      const deltaSeconds =
        ((event.clientX - start.clientX) / pxPerSecond) * (side === 'in' ? 1 : -1)
      const next = Math.min(clipDuration(clip), Math.max(0, start.base + deltaSeconds))
      const field =
        clip.kind === 'video'
          ? side === 'in'
            ? 'videoFadeIn'
            : 'videoFadeOut'
          : side === 'in'
            ? 'fadeIn'
            : 'fadeOut'
      try {
        store.getState().transient({ type: 'setClipProps', clipId: clip.id, [field]: next })
      } catch {
        // clamp refusal — hold last valid frame
      }
    },
    [store, clip, side, pxPerSecond]
  )

  const end = useCallback(
    (event: React.PointerEvent) => {
      if (!startRef.current || event.pointerId !== startRef.current.pointerId) return
      startRef.current = null
      store.getState().endGesture()
    },
    [store]
  )

  return (
    <div
      className={`absolute top-0 z-10 h-3 w-3 cursor-ew-resize rounded-bl-full rounded-br-full opacity-0 transition-opacity hover:opacity-100 ${
        side === 'in' ? 'left-1' : 'right-1'
      } ${currentFade > 0 ? 'opacity-60' : ''} bg-white/70`}
      title={`Fade ${side} — drag to adjust (${currentFade.toFixed(2)}s)`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={(event) => event.stopPropagation()}
    />
  )
}
