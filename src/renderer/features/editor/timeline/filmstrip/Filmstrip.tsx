import { memo, useEffect, useState } from 'react'
import type { EditorClip } from '@shared/editor/document'
import { clipDuration } from '@shared/editor/query'
import { ipc } from '../../../../lib/ipc'

export interface FilmstripMeta {
  tileCount: number
  tileDurationSeconds: number
  tileWidth: number
  tileHeight: number
}

/** Hide the strip when tiles get narrower than this on screen (deep zoom-out). */
const MIN_TILE_SCREEN_PX = 14

// Module-level cache: revisions are immutable, sprites are generated once.
// First open of a large timeline requests dozens of sprites at once — the
// semaphore keeps main-process ffmpeg fan-out bounded.
const metaCache = new Map<string, Promise<FilmstripMeta | null>>()
const MAX_CONCURRENT_REQUESTS = 3
let active = 0
const queue: (() => void)[] = []

function acquireSlot(): Promise<void> {
  if (active < MAX_CONCURRENT_REQUESTS) {
    active++
    return Promise.resolve()
  }
  return new Promise((resolve) =>
    queue.push(() => {
      active++
      resolve()
    })
  )
}

function releaseSlot(): void {
  active--
  queue.shift()?.()
}

function getFilmstripMeta(projectId: string, revisionId: string): Promise<FilmstripMeta | null> {
  const existing = metaCache.get(revisionId)
  if (existing) return existing
  const promise = (async () => {
    await acquireSlot()
    try {
      return await ipc.getFilmstrip({ projectId, revisionId })
    } catch (error) {
      console.warn('[filmstrip] unavailable', revisionId, error)
      return null
    } finally {
      releaseSlot()
    }
  })()
  metaCache.set(revisionId, promise)
  return promise
}

/**
 * Filmstrip layer for a video clip (RF-EDIT W3): fixed-geometry tiles from the
 * revision's sprite, positioned through sourceIn/speed so trims and slips
 * shift the imagery like a real NLE.
 */
export const Filmstrip = memo(function Filmstrip({
  clip,
  projectId,
  pxPerSecond
}: {
  clip: Extract<EditorClip, { kind: 'video' }>
  projectId: string
  pxPerSecond: number
}) {
  const [meta, setMeta] = useState<FilmstripMeta | null>(null)
  useEffect(() => {
    let disposed = false
    void getFilmstripMeta(projectId, clip.source.revisionId).then((result) => {
      if (!disposed) setMeta(result)
    })
    return () => {
      disposed = true
    }
  }, [projectId, clip.source.revisionId])

  if (!meta) return null
  const tileScreenPx = (meta.tileDurationSeconds / clip.speed) * pxPerSecond
  if (tileScreenPx < MIN_TILE_SCREEN_PX) return null

  const clipWidthPx = clipDuration(clip) * pxPerSecond
  const spriteUrl = `falmm-media://filmstrip/${projectId}/${clip.source.revisionId}`
  const firstTile = Math.max(0, Math.floor(clip.sourceIn / meta.tileDurationSeconds))
  const lastTile = Math.min(
    meta.tileCount - 1,
    Math.ceil(clip.sourceOut / meta.tileDurationSeconds) - 1
  )

  const tiles: React.ReactNode[] = []
  for (let k = firstTile; k <= lastTile; k++) {
    const leftPx = ((k * meta.tileDurationSeconds - clip.sourceIn) / clip.speed) * pxPerSecond
    if (leftPx > clipWidthPx) break
    tiles.push(
      <div
        key={k}
        className="absolute inset-y-0"
        style={{
          left: leftPx,
          width: tileScreenPx,
          backgroundImage: `url("${spriteUrl}")`,
          backgroundPosition: `${-k * meta.tileWidth}px 0`,
          backgroundSize: `${meta.tileCount * meta.tileWidth}px 100%`
        }}
      />
    )
  }

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden opacity-70" aria-hidden>
      {tiles}
    </div>
  )
})
