import type { EditorDocument } from '@shared/editor/document'
import { timelineDuration } from '@shared/editor/query'
import type { PlaybackEngineDeps } from '../playback/transport'
import { acquireCompositorLease } from './compositor-lease'
import { Compositor } from './compositor'
import { markCompositorFailed, markCompositorOk } from './compositorSupport'
import { installExportDiagnostics } from './export-diagnostics'
import {
  clearExportHandle,
  registerExportHandle,
  type CompositorExportHandle
} from './export-handle'
import { buildFrame, FrameSources } from './frame-builder'
import { ensureCompositorWasm } from './wasm'
import { PreviewAudioManager } from './audio-manager'

/**
 * WebGPU compositor playback engine (RF-EDIT W4; the DEFAULT engine since the
 * W6 cutover).
 *
 * Implements PlaybackEngine's EXACT public surface so the swap has zero
 * call-site changes. The transport clock is the same rAF integrator; frame
 * execution replaces the <video> element pool with mediabunny decode
 * (video-cache sequential iterators) + wasm composite, and audio elements
 * with the ported WebAudio lookahead scheduler.
 *
 * Frame lowering lives in frame-builder.ts (shared with the W9 exporter);
 * this class owns the transport clock, the slate DOM, preload warming, and
 * the coalescing render schedule.
 *
 * Known W6 parity items (deliberate v1 scope): the visual clock is rAF-based
 * while audio runs on the AudioContext clock (bounded drift, resynced by the
 * audio manager's latency compensation); reverse shuttle decodes via hard
 * seeks (no reverse iterator yet).
 */

/** CDP verification hook (headless screenshots are black on this machine; a
 *  WebGPU canvas also clears after present, so pixel probes must run in the
 *  same task as a render — `capture()` does exactly that). */
export interface CompositorEngineDiagnostics {
  stats: () => {
    ready: boolean
    frames: number
    lastItems: number
    lastTextures: number
    time: number
    playing: boolean
    cache: { totalSinks: number; activeSinks: number; cachedFrames: number }
  }
  capture: () => Promise<{ pixelSum: number; alphaSum: number; width: number; height: number }>
  /** Full-resolution PNG data URL of the current frame (W12b pixel harness). */
  capturePng: () => Promise<string>
  seek: (time: number) => void
}

declare global {
  interface Window {
    __compositorEngine?: CompositorEngineDiagnostics
  }
}

export class CompositorPlaybackEngine {
  private releaseLease: (() => void) | null = null
  private attachmentEpoch = 0
  private readonly deps: PlaybackEngineDeps
  private readonly compositor = new Compositor()
  private readonly sources: FrameSources
  private readonly audio: PreviewAudioManager
  private container: HTMLElement | null = null
  private slateEl: HTMLDivElement | null = null
  private ready = false
  /** Init failed permanently (W12b: no fallback engine) — transport refuses. */
  private failed = false
  private disposed = false
  /** W9: the exporter has exclusive compositor use — all preview renders are
   *  suppressed until resume(). */
  private suspended = false
  private time = 0
  private playing = false
  private shuttle = 1
  private rafId: number | null = null
  private lastTick: number | null = null
  private timeSubscribers = new Set<(time: number, playing: boolean) => void>()
  private renderInFlight = false
  private renderQueued = false
  private lastDoc: EditorDocument | null = null
  private exportHandle: CompositorExportHandle | null = null
  private uninstallExportDiagnostics: (() => void) | null = null
  private frameCount = 0
  private lastItemCount = 0
  private lastTextureCount = 0

  constructor(deps: PlaybackEngineDeps) {
    this.deps = deps
    this.sources = new FrameSources(deps.playbackUrl)
    this.audio = new PreviewAudioManager(deps.playbackUrl)
  }

  attach(container: HTMLElement): void {
    if (this.releaseLease) throw new Error('This preview is already attached')
    this.releaseLease = acquireCompositorLease(this)
    const epoch = ++this.attachmentEpoch
    this.container = container
    this.disposed = false
    this.slateEl = document.createElement('div')
    this.slateEl.style.cssText =
      'position:absolute;inset:0;display:none;align-items:center;justify-content:center;color:#a3a3a3;font-size:13px;z-index:2'
    container.appendChild(this.slateEl)
    void this.initialize(epoch)
  }

