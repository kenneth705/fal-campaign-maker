import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compiledAssetsFor } from '@shared/campaign/design-compile'
import { DESIGN_FIXTURE } from '@shared/campaign/fixtures/design-fixture'
import { parseRenderProgress, renderPath, verifyMp4, writeRenderProject } from './hf-render'

describe('writeRenderProject', () => {
  it('writes index.html with relative assets, copies every revision file and gsap', () => {
    const src = mkdtempSync(join(tmpdir(), 'hf-src-'))
    const dir = mkdtempSync(join(tmpdir(), 'hf-proj-'))
    const hfDir = mkdtempSync(join(tmpdir(), 'hf-vendor-'))
    writeFileSync(join(hfDir, 'gsap.min.js'), '/* gsap */')
    const assets = compiledAssetsFor(DESIGN_FIXTURE)
    const fileFor = (rev: string, kind: string) => {
      const ext = kind === 'font' ? '.ttf' : kind === 'audio' ? '.wav' : '.png'
      const p = join(src, `${rev}${ext}`)
      writeFileSync(p, rev)
      return p
    }
    const { indexPath, assets: written } = writeRenderProject({ dir, design: DESIGN_FIXTURE, hyperframesDir: hfDir, fileFor })
    const html = readFileSync(indexPath, 'utf8')
    expect(readdirSync(dir).sort()).toEqual(['assets', 'gsap.min.js', 'index.html'])
    expect(written.length).toBe(assets.all.length)
    expect(html).toContain('<script src="gsap.min.js"></script>')
    expect(html).not.toContain('falmm-media://')
    expect(html).toContain('data-design-mode="video"')
    for (const rev of assets.media) expect(html).toContain(`assets/${rev}.png`)
    for (const rev of assets.audio) expect(html).toContain(`assets/${rev}.wav`)
    for (const rev of assets.fonts) expect(html).toContain(`assets/${rev}.ttf`)
    expect(readFileSync(join(dir, 'assets', `${assets.media[0]}.png`), 'utf8')).toBe(assets.media[0])
  })
})

describe('parseRenderProgress', () => {
  it('reads the CLI progress bar lines', () => {
    expect(parseRenderProgress('  ███████░░░  77%  Streaming frame 229/240')).toEqual({ fraction: 0.77, message: 'Streaming frame 229/240' })
    expect(parseRenderProgress('██ 100%  Render complete')).toEqual({ fraction: 1, message: 'Render complete' })
    expect(parseRenderProgress('[INFO] [Render:trace] {"phase":"assemble"}')).toBeNull()
  })
})

describe('verifyMp4', () => {
  const want = { width: 1080, height: 1080, duration: 8, fps: 30, hasAudio: true }
  it('accepts a matching probe', () => {
    expect(verifyMp4({ kind: 'video', mimeType: 'video/mp4', width: 1080, height: 1080, durationSeconds: 8.0, fps: 30, hasAudio: true }, want)).toEqual([])
  })
  it('reports size, duration, fps and missing audio', () => {
    const problems = verifyMp4({ kind: 'video', mimeType: 'video/mp4', width: 1920, height: 1080, durationSeconds: 6, fps: 25, hasAudio: false }, want)
    expect(problems.join(' | ')).toMatch(/size 1920×1080/)
    expect(problems.join(' | ')).toMatch(/duration 6.00/)
    expect(problems.join(' | ')).toMatch(/25.00 fps/)
    expect(problems.join(' | ')).toMatch(/no audio/)
  })
})

describe('renderPath', () => {
  it('adds Homebrew without duplicating', () => {
    const p = renderPath('/usr/bin:/opt/homebrew/bin')
    expect(p.split(':').filter((x) => x === '/opt/homebrew/bin')).toHaveLength(1)
    expect(p).toContain('/usr/local/bin')
  })
})
