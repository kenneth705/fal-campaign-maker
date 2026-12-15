#!/usr/bin/env node
/* global process, window, console */
/**
 * Live check of the 2026-10-01 mustang fixes on a SCRATCH workspace (APFS clone
 * of the project, its own app.sqlite) with the .qa-out build and real fal:
 *   1. "I want those clips of the car as videos not stills" → H3 Max image-to-video
 *      jobs per still → swapped into the motion master as video (one change set)
 *   2. a redesign keeps text off until the end card
 *   3. "remove the glitch dust"
 *
 *   npx electron-vite build --outDir .qa-out
 *   QA_APP_DIR=.qa-app node scripts/qa-mustang-fix.mjs --ws <root> [--out docs/qa/2026-10-01/mustang-fix]
 */
import { _electron as electron } from 'playwright'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const root = resolve(import.meta.dirname, '..')
const ws = resolve(arg('ws', ''))
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/mustang-fix')))
const only = arg('only', 'all')
mkdirSync(outDir, { recursive: true })
const falKey = readFileSync(join(homedir(), '.config/fal/env'), 'utf8').split('\n').map((l) => /^\s*(?:export\s+)?FAL_KEY\s*=\s*["']?([^"'\s]+)/.exec(l)?.[1]).find(Boolean)
const report = { ws, steps: [] }
const save = () => writeFileSync(join(outDir, only === 'all' ? 'report.json' : `report-${only}.json`), JSON.stringify(report, null, 2))

const app = await electron.launch({
  executablePath: process.env.QA_ELECTRON ?? require('electron'),
  args: [process.env.QA_APP_DIR ?? root],
  env: { ...process.env, FAL_KEY: falKey, CAMPAIGN_MAKER_WORKSPACE_ROOT: ws }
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
  await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => undefined)
  await page.waitForTimeout(4000)
  await page.getByText('Mustang', { exact: false }).first().click({ timeout: 30_000 })
  await page.waitForTimeout(3000)
  const projectId = 'f418c903-0be2-4657-b5a0-0aabaa37deeb'
  const call = (name, input) =>
    page.evaluate(
      async ({ name, input }) => {
        const env = await window.falmm[name](input)
        if (!env.ok) throw new Error(`${name}: ${env.error.code} ${env.error.message}`)
        return env.value
      },
      { name, input }
    )
  const state = () => call('campaignState', { projectId })
  const motion = (s) => s.deliverables.filter((d) => d.isMaster && d.kind === 'video').at(-1)
  const docOf = async (d) => (await call('campaignGetDocument', { projectId, documentId: d.documentId }).catch(() => null))
  const thumb = async (label, d, t) => {
    const out = []
    for (const at of t) {
      const th = await call('campaignDesignThumbnail', { projectId, documentId: d.documentId, revision: d.headRevision ?? 1, maxEdge: 720 }).catch((e) => ({ error: String(e) }))
      if (th.error) { out.push(th.error); continue }
      const file = join(outDir, `${label}-t${at ?? 'poster'}.jpg`)
      writeFileSync(file, Buffer.from(Object.values(th.bytes)))
      out.push(file)
    }
    return out
  }
  const send = async (text) => {
    const n = (await state()).messages.length
    const t0 = Date.now()
    const after = await call('campaignSendMessage', { projectId, text, selection: [] })
    const replies = after.messages.slice(n).filter((m) => m.role === 'assistant').map((m) => m.text)
    console.log(`[qa] "${text}" → ${Date.now() - t0} ms: ${replies.join(' | ')}`)
    return { text, ms: Date.now() - t0, replies, n }
  }
  const jobsOf = (s) => (s.jobs ?? []).map((j) => ({ id: j.id ?? j.jobId, name: j.displayName, state: j.state, endpoint: j.endpointId, purpose: j.purpose, error: j.error, createdAt: j.createdAt, completedAt: j.completedAt }))
  const waitFor = async (label, pred, limitMs) => {
    const t0 = Date.now()
    while (Date.now() - t0 < limitMs) {
      await page.waitForTimeout(5000)
      const s = await state()
      const r = await pred(s)
      if (r) return { ms: Date.now() - t0, ...r }
    }
    return { ms: Date.now() - t0, timeout: true, label }
  }
  const layerSummary = (design) => design.layers.map((l) => `${l.id}:${l.kind}/${l.role}${l.visible ? '' : '(hidden)'}@${l.motion?.start ?? 0}-${l.motion?.end ?? design.duration}`)

  // ---- 1. videos not stills
  if (only === 'all' || only === 'clips') {
    const s0 = await state()
    const m0 = motion(s0)
    report.before = { motion: m0.documentId, revision: m0.headRevision }
    const turn = await send('I want those clips of the car as videos not stills')
    const s1 = await state()
    const clipJobs = jobsOf(s1).filter((j) => /H3 Max clip from your still/.test(j.name ?? ''))
    report.steps.push({ step: 'clips-request', ...turn, clipJobs })
    save()
    const landed = await waitFor('clips', async (s) => {
      const jobs = jobsOf(s).filter((j) => /H3 Max clip from your still/.test(j.name ?? ''))
      const m = motion(s)
      const done = jobs.length && jobs.every((j) => ['succeeded', 'failed', 'cancelled'].includes(j.state))
      return done && (m.headRevision ?? 1) > (m0.headRevision ?? 1) ? { jobs, revision: m.headRevision, message: s.messages.slice(turn.n).filter((x) => x.role === 'assistant').map((x) => x.text) } : done && jobs.every((j) => j.state !== 'succeeded') ? { jobs, failedAll: true } : null
    }, 15 * 60_000)
    const doc = await docOf(motion(await state()))
    report.steps.push({ step: 'clips-landed', ...landed, layers: doc?.doc?.design ? layerSummary(doc.doc.design) : doc && Object.keys(doc) })
    report.steps.at(-1).thumbs = await thumb('01-clips', motion(await state()), [null])
    save()
  }

  // ---- 1b. Kenneth's exact phrase: immediate strip + persisted in the brief
  const visibleTextBeforeEnd = (design) => {
    const end = Math.min(...design.layers.filter((l) => l.role === 'cta').map((l) => l.motion?.start ?? 0))
    return design.layers.filter((l) => l.kind === 'text' && l.visible && (l.role === 'caption' || (l.role !== 'cta' && (l.motion?.start ?? 0) < end - 0.05))).map((l) => l.id)
  }
  if (only === 'notext') {
    const before = await docOf(motion(await state()))
    const turn = await send('no text on screen until the cta with just the mustang logo and Ride the Mustang')
    const s = await state()
    const after = await docOf(motion(s))
    report.steps.push({
      step: 'notext-request', ...turn,
      textBefore: visibleTextBeforeEnd(before.doc.design), textAfter: visibleTextBeforeEnd(after.doc.design),
      revision: after.revision,
      brief: { captions: s.campaign?.brief?.sound?.captions, artDirectionTail: s.campaign?.brief?.artDirection?.slice(-200) }
    })
    report.steps.at(-1).thumbs = await thumb('03-notext', motion(s), [null])
    save()
  }

  // ---- 2. redesign keeps text off until the end card
  if (only === 'all' || only === 'redesign' || only === 'notext') {
    const s0 = await state()
    const m0 = motion(s0)
    const turn = await send('Redesign the motion master as a fresh fast-cut caper edit of the car shots.')
    report.steps.push({ step: 'redesign-request', ...turn, brief: { artDirection: s0.campaign?.brief?.artDirection?.slice(-300), captions: s0.campaign?.brief?.sound?.captions } })
    save()
    const built = await waitFor('redesign', async (s) => {
      const m = motion(s)
      return m.documentId !== m0.documentId ? { motion: m.documentId } : null
    }, 8 * 60_000)
    const d1 = await docOf(motion(await state()))
    report.steps.push({ step: 'redesign-built', ...built, layers: d1?.doc?.design ? layerSummary(d1.doc.design) : null })
    save()
    // Supplied stills animate by default on the new master.
    const m1 = motion(await state())
    const anim = await waitFor('redesign-clips', async (s) => {
      const m = motion(s)
      return (m.headRevision ?? 1) > (m1.headRevision ?? 1) ? { revision: m.headRevision } : null
    }, 12 * 60_000)
    const d2 = await docOf(motion(await state()))
    const design = d2?.doc?.design
    const end = design ? Math.min(...design.layers.filter((l) => l.role === 'cta').map((l) => l.motion?.start ?? 0)) : null
    report.steps.push({
      step: 'redesign-animated', ...anim,
      layers: design ? layerSummary(design) : null,
      textBeforeEndCard: design ? design.layers.filter((l) => l.kind === 'text' && l.visible && (l.motion?.start ?? 0) < end - 0.05).map((l) => l.id) : null,
      videoLayers: design ? design.layers.filter((l) => l.kind === 'video').length : null
    })
    report.steps.at(-1).thumbs = await thumb('02-redesign', motion(await state()), [null])
    save()
  }

  // ---- 3. remove the glitch dust
  if (only === 'all' || only === 'dust') {
    const turn = await send('remove the glitch dust')
    const d = await docOf(motion(await state()))
    report.steps.push({ step: 'dust', ...turn, layers: d?.doc?.design ? layerSummary(d.doc.design) : null })
    save()
  }
} catch (error) {
  report.error = String(error?.stack ?? error)
  console.error(error)
} finally {
  save()
  await app.close()
}
