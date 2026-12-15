/**
 * Preview of one exact document revision, picking the renderer by document
 * type: HyperFrames design documents play in HtmlPlayer; legacy WebGPU
 * compositions keep LivePlayer (video) / Thumbnail (still).
 */
import { HtmlPlayer } from './HtmlPlayer'
import { LivePlayer } from './LivePlayer'
import { Thumbnail } from './Thumbnail'
import { useDesign } from './useDesign'

export interface DocumentPreviewProps {
  projectId: string
  documentId: string
  revision: number
  width: number
  height: number
  video: boolean
  alt: string
}

export function DocumentPreview({ projectId, documentId, revision, width, height, video, alt }: DocumentPreviewProps) {
  const lookup = useDesign(documentId, revision, projectId)
  if (lookup.kind === 'loading') {
    return (
      <div
        className="w-full animate-pulse rounded-md bg-white/[0.05]"
        style={{ aspectRatio: `${width} / ${height}` }}
        aria-label="Preview loading"
        role="img"
      />
    )
  }
  if (lookup.kind === 'design') {
    return (
      <HtmlPlayer
        projectId={projectId}
        documentId={documentId}
        revision={revision}
        design={lookup.design}
        mode={video ? 'video' : 'static'}
        title={alt}
      />
    )
  }
  return video ? (
    <LivePlayer projectId={projectId} documentId={documentId} revision={revision} width={width} height={height} />
  ) : (
    <Thumbnail documentId={documentId} revision={revision} width={width} height={height} alt={alt} />
  )
}
