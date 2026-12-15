/**
 * Frame capture of HyperFrames design documents (plan 2026-10-01 §8).
 *
 * ONE reusable hidden offscreen BrowserWindow (created on demand, destroyed
 * after a short idle period so it never keeps the app alive) loads the exact
 * `falmm-media://comp/<project>/<doc>/<rev>` preview — the same compiled HTML,
 * runtime and fonts the user sees — waits for the runtime, fonts and image
 * decode, seeks the paused timeline, and screenshots over CDP at exact output
 * pixels (`Emulation.setDeviceMetricsOverride` with deviceScaleFactor 1, so a
 * 1080×1080 design is a 1080×1080 PNG on any display). Requests are queued.
 *
 * Used for design-doc thumbnails, PNG/JPG statics, the PSD plate + isolated
 * layers (`captureLayers`), MP4 posters and (later) QC frames.
 */
import type { BrowserWindow as ElectronBrowserWindow, Debugger } from 'electron'
import { compositionPreviewUrl, type CompositionRequest } from '@shared/campaign/comp-url'

export interface CaptureTarget {
  projectId: string
  documentId: string
  revision: number
  mode: 'static' | 'video'
  family?: CompositionRequest['family']
  placementId?: string
  /** Viewport override (the layout is % / cqmin, so it reflows); default = the root's data-width/height. */
  width?: number
  height?: number
}

export interface CaptureFrameRequest extends CaptureTarget {
  /** Composition seconds (ignored for static). */
  t: number
  /** Hide every text layer (PSD plate). */
  hideText?: boolean
  format?: 'png' | 'jpeg'
  /** 1–100, jpeg only. */
  quality?: number
  /** Output scale (thumbnails < 1). Default 1 = exact composition pixels. */
  scale?: number
  /** Thumbnails: scale so the longer edge is at most this many px. */
  maxEdge?: number
}

export interface CaptureResult {
  bytes: Buffer
  width: number
  height: number
  /** @font-face families that failed to load (font substitution happened). */
  failedFonts: string[]
}

/** Live text metrics of one text layer, document pixels (for PSD native text). */
export interface CapturedTextLayer {
  id: string
  role: string
  /** Content box (inside padding) of the text element. */
  box: { x: number; y: number; w: number; h: number }
  /** Whole element box incl. padding/background. */
  outer: { x: number; y: number; w: number; h: number }
  lines: string[]
  fontFamily: string
  fontWeight: number
  fontSizePx: number
  lineHeightPx: number
  letterSpacingPx: number
  color: string
  align: 'left' | 'center' | 'right'
  hasBackground: boolean
  rotation: number
  opacity: number
}

export interface CapturedLayerInfo {
  id: string
  role: string
  kind: string
  z: number
  rect: { x: number; y: number; w: number; h: number }
  blend: string
}

export interface CaptureLayout {
  width: number
  height: number
  layers: CapturedLayerInfo[]
  texts: CapturedTextLayer[]
}

const IDLE_MS = 20_000
const READY_TIMEOUT_MS = 20_000

let captureWindowIds = new Set<number>()

/** True for the hidden capture window (excluded from "main window" lookups). */
export function isCaptureWindow(win: { id: number }): boolean {
  return captureWindowIds.has(win.id)
}

/** Visibility CSS used for plates / isolated layers. Pure, exported for tests. */
export function isolationCss(o: { hideText?: boolean; only?: string; matte?: 'black' | 'white'; part?: 'text' | 'background' }): string {
  const css: string[] = []
  if (o.hideText) css.push('[data-layer-kind="text"]{visibility:hidden!important}')
  if (o.only) {
    css.push('.L{visibility:hidden!important}', `#L-${o.only},#L-${o.only} *{visibility:visible!important}`)
    if (o.part === 'text') css.push(`#C-${o.only}{background:none!important;box-shadow:none!important}`)
    if (o.part === 'background') css.push(`#C-${o.only}{color:transparent!important;text-shadow:none!important}`)
  }
  if (o.matte) {
    const c = o.matte === 'black' ? '#000' : '#fff'
    css.push(`html,body,#root{background:${c}!important}`)
  }
  return css.join('\n')
}

