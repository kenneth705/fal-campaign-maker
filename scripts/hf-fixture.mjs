#!/usr/bin/env node
/**
 * Compile the campaign-design-v1 fixture (render target) into a scratch
 * HyperFrames project with dummy media, then run the pinned HyperFrames CLI
 * `lint` and `check` against it.
 *
 *   npx tsx scripts/hf-fixture.mjs [outDir] [--family square|tall|landscape] [--mode video|static] [--no-check]
 *
 * Dummy media: solid PNGs (pure zlib), silent WAVs, bundled Inter TTFs standing
 * in for the brand fonts. Exit code = the CLI's (non-zero on lint/check errors).
 */
/* global console */
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { deflateSync } from 'node:zlib'
import { compileDesign, compiledAssetsFor } from '../src/shared/campaign/design-compile.ts'
import { DESIGN_FIXTURE } from '../src/shared/campaign/fixtures/design-fixture.ts'

const HF_VERSION = '0.8.47'
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const positional = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'))
const family = flag('--family', 'square')
const mode = flag('--mode', 'video')
const out = positional[0] ? resolve(positional[0]) : mkdtempSync(join(tmpdir(), 'hf-fixture-'))

// --- dummy media -----------------------------------------------------------
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (buf) => {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function solidPng(width, height, [r, g, b, a]) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const row = Buffer.alloc(1 + width * 4)
  for (let x = 0; x < width; x += 1) row.set([r, g, b, a], 1 + x * 4)
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
function silentWav(seconds, rate = 22050) {
  const n = Math.round(seconds * rate)
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n * 2, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(n * 2, 40)
  return b
}

mkdirSync(join(out, 'assets'), { recursive: true })
const assets = compiledAssetsFor(DESIGN_FIXTURE)
const colors = [[58, 32, 110, 255], [240, 240, 245, 255], [255, 255, 255, 255], [139, 92, 246, 255]]
const fileFor = new Map()
assets.media.forEach((id, i) => {
  const file = `${id}.png`
  writeFileSync(join(out, 'assets', file), solidPng(64, 64, colors[i % colors.length]))
  fileFor.set(id, file)
})
assets.audio.forEach((id) => {
  const file = `${id}.wav`
  writeFileSync(join(out, 'assets', file), silentWav(DESIGN_FIXTURE.duration))
  fileFor.set(id, file)
})
const fontSources = ['Inter-Bold.ttf', 'Inter-Regular.ttf']
assets.fonts.forEach((id, i) => {
  const file = `${id}.ttf`
  copyFileSync(join(repo, 'resources/fonts', fontSources[i % fontSources.length]), join(out, 'assets', file))
  fileFor.set(id, file)
})
copyFileSync(join(repo, 'resources/hyperframes/gsap.min.js'), join(out, 'gsap.min.js'))

const url = (id) => `assets/${fileFor.get(id)}`
const html = compileDesign(DESIGN_FIXTURE, { target: 'render', mode, family, mediaUrl: url, fontUrl: url })
writeFileSync(join(out, 'index.html'), html)
console.log(`[hf-fixture] wrote ${join(out, 'index.html')} (${family}, ${mode}, ${html.length} bytes)`)

const run = (cmd) => {
  console.log(`\n[hf-fixture] $ npx hyperframes@${HF_VERSION} ${cmd.join(' ')}`)
  const r = spawnSync('npx', ['--yes', `hyperframes@${HF_VERSION}`, ...cmd], { cwd: out, stdio: 'inherit' })
  return r.status ?? 1
}
let status = run(['lint'])
if (!args.includes('--no-check')) status = run(['check']) || status
process.exit(status)
