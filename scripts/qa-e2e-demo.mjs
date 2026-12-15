#!/usr/bin/env node
/* global process, window, document, console, setTimeout, requestAnimationFrame, getComputedStyle */
/**
 * End-to-end demo walk-through (dev QA only). Drives the BUILT app through the
 * real UI exactly as in the leadership demo, with real providers, on a scratch
 * workspace OUTSIDE the repo. Steps are resumable: pass the same --ws to
 * continue a campaign and --steps to pick which steps run.
 *
 *   npx electron-vite build
 *   QA_ELECTRON=<copy of Electron binary> node scripts/qa-e2e-demo.mjs --ws <dir> \
 *     --steps brief,concepts,masters,remake,chat,editor,deliverables,export
 *
 * Evidence: docs/qa/2026-10-01/e2e/*.jpg + report.json (appended per step).
 */
import { _electron as electron } from 'playwright'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const root = resolve(import.meta.dirname, '..')
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/e2e')))
const workspace = resolve(arg('ws', join(tmpdir(), `cm-e2e-${Date.now()}`)))
const steps = arg('steps', 'brief,concepts,masters,remake,chat,editor,deliverables,export').split(',')
const campaignName = arg('name', 'H3 Max launch')
mkdirSync(outDir, { recursive: true })
mkdirSync(workspace, { recursive: true })
const reportFile = join(outDir, 'report.jsonl')
const logFile = join(workspace, 'qa-main.log')
const record = (step, data) => {
  appendFileSync(reportFile, JSON.stringify({ at: new Date().toISOString(), step, ...data }) + '\n')
  console.log(`[qa:${step}]`, JSON.stringify(data).slice(0, 600))
}
const ffmpeg = require('ffmpeg-static')
const ffprobe = require('ffprobe-static').path

const falKey = /^\s*(?:export\s+)?FAL_KEY\s*=\s*["']?([^"'\s]+)/m.exec(readFileSync(join(homedir(), '.config/fal/env'), 'utf8'))?.[1]
if (!falKey) throw new Error('FAL_KEY not found in ~/.config/fal/env')

// Brand material to import through the UI (copied, never moved).
const importDir = join(workspace, 'qa-import/fal brand')
mkdirSync(importDir, { recursive: true })
const brandFiles = [
  [join(root, 'docs/brand/extracted/fal-lockup-white.svg'), 'fal-lockup-white.svg'],
  [join(root, 'docs/brand/extracted/fal-lockup-white.png'), 'fal-lockup-white.png'],
  [join(homedir(), 'Library/Fonts/Focal-Upright-VF_wght.ttf'), 'Focal-Upright-VF_wght.ttf'],
  [join(homedir(), 'Library/Fonts/HALTimezone-Regular.otf'), 'HALTimezone-Regular.otf']
]
for (const [from, to] of brandFiles) if (existsSync(from) && !existsSync(join(importDir, to))) copyFileSync(from, join(importDir, to))

const BRIEF = `fal is launching H3 Max, our fastest and highest-quality video generation model yet. It renders cinematic 1080p video with synchronised sound from a single prompt, and it runs on fal's inference cloud so developers get results in seconds, not minutes.

Goal: drive developer and creative-team sign-ups to try H3 Max on fal.
Audience: developers, technical founders and creative leads at studios and agencies who already use generative video and are frustrated by slow, flat results.
Key message: H3 Max turns a prompt into a finished, cinematic shot with sound — fast.
Tone: confident, precise, a little playful. Never hype-y.
CTA: Try H3 Max on fal. Destination: https://fal.ai/models/h3-max
Art direction: monochrome fal look with the white fal logo, glitch dust, the brand fonts (Focal for headlines, HAL Timezone for body). Real-looking cinematic footage, no fake UI.`

const ANSWERS = [
  'Placements: Instagram feed square 1080x1080, Instagram Stories 9:16, YouTube 16:9 1920x1080, LinkedIn 1200x628, and display banners 728x90 and 300x250. One version only, no A/B variants. Video length about 15 seconds with voiceover and music.',
  'That all sounds right. One version. 15 seconds. Please go ahead.',
  'Yes, the brief is complete — please propose concepts.'
]

const launch = async () => {
  const app = await electron.launch({
    executablePath: process.env.QA_ELECTRON ?? require('electron'),
    args: [root],
    env: { ...process.env, FAL_KEY: falKey, CAMPAIGN_MAKER_WORKSPACE_ROOT: workspace, CAMPAIGN_MAKER_QA_HOOKS: '1' }
  })
  const proc = app.process()
  proc.stdout?.on('data', (d) => appendFileSync(logFile, d))
  proc.stderr?.on('data', (d) => appendFileSync(logFile, `[stderr] ${d}`))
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
  await app.evaluate(({ app: a }) => {
    a.on('render-process-gone', (_e, wc, details) => console.log('RENDER GONE', wc.getURL().slice(0, 120), JSON.stringify(details)))
    a.on('child-process-gone', (_e, details) => console.log('CHILD GONE', JSON.stringify(details)))
  })
  const page = await app.firstWindow()
  const errors = []
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') {
      const t = `[${m.type()}] ${m.text().slice(0, 400)}`
      errors.push(t)
      appendFileSync(logFile, `[renderer] ${t}\n`)
    }
  })
  page.on('pageerror', (e) => {
    errors.push(`[pageerror] ${e.message}`)
    appendFileSync(logFile, `[renderer pageerror] ${e.stack ?? e.message}\n`)
  })
  // Stub dialogs: confirm() → yes; native open dialog → our brand folder files.
  page.on('dialog', (d) => void d.accept())
  await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => undefined)
  await page.waitForLoadState('domcontentloaded')
  return { app, page, errors }
}

