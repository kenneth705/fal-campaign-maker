import { useEffect, useState } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  MessageSquareText,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Sparkles
} from 'lucide-react'
import type { StoryboardClip } from '@shared/domain/storyboard'
import type { GenerationJob } from '@shared/domain/jobs'
import { isJobActive } from '../generation/queueStore'
import { EffectiveModelChip } from '../models/EffectiveModelChip'
import { mediaUrl, thumbUrl } from '../../lib/mediaUrl'
import {
  clipQcForSlot,
  clipQcForSetup,
  clipQcForStoryboardClip,
  isClipQcAttention,
  EMPTY_CLIP_QC_RESULTS,
  useClipQcStore
} from './clipQcStore'
import { coverageRowForClip, useCoverageStore } from './coverageStore'

/** Marks a drag as one of OUR cards. Drop targets on the board check for it, so
 *  a file dragged in from Finder can never be consumed as a clip reorder. */
export const CLIP_DRAG_TYPE = 'application/x-falmm-clip'

/** True when this drag started on a board card (types are readable during
 *  dragover; the data itself is not). */
export function isClipDrag(dataTransfer: DataTransfer | null): boolean {
  return dataTransfer ? Array.from(dataTransfer.types).includes(CLIP_DRAG_TYPE) : false
}

// One draft clip on the board. Thumb area mirrors Gen Space's ClipCard states:
// placeholder → image-job overlay → thumbnail; post-apply it also carries the
// applied badge, inline video playback (bottom-left Play, like Gen Space), and
// the generate/regenerate action (bottom-right — Sparkles/RefreshCw, NEVER a
// Play icon: play means play).

