/**
 * Live design-generation lab (no Electron): real Opus design call(s) through
 * fal openrouter/router, real nano-banana-pro plates from the plate briefs,
 * compile with compileDesign (render target) and snapshot with the pinned
 * HyperFrames CLI.
 *
 *   npx tsx --tsconfig tsconfig.node.json scripts/design-live.mts <outDir> [--rerolls 3] [--workspace <campaign dir>] [--concept <title>] [--no-plates] [--motion] [--replay <earlier outDir>]
 *
 * Reads the brief + selected concept READ-ONLY from a campaign workspace
 * sqlite (default: the H3 Max "faster than real time" campaign). FAL_KEY is
 * parsed from the FAL_KEY= line of ~/.config/fal/env (never sourced/printed).
 */
/* global console */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { campaignBriefSchema, conceptSchema } from '../src/shared/campaign/domain'
import { compileDesign } from '../src/shared/campaign/design-compile'
import { generateDesign, platePromptFor, summarizeDesign, type DesignRequest, type GeneratedDesign } from '../src/main/services/campaign/design-prompt'
import { assembleStatic, assembleVideo, rebaseDesign, type AssembleMedia } from '../src/main/services/campaign/design-assemble'
import { advertisingBackgroundPrompt, advertisingMotionPrompt } from '../src/main/services/campaign/advertising-guidance'
import type { CampaignDesign } from '../src/shared/campaign/design'
import { letterboxCrop, parseCropdetect } from '../src/main/services/campaign/design-compose'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name: string, fallback?: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const out = resolve(args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')) ?? 'design-live-out')
const rerolls = Number(flag('--rerolls', '3'))
const plates = !args.includes('--no-plates')
const motion = args.includes('--motion')
/** Replay an earlier lab run's designs + media (no model / generation calls): --replay <earlier outDir>. */
const replay = flag('--replay')
let replayIndex = 0
const workspace = flag('--workspace') ?? (() => {
  const root = join(homedir(), 'Documents/fal Campaign Maker/projects')
  return join(root, readdirSync(root).find((d) => d.startsWith('h3-max-faster-than-real-time'))!)
})()
mkdirSync(out, { recursive: true })

const env = readFileSync(join(homedir(), '.config/fal/env'), 'utf8')
const FAL_KEY = /^\s*(?:export\s+)?FAL_KEY\s*=\s*["']?([^"'\s]+)/m.exec(env)?.[1]
if (!FAL_KEY) throw new Error('FAL_KEY line not found')

async function fal(endpoint: string, input: Record<string, unknown>, timeoutMs = 8 * 60_000): Promise<Record<string, unknown>> {
  const headers = { Authorization: `Key ${FAL_KEY}`, 'Content-Type': 'application/json' }
  const sub = await fetch(`https://queue.fal.run/${endpoint}`, { method: 'POST', headers, body: JSON.stringify(input) })
  if (!sub.ok) throw new Error(`${endpoint} submit ${sub.status}: ${(await sub.text()).slice(0, 400)}`)
  const { status_url, response_url } = (await sub.json()) as { status_url: string; response_url: string }
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (Date.now() > deadline) throw new Error(`${endpoint} timed out`)
    const st = (await (await fetch(status_url, { headers })).json()) as { status: string }
    if (st.status === 'COMPLETED') break
    await new Promise((r) => setTimeout(r, 1500))
  }
  const res = await fetch(response_url, { headers })
  const body = (await res.json()) as Record<string, unknown>
  if (!res.ok) throw new Error(`${endpoint} result ${res.status}: ${JSON.stringify(body).slice(0, 400)}`)
  return body
}

const sql = (q: string) => execFileSync('sqlite3', ['-readonly', `file:${join(workspace, 'project.sqlite')}?mode=ro`, q], { encoding: 'utf8' }).trim()
const brief = campaignBriefSchema.parse(JSON.parse(sql('select brief_json from campaigns limit 1')))
const conceptTitle = flag('--concept')
const conceptRow = conceptTitle
  ? sql(`select body_json from campaign_concepts where json_extract(body_json,'$.title') = '${conceptTitle.replace(/'/g, "''")}' order by rowid desc limit 1`)
  : sql("select body_json from campaign_concepts where status='selected' order by rowid desc limit 1") || sql('select body_json from campaign_concepts order by rowid desc limit 1')
const concept = conceptSchema.parse(JSON.parse(conceptRow))
console.log(`[design-live] ${brief.brand} / ${concept.title}: "${concept.headline}"`)

const fontsDir = join(homedir(), 'Library/Fonts')
const fontFiles: Record<string, string> = { 'font-focal': join(fontsDir, 'Focal-Upright-VF_wght.ttf'), 'font-hal': join(fontsDir, 'HALTimezone-Regular.otf') }
const logos: Record<string, string> = { 'logo-white': join(repo, 'docs/brand/extracted/fal-lockup-white.png'), 'logo-black': join(repo, 'docs/brand/extracted/fal-lockup-black.png') }
const pngSize = (p: string) => {
  const b = readFileSync(p)
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}
const isFal = /^fal(\.ai)?$/i.test(brief.brand.trim())
const baseReq = (seed: number, previous: DesignRequest['previous']): DesignRequest => ({
  brief,
  concept,
  fonts: [
    { family: 'Focal', revisionId: 'font-focal', style: 'normal', weight: '100 900' },
    { family: 'HAL Timezone', revisionId: 'font-hal', style: 'normal', weight: '400' }
  ],
  fontDirection: { display: 'Focal', body: 'HAL Timezone' },
  assets: [
    { key: 'logo-1', role: 'logo', name: 'fal lockup — white (for dark backgrounds)', revisionId: 'logo-white', ...pngSize(logos['logo-white']!) },
    { key: 'logo-2', role: 'logo', name: 'fal lockup — black (for light backgrounds)', revisionId: 'logo-black', ...pngSize(logos['logo-black']!) }
  ],
  families: ['square', 'tall', 'landscape'],
  motionFamily: 'tall',
  duration: 12,
  plateSource: 'generate',
  montage: concept.montage.slice(0, 8).map((m) => ({ subject: m.subject })),
  audio: { vo: !!concept.voScript, music: !!concept.musicDirection, sfx: !!concept.sfxDirection, captions: true },
  isFal,
  palette: concept.palette ?? null,
  previous,
  seed,
  artDirection: brief.artDirection
})

const call = async (system: string, user: string) => {
  const t = Date.now()
  const r = await fal('openrouter/router', { model: 'anthropic/claude-opus-5', system_prompt: system, prompt: user, max_tokens: 16000, temperature: 0.9 }, 10 * 60_000)
  const data = (r['data'] as Record<string, unknown>) ?? r
  console.log(`[design-live]   model call ${((Date.now() - t) / 1000).toFixed(1)} s, usage ${JSON.stringify(data['usage'] ?? r['usage'] ?? null)}`)
  return { output: String(data['output'] ?? r['output']), model: 'anthropic/claude-opus-5' }
}

async function download(url: string, path: string) {
  const res = await fetch(url)
  writeFileSync(path, Buffer.from(await res.arrayBuffer()))
}

function snapshot(dir: string, design: CampaignDesign, mode: 'static' | 'video', files: Record<string, string>, at: number[]) {
  mkdirSync(join(dir, 'assets'), { recursive: true })
  const url = (id: string) => {
    const src = files[id]
    if (!src) return `assets/missing-${id}`
    const name = `${id}${src.slice(src.lastIndexOf('.'))}`
    if (!existsSync(join(dir, 'assets', name))) copyFileSync(src, join(dir, 'assets', name))
    return `assets/${name}`
  }
  copyFileSync(join(repo, 'resources/hyperframes/gsap.min.js'), join(dir, 'gsap.min.js'))
  writeFileSync(join(dir, 'index.html'), compileDesign(design, { target: 'render', mode, mediaUrl: url, fontUrl: url }))
  const lint = spawnSync('npx', ['--yes', 'hyperframes@0.8.47', 'lint'], { cwd: dir, encoding: 'utf8' })
  const snap = spawnSync('npx', ['--yes', 'hyperframes@0.8.47', 'snapshot', '--at', at.join(','), '--no-end', '--describe', 'false', '--timeout', '15000'], { cwd: dir, encoding: 'utf8' })
  return { lint: lint.status, lintOut: (lint.stdout + lint.stderr).slice(-1500), snap: snap.status, snapOut: (snap.stdout + snap.stderr).slice(-800) }
}

const previous: DesignRequest['previous'] = []
const report: unknown[] = []
for (let i = 0; i < rerolls; i++) {
  const seed = Math.floor(Math.random() * 2 ** 31)
  const req = baseReq(seed, [...previous])
  console.log(`[design-live] design ${i + 1}/${rerolls} (seed ${seed}, ${previous.length} previous)`)
  let g: GeneratedDesign
  try {
    replayIndex = i
    const replayCall = async () => ({ output: readFileSync(join(replay!, `d${replayIndex + 1}`, 'llm.json'), 'utf8'), model: 'replay' })
    g = await generateDesign(replay ? replayCall : call, req, { onOutput: (a, o, e) => { mkdirSync(join(out, `d${i + 1}`), { recursive: true }); writeFileSync(join(out, `d${i + 1}`, `raw-${a}.json`), o); writeFileSync(join(out, `d${i + 1}`, `errors-${a}.txt`), e.join('\n')) } })
  } catch (error) {
    console.log(`[design-live]   FAILED: ${String(error).slice(0, 1500)}`)
    report.push({ i, seed, error: String(error) })
    continue
  }
  console.log(`[design-live]   mechanism "${g.llm.mechanism}" — ${(g.ms / 1000).toFixed(1)} s, attempts ${g.attempts}, warnings ${g.warnings.length}`)
  for (const n of g.fitNotes) console.log(`[design-live]   fit: ${n}`)
  for (const w of g.warnings) console.log(`[design-live]   warn: ${w}`)
  previous.push({ mechanism: g.llm.mechanism, summary: summarizeDesign(g.llm) })
  const dir = join(out, `d${i + 1}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'llm.json'), JSON.stringify(g.llm, null, 2))
  writeFileSync(join(dir, 'design.json'), JSON.stringify(g.design, null, 2))
  const files: Record<string, string> = { ...fontFiles, ...logos }
  const media: AssembleMedia = { plate: {}, footage: {}, montage: {} }
  const plateUrls: Record<string, string> = {}
  if (plates) {
    await Promise.all(g.design.plateBriefs.map(async (p) => {
      const prompt = advertisingBackgroundPrompt({ prompt: platePromptFor(p), artDirection: brief.artDirection })
      writeFileSync(join(dir, `${p.id}.prompt.txt`), prompt)
      const t = Date.now()
      const [aw, ah] = p.aspect.split(':').map(Number) as [number, number]
      const path = join(dir, `${p.id}.png`)
      let img = ''
      const old = replay ? join(replay, `d${i + 1}`, `${p.id}.png`) : ''
      for (let tries = 1; tries <= 2; tries++) {
        if (old && existsSync(old)) {
          copyFileSync(old, path)
          img = 'replay'
          break
        }
        const r = await fal('fal-ai/nano-banana-pro', { prompt, aspect_ratio: p.aspect, resolution: '2K', output_format: 'png', num_images: 1 })
        img = (r['images'] as Array<{ url: string }>)[0]!.url
        await download(img, path)
        const got = pngSize(path)
        const err = Math.abs(Math.log(got.width / got.height / (aw / ah)))
        console.log(`[design-live]   plate ${p.family} asked ${p.aspect}, got ${got.width}×${got.height}${err > 0.08 ? ' — MISMATCH' : ''}`)
        if (err <= 0.08) break
      }
      // Same letterbox guard as the pipeline (ffmpeg cropdetect → crop).
      if (img !== 'replay') {
        const det = (vf: string) => parseCropdetect(spawnSync(join(repo, 'node_modules/ffmpeg-static/ffmpeg'), ['-hide_banner', '-i', path, '-vf', vf, '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8' }).stderr ?? '')
        const sz = pngSize(path)
        const a = det('cropdetect=limit=0.02:round=2:reset=0:skip=0')
        const b = det('negate,cropdetect=limit=0.02:round=2:reset=0:skip=0')
        const rect = letterboxCrop(sz.width, sz.height, a && b ? (a.w * a.h <= b.w * b.h ? a : b) : (a ?? b))
        if (rect) {
          copyFileSync(path, path.replace(/\.png$/, '.barred.png'))
          spawnSync('magick', [path, '-crop', `${Math.round(rect.width * sz.width)}x${Math.round(rect.height * sz.height)}+${Math.round(rect.x * sz.width)}+${Math.round(rect.y * sz.height)}`, '+repage', path])
          console.log(`[design-live]   plate ${p.family}: cropped letterbox bars ${JSON.stringify(rect)}`)
        }
      }
      files[p.id] = path
      media.plate[p.family] = p.id
      plateUrls[p.family] = img
      console.log(`[design-live]   plate ${p.family} ${((Date.now() - t) / 1000).toFixed(1)} s`)
    }))
  }
  if (motion && replay) {
    const src = join(replay, `d${i + 1}`)
    if (g.plateMotion === 'h3' && existsSync(join(src, 'footage-tall.mp4'))) {
      copyFileSync(join(src, 'footage-tall.mp4'), join(dir, 'footage-tall.mp4'))
      files['footage-tall'] = join(dir, 'footage-tall.mp4')
      media.footage.tall = 'footage-tall'
    }
    for (const n of g.montageUsed) {
      if (!existsSync(join(src, `montage-${n}.mp4`))) continue
      copyFileSync(join(src, `montage-${n}.mp4`), join(dir, `montage-${n}.mp4`))
      files[`montage-${n}`] = join(dir, `montage-${n}.mp4`)
      media.montage[`${n}-tall`] = `montage-${n}`
    }
  } else if (motion) {
    const jobs: Array<Promise<void>> = []
    if (g.plateMotion === 'h3' && plateUrls['tall']) {
      jobs.push((async () => {
        const t = Date.now()
        const r = await fal('minimax/h3-max/image-to-video', { prompt: g.footagePrompt || 'slow push in', image_url: plateUrls['tall'], duration: Math.round(g.design.duration), resolution: '1080P', prompt_expansion_mode: 'balanced' }, 15 * 60_000)
        const path = join(dir, 'footage-tall.mp4')
        await download((r['video'] as { url: string }).url, path)
        files['footage-tall'] = path
        media.footage.tall = 'footage-tall'
        console.log(`[design-live]   H3 footage ${((Date.now() - t) / 1000).toFixed(1)} s`)
      })())
    }
    for (const n of g.montageUsed) {
      jobs.push((async () => {
        const shot = concept.montage[n - 1]!
        // Same prompt the app sends (pipeline.ts): shot + shared-look sequence line.
        const used = g.montageUsed.map((u) => concept.montage[u - 1]!)
        const bg = concept.mediaPlan.find((m) => m.role === 'background')?.prompt || concept.compositionIdea
        const prompt = advertisingMotionPrompt({
          prompt: shot.prompt,
          artDirection: brief.artDirection,
          montage: true,
          sequence: { index: g.montageUsed.indexOf(n), total: used.length, idea: [concept.hook, concept.message].filter(Boolean).join(' — '), look: `${bg.slice(0, 400)}${concept.palette ? ` Palette: background ${concept.palette.background}, accent ${concept.palette.accent}.` : ''}`, subjects: used.map((m) => m.subject) }
        })
        const r = await fal('minimax/h3-max/text-to-video', { prompt, duration: 5, resolution: '1080P', aspect_ratio: '9:16', prompt_expansion_mode: 'balanced' }, 15 * 60_000)
        const path = join(dir, `montage-${n}.mp4`)
        await download((r['video'] as { url: string }).url, path)
        files[`montage-${n}`] = path
        media.montage[`${n}-tall`] = `montage-${n}`
      })().catch((e) => console.log(`[design-live]   montage ${n} failed: ${String(e).slice(0, 200)}`)))
    }
    await Promise.all(jobs)
  }
  const still = rebaseDesign(assembleStatic(g.design, g.only, media), 'square')
  // Synthetic caption cues from the VO script (≈2.6 words/s) so caption placement is visible in the lab.
  const voWords = (concept.voScript || '').split(/\s+/).filter(Boolean)
  const cues = Array.from({ length: Math.ceil(voWords.length / 4) }, (_, k) => ({ start: k * 4 / 2.6, end: (k + 1) * 4 / 2.6, text: voWords.slice(k * 4, k * 4 + 4).join(' ') }))
  const video = rebaseDesign(assembleVideo(g.design, g.only, media, { plateMotion: motion && media.footage.tall ? 'h3' : 'still', audioPlan: g.llm.audio, audio: {}, cues }), 'tall')
  const land = rebaseDesign(assembleStatic(g.design, g.only, media), 'landscape')
  const tallStill = rebaseDesign(assembleStatic(g.design, g.only, media), 'tall')
  const r1 = snapshot(join(dir, 'static-square'), still, 'static', files, [0.5])
  const r2 = snapshot(join(dir, 'static-landscape'), land, 'static', files, [0.5])
  const r3 = snapshot(join(dir, 'static-tall'), tallStill, 'static', files, [0.5])
  const D = video.duration
  const r4 = snapshot(join(dir, 'video-tall'), video, 'video', files, [0.3, 0.8, 1.6, D * 0.25, D * 0.4, D * 0.55, D * 0.7, D - 1.6, D - 0.2].map((t) => Math.round(t * 100) / 100))
  console.log(`[design-live]   lint/snap: sq ${r1.lint}/${r1.snap} land ${r2.lint}/${r2.snap} tall ${r3.lint}/${r3.snap} video ${r4.lint}/${r4.snap}`)
  if (r1.lint) console.log(r1.lintOut)
  if (r4.snap) console.log(r4.snapOut)
  spawnSync('zsh', ['-c', [
    `cd ${JSON.stringify(dir)}`,
    'magick static-square/snapshots/*.png -resize 540x540 _a.png',
    'magick static-tall/snapshots/*.png -resize 304x540 _b.png',
    'magick static-landscape/snapshots/*.png -resize 960x540 _c.png',
    'magick _a.png _b.png _c.png +append -quality 85 statics.jpg',
    'magick video-tall/snapshots/*.png -resize 270x480 +append -quality 85 video.jpg',
    'rm -f _a.png _b.png _c.png'
  ].join(' && ')])
  report.push({ i, seed, mechanism: g.llm.mechanism, spine: g.llm.spine, layoutIdea: g.llm.layoutIdea, differs: g.llm.differsFromPrevious, ms: g.ms, attempts: g.attempts, warnings: g.warnings, fitNotes: g.fitNotes, plates: g.design.plateBriefs.map((p) => ({ family: p.family, aspect: p.aspect })) })
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2))
}
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2))
console.log(`[design-live] done → ${out}`)