  private async initialize(epoch: number): Promise<void> {
    let canvas: HTMLCanvasElement
    try {
      await ensureCompositorWasm()
      if (this.disposed || !this.container || epoch !== this.attachmentEpoch) return
      const settings = this.deps.getDocument().settings
      this.compositor.ensureInitialized({ width: settings.width, height: settings.height })
      canvas = this.compositor.getCanvas()
    } catch (error) {
      if (epoch !== this.attachmentEpoch || this.disposed) return
      // W12b: no fallback engine exists — flip the support store (PreviewPanel
      // raises the loud unsupported state) and keep this engine permanently
      // inert: play/shuttle refuse below, so global shortcuts can't start an
      // invisible clock or audio behind the error panel.
      console.error('[preview-engine] compositor init failed:', error)
      this.failed = true
      markCompositorFailed(error)
      this.deps.onError?.(error instanceof Error ? error : new Error(String(error)))
      return
    }
    markCompositorOk()
    if (this.disposed || !this.container) return
    canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;z-index:1'
    this.container.appendChild(canvas)
    this.ready = true
    this.exportHandle = {
      compositor: this.compositor,
      playbackUrl: this.deps.playbackUrl,
      suspend: () => {
        this.pause()
        this.suspended = true
      },
      resume: () => {
        this.suspended = false
        this.scheduleRender()
      }
    }
    registerExportHandle(this.exportHandle)
    this.uninstallExportDiagnostics = installExportDiagnostics(this.deps.getDocument)
    window.__compositorEngine = {
      stats: () => ({
        ready: this.ready,
        frames: this.frameCount,
        lastItems: this.lastItemCount,
        lastTextures: this.lastTextureCount,
        time: this.time,
        playing: this.playing,
        cache: this.sources.videoCache.getStats()
      }),
      capture: async () => {
        await this.renderCurrent()
        const source = this.compositor.getCanvas()
        const probe = document.createElement('canvas')
        probe.width = 96
        probe.height = 54
        const ctx = probe.getContext('2d')
        if (!ctx) throw new Error('probe 2d context unavailable')
        ctx.drawImage(source, 0, 0, probe.width, probe.height)
        const data = ctx.getImageData(0, 0, probe.width, probe.height).data
        let pixelSum = 0
        let alphaSum = 0
        for (let i = 0; i < data.length; i += 4) {
          pixelSum += data[i]! + data[i + 1]! + data[i + 2]!
          alphaSum += data[i + 3]!
        }
        return { pixelSum, alphaSum, width: source.width, height: source.height }
      },
      // W12b pixel harness: full-resolution PNG, rendered and read back in the
      // SAME task (a WebGPU canvas clears after present — a late read lies).
      capturePng: async () => {
        await this.renderCurrent()
        const source = this.compositor.getCanvas()
        const probe = document.createElement('canvas')
        probe.width = source.width
        probe.height = source.height
        const ctx = probe.getContext('2d')
        if (!ctx) throw new Error('probe 2d context unavailable')
        ctx.drawImage(source, 0, 0)
        return probe.toDataURL('image/png')
      },
      seek: (time: number) => this.seek(time)
    }
    this.scheduleRender()
    this.deps.onReady?.()
  }

  detach(): void {
    if (!this.releaseLease) return
    this.attachmentEpoch += 1
    this.disposed = true
    this.ready = false
    this.pause()
    this.suspended = false
    if (this.exportHandle) {
      clearExportHandle(this.exportHandle)
      this.exportHandle = null
    }
    this.uninstallExportDiagnostics?.()
    this.uninstallExportDiagnostics = null
    delete window.__compositorEngine
    this.audio.dispose()
    this.sources.clearAll()
    this.compositor.releaseAll()
    // The compositor canvas is wasm-owned and reused across mounts — unparent
    // it instead of removing it from the wasm side.
    if (this.container) {
      for (const child of [...this.container.children]) {
        if (child instanceof HTMLCanvasElement || child === this.slateEl) child.remove()
      }
    }
    this.slateEl = null
    this.container = null
    this.releaseLease()
    this.releaseLease = null
  }

  subscribeTime(callback: (time: number, playing: boolean) => void): () => void {
    this.timeSubscribers.add(callback)
    callback(this.time, this.playing)
    return () => this.timeSubscribers.delete(callback)
  }

  get currentTime(): number {
    return this.time
  }

  get isPlaying(): boolean {
    return this.playing
  }

  play(): void {
    if (this.playing || this.failed) return
    this.playing = true
    this.shuttle = 1
    this.lastTick = null
    this.rafId = requestAnimationFrame(this.tick)
    this.audio.start(this.deps.getDocument(), this.time)
    this.notify()
  }