export function StoryboardClipCard({
  projectId,
  clip,
  setupCode = null,
  selected,
  applied,
  slotId,
  videoRevisionId,
  videoJob,
  imageNew = false,
  videoNew = false,
  onConfirm,
  onImageContextMenu,
  onSelect,
  onGenerateVideo,
  reorder,
  onInsertAfter,
  onBridge,
  onEditTransition
}: {
  projectId: string
  clip: StoryboardClip
  /** Coverage setup code (S1…) when this clip is in a scene card's ledger. */
  setupCode?: string | null
  selected: boolean
  /** True once the draft was applied and this clip's slot still exists. */
  applied: boolean
  /** The live slot behind this card, or null while the board is a draft. */
  slotId: string | null
  /** The applied slot's current video revision (null until a take exists). */
  videoRevisionId: string | null
  /** Latest video generation job for the applied slot, if any. */
  videoJob: GenerationJob | undefined
  /** Regenerated media awaiting review (item semantics: current ≠ confirmed). */
  imageNew?: boolean
  videoNew?: boolean
  /** Confirm the flagged media (video first when both are new). */
  onConfirm?: (media: 'image' | 'video') => void
  /** Right-click on the thumb — the board renders one shared context menu. */
  onImageContextMenu?: (e: React.MouseEvent) => void
  onSelect: () => void
  onGenerateVideo?: () => void
  /** Drag + keyboard reordering. Omitted where the board is not reorderable. */
  reorder?: {
    onDragStart: () => void
    /** Fires on drop AND on cancel — the board clears its drag identity here. */
    onDragEnd: () => void
    onDrop: (side: 'before' | 'after') => void
    onNudge: (direction: -1 | 1) => void
    canNudge: { earlier: boolean; later: boolean }
  }
  onInsertAfter?: () => void
  /** Insert a camera-move transition between this clip and the NEXT one.
   *  Only offered once both clips have generated videos to bridge. */
  onBridge?: () => void
  /** THIS clip is a transition: change its camera move / bridge model
   *  (frames are re-cut from the neighbors' current videos). */
  onEditTransition?: () => void
}) {
  const qcResults = useClipQcStore((s) => s.resultsByProject[projectId] ?? EMPTY_CLIP_QC_RESULTS)
  const coverageCards = useCoverageStore((s) => s.cards)
  const coverage = coverageRowForClip(coverageCards, clip.id)
  const setupId = coverage?.card.ledger.find((row) => row.clipId === clip.id)?.setupId
  const qcAttention = [...new Set([
    ...clipQcForStoryboardClip(qcResults, clip.id),
    ...clipQcForSlot(qcResults, slotId),
    ...clipQcForSetup(qcResults, setupId)
  ])].filter((row) => isClipQcAttention(row.status))
  const qcNeedsReview = qcAttention.length > 0 && qcAttention.every((row) => row.status === 'needs-approval')
  const imageActive = clip.imageStatus === 'queued' || clip.imageStatus === 'generating'
  const imageFailed = clip.imageStatus === 'failed'
  const videoActive = isJobActive(videoJob)
  const videoFailed = videoJob?.state === 'failed'
  const hasVideo = Boolean(videoRevisionId)
  const [playing, setPlaying] = useState(false)
  /** Which edge the pointer is over during a drag. Card-local so a dragover
   *  does not re-render the whole board. */
  const [dragOver, setDragOver] = useState<'before' | 'after' | null>(null)

  // A regenerated clip points at a new revision — stop the old preview.
  useEffect(() => setPlaying(false), [videoRevisionId])

  return (
    <div
      {...(reorder
        ? {
            draggable: true,
            onDragStart: (e: React.DragEvent) => {
              e.stopPropagation()
              e.dataTransfer.effectAllowed = 'move'
              // Our own marker: drop targets refuse anything without it, so a
              // Finder file dropped on the board is never read as a reorder.
              e.dataTransfer.setData(CLIP_DRAG_TYPE, clip.id)
              // Some drop targets outside the app read text/plain; give them the
              // id rather than letting the thumbnail's image URL travel.
              e.dataTransfer.setData('text/plain', clip.id)
              reorder.onDragStart()
            },
            // Fires for a completed drop AND a cancelled drag (Escape, dropped
            // outside) — without it a cancelled drag leaves a stale identity
            // that the next unrelated drop would consume.
            onDragEnd: () => {
              setDragOver(null)
              reorder.onDragEnd()
            },
            // preventDefault always (an unhandled file drop navigates the whole
            // window away), but only a drag carrying our marker gets an
            // insertion edge and a reorder.
            onDragOver: (e: React.DragEvent) => {
              e.preventDefault()
              e.stopPropagation()
              if (!isClipDrag(e.dataTransfer)) {
                e.dataTransfer.dropEffect = 'none'
                return
              }
              const rect = e.currentTarget.getBoundingClientRect()
              setDragOver(e.clientX - rect.left < rect.width / 2 ? 'before' : 'after')
            },
            onDragLeave: () => setDragOver(null),
            onDrop: (e: React.DragEvent) => {
              e.preventDefault()
              e.stopPropagation()
              const side = dragOver
              setDragOver(null)
              if (side && isClipDrag(e.dataTransfer)) reorder.onDrop(side)
            }
          }
        : {})}
      className={clsx(
        'rounded-xl transition-shadow',
        reorder && 'cursor-grab',
        dragOver === 'before' && 'ring-2 ring-accent/70 [box-shadow:-4px_0_0_0_rgb(138_84_235)]',
        dragOver === 'after' && 'ring-2 ring-accent/70 [box-shadow:4px_0_0_0_rgb(138_84_235)]'
      )}
    >
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect()
        }
        // Alt+arrows reorder. The cards are focusable, so drag alone would leave
        // keyboard users with no way to reorder at all.
        if (reorder && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          const direction = e.key === 'ArrowLeft' ? -1 : 1
          if (direction === -1 ? reorder.canNudge.earlier : reorder.canNudge.later) {
            e.preventDefault()
            reorder.onNudge(direction)
          }
        }
      }}
      className={clsx(
        'group glass-panel w-full cursor-pointer overflow-hidden text-left transition-colors',
        selected ? 'border-accent/70' : 'hover:border-white/20'
      )}
    >
      <div
        className="relative flex aspect-video items-center justify-center bg-black/40"
        onContextMenu={onImageContextMenu}
      >
        {videoRevisionId && playing ? (
          <video
            src={mediaUrl(projectId, videoRevisionId)}
            autoPlay
            onEnded={() => setPlaying(false)}
            // Media is natively draggable: without this the drag ghost is the raw
            // frame and dataTransfer carries a media URL instead of the clip id.
            draggable={false}
            className="h-full w-full object-cover"
          />
        ) : clip.imageAssetRevisionId ? (
          <img
            src={thumbUrl(projectId, clip.imageAssetRevisionId)}
            alt=""
            draggable={false}
            className="h-full w-full object-cover"
            loading="lazy"
          />
        ) : imageActive ? null : (
          <Sparkles size={18} className="text-neutral-700" aria-hidden />
        )}
        {imageActive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/60">
            <Loader2 size={18} className="animate-spin text-accent" aria-hidden />
            <span className="text-[11px] text-neutral-300">{clip.imageStatus}</span>
          </div>
        )}
        {imageFailed && !videoActive && (
          <div className="absolute inset-0 flex items-center justify-center gap-1.5 bg-red-950/50 text-red-300">
            <AlertTriangle size={14} aria-hidden />
            <span className="text-[11px]">image failed</span>
          </div>
        )}
        {videoActive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/60">
            <Loader2 size={18} className="animate-spin text-accent" aria-hidden />
            <span className="text-[11px] text-neutral-300">video · {videoJob?.state}</span>
          </div>
        )}
        {videoFailed && (
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-red-950/70 py-0.5 text-red-300">
            <AlertTriangle size={11} aria-hidden />
            <span className="text-[10px]">video failed</span>
          </div>
        )}
        {!playing && (applied || imageNew || videoNew) && (
          <span className="absolute right-1.5 top-1.5 flex items-center gap-1">
            {(imageNew || videoNew) && (
              <>
                {onConfirm && (
                  <button
                    type="button"
                    aria-label="Confirm this media as reviewed"
                    title={`Confirm the new ${videoNew ? 'take' : 'image'} as reviewed`}
                    onClick={(e) => {
                      e.stopPropagation()
                      onConfirm(videoNew ? 'video' : 'image')
                    }}
                    className="rounded-full bg-black/70 p-1 text-white opacity-0 transition-opacity hover:bg-black/90 focus-visible:opacity-100 group-hover:opacity-100"
                  >
                    <Check size={11} aria-hidden />
                  </button>
                )}
                <span
                  title={
                    imageNew && videoNew
                      ? 'New image and new take since you last confirmed'
                      : imageNew
                        ? 'New image since you last confirmed'
                        : 'New take since you last confirmed'
                  }
                  className="rounded-full bg-amber-500/90 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-black"
                >
                  new
                </span>
              </>
            )}
            {applied && (
              <span className="flex items-center gap-0.5 rounded-full bg-accent/80 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-white">
                <Check size={9} aria-hidden /> applied
              </span>
            )}
          </span>
        )}
        {onInsertAfter && !playing && (
          <button
            type="button"
            aria-label="Insert a new clip after this one"
            title="Insert a new clip after this one"
            onClick={(e) => {
              e.stopPropagation()
              onInsertAfter()
            }}
            className="absolute left-1.5 top-1.5 rounded-full bg-black/70 p-1 text-white opacity-0 transition-opacity hover:bg-black/90 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <Plus size={11} aria-hidden />
          </button>
        )}
        {onBridge && !playing && (
          <button
            type="button"
            aria-label="Add a camera-move transition to the next clip"
            title="Add a camera-move transition to the next clip"
            onClick={(e) => {
              e.stopPropagation()
              onBridge()
            }}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-full bg-black/70 p-1 text-white opacity-0 transition-opacity hover:bg-black/90 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <ArrowRightLeft size={11} aria-hidden />
          </button>
        )}
        {onEditTransition && !playing && (
          <button
            type="button"
            aria-label="Change this transition's camera move"
            title="Change this transition — new camera move or model, frames re-cut from the current neighbor videos"
            onClick={(e) => {
              e.stopPropagation()
              onEditTransition()
            }}
            className="absolute left-1.5 top-1/2 -translate-y-1/2 rounded-full bg-black/70 p-1 text-white opacity-0 transition-opacity hover:bg-black/90 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <Pencil size={11} aria-hidden />
          </button>
        )}
        {hasVideo && !videoActive && (
          <button
            type="button"
            aria-label={playing ? 'Pause the clip video' : 'Play the clip video'}
            title={playing ? 'Pause' : 'Play video'}
            onClick={(e) => {
              e.stopPropagation()
              setPlaying((p) => !p)
            }}
            className={clsx(
              'absolute bottom-1.5 left-1.5 rounded-full bg-black/70 p-1.5 text-white transition-opacity hover:bg-black/90',
              playing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            )}
          >
            {playing ? <Pause size={12} aria-hidden /> : <Play size={12} aria-hidden />}
          </button>
        )}
        {onGenerateVideo && !videoActive && (
          <button
            type="button"
            aria-label={
              hasVideo ? 'Regenerate video for this clip' : 'Generate video for this clip'
            }
            title={hasVideo ? 'Regenerate video (new take; old one is kept)' : 'Generate video'}
            onClick={(e) => {
              e.stopPropagation()
              onGenerateVideo()
            }}
            className="absolute bottom-1.5 right-1.5 rounded-full bg-black/70 p-1.5 text-white opacity-0 transition-opacity hover:bg-black/90 group-hover:opacity-100"
          >
            {hasVideo ? <RefreshCw size={12} aria-hidden /> : <Sparkles size={12} aria-hidden />}
          </button>
        )}
      </div>
      <div className="space-y-1 px-2.5 py-2">
        <div className="flex items-center gap-1">
          {setupCode && (
            <span
              title={`Coverage setup ${setupCode} — this clip starts from that setup's still`}
              className="shrink-0 rounded border border-accent/40 bg-accent/15 px-1 text-[9px] font-medium leading-4 text-purple-200"
            >
              {setupCode}
            </span>
          )}
          <p className="min-w-0 flex-1 truncate text-xs text-neutral-200">
            {clip.title || 'Untitled clip'}
          </p>
          {reorder && (
            <span className="flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              <button
                type="button"
                aria-label="Move clip earlier"
                title="Move earlier (⌥←)"
                disabled={!reorder.canNudge.earlier}
                onClick={(e) => {
                  e.stopPropagation()
                  reorder.onNudge(-1)
                }}
                className="rounded p-0.5 text-neutral-400 hover:bg-white/[0.08] hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
              >
                <ChevronLeft size={12} aria-hidden />
              </button>
              <button
                type="button"
                aria-label="Move clip later"
                title="Move later (⌥→)"
                disabled={!reorder.canNudge.later}
                onClick={(e) => {
                  e.stopPropagation()
                  reorder.onNudge(1)
                }}
                className="rounded p-0.5 text-neutral-400 hover:bg-white/[0.08] hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
              >
                <ChevronRight size={12} aria-hidden />
              </button>
            </span>
          )}
        </div>
        <p className="line-clamp-2 text-[11px] leading-snug text-neutral-500">{clip.videoPrompt}</p>
        {clip.dialogue && (
          <p className="flex items-center gap-1 text-[10px] italic text-neutral-500">
            <MessageSquareText size={9} className="shrink-0" aria-hidden />
            <span className="line-clamp-1">{clip.dialogue.split('\n')[0]}</span>
          </p>
        )}
        {clip.monologue && (
          <p className="text-[10px] italic text-neutral-500">
            <span className="line-clamp-1">{clip.monologue.split('\n')[0]}</span>
          </p>
        )}
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          <span className="rounded bg-black/70 px-1 py-0.5 text-[8px] uppercase tracking-wide text-neutral-400">
            {clip.imageRole === 'first-frame' ? 'first frame' : 'reference'}
          </span>
          {clip.durationSeconds != null && (
            <span className="rounded bg-black/70 px-1 py-0.5 font-meta text-[9px] text-neutral-400">
              {clip.durationSeconds}s
            </span>
          )}
          {clip.entityTags.map((tag) => (
            <span
              key={`${tag.entityType}:${tag.name}`}
              title={tag.entityId ? undefined : 'No matching entity in the library'}
              className={clsx(
                'rounded-full border px-1.5 py-0 text-[9px]',
                tag.entityId
                  ? 'border-white/[0.12] text-neutral-400'
                  : 'border-yellow-700/50 text-yellow-500/80'
              )}
            >
              {tag.name}
            </span>
          ))}
        </div>
        {qcAttention.length > 0 && (
          <span
            title={qcAttention.map((row) => `${row.targetKind}: ${row.status}${row.critique || row.errorMessage ? ` — ${row.critique || row.errorMessage}` : ''}`).join('\n')}
            className={clsx(
              'inline-block rounded bg-black/70 px-1 text-[9px]',
              qcNeedsReview ? 'text-amber-400' : 'text-red-400'
            )}
          >
            QC
          </span>
        )}
        {slotId && (
          // Its own line: which model generates this clip is decided by a
          // closest-wins chain, and the tag row is already the densest part.
          <div className="pt-0.5">
            <EffectiveModelChip target={{ kind: 'slot', slotId }} compact />
          </div>
        )}
      </div>
    </div>
    </div>
  )
}
