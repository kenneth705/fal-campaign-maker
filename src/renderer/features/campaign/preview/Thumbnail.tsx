import { clsx } from 'clsx'
import { ImageOff } from 'lucide-react'
import { useThumbnail } from './useThumbnail'
import { useCampaignStore } from '../campaignStore'
import { FontWarning } from './FontWarning'
import { useDesign } from './useDesign'
import { useDesignThumbnail } from './useDesignThumbnail'

export interface ThumbnailProps {
  documentId: string
  revision: number
  width: number
  height: number
  alt: string
  className?: string
}

/** Aspect-correct preview of one exact document revision. */
export function Thumbnail({ documentId, revision, width, height, alt, className }: ThumbnailProps) {
  const lookup = useDesign(documentId, revision)
  const thumb = useThumbnail(documentId, revision, lookup.kind === 'design' || lookup.kind === 'loading')
  const projectId = useCampaignStore((s) => s.projectId)
  // HyperFrames design documents: the settled static frame, captured once in
  // main (hidden Chromium window) and cached per revision — no live iframe.
  const design = useDesignThumbnail(projectId, documentId, revision, lookup.kind === 'design')
  if (lookup.kind === 'design') {
    return (
      <div
        className={clsx('relative w-full overflow-hidden rounded-md bg-black/40', className)}
        style={{ aspectRatio: `${width} / ${height}` }}
        data-testid="design-thumbnail"
        data-document-id={documentId}
      >
        {design.kind === 'pending' && (
          <div className="absolute inset-0 animate-pulse bg-white/[0.05]" aria-label="Preview loading" role="img" />
        )}
        {design.kind === 'ready' && (
          <>
            <img src={design.url} alt={alt} className="absolute inset-0 h-full w-full object-contain" draggable={false} />
            {design.failedFonts.length > 0 && <FontWarning families={design.failedFonts} className="absolute bottom-1 left-1" />}
          </>
        )}
        {design.kind === 'error' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-2 text-center text-[11px] text-neutral-400">
            <ImageOff size={16} aria-hidden className="text-neutral-500" />
            <span>Preview unavailable: {design.message}</span>
          </div>
        )}
      </div>
    )
  }
  return (
    <div
      className={clsx('relative w-full overflow-hidden rounded-md bg-black/40', className)}
      style={{ aspectRatio: `${width} / ${height}` }}
    >
      {thumb.kind === 'pending' && (
        <div
          className="absolute inset-0 animate-pulse bg-white/[0.05]"
          aria-label="Preview loading"
          role="img"
        />
      )}
      {thumb.kind === 'ready' && (
        <>
          <img
            src={thumb.result.url}
            alt={alt}
            className="absolute inset-0 h-full w-full object-contain"
            draggable={false}
          />
          {thumb.result.missingFonts.length > 0 && (
            <FontWarning
              families={thumb.result.missingFonts}
              className="absolute bottom-1 left-1"
            />
          )}
        </>
      )}
      {(thumb.kind === 'error' || thumb.kind === 'unavailable') && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-2 text-center text-[11px] text-neutral-400">
          <ImageOff size={16} aria-hidden className="text-neutral-500" />
          <span>Preview unavailable: {thumb.kind === 'error' ? thumb.message : thumb.reason}</span>
        </div>
      )}
    </div>
  )
}
