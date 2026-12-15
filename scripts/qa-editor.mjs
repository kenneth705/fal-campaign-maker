#!/usr/bin/env node
/* global process, window, document, console */
/**
 * WYSIWYG design-editor QA harness (dev only). Launches the BUILT app on a
 * FRESH scratch workspace, seeds HyperFrames design masters (same seed as
 * scripts/qa-html-player.mjs), and drives the editor like a user: retype the
 * headline, drag the logo, resize the CTA, recolour, delete + undo, drag a
 * timing bar, add / remove music. Each step checks the stored revision.
 *
 *   npx electron-vite build
 *   node scripts/qa-editor.mjs [--out docs/qa/2026-10-01/editor]
 *
 * Safety: CAMPAIGN_MAKER_WORKSPACE_ROOT = .qa-scratch/ws-editor-<ts>; the
 * window is invisible and click-through unless QA_KEEP=1; killed at the end.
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
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/editor')))
const workspace = join(process.env.QA_WS_ROOT ?? join(root, '.qa-scratch'), `ws-editor-${Date.now()}`)
const seedDir = join(workspace, 'qa-seed')
mkdirSync(seedDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

const ffmpeg = require('ffmpeg-static')
const tone = (file, expr, seconds = 8) => {
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', expr, '-t', String(seconds), '-ac', '2', '-ar', '44100', join(seedDir, file)])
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
  fontDisplay: copy(join(assets, 'Focal-Upright-VF_wght.ttf'), 'Focal-Upright-VF_wght.ttf'),
  fontBody: copy(join(assets, 'HALTimezone-Regular.otf'), 'HALTimezone-Regular.otf')
}

const report = { workspace, steps: [] }
const step = (name, ok, detail = {}) => {
  report.steps.push({ name, ok, ...detail })
  console.log(`[qa] ${ok ? 'PASS' : 'FAIL'} ${name}`, JSON.stringify(detail))
}

const app = await electron.launch({
  executablePath: process.env.QA_ELECTRON ?? require('electron'),
  // QA_APP_DIR: a temp app dir whose package.json points at a separate build (never Kenneth's out/).
  args: [process.env.QA_APP_DIR ?? root],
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
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)))
  await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => undefined)
  await page.waitForLoadState('domcontentloaded')

  const seed = await app.evaluate(async (_e, f) => globalThis.__cmQa.seedDesignFixture(f), files)
  report.seed = seed
  await page.reload()
  await page.getByText('HyperFrames QA').first().click({ timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=html-player]').length >= 2, null, { timeout: 30_000 })
  await page.waitForTimeout(1500)

  const getDoc = (documentId) =>
    page.evaluate(async ({ p, d }) => {
      const env = await window.falmm.campaignGetDocument({ projectId: p, documentId: d })
      if (!env.ok) throw new Error(JSON.stringify(env.error))
      return { revision: env.value.revision, design: env.value.doc.design }
    }, { p: seed.projectId, d: documentId })
  const layerOf = (doc, id) => doc.design.layers.find((l) => l.id === id)
  const waitRevision = async (documentId, above, timeout = 10_000) => {
    const t0 = Date.now()
    for (;;) {
      const doc = await getDoc(documentId)
      if (doc.revision > above) return doc
      if (Date.now() - t0 > timeout) throw new Error(`revision of ${documentId} stayed at ${doc.revision}`)
      await page.waitForTimeout(150)
    }
  }
  const stage = page.locator('[data-testid=editor-stage]')
  const waitStageReady = async (revision) => {
    await page.waitForFunction(
      (rev) => {
        const s = document.querySelector('[data-testid=editor-stage]')
        if (!s || (rev && Number(s.getAttribute('data-revision')) < rev)) return false
        const frames = [...s.querySelectorAll('iframe')]
        return frames.length === 1 && frames[0].getAttribute('data-ready') === 'true'
      },
      revision ?? 0,
      { timeout: 15_000 }
    )
    await page.waitForTimeout(250)
  }
  /** Screen point of a design-percent position inside the stage. */
  const at = async (xPct, yPct) => {
    const b = await stage.boundingBox()
    return { x: b.x + (xPct / 100) * b.width, y: b.y + (yPct / 100) * b.height }
  }
  const center = (box) => [box.x + box.w / 2, box.y + box.h / 2]
  const shot = (name) => page.screenshot({ path: join(outDir, name), type: 'jpeg', quality: 85 })

  // ---------------------------------------------------------------- still
  const stillId = seed.still.documentId
  const stillCard = page.locator('article[aria-label="Master still"]')
  await stillCard.getByRole('button', { name: 'Edit' }).click()
  await page.locator('[data-testid=design-editor]').waitFor()
  let doc = await getDoc(stillId)
  await waitStageReady(doc.revision)
  await shot('01-editor-open.jpg')

  // 1. Retype the headline (double-click → type → Enter).
  {
    const p = await at(...center(layerOf(doc, 'headline').box))
    await page.mouse.dblclick(p.x, p.y)
    await page.waitForTimeout(400)
    await page.keyboard.press('Meta+A')
    await page.keyboard.type('Faster than')
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.type('thought.')
    await shot('02-typing.jpg')
    await page.keyboard.press('Enter')
    const before = doc.revision
    doc = await waitRevision(stillId, before)
    const text = layerOf(doc, 'headline').text
    step('retype headline', text === 'Faster than\nthought.', { text, revision: doc.revision })
    await waitStageReady(doc.revision)
  }

  // 2. Drag the logo by (+30 %, +10 %).
  {
    const logo = layerOf(doc, 'logo').box
    const p = await at(...center(logo))
    const q = await at(logo.x + logo.w / 2 + 30, logo.y + logo.h / 2 + 10)
    await page.mouse.move(p.x, p.y)
    await page.mouse.down()
    for (let i = 1; i <= 12; i++) await page.mouse.move(p.x + ((q.x - p.x) * i) / 12, p.y + ((q.y - p.y) * i) / 12)
    await shot('03-dragging-logo.jpg')
    await page.mouse.up()
    const before = doc.revision
    doc = await waitRevision(stillId, before)
    const box = layerOf(doc, 'logo').box
    step('drag logo', Math.abs(box.x - (logo.x + 30)) < 2.5 && Math.abs(box.y - (logo.y + 10)) < 2.5, { from: logo, to: box })
    await waitStageReady(doc.revision)
  }

  // 3. Resize the CTA from its bottom-right handle.
  {
    const cta = layerOf(doc, 'cta').box
    const p = await at(...center(cta))
    await page.mouse.click(p.x, p.y)
    const handle = page.locator('[data-testid=editor-selection] [data-handle=se]')
    const hb = await handle.boundingBox()
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await page.mouse.down()
    for (let i = 1; i <= 8; i++) await page.mouse.move(hb.x + hb.width / 2 + i * 10, hb.y + hb.height / 2 + i * 2)
    await page.mouse.up()
    const before = doc.revision
    doc = await waitRevision(stillId, before)
    const box = layerOf(doc, 'cta').box
    step('resize CTA', box.w > cta.w + 3 && box.x === cta.x, { from: cta, to: box })
    await waitStageReady(doc.revision)
    await shot('04-cta-resized.jpg')
  }

  // 4. Recolour the headline from the toolbar.
  {
    const h = layerOf(doc, 'headline').box
    const p = await at(...center(h))
    await page.mouse.click(p.x, p.y)
    await page.locator('[data-testid=color-text-colour]').click()
    const hex = page.getByLabel('Hex colour')
    await hex.fill('#FFC857')
    await hex.press('Enter')
    const before = doc.revision
    doc = await waitRevision(stillId, before)
    const color = layerOf(doc, 'headline').style.color
    step('change headline colour', color?.toLowerCase() === '#ffc857', { color })
    await waitStageReady(doc.revision)
    await shot('05-recoloured.jpg')
  }

  // 4b. Add an image from the campaign's media, replace it, remove it.
  {
    const count = doc.design.layers.length
    await page.getByRole('button', { name: 'Add image' }).click()
    await page.locator('[data-testid=asset-picker]').waitFor()
    await page.locator('[data-testid=asset-picker] [data-asset-name]').filter({ hasText: /character/i }).first().click()
    let rev = doc.revision
    doc = await waitRevision(stillId, rev)
    const added = doc.design.layers.at(-1)
    step('add image', doc.design.layers.length === count + 1 && added.kind === 'image', { id: added.id, box: added.box })
    await waitStageReady(doc.revision)
    await shot('05b-image-added.jpg')
    await page.getByRole('button', { name: 'Replace image' }).click()
    await page.locator('[data-testid=asset-picker] [data-asset-name]').filter({ hasText: /plate/i }).first().click()
    rev = doc.revision
    doc = await waitRevision(stillId, rev)
    const replaced = doc.design.layers.find((l) => l.id === added.id)
    step('replace image', replaced.src.revisionId !== added.src.revisionId, { from: added.src.revisionId, to: replaced.src.revisionId })
    await waitStageReady(doc.revision)
    await page.getByRole('button', { name: 'Delete layer' }).click()
    rev = doc.revision
    doc = await waitRevision(stillId, rev)
    step('remove image', !doc.design.layers.some((l) => l.id === added.id))
    await waitStageReady(doc.revision)
  }

  // 5. Delete the subhead (keyboard), then undo.
  {
    const s = layerOf(doc, 'subhead').box
    const p = await at(...center(s))
    await page.mouse.click(p.x, p.y)
    await page.keyboard.press('Delete')
    let before = doc.revision
    doc = await waitRevision(stillId, before)
    step('delete subhead', !layerOf(doc, 'subhead'), { revision: doc.revision })
    await waitStageReady(doc.revision)
    await shot('06-deleted-with-undo-toast.jpg')
    await page.getByRole('button', { name: 'Undo (⌘Z)' }).click()
    before = doc.revision
    doc = await waitRevision(stillId, before)
    step('undo delete', Boolean(layerOf(doc, 'subhead')), { revision: doc.revision })
    await waitStageReady(doc.revision)
    await page.getByRole('button', { name: 'Redo (⇧⌘Z)' }).click()
    before = doc.revision
    doc = await waitRevision(stillId, before)
    step('redo delete', !layerOf(doc, 'subhead'), { revision: doc.revision })
    await page.keyboard.press('Meta+Z')
    before = doc.revision
    doc = await waitRevision(stillId, before)
    step('⌘Z undo again', Boolean(layerOf(doc, 'subhead')), { revision: doc.revision })
    await waitStageReady(doc.revision)
    await shot('07-after-undo.jpg')
  }

  await page.getByRole('button', { name: 'Done' }).click()
  await page.locator('[data-testid=design-editor]').waitFor({ state: 'detached' })
  await page.waitForTimeout(1200)
  await shot('08-masters-after-edit.jpg')

  // ---------------------------------------------------------------- motion
  const motionId = seed.motion.documentId
  const motionCard = page.locator('article[aria-label="Master motion"]')
  await motionCard.locator('[data-testid=master-preview]').dblclick()
  await page.locator('[data-testid=design-editor]').waitFor()
  doc = await getDoc(motionId)
  await waitStageReady(doc.revision)
  await shot('09-motion-editor.jpg')
  // Let the still editor's undo toasts expire (they sit over the timeline's right end).
  await page.waitForTimeout(6500)

  // 6. Drag the CTA timing bar later by ~1 s.
  {
    const before = layerOf(doc, 'cta').motion
    const bar = page.locator('[data-timing-bar=cta]')
    const bb = await bar.boundingBox()
    const ruler = await page.locator('[data-testid=timeline-ruler]').boundingBox()
    const pxPerSec = ruler.width / doc.design.duration
    await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) await page.mouse.move(bb.x + bb.width / 2 - (pxPerSec * i) / 10, bb.y + bb.height / 2)
    await page.mouse.up()
    const rev = doc.revision
    doc = await waitRevision(motionId, rev)
    const after = layerOf(doc, 'cta').motion
    step('drag CTA timing bar 1 s earlier', Math.abs(after.start - (before.start - 1)) < 0.25 && after.enter.at === after.start, { before: [before.start, before.end, before.enter?.at], after: [after.start, after.end, after.enter?.at] })
    await waitStageReady(doc.revision)
  }

  // 7. Trim the headline's end.
  {
    const before = layerOf(doc, 'headline').motion
    const trim = page.locator('[data-timing-bar=headline] [data-trim=end]')
    const tb = await trim.boundingBox()
    const ruler = await page.locator('[data-testid=timeline-ruler]').boundingBox()
    const pxPerSec = ruler.width / doc.design.duration
    await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) await page.mouse.move(tb.x + tb.width / 2 - (pxPerSec * 2 * i) / 10, tb.y + tb.height / 2)
    await page.mouse.up()
    const rev = doc.revision
    doc = await waitRevision(motionId, rev)
    const after = layerOf(doc, 'headline').motion
    step('trim headline end 2 s', Math.abs(after.end - (before.end - 2)) < 0.25 && after.start === before.start, { before: [before.start, before.end], after: [after.start, after.end] })
    await waitStageReady(doc.revision)
  }

  // 8. Change the CTA entrance preset.
  {
    await page.locator('[data-layer-row=cta]').click()
    await page.getByLabel('Entrance animation').selectOption('slide-up')
    const rev = doc.revision
    doc = await waitRevision(motionId, rev)
    step('entrance preset', layerOf(doc, 'cta').motion.enter.preset === 'slide-up', { enter: layerOf(doc, 'cta').motion.enter })
    await waitStageReady(doc.revision)
    await shot('10-timing-edited.jpg')
  }

  // 9. Add music, then remove it.
  {
    const count = doc.design.audio.length
    await page.getByRole('button', { name: /Add (music|another track)/ }).click()
    await page.locator('[data-testid=asset-picker]').waitFor()
    await shot('11-music-picker.jpg')
    const pick = page.locator('[data-testid=asset-picker] [data-asset-name]').filter({ hasText: /music/i }).first()
    await pick.click()
    let rev = doc.revision
    doc = await waitRevision(motionId, rev)
    const added = doc.design.audio.at(-1)
    step('add music', doc.design.audio.length === count + 1 && added.role === 'music', { audio: doc.design.audio.map((a) => `${a.id}:${a.role}`) })
    await waitStageReady(doc.revision)
    await shot('12-music-added.jpg')
    await page.getByRole('button', { name: 'Remove Music' }).last().click()
    rev = doc.revision
    doc = await waitRevision(motionId, rev)
    step('remove music', doc.design.audio.length === count, { audio: doc.design.audio.map((a) => `${a.id}:${a.role}`) })
  }

  // 10. Move the logo on the motion master too, then Escape twice to exit.
  {
    await waitStageReady(doc.revision)
    const logo = layerOf(doc, 'logo').box
    const p = await at(...center(logo))
    await page.mouse.move(p.x, p.y)
    await page.mouse.down()
    const q = await at(logo.x + logo.w / 2 + 20, logo.y + logo.h / 2)
    for (let i = 1; i <= 8; i++) await page.mouse.move(p.x + ((q.x - p.x) * i) / 8, p.y)
    await page.mouse.up()
    const rev = doc.revision
    doc = await waitRevision(motionId, rev)
    step('drag logo on motion master', Math.abs(layerOf(doc, 'logo').box.x - (logo.x + 20)) < 2.5, { to: layerOf(doc, 'logo').box })
    await waitStageReady(doc.revision)
    await shot('13-motion-final.jpg')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.locator('[data-testid=design-editor]').waitFor({ state: 'detached', timeout: 5000 })
    step('escape exits', true)
  }
  await page.waitForTimeout(1200)
  await shot('14-masters-final.jpg')
  report.passed = report.steps.every((s) => s.ok)
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`[qa] ${report.passed ? 'ALL PASS' : 'FAILURES'} — evidence in ${outDir}`)
} catch (error) {
  await app.firstWindow().then((p) => p.screenshot({ path: join(outDir, 'error.jpg'), type: 'jpeg', quality: 80 })).catch(() => undefined)
  report.error = String(error?.stack ?? error)
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  console.error('[qa] error', error)
  process.exitCode = 1
} finally {
  app.process().kill('SIGKILL')
}
