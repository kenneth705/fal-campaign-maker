#!/usr/bin/env node
/* global process, window, document, console */
/**
 * WYSIWYG editor on DELIVERABLES (dev QA). Seeds HyperFrames design masters,
 * approves them, builds Instagram Reels video 9:16 + Google 300×250 + IG feed
 * 1:1 through the real IPC, then in the Deliverables stage: double-click the
 * 300×250 tile → editor → drag logo, retype headline, undo; Inspector "Edit"
 * on the Reels video → drag the CTA timing bar. Checks that only that
 * deliverable's document changed, that the own-family override mirrors the
 * base box (what the placement renders), and approval-needs-redo.
 *
 *   npx electron-vite build --outDir .qa-out   (never into out/ while Kenneth runs it)
 *   QA_APP_DIR=.qa-app node scripts/qa-deliverable-editor.mjs [--out docs/qa/2026-10-01/deliverable-editor]
 *
 * Safety: fresh CAMPAIGN_MAKER_WORKSPACE_ROOT under .qa-scratch; invisible
 * window unless QA_KEEP=1; the launched app process is killed at the end.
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
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/deliverable-editor')))
const workspace = join(process.env.QA_WS_ROOT ?? join(root, '.qa-scratch'), `ws-deled-${Date.now()}`)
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

  const P = seed.projectId
  const ipcCall = (name, input) =>
    page.evaluate(async ({ n, i }) => {
      const env = await window.falmm[n](i)
      if (!env.ok) throw new Error(JSON.stringify(env.error))
      return env.value
    }, { n: name, i: input })
  const st0 = await ipcCall('campaignState', { projectId: P })
  for (const m of st0.deliverables.filter((d) => d.isMaster)) {
    await ipcCall('campaignApprove', { projectId: P, subject: m.kind === 'video' ? 'master-motion' : 'master-still', subjectId: m.documentId, revision: m.headRevision, note: 'qa' })
  }
  let st = await ipcCall('campaignBuildDeliverables', { projectId: P, presetIds: ['meta-ig-reels-video', 'gd-300x250', 'meta-ig-feed-square'], custom: [], versions: ['A'] })
  const derived = st.deliverables.filter((d) => !d.isMaster)
  report.built = derived.map((d) => ({ id: d.id, label: d.label, w: d.width, h: d.height, kind: d.kind, rev: d.headRevision }))
  step('built deliverables', derived.length >= 3, { built: report.built })
  const rect = derived.find((d) => d.width === 300 && d.height === 250)
  const reels = derived.find((d) => d.kind === 'video' && d.height > d.width)
  const square = derived.find((d) => d.kind === 'static' && d.width === d.height)
  // Approve the 300×250 first, so the edit must show "approve again".
  await ipcCall('campaignApprove', { projectId: P, subject: 'deliverable', subjectId: rect.documentId, revision: rect.headRevision, note: 'qa' })
  const snapshot = async () => Object.fromEntries(await Promise.all(st.deliverables.map(async (d) => [d.documentId, (await getDoc(d.documentId)).revision])))
  const revs0 = await snapshot()

  await page.locator('nav[aria-label="Campaign progress"] button').filter({ hasText: /Deliverables/ }).first().click()
  await page.locator('[data-testid=deliverable-tile]').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(2500)
  await shot('01-deliverables-grid.jpg')

  // ---------------------------------------------------------------- 300×250 via double-click
  await page.locator('[data-testid=deliverable-tile]').filter({ hasText: '300×250' }).first().dblclick()
  await page.locator('[data-testid=design-editor]').waitFor()
  let doc = await getDoc(rect.documentId)
  await waitStageReady(doc.revision)
  const header = await page.locator('[data-testid=design-editor] header').innerText()
  step('double-click opens editor on the deliverable', /Editing .*300×250/.test(header) && /this size only/.test(header), { header: header.replace(/\s+/g, ' ') })
  const family = 'square'
  await shot('02-rect-editor-open.jpg')
  {
    const logo = layerOf(doc, 'logo').box
    const p = await at(...center(logo))
    const q = await at(logo.x + logo.w / 2 + 12, logo.y + logo.h / 2 + 8)
    await page.mouse.move(p.x, p.y)
    await page.mouse.down()
    for (let i = 1; i <= 12; i++) await page.mouse.move(p.x + ((q.x - p.x) * i) / 12, p.y + ((q.y - p.y) * i) / 12)
    await page.mouse.up()
    const before = doc.revision
    doc = await waitRevision(rect.documentId, before)
    const box = layerOf(doc, 'logo').box
    const own = doc.design.variants[family]?.layers?.logo?.box
    step('drag logo on 300×250', Math.abs(box.x - (logo.x + 12)) < 3 && Math.abs(box.y - (logo.y + 8)) < 3, { from: logo, to: box })
    step('own-family override mirrors base (rendered box)', !own || (Math.abs(own.x - box.x) < 0.01 && Math.abs(own.y - box.y) < 0.01), { base: box, override: own ?? null })
    await waitStageReady(doc.revision)
    await shot('03-rect-logo-moved.jpg')
  }
  {
    const h = layerOf(doc, 'headline')
    const p = await at(...center(h.box))
    await page.mouse.dblclick(p.x, p.y)
    await page.waitForTimeout(400)
    await page.keyboard.press('Meta+A')
    await page.keyboard.type('Ship it today.')
    await page.keyboard.press('Enter')
    const before = doc.revision
    doc = await waitRevision(rect.documentId, before)
    step('retype headline on 300×250', layerOf(doc, 'headline').text === 'Ship it today.', { text: layerOf(doc, 'headline').text })
    await waitStageReady(doc.revision)
    const approveNote = await page.locator('[data-testid=design-editor] header').innerText()
    step('approval needs redo', /approve again/i.test(approveNote), {})
    await shot('04-rect-retyped.jpg')
  }
  {
    const logoBefore = layerOf(doc, 'logo').box
    await page.keyboard.press('Escape').catch(() => undefined)
    await page.keyboard.press('Meta+z')
    const before = doc.revision
    doc = await waitRevision(rect.documentId, before)
    step('undo restores headline', layerOf(doc, 'headline').text !== 'Ship it today.', { text: layerOf(doc, 'headline').text, logo: logoBefore })
    await waitStageReady(doc.revision)
  }
  const after1 = await snapshot()
  const others = Object.entries(after1).filter(([id]) => id !== rect.documentId)
  step('only the 300×250 document changed', others.every(([id, r]) => r === revs0[id]), { before: revs0, after: after1 })
  await page.getByRole('button', { name: 'Done' }).click()
  await page.locator('[data-testid=design-editor]').waitFor({ state: 'detached' })
  await page.waitForTimeout(1500)
  await shot('05-grid-after-rect-edit.jpg')

  // ---------------------------------------------------------------- Reels video via Inspector Edit
  await page.locator('[data-testid=deliverable-tile]').filter({ hasText: `${reels.width}×${reels.height}` }).first().click()
  await page.locator('[data-testid=deliverable-edit]').waitFor({ timeout: 10_000 })
  await shot('06-inspector-edit-button.jpg')
  await page.locator('[data-testid=deliverable-edit]').click()
  await page.locator('[data-testid=design-editor]').waitFor()
  doc = await getDoc(reels.documentId)
  await waitStageReady(doc.revision)
  await page.waitForTimeout(6500) // let earlier undo toasts expire
  await shot('07-reels-editor.jpg')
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
    doc = await waitRevision(reels.documentId, rev)
    const after = layerOf(doc, 'cta').motion
    step('drag CTA timing bar 1 s earlier on Reels video', Math.abs(after.start - (before.start - 1)) < 0.25, { before: [before.start, before.end], after: [after.start, after.end] })
    await waitStageReady(doc.revision)
  }
  {
    const logo = layerOf(doc, 'logo').box
    const p = await at(...center(logo))
    const q = await at(logo.x + logo.w / 2 + 15, logo.y + logo.h / 2 + 5)
    await page.mouse.move(p.x, p.y)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) await page.mouse.move(p.x + ((q.x - p.x) * i) / 10, p.y + ((q.y - p.y) * i) / 10)
    await page.mouse.up()
    const rev = doc.revision
    doc = await waitRevision(reels.documentId, rev)
    const box = layerOf(doc, 'logo').box
    const own = doc.design.variants.tall?.layers?.logo?.box
    step('drag logo on Reels video (tall family)', Math.abs(box.x - (logo.x + 15)) < 3, { from: logo, to: box, override: own ?? null })
    step('tall override mirrors base', !own || Math.abs(own.x - box.x) < 0.01, {})
    await waitStageReady(doc.revision)
    await shot('08-reels-edited.jpg')
  }
  const after2 = await snapshot()
  step('masters and square untouched', [square.documentId, ...st.deliverables.filter((d) => d.isMaster).map((d) => d.documentId)].every((id) => after2[id] === revs0[id]), { after: after2 })
  await page.getByRole('button', { name: 'Done' }).click()
  await page.locator('[data-testid=design-editor]').waitFor({ state: 'detached' })
  await page.waitForTimeout(2000)
  await shot('09-inspector-after.jpg')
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
