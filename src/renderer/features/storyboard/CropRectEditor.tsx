import { useCallback, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { CropRect } from '@shared/domain/scene-card'
import { Button, Dialog } from '../../ui/kit'
import { mediaUrl } from '../../lib/mediaUrl'

// Crop a single out of the approved master — the eyeline mechanism. The rect
// is ASPECT-LOCKED to the project aspect ratio because the crop becomes an
// i2v first frame; a mismatched crop would letterbox every clip of the setup.
// Normalized 0..1 coordinates, seeded from the LLM's proposed rect.

const MIN_NORM = 0.05
/** Below this output width the CU will read soft at video resolution. */
const SOFT_PX = 704

export function CropRectEditor({
  projectId,
  masterRevisionId,
  setupName,
  initialRect,
  /** Project aspect (width/height) the crop is locked to; null = free-form. */
  aspect,
  busy = false,
  onUse,
  onClose
}: {
  projectId: string
  masterRevisionId: string
  setupName: string
  initialRect: CropRect | null
  aspect: number | null
  busy?: boolean
  onUse: (rect: CropRect) => void
  onClose: () => void
}) {
  const [rect, setRect] = useState<CropRect>(
    initialRect ?? { x: 0.25, y: 0.25, width: 0.5, height: 0.5 }
  )
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const drag = useRef<
    | { mode: 'move'; startX: number; startY: number; origin: CropRect }
    | { mode: 'resize'; startX: number; startY: number; origin: CropRect }
    | null
  >(null)

  // Normalized height that keeps the crop's PIXEL aspect at `aspect`.
  const lockHeight = useCallback(
    (width: number) => {
      if (!aspect || !natural) return null
      return (width * natural.w) / (aspect * natural.h)
    },
    [aspect, natural]
  )

  const clampRect = useCallback(
    (r: CropRect): CropRect => {
      let width = Math.min(1, Math.max(MIN_NORM, r.width))
      let height = Math.min(1, Math.max(MIN_NORM, r.height))
      const locked = lockHeight(width)
      if (locked != null) {
        height = locked
        // A locked height can overflow the frame — shrink width to fit.
        if (height > 1) {
          width = width / height
          height = 1
        }
        if (height < MIN_NORM) height = MIN_NORM
      }
      const x = Math.min(1 - width, Math.max(0, r.x))
      const y = Math.min(1 - height, Math.max(0, r.y))
      return { x, y, width, height }
    },
    [lockHeight]
  )

  const toNorm = (e: ReactPointerEvent) => {
    const el = frameRef.current
    if (!el) return { dx: 0, dy: 0 }
    const box = el.getBoundingClientRect()
    return { dx: e.clientX / box.width, dy: e.clientY / box.height }
  }

  const onPointerDown = (mode: 'move' | 'resize') => (e: ReactPointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    const { dx, dy } = toNorm(e)
    drag.current = { mode, startX: dx, startY: dy, origin: rect }
  }

  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current
    if (!d) return
    const { dx, dy } = toNorm(e)
    const moveX = dx - d.startX
    const moveY = dy - d.startY
    if (d.mode === 'move') {
      setRect(clampRect({ ...d.origin, x: d.origin.x + moveX, y: d.origin.y + moveY }))
    } else {
      setRect(
        clampRect({
          ...d.origin,
          width: d.origin.width + moveX,
          height: d.origin.height + moveY
        })
      )
    }
  }

  const onPointerUp = () => {
    drag.current = null
  }

  const outPx = natural
    ? {
        w: Math.round(rect.width * natural.w),
        h: Math.round(rect.height * natural.h)
      }
    : null
  const soft = outPx != null && outPx.w < SOFT_PX

  return (
    <Dialog title={`Crop from master — ${setupName}`} onClose={onClose} size="lg">
      <div className="space-y-3">
        <div
          ref={frameRef}
          className="relative select-none overflow-hidden rounded-lg border border-white/[0.08] bg-black"
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        >
          <img
            src={mediaUrl(projectId, masterRevisionId)}
            alt="Approved master still"
            draggable={false}
            className="block max-h-[60vh] w-full object-contain"
            onLoad={(e) => {
              const img = e.currentTarget
              setNatural({ w: img.naturalWidth, h: img.naturalHeight })
              // Re-clamp once dimensions are known so the seed obeys the lock.
              setRect((r) => clampRect(r))
            }}
          />
          <div
            role="presentation"
            onPointerDown={onPointerDown('move')}
            className="absolute cursor-move border-2 border-accent bg-accent/10 shadow-[0_0_0_9999px_rgba(0,0,0,0.55)]"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`
            }}
          >
            <div
              role="presentation"
              onPointerDown={onPointerDown('resize')}
              className="absolute -bottom-1.5 -right-1.5 h-3.5 w-3.5 cursor-nwse-resize rounded-sm border border-white/60 bg-accent"
            />
          </div>
        </div>
        <div className="flex items-center gap-3 text-xs text-neutral-400">
          <span>
            Output{' '}
            <span className="text-neutral-200">
              {outPx ? `${outPx.w} × ${outPx.h}px` : '…'}
            </span>
            {aspect != null && ' · aspect-locked to the project format'}
          </span>
          {soft && (
            <span className="flex items-center gap-1 text-amber-300">
              <TriangleAlert size={12} aria-hidden /> May read soft at video
              resolution — crop wider or regenerate instead
            </span>
          )}
        </div>
        <p className="text-xs leading-relaxed text-neutral-500">
          Cropping the single out of the approved master guarantees the eyeline —
          it was already right in the master. The crop lands as a new attempt on
          this setup; approve it like any still.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={() => onUse(rect)}>
            Use crop
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
