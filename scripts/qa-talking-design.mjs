#!/usr/bin/env node
/* global process, document, console, window, getComputedStyle */
/**
 * Talking / transparent character on HyperFrames design masters (dev QA).
 *
 *   npx electron-vite build --outDir .qa-out   (never into out/ while Kenneth runs it)
 *   node scripts/qa-talking-design.mjs --clips <dir with PopperLeft.png, poppers-talk.webm, poppers-greenscreen.mp4> \
 *        --ws <scratch workspace parent OUTSIDE the repo> [--phase import|chat|h3|all] [--out docs/qa/2026-10-01/talking-design]
 *
 * Launches the .qa-app launcher (package.json main → .qa-out) on a FRESH
 * workspace, seeds DESIGN_FIXTURE masters with PopperLeft as the character,
 * then:
 *   import — imports a VP9-alpha WebM + a green-screen MP4 (role character),
 *            places each on the motion master's character layer through the
 *            real campaignApplyDesignOps IPC (editor path), screenshots the
 *            HtmlPlayer and inspects the iframe <video>.
 *   chat   — "use #poppers-talk as Poppers" through the real chat turn (Opus).
 *   h3     — Kenneth's request (H3 Max reference-to-video job → keyed clip).
 * The app window is invisible; the app process is killed at the end.
 */
import { _electron as electron } from 'playwright'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const root = resolve(import.meta.dirname, '..')
const clips = resolve(arg('clips', ''))
const phase = arg('phase', 'import')
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/talking-design')))
const assets = join(root, '.claude/worktrees/agent-a0f6666d3404639ff/.qa-scratch/assets')
const workspace = join(resolve(arg('ws', '')), `ws-talk-${Date.now()}`)
const seedDir = join(workspace, 'qa-seed')
mkdirSync(seedDir, { recursive: true })
mkdirSync(outDir, { recursive: true })
const ffmpeg = require('ffmpeg-static')
const tone = (file, expr) => {
  spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', expr, '-t', '8', '-ac', '2', '-ar', '44100', join(seedDir, file)])
  return join(seedDir, file)
}
const copy = (from, to) => {
  copyFileSync(from, join(seedDir, to))
  return join(seedDir, to)
}
const files = {
  plate: copy(join(assets, 'bg-square.png'), 'qa-plate.png'),
  character: copy(join(clips, 'PopperLeft.png'), 'PopperLeft.png'),
  logo: copy(join(assets, 'logo-white.png'), 'qa-logo.png'),
  music: tone('qa-music.wav', 'sine=frequency=220:sample_rate=44100'),
  vo: tone('qa-vo.wav', "aevalsrc='0.5*sin(2*PI*660*t)*lt(mod(t,1),0.4)':s=44100"),
  fontDisplay: copy(join(assets, 'Focal-Upright-VF_wght.ttf'), 'Focal-Upright-VF_wght.ttf'),
  fontBody: copy(join(assets, 'HALTimezone-Regular.otf'), 'HALTimezone-Regular.otf')
}
const webm = copy(join(clips, 'poppers-talk.webm'), 'poppers-talk.webm')
const green = copy(join(clips, 'poppers-greenscreen.mp4'), 'poppers-greenscreen.mp4')

