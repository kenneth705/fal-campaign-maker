#!/usr/bin/env node
/* global process, window, console, Buffer, setTimeout */
/**
 * Stage C1 live QA (dev only): chat corrections on HyperFrames design masters
 * through REAL Opus (and a real fal plate job for the background request).
 * Launches the BUILT app on a FRESH scratch workspace, seeds design masters
 * (CAMPAIGN_MAKER_QA_HOOKS=1 → __cmQa.seedDesignFixture), sends chat messages
 * through the real campaignSendMessage IPC, times each turn, and saves before /
 * after renders of both masters (the cached design thumbnail capture path).
 *
 *   npx electron-vite build
 *   QA_ELECTRON=<electron copy outside the repo> node scripts/qa-chat-edits.mjs [--out docs/qa/2026-10-01/chat-edits]
 */
import { _electron as electron } from 'playwright'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
const assets = [join(root, '.qa-scratch/assets'), join(root, '.claude/worktrees/agent-a0f6666d3404639ff/.qa-scratch/assets')].find((d) => existsSync(join(d, 'logo-white.png')))
if (!assets) throw new Error('No QA assets dir (.qa-scratch/assets)')
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-10-01/chat-edits')))
const workspace = join(process.env.QA_WORKSPACE_PARENT ?? tmpdir(), `cm-chat-${Date.now()}`)
const seedDir = join(workspace, 'qa-seed')
mkdirSync(seedDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

// fal key: parse only the FAL_KEY line (the file also holds a non-shell note); never print it.
const falKey = /^\s*(?:export\s+)?FAL_KEY\s*=\s*["']?([^"'\s]+)/m.exec(readFileSync(join(homedir(), '.config/fal/env'), 'utf8'))?.[1]
if (!falKey) throw new Error('FAL_KEY not found in ~/.config/fal/env')

const ffmpeg = require('ffmpeg-static')
const tone = (file, expr) => {
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', expr, '-t', '8', '-ac', '2', '-ar', '44100', join(seedDir, file)])
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${file}`)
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

const report = { workspace, turns: [] }
const app = await electron.launch({
  executablePath: process.env.QA_ELECTRON ?? require('electron'),
  args: [root],
  env: { ...process.env, FAL_KEY: falKey, CAMPAIGN_MAKER_WORKSPACE_ROOT: workspace, CAMPAIGN_MAKER_QA_HOOKS: '1' }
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
  await page.waitForLoadState('domcontentloaded')
  const seed = await app.evaluate(async (_electron, f) => globalThis.__cmQa.seedDesignFixture(f), files)
  console.log('[qa] seeded', seed.projectId)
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
  const docs = { still: seed.still.documentId, motion: seed.motion.documentId }
  const state = () => call('campaignState', { projectId: seed.projectId })
  const shot = async (label) => {
    const s = await state()
    const out = {}
    for (const [k, documentId] of Object.entries(docs)) {
      const view = s.deliverables.find((d) => d.documentId === documentId)
      const revision = view?.headRevision ?? 1
      const thumb = await call('campaignDesignThumbnail', { projectId: seed.projectId, documentId, revision, maxEdge: 720 })
      const file = join(outDir, `${label}-${k}-r${revision}.jpg`)
      writeFileSync(file, Buffer.from(Object.values(thumb.bytes)))
      out[k] = { revision, file: file.slice(root.length + 1) }
    }
    return out
  }
  const send = async (text) => {
    const before = await state()
    const n = before.messages.length
    const t0 = Date.now()
    const after = await call('campaignSendMessage', { projectId: seed.projectId, text, selection: [] })
    const ms = Date.now() - t0
    const replies = after.messages.slice(n).filter((m) => m.role === 'assistant').map((m) => m.text)
    console.log(`[qa] "${text}" → ${ms} ms: ${replies.join(' | ')}`)
    return { text, ms, replies }
  }

  report.before = await shot('00-before')
  const messages = ["I don't want the logo there", 'make the headline yellow', 'move the button to the top right']
  for (const [i, text] of messages.entries()) {
    const turn = await send(text)
    turn.after = await shot(`${String(i + 1).padStart(2, '0')}-${text.replace(/[^a-z]+/gi, '-').toLowerCase().replace(/^-|-$/g, '')}`)
    report.turns.push(turn)
  }

  const bg = await send('give me a new background, a rainy neon street')
  const t0 = Date.now()
  const startRev = (await state()).deliverables.find((d) => d.documentId === docs.still)?.headRevision
  let landed = null
  while (Date.now() - t0 < 8 * 60_000) {
    await page.waitForTimeout(3000)
    const s = await state()
    const rev = s.deliverables.find((d) => d.documentId === docs.still)?.headRevision
    if (rev && startRev && rev > startRev) {
      landed = { ms: Date.now() - t0, revision: rev, message: s.messages.filter((m) => m.role === 'assistant').at(-1)?.text }
      break
    }
    const failed = s.messages.filter((m) => m.role === 'assistant' && /failed/i.test(m.text)).at(-1)
    if (failed && failed.createdAt > new Date(t0).toISOString()) {
      landed = { error: failed.text }
      break
    }
  }
  bg.landed = landed
  console.log('[qa] background landed', JSON.stringify(landed))
  bg.after = await shot('04-new-background')
  report.turns.push(bg)

  // Undo restores the previous background.
  await call('campaignUndo', { projectId: seed.projectId })
  report.undo = await shot('05-undo')
} finally {
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  // The dev app can ignore a polite quit: bound it, then kill only this run's process.
  await Promise.race([app.close(), new Promise((r) => setTimeout(r, 10_000))])
  if (app.process().exitCode === null) app.process().kill('SIGKILL')
}
