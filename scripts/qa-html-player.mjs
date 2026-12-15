#!/usr/bin/env node
/* global process, window, document, console, performance, setTimeout, getComputedStyle, fetch */
/**
 * HtmlPlayer QA harness (dev only). Launches the BUILT app on a FRESH scratch
 * workspace, seeds a campaign whose masters are HyperFrames design documents
 * (DESIGN_FIXTURE, media imported through the normal ingest), opens it on the
 * Masters stage and measures the HyperFrames preview: static + video
 * screenshots, runtime frame cadence while playing, audio state, layout rects.
 *
 *   npx electron-vite build
 *   node scripts/qa-html-player.mjs [--assets <dir>] [--out docs/qa/2026-10-01/html-player] [--inter]
 *
 * <dir> (default .qa-scratch/assets, falling back to the design-lab worktree
 * copy) holds Focal-Upright-VF_wght.ttf, HALTimezone-Regular.otf,
 * logo-white.png, bg-square.png and frame-45b6.png (character). Audio is two
 * synthesized test tones. `--inter` seeds the bundled Inter fonts instead
 * (same stand-ins as scripts/hf-fixture.mjs, for layout comparison).
 *
 * Safety: CAMPAIGN_MAKER_WORKSPACE_ROOT = .qa-scratch/ws-html-<ts>; the window is
 * invisible and click-through unless QA_KEEP=1; the app is killed at the end.
 */