type Job<T> = () => Promise<T>

export class HtmlCaptureService {
  private win: ElectronBrowserWindow | null = null
  private dbg: Debugger | null = null
  private loadedUrl: string | null = null
  private size = { width: 0, height: 0 }
  private queue: Promise<unknown> = Promise.resolve()
  private idle: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  /** Serialize every capture through the one window. */
  private run<T>(job: Job<T>): Promise<T> {
    const next = this.queue.then(job, job)
    this.queue = next.catch(() => undefined)
    return next.finally(() => this.armIdle())
  }

  private armIdle(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(() => {
      // Only when nothing else got queued meanwhile.
      void this.queue.then(() => this.destroyWindow())
    }, IDLE_MS)
  }

  private destroyWindow(): void {
    const win = this.win
    this.win = null
    this.dbg = null
    this.loadedUrl = null
    if (win && !win.isDestroyed()) {
      captureWindowIds.delete(win.id)
      win.destroy()
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.idle) clearTimeout(this.idle)
    this.destroyWindow()
    captureWindowIds = new Set()
  }

  private async window(): Promise<{ win: ElectronBrowserWindow; dbg: Debugger }> {
    if (this.disposed) throw new Error('Capture service is shut down')
    if (this.win && !this.win.isDestroyed() && this.dbg) return { win: this.win, dbg: this.dbg }
    const { BrowserWindow } = await import('electron')
    const win = new BrowserWindow({
      show: false,
      width: 800,
      height: 800,
      useContentSize: true,
      frame: false,
      skipTaskbar: true,
      paintWhenInitiallyHidden: true,
      backgroundColor: '#000000',
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
        spellcheck: false
      }
    })
    captureWindowIds.add(win.id)
    win.webContents.setAudioMuted(true)
    win.webContents.setFrameRate(60)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith('falmm-media://comp/')) event.preventDefault()
    })
    const dbg = win.webContents.debugger
    dbg.attach('1.3')
    this.win = win
    this.dbg = dbg
    this.loadedUrl = null
    return { win, dbg }
  }

  private async load(target: CaptureTarget): Promise<{ win: ElectronBrowserWindow; dbg: Debugger }> {
    const { win, dbg } = await this.window()
    const url = compositionPreviewUrl({
      projectId: target.projectId,
      documentId: target.documentId,
      revision: target.revision,
      mode: target.mode,
      ...(target.family ? { family: target.family } : {}),
      ...(target.placementId ? { placementId: target.placementId } : {})
    })
    const key = `${url}#${target.width ?? ''}x${target.height ?? ''}`
    if (this.loadedUrl === key) return { win, dbg }
    this.loadedUrl = null
    debug('load', url, target.width, target.height)
    await withTimeout(win.loadURL(url), READY_TIMEOUT_MS, 'loading the composition')
    debug('loaded')
    const dims = (await js(win, 
      `(() => { const r = document.getElementById('root'); return r ? { w: Number(r.getAttribute('data-width')), h: Number(r.getAttribute('data-height')) } : null })()`
    )) as { w: number; h: number } | null
    if (!dims || !(dims.w > 0) || !(dims.h > 0)) throw new Error('The composition did not render (no root element) — the document may not be a HyperFrames design')
    if (target.width && target.height) {
      dims.w = Math.round(target.width)
      dims.h = Math.round(target.height)
    }
    this.size = { width: dims.w, height: dims.h }
    win.setContentSize(dims.w, dims.h)
    debug('emulate', dims)
    await withTimeout(dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: dims.w, height: dims.h, deviceScaleFactor: 1, mobile: false }), 10_000, 'setting the capture size')
    await withTimeout(dbg.sendCommand('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 1 } }), 10_000, 'setting the capture background')
    await js(win, `(() => {
      const s = document.createElement('style');
      s.id = '__cm_capture_base';
      s.textContent = 'html,body{width:${dims.w}px!important;height:${dims.h}px!important;overflow:hidden!important}#root{width:${dims.w}px!important;height:${dims.h}px!important}';
      document.head.appendChild(s);
      const v = document.createElement('style'); v.id = '__cm_capture_vis'; document.head.appendChild(v);
      return true;
    })()`)
    await withTimeout(
      js(win, `new Promise((resolve) => {
        const t0 = Date.now();
        const tick = () => {
          if (window.__playerReady || Date.now() - t0 > ${READY_TIMEOUT_MS - 2000}) return resolve(!!window.__playerReady);
          setTimeout(tick, 30);
        };
        tick();
      })`),
      READY_TIMEOUT_MS,
      'waiting for the HyperFrames runtime'
    )
    const settle = await js(win, `(async () => {
      const cap = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), ms))]);
      const out = { fonts: 'ok', images: 0, pending: 0 };
      if (document.fonts) { try { out.fonts = await cap(document.fonts.ready.then(() => 'ok'), 6000) } catch (e) { out.fonts = 'error' } }
      const imgs = Array.from(document.images);
      const settled = await Promise.all(imgs.map((i) => cap(new Promise((r) => {
        if (i.complete && i.naturalWidth > 0) return r('ok');
        i.addEventListener('load', () => r('ok'), { once: true });
        i.addEventListener('error', () => r('error'), { once: true });
      }), 6000)));
      out.images = imgs.length;
      out.pending = settled.filter((x) => x !== 'ok').length;
      return out;
    })()`)
    debug('settled', settle)
    this.loadedUrl = key
    return { win, dbg }
  }

  private async setVisibility(win: ElectronBrowserWindow, css: string): Promise<void> {
    await js(win, `(() => { const s = document.getElementById('__cm_capture_vis'); if (s) s.textContent = ${JSON.stringify(css)}; return true })()`)
  }

  private async seek(win: ElectronBrowserWindow, t: number): Promise<void> {
    await withTimeout(
      js(win, `(async () => {
        const t = ${Number.isFinite(t) ? Math.max(0, t) : 0};
        const p = window.__player;
        try { p && p.pause && p.pause(); } catch (e) {}
        try { if (p && p.renderSeek) p.renderSeek(t); else if (p && p.seek) p.seek(t); } catch (e) {}
        const vids = Array.from(document.querySelectorAll('video'));
        await Promise.all(vids.map((v) => new Promise((res) => {
          if (!v.seeking && v.readyState >= 2) return res(true);
          const done = () => res(true);
          v.addEventListener('seeked', done, { once: true });
          v.addEventListener('loadeddata', done, { once: true });
          v.addEventListener('error', done, { once: true });
          setTimeout(done, 4000);
        })));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()`),
      10_000,
      'seeking the composition'
    )
  }

  private async screenshot(dbg: Debugger, format: 'png' | 'jpeg', quality: number | undefined, scale: number): Promise<Buffer> {
    const { width, height } = this.size
    debug('screenshot', format, scale)
    const res = (await withTimeout(dbg.sendCommand('Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' ? { quality: Math.round(Math.min(100, Math.max(1, quality ?? 90))) } : {}),
      clip: { x: 0, y: 0, width, height, scale },
      fromSurface: true,
      captureBeyondViewport: false
    }), 15_000, 'taking the screenshot')) as { data: string }
    return Buffer.from(res.data, 'base64')
  }

  private async failedFonts(win: ElectronBrowserWindow): Promise<string[]> {
    return (await js(win, `(() => {
      const out = [];
      if (document.fonts) document.fonts.forEach((f) => { if (f.status === 'error') out.push(String(f.family).replace(/^["']|["']$/g, '')); });
      return out;
    })()`)) as string[]
  }

  /** One frame at exact composition pixels (× scale). */
  captureFrame(req: CaptureFrameRequest): Promise<CaptureResult> {
    return this.run(async () => {
      const { win, dbg } = await this.load(req)
      await this.setVisibility(win, isolationCss({ hideText: req.hideText }))
      await this.seek(win, req.mode === 'static' ? 0 : req.t)
      let scale = req.scale && req.scale > 0 ? Math.min(1, req.scale) : 1
      if (req.maxEdge && req.maxEdge > 0) scale = Math.min(scale, req.maxEdge / Math.max(this.size.width, this.size.height))
      const bytes = await this.screenshot(dbg, req.format ?? 'png', req.quality, scale)
      return {
        bytes,
        width: Math.round(this.size.width * scale),
        height: Math.round(this.size.height * scale),
        failedFonts: await this.failedFonts(win)
      }
    })
  }

  /** Several frames of one document in one load (QC / poster / compare). */
  captureFrames(target: CaptureTarget, times: number[], format: 'png' | 'jpeg' = 'png'): Promise<CaptureResult[]> {
    return this.run(async () => {
      const { win, dbg } = await this.load(target)
      await this.setVisibility(win, '')
      const out: CaptureResult[] = []
      for (const t of times) {
        await this.seek(win, target.mode === 'static' ? 0 : t)
        out.push({ bytes: await this.screenshot(dbg, format, 92, 1), ...this.size, failedFonts: [] })
      }
      const failed = await this.failedFonts(win)
      for (const r of out) r.failedFonts = failed
      return out
    })
  }

  /**
   * Everything the PSD writer needs from one static frame, in one load:
   * layout + text metrics, composite, the plate (with `plan.plateHide`
   * hidden) and per-layer captures over black and white for difference
   * matting (see design-psd.ts).
   */
  captureLayers(
    target: CaptureTarget,
    planFor: (layout: CaptureLayout) => { plateHide: string[]; isolate: Array<{ id: string; part?: 'text' | 'background' }> }
  ): Promise<{
    layout: CaptureLayout
    composite: Buffer
    plate: Buffer
    layers: Array<{ id: string; part?: 'text' | 'background'; black: Buffer; white: Buffer }>
    failedFonts: string[]
  }> {
    return this.run(async () => {
      const { win, dbg } = await this.load({ ...target, mode: 'static' })
      await this.setVisibility(win, '')
      await this.seek(win, 0)
      const layout = (await js(win, LAYOUT_JS)) as CaptureLayout
      const composite = await this.screenshot(dbg, 'png', undefined, 1)
      const plan = planFor(layout)
      const hideCss = plan.plateHide.map((id) => `#L-${id}{visibility:hidden!important}`).join('\n')
      await this.setVisibility(win, hideCss)
      await nextFrames(win)
      const plate = await this.screenshot(dbg, 'png', undefined, 1)
      const layers: Array<{ id: string; part?: 'text' | 'background'; black: Buffer; white: Buffer }> = []
      for (const item of plan.isolate) {
        const shots: Record<'black' | 'white', Buffer> = { black: Buffer.alloc(0), white: Buffer.alloc(0) }
        for (const matte of ['black', 'white'] as const) {
          await this.setVisibility(win, isolationCss({ only: item.id, matte, ...(item.part ? { part: item.part } : {}) }))
          await nextFrames(win)
          shots[matte] = await this.screenshot(dbg, 'png', undefined, 1)
        }
        layers.push({ id: item.id, ...(item.part ? { part: item.part } : {}), ...shots })
      }
      await this.setVisibility(win, '')
      return { layout, composite, plate, layers, failedFonts: await this.failedFonts(win) }
    })
  }
}

