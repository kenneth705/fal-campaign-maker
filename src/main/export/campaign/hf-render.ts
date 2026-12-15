/**
 * MP4 export for HyperFrames design documents (plan 2026-10-01 §8).
 *
 * Writes a self-contained HyperFrames project (index.html compiled with the
 * `render` target, assets/ with copies of the exact revision files, the
 * vendored gsap.min.js) into a temp folder and renders it with the SYSTEM
 * `npx --yes hyperframes@0.8.47 render` (headless Chromium + FFmpeg). There is
 * no fallback to the WebGPU path: a missing toolchain or a failed render is a
 * clear error.
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'
import { compileDesign, compiledAssetsFor } from '@shared/campaign/design-compile'
import type { CampaignDesign } from '@shared/campaign/design'
import type { MediaProbe } from '../../media/probe'

export const HYPERFRAMES_VERSION = '0.8.47'
const MIN_NODE_MAJOR = 22

/** PATH for the child: the app's own PATH (often minimal when launched from Finder) + Homebrew/system bins. */
export function renderPath(base = process.env['PATH'] ?? ''): string {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const parts = base.split(delimiter).filter(Boolean)
  for (const p of extra) if (!parts.includes(p)) parts.push(p)
  return parts.join(delimiter)
}

export interface Toolchain {
  npx: string
  node: string
  nodeVersion: string
  ffmpeg: string
  path: string
}