const { app, page, errors } = await launch()
const shot = async (name, locator) => {
  const path = join(outDir, `${name}.jpg`)
  if (locator) await locator.screenshot({ path, type: 'jpeg', quality: 85 })
  else await page.screenshot({ path, type: 'jpeg', quality: 85 })
  return path
}
const call = (name, input) =>
  page.evaluate(
    async ({ name, input }) => {
      const env = await window.falmm[name](input)
      if (!env.ok) throw new Error(`${name}: ${env.error.code} ${env.error.message}`)
      return env.value
    },
    { name, input }
  )
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let projectId = null
const state = () => call('campaignState', { projectId })
const stage = async (label) => {
  await page.getByRole('navigation', { name: 'Campaign progress' }).getByRole('button', { name: new RegExp(label) }).click()
  await page.waitForTimeout(600)
}
const waitIdle = async (label, { timeoutMs = 20 * 60_000, everyMs = 15_000, onTick } = {}) => {
  const t0 = Date.now()
  let lastShot = 0
  let i = 0
  for (;;) {
    const s = await state()
    const active = s.jobs.filter((j) => !['succeeded', 'failed', 'cancelled', 'canceled', 'completed', 'done'].includes(j.state))
    if (s.busy === null && active.length === 0) return { ms: Date.now() - t0, state: s }
    if (Date.now() - t0 > timeoutMs) throw new Error(`${label}: timed out (busy=${JSON.stringify(s.busy)}, jobs=${active.map((j) => j.displayName + ':' + j.state).join(',')})`)
    if (onTick && Date.now() - lastShot > everyMs) {
      lastShot = Date.now()
      await onTick(i++, s, active, Date.now() - t0)
    }
    await sleep(2000)
  }
}
const sendChat = async (text, { waitMs = 5 * 60_000 } = {}) => {
  const before = (await state()).messages.length
  const t0 = Date.now()
  const box = page.getByPlaceholder('Ask for a change, answer a question')
  await box.click()
  await box.fill(text)
  await box.press('Enter')
  // wait for a reply after ours and the server not busy
  for (;;) {
    const s = await state()
    const fresh = s.messages.slice(before)
    if (s.busy === null && fresh.some((m) => m.role === 'assistant')) {
      return { ms: Date.now() - t0, replies: fresh.filter((m) => m.role !== 'user').map((m) => m.text), state: s }
    }
    if (Date.now() - t0 > waitMs) throw new Error(`chat reply timed out: ${text}`)
    await sleep(800)
  }
}

const openCampaign = async () => {
  const list = await call('campaignList', {})
  const c = list.campaigns.find((x) => x.name === campaignName)
  if (!c) return null
  projectId = c.projectId
  await page.getByText(campaignName).first().click({ timeout: 30_000 })
  await page.getByPlaceholder('Ask for a change, answer a question').waitFor({ timeout: 30_000 })
  await page.waitForTimeout(1500)
  return c.projectId
}

