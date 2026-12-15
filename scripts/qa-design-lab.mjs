#!/usr/bin/env node
/* global process, window, console, Buffer */
/**
 * Design QA lab harness (dev only). Renders `buildComposition` for every ratio
 * class × arrangement through the app's real WebGPU CampaignRenderer and saves
 * PNGs + contact sheets, so layout changes are LOOKED at, not assumed.
 *
 *   npx electron-vite build
 *   node scripts/qa-design-lab.mjs --assets <dir> --out docs/qa/2026-09-30/statics [--arrangements edge,split,band] [--legacy]
 *   node scripts/qa-design-lab.mjs --assets <dir> --measure      # char advance table for text-metrics.ts
 *
 * <dir> must hold: Focal-Upright-VF_wght.ttf, HALTimezone-Regular.otf,
 * logo-white.png, bg-square.png, bg-tall.png, bg-wide.png (+ optional busy.png).
 *
 * Safety: a FRESH scratch workspace (CAMPAIGN_MAKER_WORKSPACE_ROOT under
 * .qa-scratch/ws-<timestamp>) so the Electron profile and single-instance lock
 * never touch a real workspace; the window is invisible and click-through
 * unless QA_KEEP=1. The app is killed at the end (it holds no user data).
 */
import { _electron as electron } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const flag = (name) => args.includes(`--${name}`)
const root = resolve(import.meta.dirname, '..')
const assets = resolve(arg('assets', join(root, '.qa-scratch/assets')))
const outDir = resolve(arg('out', join(root, 'docs/qa/2026-09-30/statics')))
const arrangements = arg('arrangements', 'edge,split,band').split(',')
const only = arg('only', '')
const workspace = join(root, '.qa-scratch', `ws-${Date.now()}`)
mkdirSync(workspace, { recursive: true })

const b64 = (file) => readFileSync(join(assets, file)).toString('base64')
const pngSize = (file) => {
  const buf = readFileSync(join(assets, file))
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

const fonts = [
  { family: 'Focal', weight: '100 900', b64: b64('Focal-Upright-VF_wght.ttf') },
  { family: 'HAL Timezone', weight: '400', b64: b64('HALTimezone-Regular.otf') }
]

const app = await electron.launch({
  executablePath: require('electron'),
  args: [root],
  env: { ...process.env, CAMPAIGN_MAKER_WORKSPACE_ROOT: workspace }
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
  await page.waitForFunction(() => Boolean(window.__campaignDesignLab), null, { timeout: 60_000 })

  if (flag('measure')) {
    const chars = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('')
    const table = {}
    for (const [family, weight] of [['Focal', 500], ['Focal', 600], ['HAL Timezone', 400]]) {
      table[`${family}|${weight}`] = await page.evaluate((req) => window.__campaignDesignLab.measure(req), { fonts, family, weight, chars })
    }
    console.log(JSON.stringify({ chars, table }))
  } else {
    const media = {}
    const ref = (file) => {
      const id = file.replace(/\W/g, '-')
      media[id] = b64(file)
      return { assetId: id, revisionId: id, ...pngSize(file) }
    }
    const logo = ref('logo-white.png')
    const bgs = { square: ref('bg-square.png'), tall: ref('bg-tall.png'), wide: ref('bg-wide.png') }
    let busy = null
    try {
      busy = ref('busy.png')
    } catch {
      busy = null
    }
    const palette = { background: '#0B0A10', text: '#FFFFFF', accent: '#8B5CF6', ctaText: '#FFFFFF', dust: '#8B5CF6', dustSecondary: '#2DD4BF' }
    const content = (headline, background) => ({
      headline,
      subhead: 'Renders faster than real time.',
      cta: 'Experience the triangle',
      palette,
      fonts: {
        headline: { family: 'Focal', postscriptName: 'Focal-Medium', weight: 500 },
        body: { family: 'HAL Timezone', postscriptName: 'HALTimezone-Regular', weight: 400 }
      },
      logo,
      background,
      triangle: true,
      dust: true,
      dustSeed: 0x4bde72
    })
    const STORY = [0.14, 0.06, 0.35, 0.06]
    const M5 = [0.05, 0.05, 0.05, 0.05]
    const GD = [0.06, 0.04, 0.06, 0.04]
    const targets = [
      ['square', 1080, 1080, [0.06, 0.06, 0.06, 0.06], bgs.square],
      ['portrait', 1440, 1800, M5, bgs.square],
      ['tall', 1440, 2560, STORY, bgs.tall],
      ['landscape', 1200, 628, M5, bgs.wide],
      ['landscape', 300, 250, GD, bgs.square],
      ['banner', 728, 90, GD, bgs.wide],
      ['banner', 970, 250, GD, bgs.wide],
      ['skyscraper', 160, 600, GD, bgs.tall],
      ['tall', 300, 600, GD, bgs.tall]
    ]
    const headlines = [['short', 'Pick three.'], ['long', 'The fastest way to ship generative video at scale']]
    const jobs = []
    for (const arrangement of flag('legacy') ? ['legacy'] : arrangements) {
      for (const [hk, headline] of headlines) {
        for (const [cls, w, h, safe, bg] of targets) {
          const name = `${arrangement}_${cls}_${w}x${h}_${hk}`
          if (only && !name.includes(only)) continue
          jobs.push({
            name,
            content: content(headline, bg),
            target: { compositionId: name, deliverableId: name, ratioClass: cls, output: { kind: 'static', width: w, height: h, fps: 30, duration: 0, safeArea: safe } },
            options: flag('legacy') ? undefined : { arrangement }
          })
        }
      }
      if (busy) {
        for (const [cls, w, h, safe] of [['tall', 1080, 1920, STORY], ['square', 1080, 1080, M5], ['landscape', 1200, 628, M5]]) {
          const name = `${arrangement}_${cls}_${w}x${h}_busy`
          if (only && !name.includes(only)) continue
          jobs.push({
            name,
            content: content('Pick three.', busy),
            target: { compositionId: name, deliverableId: name, ratioClass: cls, output: { kind: 'static', width: w, height: h, fps: 30, duration: 0, safeArea: safe } },
            options: flag('legacy') ? undefined : { arrangement }
          })
        }
      }
    }
    mkdirSync(outDir, { recursive: true })
    const results = await page.evaluate((req) => window.__campaignDesignLab.render(req), { fonts, media, jobs })
    for (const r of results) {
      writeFileSync(join(outDir, `${r.name}.png`), Buffer.from(r.png, 'base64'))
      console.log(r.name, JSON.stringify(r.layers))
    }
    // Contact sheets per arrangement × headline (upright row, wide row).
    const groups = new Map()
    for (const r of results) {
      const [arr, cls, size, hk] = r.name.split('_')
      const [w, h] = size.split('x').map(Number)
      const row = w / h >= 1.45 ? 'wide' : 'upright'
      const key = `sheet_${arr}_${hk}_${row}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ r, cls })
    }
    for (const [key, items] of groups) {
      const png = await page.evaluate((req) => window.__campaignDesignLab.sheet(req), { pngs: items.map((i) => i.r.png), height: key.endsWith('wide') ? 300 : 640, gap: 12 })
      writeFileSync(join(outDir, `${key}.png`), Buffer.from(png, 'base64'))
    }
    console.log(`wrote ${results.length} PNGs to ${outDir}`)
  }
} finally {
  app.process().kill('SIGKILL')
}
