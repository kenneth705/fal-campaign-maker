import { describe, expect, it } from 'vitest'
import { applyMontage, buildComposition, montageCuts, montageWindow, resolveFrame, type CreativeContent } from './index'
import { safeRegion } from './resolve'
import { estimateTextWidth } from './text-metrics'

const ref = (id: string) => ({ assetId: id, revisionId: `${id}-r`, width: 1080, height: 1920 })
const content: CreativeContent = {
  headline: 'Faster than real time',
  subhead: 'H3 Max on fal.',
  cta: 'Experience the triangle',
  palette: { background: '#000', text: '#fff', accent: '#8B5CF6', ctaText: '#fff', dust: '#8B5CF6', dustSecondary: null },
  fonts: { headline: { family: 'Focal', postscriptName: 'Focal-Medium', weight: 500 }, body: { family: 'Focal', postscriptName: 'Focal-Regular', weight: 400 } },
  logo: { assetId: 'logo', revisionId: 'logo-r', width: 400, height: 150 },
  footage: { media: ref('hero'), poster: ref('poster'), mediaDuration: 15 },
  triangle: true,
  dust: false,
  dustSeed: 1
}
const video = () => buildComposition(content, { compositionId: 'd', deliverableId: 'v', ratioClass: 'tall', output: { kind: 'video', width: 1080, height: 1920, fps: 30, duration: 15, safeArea: [0.1, 0.06, 0.2, 0.06] } })
const clips = ['food', 'fashion', 'anime', 'aerial', 'sports', 'product'].map((s) => ({ media: ref(s), mediaDuration: 5, subject: s }))

describe('montage', () => {
  it('cuts sub-second slices round-robin inside the window, walking through each clip', () => {
    const win = montageWindow(15)
    const cuts = montageCuts(clips, win)
    expect(cuts.length).toBeGreaterThan(10)
    expect(cuts.every((c) => c.start >= win.start && c.end <= win.end + 1e-6 && c.end - c.start <= 0.7)).toBe(true)
    expect(new Set(cuts.map((c) => c.clip)).size).toBe(6)
    const food = cuts.filter((c) => c.clip === 0).map((c) => c.mediaIn)
    expect(new Set(food).size).toBe(food.length)
  })

  it('shows exactly one montage slice at a time, with kinetic beats and the lockup returning after', () => {
    const doc = applyMontage(video(), { clips, beats: ['Fast.', 'Cheap.', 'Stunning.'], beatStyle: { fontFamily: 'Focal', postscriptName: 'Focal-Medium', fontWeight: 500, color: '#fff' } })
    const win = montageWindow(15)
    const mid = resolveFrame(doc, (win.start + win.end) / 2)
    expect(mid.layers.filter((l) => l.id.startsWith('montage-cut')).length).toBe(1)
    expect(mid.layers.some((l) => l.id === 'headline')).toBe(false)
    if (doc.layers.some((l) => l.id === 'rule')) {
      expect(mid.layers.some((l) => l.id === 'rule' || l.id === 'rule-outro')).toBe(false)
      expect(resolveFrame(doc, 14.5).layers.some((l) => l.id === 'rule-outro')).toBe(true)
    }
    const end = resolveFrame(doc, 14.5)
    expect(end.layers.some((l) => l.id === 'headline-outro')).toBe(true)
    expect(end.layers.some((l) => l.id === 'cta')).toBe(true)
    const beats = doc.layers.filter((l) => l.slot === 'beat')
    expect(beats).toHaveLength(3)
    expect(new Set(beats.map((b) => b.tracks[0]?.source?.split(':')[1])).size).toBe(3)
  })

  it('keeps burned-in captions off the end-card copy while retaining cue data', () => {
    const base = video()
    const headline = base.layers.find((l) => l.id === 'headline')
    if (!headline || headline.kind !== 'text') throw new Error('headline missing')
    base.captions = {
      segments: [{ start: 0, end: 15, text: 'Full voiceover caption' }], sourceAudioRevisionId: 'vo-r', burnIn: true,
      style: { ...headline.style, align: 'center' },
      placement: { anchor: [0.5, 0.75], offset: [0, 0], pivot: [0.5, 1], size: { basis: 'region', w: 0.85 }, relativeTo: 'safe' }
    }
    const doc = applyMontage(base, { clips, beats: [], beatStyle: { fontFamily: 'Focal', postscriptName: 'Focal-Medium', fontWeight: 500, color: '#fff' } })
    for (let t = montageWindow(15).end; t < 15; t += 0.25) {
      const frame = resolveFrame(doc, t)
      expect(frame.layers.some((l) => l.id === 'caption')).toBe(false)
      expect(frame.layers.some((l) => l.id === 'headline-outro')).toBe(true)
    }
    expect(doc.captions?.segments[0]?.end).toBe(15)
  })

  it('sizes kinetic beats so the widest word fits inside the safe width', () => {
    for (const [w, h, safeArea] of [[1080, 1920, [0.1, 0.06, 0.2, 0.06]], [1440, 2560, [0.14, 0.06, 0.35, 0.06]], [1920, 1080, [0.05, 0.05, 0.05, 0.05]]] as const) {
      const base = buildComposition(content, { compositionId: 'd', deliverableId: 'v', ratioClass: w > h ? 'landscape' : 'tall', output: { kind: 'video', width: w, height: h, fps: 30, duration: 15, safeArea: [...safeArea] } })
      const doc = applyMontage(base, { clips, beats: ['Prompt.', 'Render.', 'Faster.'], beatStyle: { fontFamily: 'Focal', postscriptName: 'Focal-Medium', fontWeight: 500, color: '#fff' } })
      const safe = safeRegion(doc)
      const u = Math.min(safe.w, safe.h)
      for (const beat of doc.layers.filter((l) => l.slot === 'beat')) {
        if (beat.kind !== 'text') throw new Error('beat must be text')
        const px = estimateTextWidth(beat.text, { family: 'Focal', weight: 500 }, beat.style.fontSize * u, beat.style.tracking)
        expect(px).toBeLessThanOrEqual(0.92 * safe.w * 0.9)
        if (doc.captions?.placement.relativeTo === 'safe') expect(beat.placement.anchor[1]).toBeGreaterThan(doc.captions.placement.anchor[1])
      }
    }
  })

  it('is deterministic and leaves statics untouched', () => {
    const plan = { clips, beats: ['Fast.'], beatStyle: { fontFamily: 'Focal', postscriptName: 'Focal-Medium', fontWeight: 500, color: '#fff' } }
    expect(JSON.stringify(applyMontage(video(), plan))).toBe(JSON.stringify(applyMontage(video(), plan)))
    const still = buildComposition(content, { compositionId: 's', deliverableId: 's', ratioClass: 'square', output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0, safeArea: [0.05, 0.05, 0.05, 0.05] } })
    expect(applyMontage(still, plan)).toBe(still)
  })
})