/** Sample the HtmlPlayer of a document: plays it through and reports smoothness + audio. */
const playThrough = async (documentId, name) => {
  const player = page.locator(`[data-testid=html-player][data-document-id="${documentId}"]`).first()
  await player.waitFor({ timeout: 60_000 })
  await player.scrollIntoViewIfNeeded()
  const frame = page.frames().find((f) => f.url().includes(`/${documentId}/`))
  if (!frame) return { error: 'no comp iframe' }
  await page.waitForTimeout(1500)
  const info = await frame.evaluate(() => {
    const audios = [...document.querySelectorAll('audio')].map((a) => ({ src: a.getAttribute('src')?.slice(-40), start: a.dataset.start, dur: a.duration, volume: a.dataset.volume }))
    const root = document.querySelector('[data-composition-id]')
    return { audios, duration: Number(root?.getAttribute('data-duration')), w: root?.getAttribute('data-width'), h: root?.getAttribute('data-height') }
  })
  // Start playback via the player's own button, then sample rAF cadence + audio progress inside the frame.
  await frame.evaluate(() => {
    window.__qaFrames = []
    const tick = (t) => {
      window.__qaFrames.push(t)
      if (window.__qaFrames.length < 4000) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  const controls = player.locator('xpath=..')
  await controls.getByRole('button', { name: 'Play' }).click()
  const t0 = Date.now()
  const samples = []
  const shots = []
  const dur = info.duration || 15
  let k = 0
  while (Date.now() - t0 < (dur + 3) * 1000) {
    await sleep(500)
    const s = await frame.evaluate(() => ({
      audio: [...document.querySelectorAll('audio')].map((a) => ({ t: +a.currentTime.toFixed(2), paused: a.paused, ended: a.ended, muted: a.muted }))
    }))
    const pos = await controls.getByRole('slider', { name: 'Playback position' }).inputValue().catch(() => null)
    samples.push({ wall: (Date.now() - t0) / 1000, pos: pos === null ? null : Number(pos), audio: s.audio })
    const wall = (Date.now() - t0) / 1000
    if (wall > k * (dur / 5)) {
      shots.push(await shot(`${name}-play-${k}`, player))
      if (k === 0) {
        // what the user sees: the text layers present at this moment (inside the comp)
        const vis = await frame.evaluate(() => [...document.querySelectorAll('[data-layer-role],[data-role]')].filter((e) => getComputedStyle(e).opacity !== '0' && getComputedStyle(e).visibility !== 'hidden').map((e) => e.getAttribute('data-layer-role') ?? e.getAttribute('data-role')).slice(0, 20)).catch(() => [])
        samples.push({ visibleAtStart: vis })
      }
      k++
    }
  }
  const frames = await frame.evaluate(() => window.__qaFrames)
  const gaps = frames.slice(1).map((t, i) => t - frames[i])
  const longGaps = gaps.filter((g) => g > 50).length
  return {
    info,
    rafFps: gaps.length ? +(1000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length)).toFixed(1) : null,
    longGaps,
    endPos: samples.at(-1)?.pos,
    samples: samples.filter((_, i) => i % 4 === 0),
    shots
  }
}

try {
  await page.waitForTimeout(1500)
  await openCampaign()

  // ---------------------------------------------------------------- legacy (template) campaign
  if (steps.includes('legacy')) {
    if (!projectId) throw new Error(`no campaign named ${campaignName}`)
    const st = await state()
    const out = { deliverables: st.deliverables.length, masters: st.deliverables.filter((d) => d.isMaster).map((d) => `${d.kind} r${d.headRevision}`) }
    for (const name of ['Masters', 'Deliverables']) {
      await stage(name)
      await page.waitForTimeout(5000)
      await shot(`20-legacy-${name.toLowerCase()}`)
    }
    await stage('Masters')
    const play = page.getByRole('button', { name: 'Play' }).first()
    if (await play.count()) {
      await play.click()
      await page.waitForTimeout(6000)
      await shot('20-legacy-masters-playing')
      out.played = true
    }
    out.pageErrors = errors.filter((e) => e.startsWith('[pageerror]'))
    out.crashed = (await page.locator('text=/Something went wrong|could not be opened/i').count()) > 0
    record('legacy', out)
  }

  // ---------------------------------------------------------------- 1 brief
  if (steps.includes('brief')) {
    const t0 = Date.now()
    if (!projectId) {
      await page.getByRole('button', { name: /New campaign|Start your first campaign/ }).first().click()
      await page.getByPlaceholder('e.g. H3 Max launch').fill(campaignName)
      await page.getByPlaceholder('e.g. H3 Max', { exact: true }).fill('H3 Max')
      await page.locator('textarea').last().fill(BRIEF)
      await shot('01-new-campaign-dialog')
      await page.getByRole('button', { name: 'Create campaign' }).click()
      await page.getByPlaceholder('Ask for a change, answer a question').waitFor({ timeout: 30_000 })
      const list = await call('campaignList', {})
      projectId = list.campaigns.find((x) => x.name === campaignName).projectId
    }
    // Wait for the first interview reply to the pasted brief.
    const first = await waitIdle('interview-first', { timeoutMs: 3 * 60_000 })
    record('brief', { createdToFirstReplyMs: Date.now() - t0, lastAssistant: first.state.messages.filter((m) => m.role === 'assistant').at(-1)?.text })
    // Import the brand folder through "Add files or folders…" (native dialog stubbed).
    await stage('Brief')
    await app.evaluate(({ dialog }, files) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files })
    }, [importDir])
    const ti = Date.now()
    const nBefore = (await state()).messages.length
    await page.getByRole('button', { name: 'Add files or folders…' }).click()
    for (let i = 0; i < 120 && !(await state()).messages.slice(nBefore).some((m) => /Imported/.test(m.text)); i++) await sleep(1000)
    await waitIdle('import', { timeoutMs: 2 * 60_000 })
    await page.waitForTimeout(1500)
    const afterImport = await state()
    record('import', { ms: Date.now() - ti, assets: afterImport.assets.map((a) => `${a.role}:${a.name}`), lastMessages: afterImport.messages.slice(-2).map((m) => `${m.role}: ${m.text}`) })
    await shot('02-brief-after-import')
    // Interview answers until the brief is ready.
    for (const a of ANSWERS) {
      const s = await state()
      if (s.campaign.brief?.readyForConcepts) break
      const r = await sendChat(a)
      record('interview-turn', { ms: r.ms, said: a.slice(0, 60), replies: r.replies.map((x) => x.slice(0, 400)), ready: r.state.campaign.brief?.readyForConcepts })
    }
    await shot('03-brief-filled')
    const s = await state()
    record('brief-final', {
      ready: s.campaign.brief?.readyForConcepts,
      brief: Object.fromEntries(Object.entries(s.campaign.brief).filter(([k]) => ['purpose', 'audience', 'message', 'tone', 'cta', 'destination', 'artDirection', 'format', 'placements'].includes(k)).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 160) : v])),
    })
  }

  // ---------------------------------------------------------------- 2 concepts
  if (steps.includes('concepts')) {
    let s = await state()
    if (!s.concepts?.length) {
      const t0 = Date.now()
      await stage('Concepts')
      await page.getByRole('button', { name: /Propose concepts/ }).first().click()
      await page.waitForTimeout(1000)
      await shot('04-concepts-proposing')
      s = (await waitIdle('propose', { timeoutMs: 6 * 60_000 })).state
      record('propose', { ms: Date.now() - t0, concepts: s.concepts.map((c) => ({ title: c.title, headline: c.headline })) })
    }
    await stage('Concepts')
    await page.waitForTimeout(800)
    await shot('05-concepts')
    const card = page.locator('article[aria-label^="Concept:"]').first()
    const headline = card.getByTitle('Double-click to edit').filter({ hasText: s.concepts[0].headline.slice(0, 12) }).first()
    const before = s.concepts[0].headline
    await headline.dblclick()
    const field = card.getByRole('textbox', { name: 'Headline' })
    await field.waitFor({ timeout: 5000 })
    // Remove an em dash if present, else change the last word.
    let next = before.includes('—') ? before.replace(/\s*—\s*/, '. ') : before.replace(/(\w+)([.!?]?)$/, (m, w, p) => (w.toLowerCase() === 'shot' ? 'take' : 'shot') + p)
    if (next === before) next = `${before} Now.`
    await field.fill(next)
    await field.press('Enter')
    await page.waitForTimeout(2500)
    s = await state()
    const edited = s.concepts.find((c) => c.headline === next)
    await shot('06-concept-edited')
    const badge = await card.getByText('Edited by hand').count()
    record('concept-edit', { before, after: next, saved: Boolean(edited), editedByHandBadge: badge > 0, source: edited?.revisionSource })
    const tsel = Date.now()
    if (!s.concepts.some((c) => c.status === 'selected')) {
      await card.getByRole('button', { name: 'Choose this concept' }).click()
      await waitIdle('select', { timeoutMs: 60_000 })
    }
    s = await state()
    record('concept-select', { ms: Date.now() - tsel, selected: s.concepts.find((c) => c.status === 'selected')?.title })
  }

  // ---------------------------------------------------------------- 3 masters
  const masterKey = (st) => st.deliverables.filter((d) => d.isMaster).map((d) => `${d.documentId}@${d.headRevision}`).sort().join(',')
  const masterRun = async (tag, remake, waitOnly = false) => {
    await stage('Masters')
    const t0 = Date.now()
    const beforeKey = waitOnly ? '' : masterKey(await state())
    if (!waitOnly) {
      if (remake) await page.getByRole('button', { name: 'Remake masters' }).click()
      else await page.getByRole('button', { name: 'Make the master' }).last().click()
    }
    const ticks = []
    const res = await waitIdle(`masters-${tag}`, {
      timeoutMs: 25 * 60_000,
      everyMs: 20_000,
      onTick: async (i, st, active, ms) => {
        const text = await page.locator('main, body').first().innerText().catch(() => '')
        ticks.push({ s: Math.round(ms / 1000), busy: st.busy, jobs: active.map((j) => `${j.displayName}:${j.state}`), activity: text.match(/(Designing|Generating|Writing|Rendering|Animating)[^\n]{0,80}/)?.[0] })
        if (i < 6 || i % 5 === 0) await shot(`${tag}-progress-${String(i).padStart(2, '0')}`)
      }
    })
    const idleMs = Date.now() - t0
    // Jobs done ≠ masters built: assembly (Scribe captions, design build) follows.
    let st = res.state
    const ta = Date.now()
    const assemblyShots = []
    while (Date.now() - ta < 5 * 60_000) {
      st = await state()
      const key = masterKey(st)
      if (key && key !== beforeKey && st.busy === null) break
      if (assemblyShots.length < 2 && Date.now() - ta > assemblyShots.length * 4000) assemblyShots.push(await shot(`${tag}-assembling-${assemblyShots.length}`))
      await sleep(1000)
    }
    record(`assembly-${tag}`, { jobsDoneMs: idleMs, assemblyMs: Date.now() - ta, built: masterKey(st) !== beforeKey })
    res.state = st
    await page.waitForTimeout(3000)
    const masters = res.state.deliverables.filter((d) => d.isMaster)
    record(`masters-${tag}`, { ms: Date.now() - t0, ticks, masters: masters.map((m) => ({ id: m.id, doc: m.documentId, kind: m.kind, rev: m.headRevision, status: m.status, w: m.width, h: m.height, dur: m.duration })), failedJobs: res.state.jobs.filter((j) => j.state === 'failed').map((j) => `${j.displayName}: ${j.error ?? ''}`) })
    await shot(`${tag}-done`)
    for (const m of masters) {
      const card = page.locator(`article[aria-label="${m.kind === 'video' ? 'Master motion' : 'Master still'}"]`)
      await card.scrollIntoViewIfNeeded()
      await page.waitForTimeout(2500)
      await shot(`${tag}-${m.kind}`, card)
      if (m.kind === 'video') record(`playback-${tag}`, await playThrough(m.documentId, `${tag}-video`))
    }
    return res.state
  }
  if (steps.includes('masters')) await masterRun('07-masters', false)
  if (steps.includes('masters-wait')) await masterRun('07-masters', false, true)
  if (steps.includes('remake')) await masterRun('08-remake', true)

  // ---------------------------------------------------------------- 5 chat corrections
  if (steps.includes('chat')) {
    await stage('Masters')
    for (const [i, text] of ["I don't want the logo there", 'Make the headline bigger', 'New background: a neon city at night'].entries()) {
      const r = await sendChat(text, { waitMs: 8 * 60_000 })
      const idle = await waitIdle(`chat-${i}`, { timeoutMs: 10 * 60_000 })
      await page.waitForTimeout(4000)
      record('chat-edit', { text, replyMs: r.ms, totalMs: r.ms + idle.ms, replies: r.replies.map((x) => x.slice(0, 300)), masters: idle.state.deliverables.filter((d) => d.isMaster).map((m) => `${m.kind} r${m.headRevision}`) })
      await shot(`09-chat-${i}`)
    }
  }

  // ---------------------------------------------------------------- 6 editor
  if (steps.includes('editor')) {
    const results = []
    const step = (name, ok, extra = {}) => {
      results.push({ name, ok, ...extra })
      console.log(`[qa:editor] ${ok ? 'PASS' : 'FAIL'} ${name}`)
    }
    const getDoc = (documentId) => call('campaignGetDocument', { projectId, documentId })
    const layerOf = (d, id) => d.doc.design.layers.find((l) => l.id === id)
    const waitRevision = async (documentId, above, timeout = 15_000) => {
      const t0 = Date.now()
      for (;;) {
        const d = await getDoc(documentId)
        if (d.revision > above) return d
        if (Date.now() - t0 > timeout) return d
        await page.waitForTimeout(150)
      }
    }
    const stageEl = page.locator('[data-testid=editor-stage]')
    const waitStageReady = async () => {
      await page.waitForFunction(() => {
        const st = document.querySelector('[data-testid=editor-stage]')
        const frames = st ? [...st.querySelectorAll('iframe')] : []
        return frames.length === 1 && frames[0].getAttribute('data-ready') === 'true'
      }, null, { timeout: 20_000 }).catch(() => undefined)
      await page.waitForTimeout(400)
    }
    const at = async (xPct, yPct) => {
      const b = await stageEl.boundingBox()
      return { x: b.x + (xPct / 100) * b.width, y: b.y + (yPct / 100) * b.height }
    }
    const center = (b) => [b.x + b.w / 2, b.y + b.h / 2]
    await stage('Masters')
    let s = await state()
    const still = s.deliverables.find((d) => d.isMaster && d.kind === 'static')
    const motion = s.deliverables.find((d) => d.isMaster && d.kind === 'video')
    const t0 = Date.now()
    await page.locator('article[aria-label="Master still"] [data-testid=master-preview]').dblclick()
    await page.locator('[data-testid=design-editor]').waitFor({ timeout: 20_000 })
    await waitStageReady()
    step('open editor by double-click', true, { ms: Date.now() - t0 })
    await shot('10-editor-open')
    let doc = await getDoc(still.documentId)
    const visible = (l) => l.visible && !(l.hiddenPlacements ?? []).includes('square')
    const headline = doc.doc.design.layers.find((l) => l.role === 'headline' && l.kind === 'text' && visible(l))
    {
      const p = await at(...center(headline.box))
      await page.mouse.dblclick(p.x, p.y)
      await page.waitForTimeout(400)
      await page.keyboard.press('Meta+A')
      await page.keyboard.type('One prompt.')
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.type('One take.')
      await page.keyboard.press('Enter')
      const before = doc.revision
      doc = await waitRevision(still.documentId, before)
      step('retype headline', layerOf(doc, headline.id).text === 'One prompt.\nOne take.', { text: layerOf(doc, headline.id).text })
      await waitStageReady()
      await shot('10b-editor-retyped')
    }
    const logo = doc.doc.design.layers.find((l) => l.role === 'logo' && visible(l))
    if (logo) {
      const p = await at(...center(logo.box))
      const dx = logo.box.x > 50 ? -8 : 8
      const q = await at(logo.box.x + logo.box.w / 2 + dx, logo.box.y + logo.box.h / 2)
      await page.mouse.click(p.x, p.y)
      await page.mouse.move(p.x, p.y)
      await page.mouse.down()
      for (let i = 1; i <= 12; i++) await page.mouse.move(p.x + ((q.x - p.x) * i) / 12, p.y + ((q.y - p.y) * i) / 12)
      await page.mouse.up()
      const before = doc.revision
      doc = await waitRevision(still.documentId, before)
      const b = layerOf(doc, logo.id).box
      step('drag logo', Math.abs(b.x - (logo.box.x + dx)) < 3, { from: logo.box, to: b })
      await waitStageReady()
    }
    const cta = doc.doc.design.layers.find((l) => l.role === 'cta' && visible(l))
    if (cta) {
      const p = await at(...center(cta.box))
      await page.mouse.click(p.x, p.y)
      const handle = page.locator('[data-testid=editor-selection] [data-handle=se]')
      const hb = await handle.boundingBox()
      if (hb) {
        await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
        await page.mouse.down()
        for (let i = 1; i <= 8; i++) await page.mouse.move(hb.x + hb.width / 2 + i * 6, hb.y + hb.height / 2 + i)
        await page.mouse.up()
        const before = doc.revision
        doc = await waitRevision(still.documentId, before)
        step('resize CTA', layerOf(doc, cta.id).box.w > cta.box.w + 2, { from: cta.box, to: layerOf(doc, cta.id).box })
      } else step('resize CTA', false, { note: 'no se handle' })
      await waitStageReady()
    }
    {
      const p = await at(...center(layerOf(doc, headline.id).box))
      await page.mouse.click(p.x, p.y)
      const size = page.locator('[data-testid=font-size] input, input[data-testid=font-size]').first()
      const before = doc.revision
      if (await size.count()) {
        const cur = Number(await size.inputValue())
        await size.fill(String(Math.round((cur + 1) * 10) / 10))
        await size.press('Enter')
        doc = await waitRevision(still.documentId, before)
        const before2 = layerOf(await getDoc(still.documentId).then((x) => x), headline.id)
        step('toolbar font size (px field +1)', Math.abs((layerOf(doc, headline.id).style.fontSize ?? 0) * 10.8 - (cur + 1)) < 1.2, { fieldPx: cur, fontSizePct: before2.style.fontSize })
      } else step('toolbar font size', false, { note: 'font-size input not found' })
      await waitStageReady()
      await shot('10c-editor-edited')
    }
    await page.getByRole('button', { name: 'Done' }).click()
    await page.locator('[data-testid=design-editor]').waitFor({ state: 'detached', timeout: 10_000 })
    await page.waitForTimeout(2500)
    await shot('10d-masters-after-still-edit')
    // motion master: timing bar + music
    await page.locator('article[aria-label="Master motion"] [data-testid=master-preview]').dblclick()
    await page.locator('[data-testid=design-editor]').waitFor({ timeout: 20_000 })
    await waitStageReady()
    let mdoc = await getDoc(motion.documentId)
    const mcta = mdoc.doc.design.layers.find((l) => l.role === 'cta' && l.motion)
    if (mcta) {
      const bar = page.locator(`[data-timing-bar="${mcta.id}"]`)
      const bb = await bar.boundingBox()
      const ruler = await page.locator('[data-testid=timeline-ruler]').boundingBox()
      if (bb && ruler) {
        const pxPerSec = ruler.width / mdoc.doc.design.duration
        await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2)
        await page.mouse.down()
        for (let i = 1; i <= 10; i++) await page.mouse.move(bb.x + bb.width / 2 + (pxPerSec * i) / 10, bb.y + bb.height / 2)
        await page.mouse.up()
        const rev = mdoc.revision
        mdoc = await waitRevision(motion.documentId, rev)
        const after = layerOf(mdoc, mcta.id).motion
        step('drag CTA timing bar 1 s later', Math.abs(after.start - (mcta.motion.start + 1)) < 0.3, { before: mcta.motion.start, after: after.start })
      } else step('drag CTA timing bar', false, { note: 'bar/ruler not found' })
      await waitStageReady()
    }
    {
      const music = mdoc.doc.design.audio.find((a) => a.role === 'music')
      if (music) {
        const rm = page.locator('[data-testid=sound-panel]').getByRole('button', { name: /Remove music/i }).first()
        if (await rm.count()) {
          const rev = mdoc.revision
          await rm.click()
          mdoc = await waitRevision(motion.documentId, rev)
          step('remove music', !mdoc.doc.design.audio.some((a) => a.id === music.id), { audio: mdoc.doc.design.audio.map((a) => a.role) })
          await waitStageReady()
          await shot('10e-motion-editor-music-removed')
          await page.getByRole('button', { name: /Add (music|another track)/ }).click()
          await page.locator('[data-testid=asset-picker]').waitFor({ timeout: 10_000 })
          const pick = page.locator('[data-testid=asset-picker] [data-asset-name]').filter({ hasText: /music/i }).first()
          const rev2 = mdoc.revision
          await pick.click()
          mdoc = await waitRevision(motion.documentId, rev2)
          step('add music back', mdoc.doc.design.audio.some((a) => a.role === 'music'), { audio: mdoc.doc.design.audio.map((a) => a.role) })
        } else step('remove music', false, { note: 'no Remove button in sound panel' })
      }
    }
    await shot('10f-motion-editor')
    await page.getByRole('button', { name: 'Done' }).click()
    await page.locator('[data-testid=design-editor]').waitFor({ state: 'detached', timeout: 10_000 })
    await page.waitForTimeout(2500)
    await shot('10g-masters-after-edits')
    record('editor', { results })
  }

  // ---------------------------------------------------------------- 7 deliverables
  if (steps.includes('deliverables')) {
    await stage('Masters')
    for (const label of ['still', 'motion']) {
      const btn = page.getByRole('button', { name: new RegExp(`^Approve ${label} r`) })
      if (await btn.count()) {
        await btn.click()
        await page.waitForTimeout(1500)
      }
    }
    await stage('Deliverables')
    await page.waitForTimeout(1500)
    // Make sure the demo spread is there: 1:1, 16:9 video, a billboard (plus the brief's picks).
    for (const size of ['still · 1200×1200', 'video · 1920×1080', 'still · 970×250']) {
      const box = page.locator('label').filter({ hasText: size }).first().locator('input[type=checkbox]')
      if ((await box.count()) && !(await box.isChecked())) await box.check()
    }
    await page.waitForTimeout(500)
    await shot('11-deliverables-picker')
    const t0 = Date.now()
    await page.locator('section[aria-labelledby="deploy-heading"]').getByRole('button', { name: /^Build/ }).first().click()
    await page.waitForTimeout(1500)
    const res = await waitIdle('build', { timeoutMs: 10 * 60_000 })
    await page.waitForTimeout(6000)
    await shot('12-deliverables-built')
    const derived = res.state.deliverables.filter((d) => !d.isMaster)
    const info = []
    for (const d of derived) {
      const { doc } = await call('campaignGetDocument', { projectId, documentId: d.documentId })
      info.push({ label: d.label, size: `${d.width}x${d.height}`, kind: d.kind, design: Boolean(doc.design), base: doc.design ? `${doc.design.base.width}x${doc.design.base.height}` : null, layers: doc.design?.layers.filter((l) => l.visible).length })
    }
    record('deliverables', { buildMs: Date.now() - t0, count: derived.length, info })
    // look at every tile large
    for (const [i, d] of derived.entries()) {
      const tile = page.locator('ul[aria-label="Deliverables"] li').nth(i)
      await tile.scrollIntoViewIfNeeded()
      await tile.screenshot({ path: join(outDir, `12-tile-${String(i).padStart(2, '0')}-${d.width}x${d.height}.jpg`), type: 'jpeg', quality: 85 }).catch(() => undefined)
    }
    // edit one: select the LinkedIn tile and ask in chat
    const target = derived.find((d) => d.width === 1200 && d.height === 628) ?? derived[0]
    const idx = derived.indexOf(target)
    await page.locator('ul[aria-label="Deliverables"] li').nth(idx).locator('button').first().click()
    await page.waitForTimeout(1500)
    const r = await sendChat('Make the headline a little smaller on this one', { waitMs: 6 * 60_000 })
    await waitIdle('edit-one', { timeoutMs: 6 * 60_000 })
    await page.waitForTimeout(4000)
    const after = (await state()).deliverables.find((d) => d.id === target.id)
    record('deliverable-edit', { target: target.label, replyMs: r.ms, replies: r.replies.map((x) => x.slice(0, 300)), rev: `${target.headRevision}→${after?.headRevision}` })
    await shot('13-deliverable-edited')
  }

  // ---------------------------------------------------------------- 8 export
  if (steps.includes('export')) {
    await stage('Export')
    await page.waitForTimeout(1500)
    await page.getByRole('radio', { name: 'Latest drafts' }).click().catch(() => undefined)
    await shot('14-export-pane')
    const t0 = Date.now()
    await page.getByRole('button', { name: /^Export bundle/ }).click()
    const progressShots = []
    let path = null
    for (let i = 0; i < 600; i++) {
      const reveal = page.getByRole('button', { name: /Reveal in Finder/ })
      if (await reveal.count()) break
      if (await page.getByText('The export did not finish').count()) break
      if (i % 15 === 5 && progressShots.length < 3) progressShots.push(await shot(`14-export-progress-${progressShots.length}`))
      await sleep(1000)
    }
    const exportMs = Date.now() - t0
    await shot('15-export-done')
    const pane = await page.locator('body').innerText()
    path = /(\/[^\n]*exports[^\n]*)/.exec(pane)?.[1]?.trim() ?? null
    const db = await call('campaignState', { projectId })
    const ws = workspace
    const list = (d, p = '') => readdirSync(join(d, p), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(d, join(p, e.name)) : [join(p, e.name)]))
    // newest export folder under the project
    const projDir = readdirSync(ws).find((n) => n.includes(projectId))
    const exportsRoot = join(ws, projDir, 'exports')
    const bundles = existsSync(exportsRoot) ? readdirSync(exportsRoot).sort() : []
    const bundle = bundles.length ? join(exportsRoot, bundles.at(-1)) : path
    const files = bundle && existsSync(bundle) ? list(bundle) : []
    const probes = files.filter((f) => f.endsWith('.mp4')).map((f) => {
      const r = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate', '-of', 'json', join(bundle, f)], { encoding: 'utf8' })
      return { file: f, probe: JSON.parse(r.stdout || '{}') }
    })
    for (const p of probes.slice(0, 3)) {
      const out = join(outDir, `16-mp4-frame-${p.file.replace(/\//g, '_')}.jpg`)
      spawnSync(ffmpeg, ['-y', '-loglevel', 'error', '-ss', '7', '-i', join(bundle, p.file), '-frames:v', '1', '-vf', 'scale=-1:640', out])
    }
    const counts = files.reduce((m, f) => ((m[f.split('.').pop()] = (m[f.split('.').pop()] ?? 0) + 1), m), {})
    record('export', { exportMs, bundle, counts, files: files.slice(0, 80), probes, pathInUi: path, busy: db.busy })
    writeFileSync(join(outDir, 'export-files.txt'), files.join('\n'))
  }
} catch (e) {
  record('error', { message: e.message, stack: e.stack?.split('\n').slice(0, 6) })
  await shot('zz-error').catch(() => undefined)
  process.exitCode = 1
} finally {
  record('console', { errors: errors.slice(0, 60), count: errors.length })
  if (!process.env.QA_HOLD) {
    const pid = app.process().pid
    await Promise.race([app.close().catch(() => undefined), sleep(15_000)])
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
    process.exit(process.exitCode ?? 0)
  }
}
