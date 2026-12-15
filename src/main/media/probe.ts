import type { MediaKind } from '@shared/domain/media'
import { AppError } from '@shared/ipc/envelope'
import { runFfprobe } from './ffmpeg'

interface ProbeStream {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  duration?: string
  avg_frame_rate?: string
  r_frame_rate?: string
  nb_frames?: string
  disposition?: { attached_pic?: number }
}

interface ProbeJson {
  streams?: ProbeStream[]
  format?: { duration?: string; format_name?: string }
}

export interface MediaProbe {
  kind: MediaKind
  mimeType: string
  width?: number
  height?: number
  durationSeconds?: number
  fps?: number
  hasAudio?: boolean
}

function positiveNumber(value: string | number | undefined): number | undefined {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value ?? '')
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function frameRate(value: string | undefined): number | undefined {
  if (!value || value === '0/0') return undefined
  const [numerator, denominator] = value.split('/').map(Number)
  if (numerator === undefined || denominator === undefined || denominator === 0) return undefined
  const fps = numerator / denominator
  return Number.isFinite(fps) && fps > 0 ? fps : undefined
}

function mimeFor(kind: MediaKind, codec: string, format: string): string {
  if (kind === 'image') {
    if (codec === 'png') return 'image/png'
    if (codec === 'webp') return 'image/webp'
    if (codec === 'gif') return 'image/gif'
    return 'image/jpeg'
  }
  if (kind === 'audio') {
    if (format.includes('wav')) return 'audio/wav'
    if (format.includes('mp3')) return 'audio/mpeg'
    if (format.includes('ogg')) return 'audio/ogg'
    if (format.includes('flac')) return 'audio/flac'
    if (format.includes('matroska,webm')) return 'audio/webm'
    return 'audio/mp4'
  }
  if (format.includes('matroska,webm')) return 'video/webm'
  if (format.includes('quicktime')) return 'video/quicktime'
  if (format.includes('avi')) return 'video/x-msvideo'
  return 'video/mp4'
}

export async function probeMedia(path: string): Promise<MediaProbe> {
  try {
    const { stdout } = await runFfprobe([
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      path
    ])
    const data = JSON.parse(stdout) as ProbeJson
    const streams = data.streams ?? []
    const video = streams.find(
      (stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic
    )
    const hasAudio = streams.some((stream) => stream.codec_type === 'audio')
    const formatDuration = positiveNumber(data.format?.duration)

    if (video) {
      const codec = video.codec_name ?? ''
      const duration = positiveNumber(video.duration) ?? formatDuration
      const frames = positiveNumber(video.nb_frames)
      const imageCodec = ['png', 'mjpeg', 'webp', 'gif'].includes(codec)
      // ffprobe reports still images (format image2/image2pipe) with a bogus 1-frame
      // duration (e.g. 0.04s), which must not classify them as video.
      const imageContainer = (data.format?.format_name ?? '').startsWith('image2')
      const singleFrameImage =
        imageCodec && (imageContainer || frames === 1 || duration === undefined)
      const kind: MediaKind = duration !== undefined && !singleFrameImage ? 'video' : 'image'
      const fps = frameRate(video.avg_frame_rate) ?? frameRate(video.r_frame_rate)
      return {
        kind,
        mimeType: mimeFor(kind, codec, data.format?.format_name ?? ''),
        ...(video.width ? { width: video.width } : {}),
        ...(video.height ? { height: video.height } : {}),
        ...(kind === 'video' && duration !== undefined ? { durationSeconds: duration } : {}),
        ...(kind === 'video' && fps !== undefined ? { fps } : {}),
        ...(kind === 'video' ? { hasAudio } : {})
      }
    }

    if (hasAudio && formatDuration !== undefined) {
      const audio = streams.find((stream) => stream.codec_type === 'audio')
      return {
        kind: 'audio',
        mimeType: mimeFor('audio', audio?.codec_name ?? '', data.format?.format_name ?? ''),
        durationSeconds: formatDuration,
        hasAudio: true
      }
    }
    throw new Error('No supported media stream found')
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('INVALID_INPUT', 'Unsupported or corrupt media file', {
      path,
      cause: error instanceof Error ? error.message : String(error)
    })
  }
}