import { _electron as electron } from 'playwright'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const root = resolve(import.meta.dirname, '..')
const candidates = [arg('assets', ''), join(root, '.qa-scratch/assets'), join(root, '.claude/worktrees/agent-a0f6666d3404639ff/.qa-scratch/assets')].filter(Boolean)
const assets = candidates.find((d) => existsSync(join(d, 'logo-white.png')))
if (!assets) throw new Error(`No QA assets dir found (tried ${candidates.join(', ')})`)
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/html-player')))
const inter = args.includes('--inter')
const workspace = join(root, '.qa-scratch', `ws-html-${Date.now()}`)
const seedDir = join(workspace, 'qa-seed')
mkdirSync(seedDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

// --- seed files --------------------------------------------------------------
const ffmpeg = require('ffmpeg-static')
const tone = (file, expr) => {
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', expr, '-t', '8', '-ac', '2', '-ar', '44100', join(seedDir, file)])
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${file}: ${r.stderr}`)
  return join(seedDir, file)
}
const copy = (from, to) => {
  copyFileSync(from, join(seedDir, to))
  return join(seedDir, to)
}
const files = {
  plate: copy(join(assets, 'bg-square.png'), 'qa-plate.png'),
  character: copy(join(assets, existsSync(join(assets, 'frame-45b6.png')) ? 'frame-45b6.png' : 'busy.png'), 'qa-character.png'),
  logo: copy(join(assets, 'logo-white.png'), 'qa-logo.png'),
  music: tone('qa-music.wav', 'sine=frequency=220:sample_rate=44100'),
  vo: tone('qa-vo.wav', "aevalsrc='0.5*sin(2*PI*660*t)*lt(mod(t,1),0.4)':s=44100"),
  fontDisplay: inter ? copy(join(root, 'resources/fonts/Inter-Bold.ttf'), 'QaDisplay.ttf') : copy(join(assets, 'Focal-Upright-VF_wght.ttf'), 'Focal-Upright-VF_wght.ttf'),
  fontBody: inter ? copy(join(root, 'resources/fonts/Inter-Regular.ttf'), 'QaBody.ttf') : copy(join(assets, 'HALTimezone-Regular.otf'), 'HALTimezone-Regular.otf')
}

const report = { workspace, inter }
const app = await electron.launch({
  executablePath: require('electron'),
  args: [root],
  env: { ...process.env, CAMPAIGN_MAKER_WORKSPACE_ROOT: workspace, CAMPAIGN_MAKER_QA_HOOKS: '1' }
})
try {
  if (!process.env.QA_KEEP) {
    await app.evaluate(({ app: a, BrowserWindow }) => {
      const hide = (w) => {
        w.setOpacity(0)
        w.setIgnoreMouseEvents(true)
      }
      BrowserWindow.getAllWindows().forEach(hide)
      a.on('browser-window-created', (_e, w) => hide(w))
    })
  }
  const page = await app.firstWindow()
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(`[renderer ${m.type()}]`, m.text().slice(0, 300))
  })
  await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => undefined)
  await page.waitForLoadState('domcontentloaded')

  const seed = await app.evaluate(async (_electron, f) => globalThis.__cmQa.seedDesignFixture(f), files)
  report.seed = seed
  console.log('[qa] seeded', JSON.stringify(seed))

  report.compResponses = []
  page.on('response', async (res) => {
    if (!res.url().startsWith('falmm-media://comp/')) return
    report.compResponses.push({ url: res.url(), status: res.status(), csp: (await res.allHeaders())['content-security-policy'] ?? null })
  })
  // Inside the frame, a CSP-blocked probe proves the frame's own policy is in force.
  await page.reload()
  await page.getByText('HyperFrames QA').first().click({ timeout: 30_000 })
  const players = page.locator('[data-testid=html-player]')
  await players.first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=html-player]').length >= 2, null, { timeout: 30_000 })
  // Let fonts/media settle.
  await page.waitForTimeout(2500)

  const still = page.locator(`[data-testid=html-player][data-document-id="${seed.still.documentId}"]`)
  const motion = page.locator(`[data-testid=html-player][data-document-id="${seed.motion.documentId}"]`)
  await still.screenshot({ path: join(outDir, 'static.jpg'), type: 'jpeg', quality: 90 })
  await page.screenshot({ path: join(outDir, 'masters-pane.jpg'), type: 'jpeg', quality: 85 })

  // Frames inside the sandboxed iframes (Playwright reaches them over CDP).
  const frameFor = async (docId) => {
    for (let i = 0; i < 50; i++) {
      const f = page.frames().find((fr) => fr.url().includes(`/comp/`) && fr.url().includes(`/${docId}/`))
      if (f) return f
      await page.waitForTimeout(100)
    }
    throw new Error(`no frame for ${docId}`)
  }
  const stillFrame = await frameFor(seed.still.documentId)
  const motionFrame = await frameFor(seed.motion.documentId)
  const inspect = (frame) =>
    frame.evaluate(() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect()
        return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
      }
      const fonts = []
      document.fonts.forEach((f) => fonts.push(`${f.family}:${f.status}`))
      const imgs = [...document.images].map((i) => ({ id: i.id, ok: i.complete && i.naturalWidth > 0 }))
      const text = [...document.querySelectorAll('[data-layer-kind=text]')].map((el) => {
        const c = el.querySelector('.C')
        const range = document.createRange()
        range.selectNodeContents(c)
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size
        return { id: el.dataset.layerId, box: rect(el), lines, font: getComputedStyle(c).fontFamily }
      })
      return { fonts, imgs, text, root: rect(document.getElementById('root')) }
    })
  report.frameCspProbe = await stillFrame.evaluate(
    () =>
      new Promise((resolve) => {
        let violated = null
        document.addEventListener('securitypolicyviolation', (e) => (violated = `${e.violatedDirective} blocked ${e.blockedURI}`))
        fetch('https://example.com/x').then(
          () => resolve({ fetchExternal: 'allowed', violated }),
          () => setTimeout(() => resolve({ fetchExternal: 'blocked', violated }), 50)
        )
      })
  )
  console.log('[qa] csp', JSON.stringify(report.compResponses), JSON.stringify(report.frameCspProbe))
  report.staticFrame = await inspect(stillFrame)
  report.videoFrame = await inspect(motionFrame)
  console.log('[qa] static frame', JSON.stringify(report.staticFrame))

  // Count runtime state messages + rAF in the parent while playing.
  await page.evaluate(() => {
    window.__qaStates = []
    window.addEventListener('message', (e) => {
      const d = e.data
      if (d && d.source === 'hf-preview' && d.type === 'state') window.__qaStates.push({ t: performance.now(), frame: d.frame, playing: d.isPlaying })
      if (d && d.source === 'hf-preview' && d.type === 'media-autoplay-blocked') window.__qaAutoplayBlocked = true
    })
  })
  await motionFrame.evaluate(() => {
    window.__qaRaf = []
    const tick = (t) => {
      window.__qaRaf.push(t)
      if (window.__qaRaf.length < 2000) window.requestAnimationFrame(tick)
    }
    window.requestAnimationFrame(tick)
  })
  // Seek to a few times for paused screenshots first.
  const playerBox = motion
  const card = page.locator('article[aria-label="Master motion"]')
  for (const t of [0.5, 1.0, 2.0, 4.0, 7.5]) {
    await page.evaluate(
      ({ docId, t }) => {
        const iframe = document.querySelector(`[data-testid=html-player][data-document-id="${docId}"] iframe`)
        iframe.contentWindow.postMessage({ source: 'hf-parent', type: 'control', action: 'seek', timeSeconds: t }, '*')
      },
      { docId: seed.motion.documentId, t }
    )
    await page.waitForTimeout(400)
    await playerBox.screenshot({ path: join(outDir, `video-t${t.toFixed(1)}.jpg`), type: 'jpeg', quality: 88 })
  }
  // Back to 0 and play through the real control button.
  await page.evaluate(({ docId }) => {
    const iframe = document.querySelector(`[data-testid=html-player][data-document-id="${docId}"] iframe`)
    iframe.contentWindow.postMessage({ source: 'hf-parent', type: 'control', action: 'seek', timeSeconds: 0 }, '*')
  }, { docId: seed.motion.documentId })
  await page.waitForTimeout(300)
  await page.evaluate(() => {
    window.__qaStates = []
  })
  await motionFrame.evaluate(() => {
    window.__qaRaf = []
  })
  await card.getByRole('button', { name: 'Play' }).click()
  const t0 = Date.now()
  await page.waitForTimeout(1000)
  const audio1 = await motionFrame.evaluate(() =>
    [...document.querySelectorAll('audio')].map((a) => ({ id: a.id, paused: a.paused, t: Number(a.currentTime.toFixed(3)), muted: a.muted, volume: a.volume, readyState: a.readyState }))
  )
  await page.waitForTimeout(1000)
  const audio2 = await motionFrame.evaluate(() =>
    [...document.querySelectorAll('audio')].map((a) => ({ id: a.id, paused: a.paused, t: Number(a.currentTime.toFixed(3)), muted: a.muted, volume: a.volume }))
  )
  const elapsed = (Date.now() - t0) / 1000
  await playerBox.screenshot({ path: join(outDir, 'video-playing.jpg'), type: 'jpeg', quality: 88 })
  const states = await page.evaluate(() => window.__qaStates)
  const raf = await motionFrame.evaluate(() => window.__qaRaf)
  const audioCtx = await motionFrame.evaluate(() => {
    const p = window.__player
    return { hasPlayer: Boolean(p), keys: p ? Object.keys(p).slice(0, 30) : [] }
  })
  const playing = states.filter((s) => s.playing)
  const span = playing.length > 1 ? (playing.at(-1).t - playing[0].t) / 1000 : 0
  const frames = playing.length > 1 ? playing.at(-1).frame - playing[0].frame : 0
  const deltas = playing.slice(1).map((s, i) => s.frame - playing[i].frame)
  const gaps = playing.slice(1).map((s, i) => s.t - playing[i].t)
  report.playback = {
    wallSeconds: elapsed,
    stateMessages: playing.length,
    runtimeFramesAdvanced: frames,
    spanSeconds: Number(span.toFixed(3)),
    runtimeFps: span > 0 ? Number((frames / span).toFixed(2)) : 0,
    distinctFramesPosted: new Set(playing.map((s) => s.frame)).size,
    frameDeltaHistogram: deltas.reduce((h, d) => ((h[d] = (h[d] ?? 0) + 1), h), {}),
    maxMessageGapMs: gaps.length ? Number(Math.max(...gaps).toFixed(1)) : null,
    iframeRafFps: raf.length > 1 ? Number(((raf.length - 1) / ((raf.at(-1) - raf[0]) / 1000)).toFixed(1)) : 0,
    iframeRafMaxGapMs: raf.length > 1 ? Number(Math.max(...raf.slice(1).map((t, i) => t - raf[i])).toFixed(1)) : null,
    audioAt1s: audio1,
    audioAt2s: audio2,
    autoplayBlocked: Boolean(await page.evaluate(() => window.__qaAutoplayBlocked)),
    player: audioCtx
  }
  console.log('[qa] playback', JSON.stringify(report.playback, null, 2))

  // Mute toggle round-trip.
  await card.getByRole('button', { name: 'Mute' }).click()
  await page.waitForTimeout(300)
  report.muteButton = await card.getByRole('button', { name: /mute/i }).getAttribute('aria-label')
  await card.getByRole('button', { name: 'Pause' }).click()
  await page.waitForTimeout(300)
  report.timeLabel = await card.locator('.font-meta').innerText()

  // Deliverables tile (static thumbnail path) + Inspector are not seeded here;
  // the Masters still card already uses the static Thumbnail-equivalent path.
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`[qa] wrote evidence to ${outDir}`)
} finally {
  app.process().kill('SIGKILL')
}
