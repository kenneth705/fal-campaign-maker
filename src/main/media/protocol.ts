import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { statSync } from 'node:fs'
import { AppError } from '@shared/ipc/envelope'
import type { FontService } from '../services/fonts'
import type { MediaService } from '../services/media'
import type { ProjectService } from '../services/projects'
import { parseCompositionUrl, type CompositionRequest } from '@shared/campaign/comp-url'

function bodyFor(path: string, start?: number, end?: number): BodyInit {
  const stream = createReadStream(path, { ...(start === undefined ? {} : { start, end }) })
  return Readable.toWeb(stream) as unknown as BodyInit
}

function imageMimeType(path: string): string {
  const extension = path.split('.').at(-1)?.toLowerCase()
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'gif') return 'image/gif'
  return 'image/png'
}

function describeFile(path: string): { absolutePath: string; mimeType: string; byteSize: number } {
  return { absolutePath: path, mimeType: imageMimeType(path), byteSize: statSync(path).size }
}

export function createMediaProtocolHandler(services: {
  media: Pick<MediaService, 'getRevisionFile' | 'getThumbnailFile' | 'getFilmstripFile'>
  projects: Pick<ProjectService, 'resolveCoverFile' | 'resolveCoverCandidateFile'>
  fonts: Pick<FontService, 'getFontFile'>
  /** Optional so tests that build a minimal handler don't need campaigns. */
  campaigns?: { brandFontFile(revisionId: string): string; chatAttachmentFile(projectId: string, file: string): string }
  /** Compiled HyperFrames previews (`comp/<projectId>/<documentId>/<revision>`). */
  compositions?: { response(req: CompositionRequest): Response }
}): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url)
    if (url.hostname === 'comp') {
      const req = services.compositions ? parseCompositionUrl(request.url) : null
      return req ? services.compositions!.response(req) : new Response('Not found', { status: 404 })
    }
    const segments = url.pathname.split('/').filter(Boolean)
    const route = url.hostname

    // `cover` and `candidate` are served by ProjectService, NOT MediaService:
    // they are read on the Projects grid where no project session is open, and
    // every MediaService lookup requires one. `font` (RF-EDIT W8) is likewise
    // session-free: bundled files whitelisted by resources/fonts/fonts.json.
    const expectedSegments = route === 'cover' || route === 'font' || route === 'brandfont' ? 1 : 2
    if (
      (route !== 'media' &&
        route !== 'thumb' &&
        route !== 'filmstrip' &&
        route !== 'cover' &&
        route !== 'candidate' &&
        route !== 'font' &&
        route !== 'brandfont' &&
        route !== 'chatimg') ||
      segments.length !== expectedSegments
    ) {
      return new Response('Not found', { status: 404 })
    }
    const [projectId, revisionId] = segments
    if (!projectId || (expectedSegments === 2 && !revisionId)) {
      return new Response('Not found', { status: 404 })
    }

    let file: ReturnType<MediaService['getRevisionFile']>
    try {
      if (route === 'font') {
        file = services.fonts.getFontFile(decodeURIComponent(projectId))
      } else if (route === 'chatimg') {
        // Campaign chat screenshots: content-addressed names only, open project only.
        if (!services.campaigns) return new Response('Not found', { status: 404 })
        file = describeFile(services.campaigns.chatAttachmentFile(projectId, decodeURIComponent(revisionId!)))
      } else if (route === 'brandfont') {
        // Campaign Maker brand fonts: only brand-library revisions of role 'font'.
        if (!services.campaigns) return new Response('Not found', { status: 404 })
        const path = services.campaigns.brandFontFile(decodeURIComponent(projectId))
        file = { absolutePath: path, mimeType: path.toLowerCase().endsWith('.otf') ? 'font/otf' : 'font/ttf', byteSize: statSync(path).size }
      } else if (route === 'cover') {
        const coverPath = services.projects.resolveCoverFile(projectId)
        if (!coverPath) return new Response('Not found', { status: 404 })
        file = describeFile(coverPath)
      } else if (route === 'candidate') {
        file = describeFile(services.projects.resolveCoverCandidateFile(projectId, revisionId!))
      } else if (route === 'filmstrip') {
        file = services.media.getFilmstripFile(projectId, revisionId!)
      } else {
        file =
          route === 'thumb'
            ? services.media.getThumbnailFile(projectId, revisionId!)
            : services.media.getRevisionFile(projectId, revisionId!)
      }
    } catch (error) {
      if (
        error instanceof AppError &&
        (error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED_PATH')
      ) {
        return new Response('Not found', { status: 404 })
      }
      throw error
    }

    const commonHeaders = {
      'Accept-Ranges': 'bytes',
      'Content-Type': file.mimeType,
      // fetch() callers (mediabunny decode paths) are cross-origin to this
      // scheme; only this app's renderer can reach the protocol at all, and
      // CSP connect-src limits who may fetch it.
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges'
    }
    const rangeHeader = request.headers.get('range')
    if (!rangeHeader) {
      return new Response(bodyFor(file.absolutePath), {
        status: 200,
        headers: { ...commonHeaders, 'Content-Length': String(file.byteSize) }
      })
    }

    // Multi-range responses are intentionally reduced to their first range.
    const firstRange = rangeHeader.replace(/^bytes=/i, '').split(',')[0]?.trim() ?? ''
    const match = /^(\d+)-(\d*)$/.exec(firstRange)
    if (!/^bytes=/i.test(rangeHeader) || !match || file.byteSize === 0) {
      return new Response(null, {
        status: 416,
        headers: { ...commonHeaders, 'Content-Range': `bytes */${file.byteSize}` }
      })
    }
    const start = Number(match[1])
    const requestedEnd = match[2] ? Number(match[2]) : file.byteSize - 1
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(requestedEnd) ||
      start >= file.byteSize ||
      requestedEnd < start
    ) {
      return new Response(null, {
        status: 416,
        headers: { ...commonHeaders, 'Content-Range': `bytes */${file.byteSize}` }
      })
    }
    const end = Math.min(requestedEnd, file.byteSize - 1)
    const contentLength = end - start + 1
    return new Response(bodyFor(file.absolutePath, start, end), {
      status: 206,
      headers: {
        ...commonHeaders,
        'Content-Length': String(contentLength),
        'Content-Range': `bytes ${start}-${end}/${file.byteSize}`
      }
    })
  }
}
