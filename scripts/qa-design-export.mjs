#!/usr/bin/env node
/* global process, window, document, console, Buffer */
/**
 * Design-doc export QA (Stage D, dev only). Launches the BUILT app on a FRESH
 * scratch workspace, seeds HyperFrames design masters (scripts/qa-html-player.mjs
 * fixture), then drives the real IPC export path the Export pane uses:
 * campaignExportBegin → campaignExportDesignItem (still: PNG/JPG/PSD; motion:
 * MP4 via the HyperFrames CLI) → campaignExportFinish. Also times the cached
 * design thumbnails, ffprobes the MP4, inspects the PSD layers and compares an
 * exported MP4 frame with the live preview iframe at the same time (SSIM).
 *
 *   npx electron-vite build
 *   node scripts/qa-design-export.mjs [--assets <dir>] [--out docs/qa/2026-10-01/export] [--inter]
 */
import { _electron as electron } from 'playwright'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/export')))
const inter = args.includes('--inter')
// Outside the repo's .qa-scratch: other harnesses clean that tree up with pkill patterns.
const workspace = join(process.env.QA_WORKSPACE_PARENT ?? join(root, '.qa-scratch'), `cm-dexp-${Date.now()}`)
const seedDir = join(workspace, 'qa-seed')
mkdirSync(seedDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

const ffmpeg = require('ffmpeg-static')
const ffprobe = require('ffprobe-static').path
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

const report = { workspace }
const app = await electron.launch({
  // QA_ELECTRON: a copy of the Electron binary outside the repo, so other
  // harnesses' process cleanup patterns can't kill this run's helpers.
  executablePath: process.env.QA_ELECTRON ?? require('electron'),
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
    if (m.type() === 'error') console.log('[renderer error]', m.text().slice(0, 300))
  })
  await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => undefined)
  await page.waitForLoadState('domcontentloaded')
  const seed = await app.evaluate(async (_electron, f) => globalThis.__cmQa.seedDesignFixture(f), files)
  report.seed = seed
  console.log('[qa] seeded', JSON.stringify(seed))
  app.process().stdout?.on('data', (d) => process.env.QA_MAIN_LOG && process.stdout.write(`[main] ${d}`))
  app.process().stderr?.on('data', (d) => process.env.QA_MAIN_LOG && process.stdout.write(`[main-err] ${d}`))
  await app.evaluate(({ app: a }) => {
    a.on('render-process-gone', (_e, wc, details) => console.log('RENDER GONE', wc.getURL().slice(0, 120), JSON.stringify(details)))
    a.on('child-process-gone', (_e, details) => console.log('CHILD GONE', JSON.stringify(details)))
  })
  await page.reload()
  await page.getByText('HyperFrames QA').first().click({ timeout: 30_000 })
  await page.waitForTimeout(1500)

  const call = (name, input) =>
    page.evaluate(
      async ({ name, input }) => {
        const env = await window.falmm[name](input)
        if (!env.ok) throw new Error(`${name}: ${env.error.code} ${env.error.message}`)
        return env.value
      },
      { name, input }
    )

  console.log('[qa] campaign open; capturing thumbnails')
  // --- thumbnails (cold, then cached)
  const t0 = Date.now()
  const thumb = await call('campaignDesignThumbnail', { projectId: seed.projectId, documentId: seed.still.documentId, revision: 1, maxEdge: 640 })
  const coldMs = Date.now() - t0
  const t1 = Date.now()
  await call('campaignDesignThumbnail', { projectId: seed.projectId, documentId: seed.still.documentId, revision: 1, maxEdge: 640 })
  report.thumbnail = { coldMs, cachedMs: Date.now() - t1, width: thumb.width, height: thumb.height, bytes: thumb.bytes.length ?? Object.keys(thumb.bytes).length, failedFonts: thumb.failedFonts }
  const thumbTall = await call('campaignDesignThumbnail', { projectId: seed.projectId, documentId: seed.still.documentId, revision: 1, family: 'tall', maxEdge: 640 })
  writeFileSync(join(outDir, 'thumb-still.jpg'), Buffer.from(Object.values(thumb.bytes)))
  writeFileSync(join(outDir, 'thumb-still-tall-variant.jpg'), Buffer.from(Object.values(thumbTall.bytes)))
  report.thumbnailTall = { width: thumbTall.width, height: thumbTall.height }
  console.log('[qa] thumbnail', JSON.stringify(report.thumbnail))

  // --- export via the real IPC path
  const stillId = `${seed.still.documentId}-d`
  const motionId = `${seed.motion.documentId}-d`
  const begin = await call('campaignExportBegin', { projectId: seed.projectId, deliverableIds: [stillId, motionId], prefer: 'latest' })
  await page.evaluate(() => {
    window.__qaProgress = []
    window.falmm.onCampaignExportProgress((p) => window.__qaProgress.push(p))
  })
  console.log('[qa] export begun', begin.exportId)
  const s0 = Date.now()
  const still = await call('campaignExportDesignItem', { projectId: seed.projectId, exportId: begin.exportId, deliverableId: stillId })
  report.stillMs = Date.now() - s0
  console.log('[qa] still exported', report.stillMs, 'ms')
  const m0 = Date.now()
  const motion = await call('campaignExportDesignItem', { projectId: seed.projectId, exportId: begin.exportId, deliverableId: motionId })
  report.motionMs = Date.now() - m0
  report.renderMs = motion.renderMs
  const finish = await call('campaignExportFinish', { projectId: seed.projectId, exportId: begin.exportId, aeComps: [], notes: [...still.notes, ...motion.notes], cancelled: false })
  report.finish = finish
  const progress = await page.evaluate(() => window.__qaProgress)
  report.progressEvents = progress.length
  report.progressSample = progress.filter((_, i) => i % Math.max(1, Math.floor(progress.length / 8)) === 0).map((p) => `${Math.round(p.fraction * 100)}% ${p.message}`)
  console.log('[qa] export', JSON.stringify({ stillMs: report.stillMs, motionMs: report.motionMs, renderMs: report.renderMs, path: finish.path }))

  const bundle = finish.path
  const list = (d, p = '') => readdirSync(join(d, p), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(d, join(p, e.name)) : [join(p, e.name)]))
  report.files = list(bundle)
  const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'))
  report.checks = manifest.items.map((i) => ({ label: i.label, checks: i.checks }))
  report.hyperframesNotes = manifest.hyperframes
  const mp4 = join(bundle, report.files.find((f) => f.endsWith('.mp4')))
  const png = join(bundle, report.files.find((f) => f.endsWith('.png') && f.startsWith('static')))
  const jpg = join(bundle, report.files.find((f) => f.endsWith('.jpg') && f.startsWith('static')))
  const psdPath = join(bundle, report.files.find((f) => f.endsWith('.psd')))
  const probe = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate', '-of', 'json', mp4], { encoding: 'utf8' })
  report.ffprobe = JSON.parse(probe.stdout)
  copyFileSync(jpg, join(outDir, 'export-still.jpg'))
  const poster = report.files.find((f) => f.startsWith('previews/'))
  if (poster) copyFileSync(join(bundle, poster), join(outDir, 'export-motion-poster.jpg'))
  report.mp4Bytes = readFileSync(mp4).length
  if (report.mp4Bytes < 1024 * 1024) copyFileSync(mp4, join(outDir, 'export-motion.mp4'))

  // --- PSD layer inspection
  const { readPsd } = await import('ag-psd')
  const psd = readPsd(readFileSync(psdPath), { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true })
  const walk = (layers, depth = 0) =>
    (layers ?? []).flatMap((l) => [
      { name: `${'  '.repeat(depth)}${l.name}`, bounds: [l.left, l.top, l.right, l.bottom], text: l.text ? { text: l.text.text, font: l.text.style?.font?.name, size: l.text.style?.fontSize } : undefined },
      ...walk(l.children, depth + 1)
    ])
  report.psd = { width: psd.width, height: psd.height, layers: walk(psd.children) }

  // --- MP4 frame vs live preview at the same t
  const t = 2.0
  const exported = join(outDir, `mp4-frame-t${t}.jpg`)
  spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(t + 0.5 / 30), '-i', mp4, '-frames:v', '1', '-q:v', '3', exported])
  const player = page.locator(`[data-testid=html-player][data-document-id="${seed.motion.documentId}"]`)
  let previewShot = null
  if (await player.count()) {
    await page.evaluate(
      ({ docId, t }) => {
        const iframe = document.querySelector(`[data-testid=html-player][data-document-id="${docId}"] iframe`)
        iframe.contentWindow.postMessage({ source: 'hf-parent', type: 'control', action: 'seek', timeSeconds: t }, '*')
      },
      { docId: seed.motion.documentId, t }
    )
    await page.waitForTimeout(800)
    previewShot = join(outDir, `preview-frame-t${t}.jpg`)
    await player.locator('iframe').screenshot({ path: previewShot, type: 'jpeg', quality: 92 })
  }
  const ssim = (a, b) => {
    const r = spawnSync(ffmpeg, ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0]scale=540:540,format=rgb24[a];[1]scale=540:540,format=rgb24[b];[a][b]ssim', '-f', 'null', '-'], { encoding: 'utf8' })
    return /All:([\d.]+)/.exec(r.stderr)?.[1] ?? null
  }
  if (previewShot) report.mp4VsPreviewSsim = ssim(exported, previewShot)
  // Still PNG vs the cached thumbnail (same capture path, different size).
  report.pngVsThumbSsim = ssim(png, join(outDir, 'thumb-still.jpg'))
  // side-by-side evidence
  if (previewShot) {
    spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-i', exported, '-i', previewShot, '-lavfi', '[0]scale=540:540[a];[1]scale=540:540[b];[a][b]hstack', '-q:v', '3', join(outDir, `compare-mp4-vs-preview-t${t}.jpg`)])
  }
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  console.log('[qa] report', JSON.stringify({ ...report, files: report.files.length, psd: report.psd.layers.map((l) => l.name) }, null, 2))
} finally {
  app.process().kill('SIGKILL')
}