const report = { workspace, phase, steps: [] }
const step = (name, data) => {
  report.steps.push({ name, ...data })
  console.log(`[qa] ${name}`, JSON.stringify(data).slice(0, 600))
}
const app = await electron.launch({
  executablePath: require('electron'),
  args: [join(root, '.qa-app')],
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
  const seed = await app.evaluate(async (_e, f) => globalThis.__cmQa.seedDesignFixture(f), files)
  step('seeded', seed)
  const projectId = seed.projectId
  await app.evaluate(async (_e, { projectId, webm, green }) => {
    await globalThis.__cmQa.campaigns.importAssets(projectId, 'character', 'campaign', [webm, green])
  }, { projectId, webm, green })
  const assetsNow = await app.evaluate((_e, projectId) => globalThis.__cmQa.campaigns.state(projectId).assets.map((a) => ({ name: a.name, role: a.role, kind: a.mediaKind, revisionId: a.revisionId })), projectId)
  step('imported', { assets: assetsNow.filter((a) => a.kind === 'video') })
  const revOf = (stem) => assetsNow.find((a) => a.name.startsWith(stem))?.revisionId

  await page.reload()
  await page.getByText('HyperFrames QA').first().click({ timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=html-player]').length >= 2, null, { timeout: 30_000 })
  await page.waitForTimeout(1500)

  const motionDoc = seed.motion.documentId
  const docState = () => app.evaluate((_e, { projectId, motionDoc }) => {
    const { store } = globalThis.__cmQa.campaigns.context(projectId)
    const head = store.getDocument(motionDoc)
    const l = head.doc.design.layers.find((x) => x.role === 'character')
    return { revision: head.revision, layer: { kind: l.kind, fit: l.fit, src: l.src, box: l.box, motion: l.motion }, vo: head.doc.design.audio.find((a) => a.role === 'vo')?.revisionId }
  }, { projectId, motionDoc })
  const frameFor = async (docId) => {
    for (let i = 0; i < 80; i++) {
      const f = page.frames().find((fr) => fr.url().includes('/comp/') && fr.url().includes(`/${docId}/`))
      if (f) return f
      await page.waitForTimeout(100)
    }
    throw new Error(`no frame for ${docId}`)
  }
  const seekShot = async (t, file) => {
    await page.waitForTimeout(1200)
    await page.evaluate(({ docId, t }) => {
      const iframe = document.querySelector(`[data-testid=html-player][data-document-id="${docId}"] iframe`)
      iframe.contentWindow.postMessage({ source: 'hf-parent', type: 'control', action: 'seek', timeSeconds: t }, '*')
    }, { docId: motionDoc, t })
    await page.waitForTimeout(900)
    await page.locator(`[data-testid=html-player][data-document-id="${motionDoc}"]`).screenshot({ path: join(outDir, file), type: 'jpeg', quality: 88 })
    const frame = await frameFor(motionDoc)
    return frame.evaluate(() => [...document.querySelectorAll('video')].map((v) => ({ id: v.id, src: v.currentSrc.slice(-60), muted: v.muted, readyState: v.readyState, w: v.videoWidth, h: v.videoHeight, t: Math.round(v.currentTime * 100) / 100, fit: getComputedStyle(v).objectFit })))
  }
  const place = async (revisionId, label) => {
    const before = await docState()
    const layerId = await app.evaluate((_e, { projectId, motionDoc }) => globalThis.__cmQa.campaigns.context(projectId).store.getDocument(motionDoc).doc.design.layers.find((x) => x.role === 'character').id, { projectId, motionDoc })
    const t0 = Date.now()
    const res = await page.evaluate(async (input) => window.falmm.campaignApplyDesignOps(input), {
      projectId, changeSetId: `qa-${label}-${Date.now()}`, documentId: motionDoc, expectedRevision: before.revision, request: `QA: ${label} on the character`, ops: [{ op: 'replaceSrc', layerId, revisionId }]
    })
    const after = await docState()
    step(`placed ${label}`, { ms: Date.now() - t0, ok: res?.ok !== false, error: res?.error ?? null, before: before.layer, after: after.layer })
    return after
  }

  if (phase === 'import' || phase === 'all') {
    const a = await place(revOf('poppers-talk'), 'alpha-webm')
    step('alpha-webm iframe videos t=2', { videos: await seekShot(2, 'import-alpha-webm-t2.jpg'), kind: a.layer.kind })
    const b = await place(revOf('poppers-greenscreen'), 'greenscreen-mp4')
    step('green iframe videos t=2', { videos: await seekShot(2, 'import-greenscreen-keyed-t2.jpg'), kind: b.layer.kind })
    await seekShot(4.5, 'import-greenscreen-keyed-t4.5.jpg')
    const chatMsgs = await app.evaluate((_e, projectId) => globalThis.__cmQa.campaigns.state(projectId).messages.slice(-3).map((m) => m.text), projectId)
    step('chat notes', { chatMsgs })
  }
  if (phase === 'export') {
    // MP4 export through the real IPC path with the keyed green-screen clip on the character.
    await place(revOf('poppers-greenscreen'), 'greenscreen-mp4')
    const call = (name, input) => page.evaluate(async ({ name, input }) => {
      const env = await window.falmm[name](input)
      if (!env.ok) throw new Error(`${name}: ${env.error.code} ${env.error.message}`)
      return env.value
    }, { name, input })
    const motionId = `${motionDoc}-d`
    const begin = await call('campaignExportBegin', { projectId, deliverableIds: [motionId], prefer: 'latest' })
    const t0 = Date.now()
    const item = await call('campaignExportDesignItem', { projectId, exportId: begin.exportId, deliverableId: motionId })
    const finish = await call('campaignExportFinish', { projectId, exportId: begin.exportId, aeComps: [], notes: item.notes, cancelled: false })
    const found = spawnSync('find', [finish.path, '-name', '*.mp4'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
    const frames = []
    for (const t of [2, 4.5]) {
      const file = join(outDir, `export-mp4-keyed-t${t}.jpg`)
      spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', found[0], '-frames:v', '1', '-q:v', '3', file])
      frames.push(file)
    }
    step('mp4 export', { ms: Date.now() - t0, renderMs: item.renderMs, notes: item.notes, mp4: found, frames })
    await seekShot(2, 'export-preview-t2.jpg')
  }
  if (phase === 'chat' || phase === 'all') {
    const t0 = Date.now()
    await app.evaluate(async (_e, projectId) => globalThis.__cmQa.campaigns.sendMessage(projectId, 'use #poppers-talk as Poppers in the animated version', []), projectId)
    const s = await docState()
    const msgs = await app.evaluate((_e, projectId) => globalThis.__cmQa.campaigns.state(projectId).messages.slice(-2).map((m) => m.text), projectId)
    step('chat placement', { ms: Date.now() - t0, layer: s.layer, msgs, videos: await seekShot(2, 'chat-use-poppers-talk-t2.jpg') })
  }
  if (phase === 'h3' || phase === 'all') {
    // Back to the still image so the H3 path has character art to animate.
    const still = revOf('PopperLeft')
    await place(still, 'back-to-image')
    // The lines Poppers speaks (Kenneth's campaign has a selected concept with a VO script).
    await app.evaluate((_e, projectId) => {
      const { store, campaign } = globalThis.__cmQa.campaigns.context(projectId)
      const now = new Date().toISOString()
      store.addConcepts(campaign.id, [{ id: 'qa-concept', title: 'Harbor Haulers', hook: 'Haul junk', message: 'Build a fleet', compositionIdea: 'Poppers pitches the game', headline: 'Start with one little trash boat.', voScript: 'Start with one little trash boat. Haul junk, buy more boats, rule the harbor. Free on Steam.', voDirection: 'Gravelly, cheeky sea-rat, lively and warm.', createdAt: now }])
      store.selectConcept('qa-concept')
    }, projectId)
    const t0 = Date.now()
    await app.evaluate(async (_e, projectId) => globalThis.__cmQa.campaigns.sendMessage(projectId, 'Move Poppers in the animated version onto a green background, animate them with a nice VO — H3 can do the voice acting — knock out the green background and drop them back in. Poppers a bit bigger, lower.', []), projectId)
    step('h3 request sent', { ms: Date.now() - t0, msgs: await app.evaluate((_e, projectId) => globalThis.__cmQa.campaigns.state(projectId).messages.slice(-3).map((m) => m.text), projectId), layer: (await docState()).layer })
    const deadline = Date.now() + 9 * 60_000
    let s = await docState()
    while (Date.now() < deadline && s.layer.kind !== 'video') {
      await page.waitForTimeout(10_000)
      s = await docState()
    }
    const msgs = await app.evaluate((_e, projectId) => globalThis.__cmQa.campaigns.state(projectId).messages.slice(-4).map((m) => m.text), projectId)
    step('h3 landed', { ms: Date.now() - t0, layer: s.layer, vo: s.vo, msgs })
    if (s.layer.kind === 'video') {
      for (const t of [1, 3, 5]) step(`h3 t=${t}`, { videos: await seekShot(t, `h3-talking-t${t}.jpg`) })
    }
  }
  report.final = await docState()
} catch (error) {
  report.error = String(error?.stack ?? error)
  console.error(error)
} finally {
  writeFileSync(join(outDir, `report-${phase}.json`), JSON.stringify(report, null, 2))
  app.process().kill('SIGKILL')
}
