#!/usr/bin/env node
/* global process, document, console, location, window, crypto */
/**
 * In-app preview audio check (dev QA). Opens a REAL campaign in a scratch
 * workspace root (APFS clone of the project folder + `.backup` of its DB,
 * registered in that root's own app.sqlite — never Kenneth's ./projects), goes
 * to Masters, presses Play on the motion master and inspects the composition
 * iframe's <audio> elements (paused / currentTime / muted / volume / errors)
 * plus the runtime's messages.
 *
 *   npx electron-vite build --outDir .qa-out
 *   QA_APP_DIR=.qa-app node scripts/qa-preview-audio.mjs --ws <root> --project <name> [--out docs/qa/2026-10-01/preview-audio]
 *        [--voice-clip <source mp4> --keyed-rev <revision of the keyed WebM on the character layer>]
 * With --voice-clip: imports that MP4 into the scratch campaign, re-places the
 * keyed WebM on the character layer through the real editor IPC (so its own
 * voice becomes the VO, captions via Scribe — needs FAL_KEY), then plays.
 */
import { _electron as electron } from 'playwright'
import { copyFileSync, writeFileSync, mkdirSync } from 'node:fs'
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
const projectName = arg('project', 'Trashboat-10-1')
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/preview-audio')))
mkdirSync(outDir, { recursive: true })
const report = { ws, steps: [], logs: [] }

const app = await electron.launch({
  executablePath: process.env.QA_ELECTRON ?? require('electron'),
  args: [process.env.QA_APP_DIR ?? root],
  env: { ...process.env, CAMPAIGN_MAKER_WORKSPACE_ROOT: ws }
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
  page.on('console', (m) => report.logs.push(`[${m.type()}] ${m.text().slice(0, 300)}`))
  page.on('response', (r) => r.status() >= 400 && report.logs.push(`[http ${r.status()}] ${r.url().slice(0, 160)}`))
  const audible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.isCurrentlyAudible()))
  await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => undefined)
  await page.waitForTimeout(5000)
  await page.screenshot({ path: join(outDir, '00-home.jpg'), type: 'jpeg', quality: 70 })
  await page.getByText(projectName, { exact: false }).first().click({ timeout: 30_000 })
  await page.locator('nav[aria-label="Campaign progress"] button').filter({ hasText: /Masters/ }).first().click()
  const voiceClip = arg('voice-clip', '')
  if (voiceClip) {
    const ipcCall = (name, input) =>
      page.evaluate(async ({ n, i }) => {
        const env = await window.falmm[n](i)
        if (!env.ok) throw new Error(JSON.stringify(env.error))
        return env.value
      }, { n: name, i: input })
    const st = await ipcCall('campaignList', {})
    const projectId = (Array.isArray(st) ? st : (st.campaigns ?? st.items ?? Object.values(st)[0])).find((c) => c.name === projectName).projectId
    const state = await ipcCall('campaignState', { projectId })
    const motion = state.deliverables.find((d) => d.isMaster && d.kind === 'video')
    const before = await ipcCall('campaignGetDocument', { projectId, documentId: motion.documentId })
    const local = join(arg('project-dir', ws), voiceClip.split('/').pop())
    copyFileSync(voiceClip, local)
    await ipcCall('campaignImportAssets', { projectId, role: 'character', scope: 'campaign', paths: [local] })
    const char = before.doc.design.layers.find((l) => l.role === 'character' && l.kind === 'video')
    const t0 = Date.now()
    await ipcCall('campaignApplyDesignOps', { projectId, changeSetId: crypto.randomUUID(), documentId: motion.documentId, expectedRevision: before.revision, request: 'Replaced Poppers', ops: [{ op: 'replaceSrc', layerId: char.id, revisionId: arg('keyed-rev', char.src.revisionId) }] })
    const after = await ipcCall('campaignGetDocument', { projectId, documentId: motion.documentId })
    const voB = before.doc.design.audio.find((a) => a.role === 'vo')
    const voA = after.doc.design.audio.find((a) => a.role === 'vo')
    const caps = (d) => d.design.layers.filter((l) => l.role === 'caption').map((l) => `${l.motion?.start}-${l.motion?.end} ${l.visible ? '' : '(hidden) '}${l.text}`)
    const msgs = (await ipcCall('campaignState', { projectId })).messages.slice(-2).map((m) => m.text)
    report.voice = { ms: Date.now() - t0, revisions: [before.revision, after.revision], voBefore: voB, voAfter: voA, character: { start: char.motion?.start }, captionsBefore: caps(before.doc), captionsAfter: caps(after.doc), chat: msgs }
    console.log('[qa] voice', JSON.stringify(report.voice, null, 1))
    await page.waitForTimeout(2000)
  }
  const card = page.locator('article[aria-label="Master motion"]')
  await card.locator('[data-testid=html-player] iframe').waitFor({ timeout: 30_000 })
  await page.waitForTimeout(4000)
  const frameOf = async () => {
    const handle = await card.locator('[data-testid=html-player] iframe').elementHandle()
    return handle.contentFrame()
  }
  const probe = async (label) => {
    const frame = await frameOf()
    const info = await frame.evaluate(() => {
      const media = [...document.querySelectorAll('audio, video')].map((el) => ({
        tag: el.tagName, id: el.id, paused: el.paused, t: Math.round(el.currentTime * 100) / 100, muted: el.muted, volume: el.volume,
        readyState: el.readyState, error: el.error ? `${el.error.code} ${el.error.message}` : null, src: (el.currentSrc || el.src).slice(0, 90)
      }))
      return { media, href: location.href.slice(0, 80) }
    })
    const heard = await audible()
    report.steps.push({ label, audible: heard, ...info })
    console.log(`[qa] ${label} audible=${JSON.stringify(heard)}`, JSON.stringify(info.media.filter((m) => m.tag === 'AUDIO').map((m) => [m.id, m.paused, m.t, m.volume])))
    return info
  }
  await probe('before play')
  await page.screenshot({ path: join(outDir, '01-masters.jpg'), type: 'jpeg', quality: 80 })
  await card.getByRole('button', { name: 'Play' }).click()
  await page.waitForTimeout(2500)
  await probe('2.5 s after play')
  await page.waitForTimeout(7000)
  await probe('9.5 s after play')
  await page.screenshot({ path: join(outDir, '02-playing.jpg'), type: 'jpeg', quality: 80 })
  report.corsSilence = report.logs.filter((l) => /outputs zeroes due to CORS/.test(l))
  report.passed = report.steps.slice(1).every((s) => s.audible.some(Boolean)) && report.corsSilence.length === 0
  console.log(`[qa] ${report.passed ? 'AUDIBLE' : 'SILENT'} cors-silence=${report.corsSilence.length}`)
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2))
} catch (error) {
  report.error = String(error?.stack ?? error)
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  console.error('[qa] error', error)
  process.exitCode = 1
} finally {
  app.process().kill('SIGKILL')
}