const debug = (...args: unknown[]) => {
  if (process.env['CM_CAPTURE_DEBUG']) console.log('[html-capture]', ...args)
}

/** executeJavaScript with a timeout (a wedged page must fail the export, not hang it). */
function js<T = unknown>(win: ElectronBrowserWindow, code: string, ms = 15_000): Promise<T> {
  const what = code.replace(/\s+/g, ' ').slice(0, 60)
  debug('js', what)
  return withTimeout(win.webContents.executeJavaScript(code) as Promise<T>, ms, `running page script (${what}…)`)
}

async function nextFrames(win: ElectronBrowserWindow): Promise<void> {
  await js(win, 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Capture timed out ${what} (${Math.round(ms / 1000)} s)`)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    )
  })
}

/**
 * In-page measurement (runs in the capture window, settled static frame):
 * layer rects, z order and, for text layers, the content box, the exact
 * rendered line breaks (Range rects per character) and computed style.
 */
const LAYOUT_JS = `(() => {
  const root = document.getElementById('root');
  const r0 = root.getBoundingClientRect();
  const rel = (r) => ({ x: r.left - r0.left, y: r.top - r0.top, w: r.width, h: r.height });
  const layers = [];
  const texts = [];
  document.querySelectorAll('[data-layer-id]').forEach((el, i) => {
    const id = el.getAttribute('data-layer-id');
    const kind = el.getAttribute('data-layer-kind') || '';
    const role = el.getAttribute('data-layer-role') || '';
    const cs = getComputedStyle(el);
    layers.push({ id, role, kind, z: Number(cs.zIndex) || i, rect: rel(el.getBoundingClientRect()), blend: cs.mixBlendMode || 'normal' });
    if (kind !== 'text') return;
    const c = document.getElementById('C-' + id);
    if (!c) return;
    const s = getComputedStyle(c);
    const outer = c.getBoundingClientRect();
    const pl = parseFloat(s.paddingLeft) || 0, pr = parseFloat(s.paddingRight) || 0;
    const pt = parseFloat(s.paddingTop) || 0, pb = parseFloat(s.paddingBottom) || 0;
    const lines = [];
    let cur = '', top = null;
    const walker = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let node;
    while ((node = walker.nextNode())) {
      const text = node.textContent || '';
      for (let k = 0; k < text.length; k++) {
        const ch = text[k];
        if (ch === '\\n') { lines.push(cur); cur = ''; top = null; continue; }
        range.setStart(node, k); range.setEnd(node, k + 1);
        const rects = range.getClientRects();
        const rr = rects.length ? rects[rects.length - 1] : null;
        if (rr && rr.width > 0) {
          if (top !== null && rr.top > top + rr.height * 0.5) { lines.push(cur); cur = ''; }
          top = rr.top;
        }
        cur += ch;
      }
    }
    if (cur || !lines.length) lines.push(cur);
    const tt = s.textTransform;
    const fix = (l) => {
      let v = l.replace(/\\s+$/,'').replace(/^\\s+/,'');
      if (tt === 'uppercase') v = v.toUpperCase();
      else if (tt === 'lowercase') v = v.toLowerCase();
      return v;
    };
    const fontSizePx = parseFloat(s.fontSize) || 16;
    const lh = s.lineHeight === 'normal' ? fontSizePx * 1.2 : parseFloat(s.lineHeight);
    const ls = s.letterSpacing === 'normal' ? 0 : parseFloat(s.letterSpacing) || 0;
    const b = c.parentElement ? getComputedStyle(c.parentElement) : null;
    let rotation = 0, opacity = 1;
    if (b) {
      opacity = Number(b.opacity) || 0;
      const m = /rotate\\((-?[\\d.]+)deg\\)/.exec(c.parentElement.getAttribute('style') || '');
      if (m) rotation = Number(m[1]) || 0;
    }
    const bg = s.backgroundImage !== 'none' || (s.backgroundColor && s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent');
    texts.push({
      id, role,
      box: { x: outer.left - r0.left + pl, y: outer.top - r0.top + pt, w: Math.max(1, outer.width - pl - pr), h: Math.max(1, outer.height - pt - pb) },
      outer: rel(outer),
      lines: lines.map(fix).filter((l, idx, arr) => l.length || arr.length === 1),
      fontFamily: s.fontFamily.split(',')[0].trim().replace(/^["']|["']$/g, ''),
      fontWeight: Number(s.fontWeight) || 400,
      fontSizePx, lineHeightPx: lh || fontSizePx * 1.2, letterSpacingPx: ls,
      color: s.color,
      align: s.textAlign === 'center' ? 'center' : (s.textAlign === 'right' || s.textAlign === 'end') ? 'right' : 'left',
      hasBackground: !!bg, rotation, opacity
    });
  });
  return { width: r0.width, height: r0.height, layers, texts };
})()`
