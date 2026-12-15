/**
 * Local media preprocessing for talking-character performance clips
 * (allowed preprocessing per CLAUDE.md — no compositing happens here; the
 * WebGPU renderer composites the keyed clip like any other video layer).
 *
 *  - makePlate: the character art (alpha trimmed) centred on a solid #00FF00
 *    canvas — H3 Max's start frame AND subject reference, so the clip is shot
 *    on a green screen with the character's exact look.
 *  - keyClip: samples the screen colour H3 actually rendered (it drifts from
 *    #00FF00), chroma-keys it, suppresses green spill ONLY in a band around the
 *    silhouette (green clothing/props inside the character survive), trims to
 *    the union bounding box of the performance, and encodes VP9 + alpha WebM
 *    (decoded with alpha by the renderer's mediabunny sink). The clip's own
 *    speech is extracted to WAV for the voice track and caption timings.
 */
import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { getFfmpegPath, runFfmpeg, runFfprobe } from '../../media/ffmpeg'
import { plateCanvas } from '@shared/campaign/performance'

export interface PlateResult {
  path: string
  width: number
  height: number
}

export interface KeyResult {
  videoPath: string
  audioPath: string | null
  keyColor: string
  crop: { w: number; h: number; x: number; y: number }
  width: number
  height: number
  durationSec: number
  /** Share of fully transparent pixels in a sampled frame (keying sanity check). */
  transparentShare: number
  /** Frame edges the keyed performance touches (H3 moved the camera / cropped the character). */
  touchesEdges: Array<'top' | 'bottom' | 'left' | 'right'>
}

export interface PerformanceMediaTools {
  makePlate(sourcePath: string, outDir: string): Promise<PlateResult>
  /**
   * `extendToSec`: when the spot is longer than the clip, the silent idle tail
   * (after the last word) is ping-ponged to that length — no frozen frame.
   */
  keyClip(inputPath: string, outDir: string, opts?: { extendToSec?: number; tailSec?: number }): Promise<KeyResult>
  /** 'alpha-webm' = VP9 with alpha (use as-is); 'alpha-other' = alpha in another codec (ProRes 4444, PNG…); 'opaque' = no alpha. */
  probeAlpha(inputPath: string): Promise<'alpha-webm' | 'alpha-other' | 'opaque'>
  /** Re-encode a clip that already has alpha into VP9-alpha WebM (no keying), audio dropped. */
  toAlphaWebm(inputPath: string, outDir: string): Promise<{ videoPath: string; width: number; height: number; durationSec: number }>
  /**
   * The clip's own soundtrack, untouched (first audio stream decoded to PCM
   * WAV at its own rate / channels — no resample, stretch, filter or
   * loudness change). Null when the clip has no audio stream.
   */
  extractAudio(inputPath: string, outDir: string): Promise<{ audioPath: string; durationSec: number } | null>
}

const SIMILARITY = 0.16
const BLEND = 0.08

async function probeSize(path: string): Promise<{ width: number; height: number; duration: number }> {
  const { stdout } = await runFfprobe(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path])
  const data = JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number }>; format?: { duration?: string } }
  return { width: data.streams?.[0]?.width ?? 0, height: data.streams?.[0]?.height ?? 0, duration: Number(data.format?.duration ?? 0) }
}

/** Last `crop=w:h:x:y` cropdetect reported (cropdetect with reset=0 accumulates the union). */
function parseCrop(stderr: string): { w: number; h: number; x: number; y: number } | null {
  const all = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)]
  const m = all.at(-1)
  if (!m) return null
  return { w: Number(m[1]), h: Number(m[2]), x: Number(m[3]), y: Number(m[4]) }
}

function padCrop(c: { w: number; h: number; x: number; y: number }, W: number, H: number, pad: number) {
  const x = Math.max(0, c.x - pad)
  const y = Math.max(0, c.y - pad)
  const w = Math.min(W - x, c.w + 2 * pad) & ~1
  const h = Math.min(H - y, c.h + 2 * pad) & ~1
  return { w, h, x, y }
}

/** Raw rgb24 bytes of a filtered frame (binary-safe; runFfmpeg decodes stdout as text). */
function rawPixels(args: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    execFile(getFfmpegPath(), [...args, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (error, stdout) => {
      resolve(error ? Buffer.alloc(0) : stdout)
    })
  })
}

/**
 * Filter-graph tail for the idle extension: the last `tailSec` seconds play
 * backward, forward, backward… after the clip until `extendToSec`. Identity
 * (a pass-through) when no extension is needed.
 */
