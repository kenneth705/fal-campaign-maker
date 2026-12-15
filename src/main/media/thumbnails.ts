import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { MediaKind } from '@shared/domain/media'
import { runFfmpeg } from './ffmpeg'
import { probeMedia } from './probe'

export async function createThumbnail(opts: {
  source: string
  kind: MediaKind
  outPath: string
}): Promise<void> {
  if (opts.kind === 'audio') return
  await mkdir(dirname(opts.outPath), { recursive: true })

  const seekArgs: string[] = []
  if (opts.kind === 'video') {
    const probe = await probeMedia(opts.source)
    const seek = Math.min(0.5, (probe.durationSeconds ?? 0) * 0.1)
    seekArgs.push('-ss', seek.toFixed(3))
  }

  await runFfmpeg([
    '-y',
    ...seekArgs,
    '-i',
    opts.source,
    '-frames:v',
    '1',
    '-vf',
    'scale=480:-2:force_original_aspect_ratio=decrease',
    opts.outPath
  ])
}