function which(cmd: string, path: string): string | null {
  for (const dir of path.split(delimiter)) {
    const candidate = join(dir, cmd)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Node ≥ 22, npx and ffmpeg on the render PATH, or a plain-language error. */
export function findToolchain(path = renderPath()): Toolchain {
  const node = which('node', path)
  const npx = which('npx', path)
  const ffmpeg = which('ffmpeg', path)
  const missing = [!node && 'Node.js', !npx && 'npx', !ffmpeg && 'FFmpeg'].filter(Boolean)
  if (missing.length) {
    throw new Error(
      `MP4 export of HyperFrames masters needs ${missing.join(', ')} on this Mac (looked in ${path}). Install Node.js 22+ and FFmpeg (e.g. \`brew install node ffmpeg\`), then export again.`
    )
  }
  const r = spawnSync(node!, ['--version'], { encoding: 'utf8', env: { ...process.env, PATH: path } })
  const nodeVersion = (r.stdout ?? '').trim()
  const major = Number(/^v(\d+)/.exec(nodeVersion)?.[1] ?? 0)
  if (major < MIN_NODE_MAJOR) {
    throw new Error(`MP4 export of HyperFrames masters needs Node.js ${MIN_NODE_MAJOR}+; found ${nodeVersion || 'an unreadable version'} at ${node}.`)
  }
  return { npx: npx!, node: node!, nodeVersion, ffmpeg: ffmpeg!, path }
}

export interface RenderProjectInput {
  dir: string
  design: CampaignDesign
  /** Directory holding the vendored gsap.min.js. */
  hyperframesDir: string
  /** Absolute file of one exact revision (media, audio or font). */
  fileFor: (revisionId: string, kind: 'media' | 'font' | 'audio') => string
  /** Whether a clip revision has an audio stream (footage sound is mixed in only for those). */
  hasAudio?: (revisionId: string) => boolean
}

/**
 * Write index.html + assets/ + gsap.min.js. Asset names are the revision ids
 * (validated `[A-Za-z0-9_-]`) plus the source extension, referenced relatively.
 */
export function writeRenderProject(input: RenderProjectInput): { indexPath: string; assets: string[] } {
  const { dir, design } = input
  mkdirSync(join(dir, 'assets'), { recursive: true })
  const names = new Map<string, string>()
  const assets = compiledAssetsFor(design)
  const place = (rev: string, kind: 'media' | 'font' | 'audio') => {
    if (names.has(rev)) return
    const src = input.fileFor(rev, kind)
    const ext = extname(src).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin'
    const name = `${rev}${ext}`
    copyFileSync(src, join(dir, 'assets', name))
    names.set(rev, name)
  }
  for (const rev of assets.media) place(rev, 'media')
  for (const rev of assets.audio) place(rev, 'audio')
  for (const rev of assets.fonts) place(rev, 'font')
  copyFileSync(join(input.hyperframesDir, 'gsap.min.js'), join(dir, 'gsap.min.js'))
  const url = (rev: string) => {
    const name = names.get(rev)
    if (!name) throw new Error(`render project: no asset for revision ${rev}`)
    return `assets/${name}`
  }
  const html = compileDesign(design, { target: 'render', mode: 'video', mediaUrl: url, fontUrl: url, hasAudio: input.hasAudio ?? (() => false) })
  const indexPath = join(dir, 'index.html')
  writeFileSync(indexPath, html)
  return { indexPath, assets: [...names.values()] }
}

/** One CLI progress line (`███░░  77%  Streaming frame 229/240`) → fraction + message. */
export function parseRenderProgress(line: string): { fraction: number; message: string } | null {
  const m = /(\d{1,3})%\s+(.+?)\s*$/.exec(line)
  if (!m) return null
  const pct = Number(m[1])
  if (!(pct >= 0 && pct <= 100)) return null
  return { fraction: pct / 100, message: m[2]! }
}

export interface RenderMp4Options {
  projectDir: string
  output: string
  fps: number
  quality?: 'draft' | 'looks' | 'delivery'
  toolchain: Toolchain
  onProgress?: (p: { fraction: number; message: string }) => void
  signal?: AbortSignal
  /** Wall-clock limit; default 15 min. */
  timeoutMs?: number
}

/** Run the pinned HyperFrames CLI; resolves with its log tail, rejects with a clear message. */
export function renderMp4(o: RenderMp4Options): Promise<{ log: string; ms: number }> {
  const started = Date.now()
  return new Promise((resolvePromise, reject) => {
    const args = ['--yes', `hyperframes@${HYPERFRAMES_VERSION}`, 'render', '--quality', o.quality ?? 'looks', '--fps', String(o.fps), '--output', o.output]
    const child = spawn(o.toolchain.npx, args, {
      cwd: o.projectDir,
      env: { ...process.env, PATH: o.toolchain.path, NO_COLOR: '1', FORCE_COLOR: '0', HYPERFRAMES_TELEMETRY: '0', DO_NOT_TRACK: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let tail = ''
    let last = -1
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      tail = (tail + text).slice(-8000)
      for (const line of text.split(/[\r\n]+/)) {
        const p = parseRenderProgress(line)
        if (p && Math.round(p.fraction * 100) !== last) {
          last = Math.round(p.fraction * 100)
          o.onProgress?.(p)
        }
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, o.timeoutMs ?? 15 * 60_000)
    const abort = () => child.kill('SIGTERM')
    o.signal?.addEventListener('abort', abort, { once: true })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(new Error(`Could not start the HyperFrames renderer (${error.message})`))
    })
    child.on('close', (code, sig) => {
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', abort)
      const ms = Date.now() - started
      if (o.signal?.aborted) return reject(new DOMException('Export cancelled', 'AbortError'))
      if (code === 0 && existsSync(o.output)) return resolvePromise({ log: tail, ms })
      const reason = lastMeaningfulLines(tail)
      reject(new Error(`HyperFrames render failed (${sig ? `signal ${sig}` : `exit ${code}`}${code === 0 ? ', no output file' : ''}): ${reason}`))
    })
  })
}

function lastMeaningfulLines(log: string): string {
  const lines = log
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .split(/[\r\n]+/)
    .map((l) => l.replace(/[█░]+/g, '').trim())
    .filter((l) => l && !/^\d{1,3}%/.test(l) && !l.startsWith('[INFO]'))
  return lines.slice(-4).join(' | ').slice(0, 600) || 'no output'
}

export interface Mp4Expectation {
  width: number
  height: number
  duration: number
  fps: number
  hasAudio: boolean
}

/** Problems with a rendered MP4 against what the design asked for (empty = ok). */
export function verifyMp4(probe: MediaProbe, want: Mp4Expectation): string[] {
  const problems: string[] = []
  if (probe.kind !== 'video') problems.push(`not a video (${probe.kind})`)
  if (probe.width !== want.width || probe.height !== want.height) problems.push(`size ${probe.width}×${probe.height}, expected ${want.width}×${want.height}`)
  const d = probe.durationSeconds ?? 0
  if (Math.abs(d - want.duration) > Math.max(0.1, 2 / want.fps)) problems.push(`duration ${d.toFixed(2)} s, expected ${want.duration.toFixed(2)} s`)
  if (probe.fps !== undefined && Math.abs(probe.fps - want.fps) > 0.05) problems.push(`${probe.fps.toFixed(2)} fps, expected ${want.fps}`)
  if (want.hasAudio && !probe.hasAudio) problems.push('no audio stream although the design has audio')
  return problems
}