export function extensionGraph(input: string, output: string, durationSec: number, opts: { extendToSec?: number; tailSec?: number }): string[] {
  const extra = (opts.extendToSec ?? 0) - durationSec
  const tail = Math.min(Math.max(0.6, opts.tailSec ?? 1.2), Math.max(0.6, durationSec - 0.5))
  if (!(extra > 0.1) || durationSec < 1.5) return [`[${input}]null[${output}]`]
  const n = Math.min(24, Math.ceil(extra / tail))
  const start = Math.max(0, durationSec - tail).toFixed(3)
  const parts = [`[${input}]split=2[main][t0]`, `[t0]trim=start=${start},setpts=PTS-STARTPTS,split=2[tf][tr0]`, '[tr0]reverse,setpts=N/FRAME_RATE/TB[tr]']
  // n alternating segments (reverse first so the motion turns around smoothly).
  const segs: string[] = []
  const fwd = Math.floor(n / 2)
  const rev = n - fwd
  parts.push(`[tr]split=${Math.max(1, rev)}${Array.from({ length: Math.max(1, rev) }, (_, i) => `[r${i}]`).join('')}`)
  if (fwd > 0) parts.push(`[tf]split=${fwd}${Array.from({ length: fwd }, (_, i) => `[f${i}]`).join('')}`)
  else parts.push('[tf]nullsink')
  for (let i = 0; i < n; i++) segs.push(i % 2 === 0 ? `[r${i / 2}]` : `[f${(i - 1) / 2}]`)
  parts.push(`[main]${segs.join('')}concat=n=${n + 1}:v=1:a=0,setpts=N/FRAME_RATE/TB,trim=duration=${(opts.extendToSec ?? durationSec).toFixed(3)}[${output}]`)
  return parts
}