describe('montage from supplied footage', () => {
  const gameplay = ['take_01', 'take_02', 'take_03'].map((s) => ({ media: { assetId: s, revisionId: `${s}-r`, width: 1920, height: 1080 }, mediaDuration: 15, subject: s }))

  it('cuts readable lengths on the voiceover cue points and spreads slices across each whole clip', () => {
    const win = montageWindow(15)
    const points = [3.6, 4.9, 6.4, 7.1, 8.8]
    const cuts = montageCuts(gameplay, win, { pattern: [1.6, 1.2, 1.9], cutPoints: points, minLen: 0.9, maxLen: 2.4, spread: true })
    expect(cuts[0]!.start).toBeCloseTo(win.start)
    expect(cuts.at(-1)!.end).toBeCloseTo(win.end)
    expect(cuts.every((c) => c.end - c.start >= 0.9 - 1e-6 || c === cuts.at(-1))).toBe(true)
    // Cuts land on cue points where they can.
    expect(cuts.some((c) => Math.abs(c.end - 3.6) < 1e-6 || Math.abs(c.end - 4.9) < 1e-6)).toBe(true)
    expect(new Set(cuts.map((c) => c.clip)).size).toBe(3)
    const first = cuts.filter((c) => c.clip === 0).map((c) => c.mediaIn)
    expect(new Set(first).size).toBe(first.length)
    expect(Math.max(...first)).toBeGreaterThan(4)
  })

  it('applyMontage with supplied pacing uses only the user clips, cover-fit, never rotated', () => {
    const doc = applyMontage(video(), { clips: gameplay, beats: ['Haul.', 'Upgrade.'], beatStyle: { fontFamily: 'Focal', postscriptName: 'Focal-Medium', fontWeight: 500, color: '#fff' }, pacing: { kind: 'supplied', cutPoints: [4, 6] } })
    const slices = doc.layers.filter((l) => l.id.startsWith('montage-cut'))
    expect(slices.length).toBeGreaterThan(2)
    expect(slices.every((l) => l.kind === 'video' && l.fit === 'cover' && l.transform.rotation === 0 && gameplay.some((g) => g.media.assetId === l.media.assetId))).toBe(true)
    expect(slices.every((l) => l.timing!.end - l.timing!.start >= 0.85 || l === slices.at(-1))).toBe(true)
  })
})