  pause(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId)
    this.rafId = null
    this.lastTick = null
    const wasPlaying = this.playing
    this.playing = false
    this.shuttle = 1
    this.audio.stop()
    this.scheduleRender()
    this.notify()
    if (wasPlaying) this.deps.onSettle(this.time, false)
  }

  togglePlay(): void {
    if (this.playing) this.pause()
    else this.play()
  }

  /** J/K/L shuttle. speed 0 pauses; audio plays only at 1x (NLE standard). */
  setShuttle(speed: number): void {
    if (speed === 0) {
      this.pause()
      return
    }
    if (this.failed) return
    this.shuttle = speed
    if (speed === 1 && this.playing) {
      this.audio.start(this.deps.getDocument(), this.time)
    } else {
      this.audio.stop()
    }
    if (!this.playing) {
      this.playing = true
      this.lastTick = null
      this.rafId = requestAnimationFrame(this.tick)
      if (speed === 1) this.audio.start(this.deps.getDocument(), this.time)
      this.notify()
    }
  }

  seek(time: number): void {
    this.time = Math.max(0, time)
    if (this.playing && this.shuttle === 1) {
      this.audio.start(this.deps.getDocument(), this.time)
    }
    this.scheduleRender()
    this.notify()
    if (!this.playing) this.deps.onSettle(this.time, false)
  }

  stepFrames(frames: number): void {
    const fps = this.deps.getDocument().settings.fps
    this.pause()
    this.seek(this.time + frames / fps)
  }

  private readonly tick = (timestamp: number): void => {
    if (!this.playing) return
    if (this.lastTick !== null) {
      const dt = (timestamp - this.lastTick) / 1000
      this.time = Math.max(0, this.time + dt * this.shuttle)
      const end = timelineDuration(this.deps.getDocument())
      if (this.time >= end && this.shuttle > 0) {
        this.time = end
        this.pause()
        return
      }
      if (this.time <= 0 && this.shuttle < 0) {
        this.time = 0
        this.pause()
        return
      }
    }
    this.lastTick = timestamp
    this.scheduleRender()
    this.notify()
    this.rafId = requestAnimationFrame(this.tick)
  }

  private notify(): void {
    for (const subscriber of this.timeSubscribers) subscriber(this.time, this.playing)
  }

  // --- frame execution -----------------------------------------------------

  /** Coalescing async render: at most one in flight, latest time wins. */
  private scheduleRender(): void {
    if (!this.ready || this.suspended || this.failed) return
    if (this.renderInFlight) {
      this.renderQueued = true
      return
    }
    this.renderInFlight = true
    void this.renderCurrent()
      .catch((error) => {
        console.warn('[preview-engine] frame render failed:', error)
        if (this.deps.onError && !this.disposed) {
          this.failed = true
          this.pause()
          this.deps.onError(error instanceof Error ? error : new Error(String(error)))
        }
      })
      .finally(() => {
        this.renderInFlight = false
        if (this.renderQueued) {
          this.renderQueued = false
          this.scheduleRender()
        }
      })
  }

  private async renderCurrent(): Promise<void> {
    const epoch = this.attachmentEpoch
    const doc = this.deps.getDocument()
    if (doc !== this.lastDoc) {
      // Edits invalidate scheduled audio; decoded video stays valid (revisions
      // are immutable — only WHICH frames show changes).
      if (this.lastDoc && this.playing && this.shuttle === 1) {
        this.audio.start(doc, this.time)
      }
      this.lastDoc = doc
    }
    const { width, height } = doc.settings
    this.compositor.ensureInitialized({ width, height })

    const built = await buildFrame({
      document: doc,
      time: this.time,
      width,
      height,
      sources: this.sources
    })

    if (epoch !== this.attachmentEpoch || this.disposed) return
    if (this.slateEl) {
      if (built.plan.slate) {
        this.slateEl.style.display = 'flex'
        this.slateEl.textContent = `${built.plan.slate.label || 'Placeholder'} — no video yet`
      } else {
        this.slateEl.style.display = 'none'
      }
    }

    this.sources.sweepFrozen(built.plan)

    for (const preload of built.plan.preloads) {
      this.sources.videoCache.warm(preload.revisionId, preload.sourceTime)
    }

    if (!this.ready || this.disposed || this.suspended) return
    this.compositor.syncTextures(built.textures)
    this.compositor.render({
      width,
      height,
      clear: { color: [0, 0, 0, 1] },
      items: built.items
    })
    this.frameCount += 1
    this.lastItemCount = built.items.length
    this.lastTextureCount = built.textures.length
  }
}