export const ffmpegPerformanceMedia: PerformanceMediaTools = {
  async extractAudio(inputPath, outDir) {
    const { stdout } = await runFfprobe(['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'json', inputPath])
    const streams = (JSON.parse(stdout) as { streams?: unknown[] }).streams ?? []
    if (!streams.length) return null
    await mkdir(outDir, { recursive: true })
    const audioPath = join(outDir, 'clip-voice.wav')
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', audioPath], { timeout: 120_000 })
    const probe = await runFfprobe(['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', audioPath])
    const durationSec = Number((JSON.parse(probe.stdout) as { format?: { duration?: string } }).format?.duration ?? 0)
    return { audioPath, durationSec }
  },

  async probeAlpha(inputPath) {
    const { stdout } = await runFfprobe(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt:stream_tags', '-of', 'json', inputPath])
    const data = JSON.parse(stdout) as { streams?: Array<{ codec_name?: string; pix_fmt?: string; tags?: Record<string, string> }> }
    const st = data.streams?.[0]
    if (!st) return 'opaque'
    const tags = Object.fromEntries(Object.entries(st.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    // ffprobe reports VP9-alpha as yuv420p plus the ALPHA_MODE=1 Matroska tag.
    if ((st.codec_name === 'vp9' || st.codec_name === 'vp8') && tags['alpha_mode'] === '1') return 'alpha-webm'
    if (/^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(st.pix_fmt ?? '') || /4444/.test(st.codec_name ?? '')) return 'alpha-other'
    return 'opaque'
  },

  async toAlphaWebm(inputPath, outDir) {
    await mkdir(outDir, { recursive: true })
    const videoPath = join(outDir, 'overlay-alpha.webm')
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-an',
      '-vf', 'format=yuva420p',
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-g', '24', '-b:v', '0', '-crf', '28', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4',
      '-metadata:s:v:0', 'alpha_mode=1',
      videoPath
    ], { timeout: 600_000 })
    const info = await probeSize(videoPath)
    return { videoPath, width: info.width, height: info.height, durationSec: info.duration }
  },

  async makePlate(sourcePath, outDir) {
    await mkdir(outDir, { recursive: true })
    const src = await probeSize(sourcePath)
    // Trim transparent margins so the character fills the plate predictably.
    let crop = { w: src.width, h: src.height, x: 0, y: 0 }
    try {
      const { stderr } = await runFfmpeg(['-hide_banner', '-i', sourcePath, '-vf', 'format=rgba,alphaextract,cropdetect=limit=16:round=2:reset=0', '-frames:v', '1', '-f', 'null', '-'])
      crop = parseCrop(stderr) ?? crop
    } catch {
      // Opaque art (no alpha): keep the full image.
    }
    if (crop.w < 8 || crop.h < 8) crop = { w: src.width, h: src.height, x: 0, y: 0 }
    const [W, H] = plateCanvas(crop.w / crop.h)
    // Character at ~80% of the plate height (narrower if it is wide), bottom-weighted.
    const maxH = Math.round(H * 0.8)
    const maxW = Math.round(W * 0.78)
    const scale = Math.min(maxH / crop.h, maxW / crop.w)
    const cw = Math.max(2, Math.round(crop.w * scale) & ~1)
    const ch = Math.max(2, Math.round(crop.h * scale) & ~1)
    const x = Math.round((W - cw) / 2)
    const y = Math.round(H - ch - H * 0.07)
    const out = join(outDir, 'performance-plate.png')
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `color=c=0x00FF00:s=${W}x${H}`,
      '-i', sourcePath,
      '-filter_complex', `[1:v]crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},scale=${cw}:${ch}:flags=lanczos,format=rgba[c];[0:v][c]overlay=${x}:${y}:format=auto,format=rgb24`,
      '-frames:v', '1', out
    ])
    return { path: out, width: W, height: H }
  },

  async keyClip(inputPath, outDir, opts = {}) {
    await mkdir(outDir, { recursive: true })
    const info = await probeSize(inputPath)
    if (!info.width || !info.height) throw new Error('performance clip has no video stream')
    // Screen colour as rendered: mean of the four corner patches over several frames.
    const samples: Array<[number, number, number]> = []
    for (const at of [0.3, info.duration * 0.5, Math.max(0.3, info.duration - 0.4)]) {
      const patch = Math.max(8, Math.round(Math.min(info.width, info.height) * 0.03))
      for (const [cx, cy] of [[0, 0], [info.width - patch, 0], [0, info.height - patch], [info.width - patch, info.height - patch]] as const) {
        const px = await rawPixels(['-v', 'error', '-ss', at.toFixed(2), '-i', inputPath, '-frames:v', '1', '-vf', `crop=${patch}:${patch}:${cx}:${cy},scale=1:1:flags=area`])
        if (px.length >= 3) samples.push([px[0]!, px[1]!, px[2]!])
      }
    }
    if (!samples.length) throw new Error('could not sample the green screen')
    const greenish = samples.filter(([r, g, b]) => g > 110 && g > r * 1.6 && g > b * 1.6)
    if (greenish.length < Math.ceil(samples.length * 0.75)) {
      throw new Error('H3 did not keep a clean green screen behind the character (corner samples are not green), so it cannot be keyed')
    }
    const avg = ([0, 1, 2] as const).map((i) => Math.round(greenish.reduce((sum, c) => sum + c[i], 0) / greenish.length))
    const keyColor = `0x${avg.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`
    const key = `chromakey=${keyColor}:${SIMILARITY}:${BLEND}`
    // Union bounding box of the keyed performance across all frames.
    const { stderr } = await runFfmpeg(['-hide_banner', '-i', inputPath, '-vf', `${key},format=rgba,alphaextract,cropdetect=limit=24:round=2:reset=0`, '-an', '-f', 'null', '-'], { timeout: 300_000 })
    const raw = parseCrop(stderr)
    if (!raw || raw.w < 16 || raw.h < 16) throw new Error('nothing left after keying (the character was keyed out)')
    const crop = padCrop(raw, info.width, info.height, Math.round(Math.min(info.width, info.height) * 0.012))
    const videoPath = join(outDir, 'performance-keyed.webm')
    const graph = [
      `[0:v]${key},format=gbrap,split=3[a][b][c]`,
      // Spill suppression only within a few px of the silhouette edge.
      '[a]alphaextract,erosion,erosion,erosion,erosion,negate,format=gbrap[edge]',
      '[b]despill=type=green:mix=0.7:expand=0.2,format=gbrap[ds]',
      `[c][ds][edge]maskedmerge=planes=7,crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},format=yuva420p[k]`,
      ...extensionGraph('k', 'out', info.duration, opts)
    ].join(';')
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath,
      '-filter_complex', graph, '-map', '[out]', '-an',
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-g', '24', '-b:v', '0', '-crf', '28', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4',
      '-metadata:s:v:0', 'alpha_mode=1',
      videoPath
    ], { timeout: 600_000 })
    // Sanity: a keyed mid frame must be substantially transparent.
    const alpha = await rawPixels(['-v', 'error', '-c:v', 'libvpx-vp9', '-ss', (info.duration / 2).toFixed(2), '-i', videoPath, '-frames:v', '1', '-vf', 'alphaextract,scale=64:64,format=rgb24'])
    let clear = 0
    for (let i = 0; i < alpha.length; i += 3) if (alpha[i]! < 16) clear++
    const transparentShare = alpha.length ? clear / (alpha.length / 3) : 0
    if (alpha.length && transparentShare < 0.08) {
      await rm(videoPath, { force: true })
      throw new Error('keying left almost no transparency (background not removed)')
    }
    let audioPath: string | null = join(outDir, 'performance-voice.wav')
    try {
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', audioPath])
    } catch {
      audioPath = null
    }
    const keyed = await probeSize(videoPath)
    const edge = 2
    const touchesEdges: KeyResult['touchesEdges'] = []
    if (raw.y <= edge) touchesEdges.push('top')
    if (raw.y + raw.h >= info.height - edge) touchesEdges.push('bottom')
    if (raw.x <= edge) touchesEdges.push('left')
    if (raw.x + raw.w >= info.width - edge) touchesEdges.push('right')
    return { videoPath, audioPath, keyColor: `#${keyColor.slice(2)}`, crop, width: keyed.width || crop.w, height: keyed.height || crop.h, durationSec: keyed.duration || info.duration, transparentShare, touchesEdges }
  }
}
