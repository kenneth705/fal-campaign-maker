import { describe, expect, it } from 'vitest'
import { compileDesign } from '@shared/campaign/design-compile'
import { resolveVariant } from '@shared/campaign/design'
import {
  designUserPrompt,
  estimateTextHeight,
  expandLlmDesign,
  generateDesign,
  platePromptFor,
  similarMechanism,
  validateDesignAgainst
} from './design-prompt'
import { llmDesign, request } from './fixtures/design-llm-fixture'
import { assembleStatic, assembleVideo, fitDuration, rebaseDesign } from './design-assemble'

const url = (id: string) => `assets/${id}`

describe('design prompt', () => {
  it('passes previous mechanisms on reroll and asks for a different argument', () => {
    const prompt = designUserPrompt(request({ previous: [{ mechanism: 'split diptych', summary: 'left/right' }] }))
    expect(prompt).toContain('REROLL')
    expect(prompt).toContain('mechanism "split diptych"')
    expect(prompt).toContain('genuinely different visual argument AND layout')
    expect(prompt).toContain('HEADLINE (approved, keep words): Pick three.')
    expect(prompt).toContain('"montage-2" (Sports)')
  })

  it('expands plates per family with copy zones from the resolved type', () => {
    const x = expandLlmDesign(llmDesign(), request())
    expect(x.design.layers.filter((l) => l.role === 'plate').map((l) => l.id)).toEqual(['plate-square', 'plate-tall', 'plate-landscape'])
    expect(x.plateFamilies).toEqual(['square', 'tall', 'landscape'])
    expect(x.montageUsed).toEqual([2])
    const tall = x.design.plateBriefs.find((p) => p.family === 'tall')!
    expect(tall.aspect).toBe('9:16')
    // Tall headline box padded by 2 (after the platform safe-zone pass: inside x 6–90, y 13–80).
    const r = resolveVariant(x.design, 'tall')
    const h = r.layers.find((l) => l.id === 'headline')!.box
    expect(h.x).toBeGreaterThanOrEqual(6)
    expect(h.x + h.w).toBeLessThanOrEqual(90.01)
    expect(h.y).toBeGreaterThanOrEqual(13)
    expect(h.y + h.h).toBeLessThanOrEqual(80.01)
    const zone = { x: h.x - 2, y: h.y - 2, w: h.w + 4, h: h.h + 4 }
    expect(tall.copyZones.some((z) => ['x', 'y', 'w', 'h'].every((k) => Math.abs(z[k as 'x'] - zone[k as 'x']) < 0.11))).toBe(true)
    expect(platePromptFor(tall)).toContain('9:16 image that fills the entire canvas')
    // The tall plate is full-bleed; only its own plate is visible per family.
    expect(r.layers.filter((l) => l.role === 'plate' && l.visible).map((l) => l.id)).toEqual(['plate-tall'])
    expect(validateDesignAgainst(x, llmDesign(), request())).toEqual([])
  })

  it('rejects painted panel plates and unapproved claims in copy', () => {
    const bad = llmDesign()
    bad.plates[0] = { ...bad.plates[0]!, prompt: 'Three distinct cinematic scenes stacked, hard horizontal edges between scenes' }
    bad.layers = bad.layers.map((l) => (l.role === 'caption' ? { ...l, text: 'Our fastest, highest-quality model.' } : l))
    const x = expandLlmDesign(bad, request())
    const errors = validateDesignAgainst(x, bad, request()).join('\n')
    expect(errors).toContain('ONE continuous picture')
    expect(errors).toMatch(/fastest.*approved claims/)
  })

  it('flags changed approved copy, missing logo, overflow and subject collisions', () => {
    const bad = llmDesign()
    bad.layers = bad.layers.filter((l) => l.role !== 'logo').map((l) => (l.id === 'headline' ? { ...l, text: 'Choose all three', box: { ...l.box, h: 6 } } : l))
    bad.plates[0] = { ...bad.plates[0]!, subjectZone: { x: 0, y: 40, w: 70, h: 50 } }
    const x = expandLlmDesign(bad, request())
    // Overflow is fitted mechanically (no repair round for it).
    expect(x.fitNotes.join(' ')).toMatch(/square: fitted headline/)
    const errors = validateDesignAgainst(x, bad, request()).join('\n')
    expect(errors).toContain('approved headline')
    expect(errors).toContain('supplied logo')
    expect(errors).toContain('covers the plate')
  })

  it('retries once with validation errors; a repeated mechanism is rejected', async () => {
    const prompts: string[] = []
    const outputs = [llmDesign('split diptych'), llmDesign('extreme crop with stamp')]
    const g = await generateDesign(async (_s, user) => {
      prompts.push(user)
      return { output: JSON.stringify(outputs[prompts.length - 1]), model: 'mock' }
    }, request({ previous: [{ mechanism: 'Split diptych', summary: 'x' }] }))
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('repeats an earlier design')
    expect(g.design.mechanism).toBe('extreme crop with stamp')
    expect(g.attempts).toBe(2)
  })

  it('throws (no silent fallback) when the model never returns a valid design', async () => {
    await expect(generateDesign(async () => ({ output: '{"nope":1}', model: 'mock' }), request())).rejects.toThrow(/design format/)
  })

  it('similarity and text estimates behave', () => {
    expect(similarMechanism('Type-as-image hero', 'type as image hero')).toBe(true)
    expect(similarMechanism('split diptych contrast', 'extreme crop stamp')).toBe(false)
    expect(estimateTextHeight('Pick three.', { x: 0, y: 0, w: 80, h: 20 }, 10, 1, 'square')).toBeCloseTo(10, 0)
  })
})

describe('design assembly', () => {
  const media = {
    plate: { square: 'rev-plate-sq', tall: 'rev-plate-tall', landscape: 'rev-plate-land' },
    footage: { tall: 'rev-h3-tall' },
    montage: { '2-tall': 'rev-m2-tall' }
  }

  it('builds a static master that compileDesign accepts, without video-only layers', () => {
    const x = expandLlmDesign(llmDesign(), request())
    const still = rebaseDesign(assembleStatic(x.design, x.only, media), 'square')
    expect(still.layers.some((l) => l.kind === 'video' || l.role === 'caption')).toBe(false)
    expect(still.layers.every((l) => !l.src?.pending)).toBe(true)
    const html = compileDesign(still, { target: 'render', mode: 'static', mediaUrl: url, fontUrl: url })
    expect(html).toContain('assets/rev-plate-sq')
    expect(html).not.toContain('assets/rev-plate-tall')
  })

  it('builds a video master: H3 plate, montage, captions, audio, VO-fitted duration', () => {
    const x = expandLlmDesign(llmDesign(), request())
    const video = assembleVideo(x.design, x.only, media, {
      plateMotion: 'h3',
      audioPlan: llmDesign().audio,
      audio: { vo: { revisionId: 'rev-vo', durationSec: 11 }, music: { revisionId: 'rev-music', durationSec: 12 } },
      cues: [{ start: 0, end: 1.2, text: 'Fast. Sharp.' }, { start: 1.3, end: 2.5, text: 'Cheap. Pick three.' }]
    })
    // VO starts at 0.5 of 10 s and runs 11 s → timeline extends past 12 s.
    expect(video.duration).toBeGreaterThan(12)
    const vo = video.audio.find((a) => a.role === 'vo')!
    expect(vo.start + 11).toBeLessThanOrEqual(video.duration - 0.9)
    expect(video.layers.filter((l) => l.role === 'caption').map((l) => l.text)).toEqual(['Fast. Sharp.', 'Cheap. Pick three.'])
    const tall = rebaseDesign(video, 'tall')
    expect(tall.base).toEqual({ width: 1080, height: 1920 })
    const html = compileDesign(tall, { target: 'render', mode: 'video', mediaUrl: url, fontUrl: url })
    expect(html).toContain('<video id="C-plate-tall"')
    expect(html).toContain('assets/rev-h3-tall')
    expect(html).toContain('assets/rev-m2-tall')
    expect(html).not.toContain('C-plate-square')
    // Rebased docs compile identically with an explicit family.
    expect(compileDesign(tall, { target: 'render', mode: 'video', family: 'tall', mediaUrl: url, fontUrl: url })).toContain('data-height="1920"')
  })

  it('fitDuration never shortens and keeps the end card at the end', () => {
    const x = expandLlmDesign(llmDesign(), request())
    expect(fitDuration(x.design, 0.5, 4).duration).toBe(10)
    const longer = fitDuration(x.design, 0.5, 14)
    const cta = longer.layers.find((l) => l.id === 'cta')!
    expect(cta.motion!.end).toBe(longer.duration)
    expect(cta.motion!.enter!.dur).toBe(0.4)
  })
})

describe('copy role normalization', () => {
  it('retags kicker words that wear the headline role when another layer spells the headline', async () => {
    const { normalizeCopyRoles } = await import('./design-prompt')
    const d = llmDesign()
    d.layers.push({ id: 'kicker', role: 'headline', kind: 'text', z: 2, box: { x: 6, y: 20, w: 40, h: 6 }, text: 'FAST BEAUTIFUL CHEAP', style: { fontFamily: 'Focal', fontSize: 3 } })
    const n = normalizeCopyRoles(d, request())
    expect(n.layers.find((l) => l.id === 'kicker')!.role).toBe('other')
    expect(n.layers.find((l) => l.id === 'headline')!.role).toBe('headline')
  })
})

describe('mechanical de-collision', () => {
  it('moves a subhead that starts inside the headline below it', () => {
    const d = llmDesign()
    d.layers.push({ id: 'subhead', role: 'subhead', kind: 'text', z: 3, box: { x: 6, y: 60, w: 60, h: 5 }, text: 'Fast, sharp and cheap.', style: { fontFamily: 'HAL Timezone', fontSize: 3 } })
    const x = expandLlmDesign(d, request())
    const sub = x.design.layers.find((l) => l.id === 'subhead')!
    const head = x.design.layers.find((l) => l.id === 'headline')!
    expect(sub.box.y).toBeGreaterThanOrEqual(head.box.y + head.box.h)
    expect(x.fitNotes.join(' ')).toContain('moved subhead below headline')
  })
})

describe('raw output sanitizing', () => {
  it('treats a zero-size variant box as hidden instead of failing the design', async () => {
    const { parseLlmDesign } = await import('./design-prompt')
    const d = llmDesign() as unknown as { variants: { tall: Record<string, unknown> } }
    d.variants.tall['cta'] = { box: { x: 0, y: 0, w: 0, h: 0 } }
    const parsed = parseLlmDesign(JSON.stringify(d))
    expect(parsed.success && parsed.data.variants.tall!['cta']).toMatchObject({ visible: false, box: { x: 0, y: 0 } })
  })
})

describe('placement composition (design polish)', () => {
  it('makes the tall plate full-bleed, keeps tall copy in the platform safe zone and adds a copy scrim', () => {
    const d = llmDesign()
    d.variants.tall = { ...d.variants.tall, plate: { box: { x: 0, y: 0, w: 100, h: 40 } }, cta: { box: { x: 7, y: 86, w: 60, h: 5 }, fontSize: 3.4 } }
    const x = expandLlmDesign(d, request())
    const tall = resolveVariant(x.design, 'tall').layers
    const plate = tall.find((l) => l.id === 'plate-tall')!
    expect(plate.box).toEqual({ x: 0, y: 0, w: 100, h: 100 })
    expect(plate.fit).toBe('cover')
    const cta = tall.find((l) => l.id === 'cta')!
    expect(cta.box.y + cta.box.h).toBeLessThanOrEqual(80.5)
    expect(cta.style.fontSize).toBeGreaterThanOrEqual(3.5)
    const scrim = tall.find((l) => l.id === 'tall-scrim')
    expect(scrim?.visible).toBe(true)
    expect(resolveVariant(x.design, 'square').layers.find((l) => l.id === 'tall-scrim')?.visible).toBe(false)
    expect(x.design.plateBriefs.find((p) => p.family === 'tall')!.aspect).toBe('9:16')
  })

  it('generates a column plate at the column aspect with copy zones in plate coordinates', () => {
    const d = llmDesign()
    d.layers[0] = { ...d.layers[0]!, box: { x: 55, y: 0, w: 45, h: 100 } }
    const x = expandLlmDesign(d, request())
    const sq = x.design.plateBriefs.find((p) => p.family === 'square')!
    expect(sq.aspect).toBe('9:16')
    for (const z of sq.copyZones) expect(z.x).toBeGreaterThanOrEqual(0)
    expect(platePromptFor(sq)).toMatch(/vertical \(portrait\) 9:16 image/)
  })

  it('repairs zero/missing motion durations, preset near-misses and style.opacity without a model round', async () => {
    const { parseLlmDesign } = await import('./design-prompt')
    const d = llmDesign() as unknown as { layers: Array<Record<string, unknown>> }
    d.layers[2] = { ...d.layers[2], motion: { start: 0.5, end: 10, enter: { preset: 'fade-in', at: 0.5, dur: 0 }, exit: { preset: 'slide-down', at: 9 } }, style: { fontFamily: 'Focal', fontSize: 10, opacity: 0.8 } }
    const parsed = parseLlmDesign(JSON.stringify(d))
    expect(parsed.success).toBe(true)
    const l = parsed.success ? parsed.data.layers[2]! : null
    expect(l?.motion?.enter).toMatchObject({ preset: 'fade', dur: 0.5 })
    expect(l?.motion?.exit).toMatchObject({ preset: 'slide-down', dur: 0.3 })
    expect(l?.opacity).toBe(0.8)
  })

  it('detects painted letterbox bars but not a dark edge', async () => {
    const { letterboxCrop } = await import('./design-compose')
    expect(letterboxCrop(2752, 1536, { w: 2752, h: 1152, x: 0, y: 192 })).toMatchObject({ x: 0, width: 1 })
    expect(letterboxCrop(2048, 2048, { w: 1942, h: 1966, x: 36, y: 82 })).toBeNull()
    expect(letterboxCrop(1536, 2752, { w: 1536, h: 2752, x: 0, y: 0 })).toBeNull()
    // one-sided dark negative space is the copy zone, not a bar
    expect(letterboxCrop(2752, 1536, { w: 1890, h: 1536, x: 850, y: 0 })).toBeNull()
  })

  it('a transient hook line gives way before the headline lands on it', () => {
    const d = llmDesign()
    d.layers.push({ id: 'hook', role: 'other', kind: 'text', z: 3, box: { x: 6, y: 52, w: 60, h: 10 }, text: 'Pick two?', style: { fontFamily: 'Focal', fontSize: 8 }, only: 'video', motion: { start: 0.3, end: 10, enter: { preset: 'fade', at: 0.3, dur: 0.3, ease: 'out' } } })
    d.layers[2] = { ...d.layers[2]!, motion: { start: 0, end: 10, enter: { preset: 'rise', at: 3, dur: 0.6, ease: 'out' } } }
    const x = expandLlmDesign(d, request())
    const hook = x.design.layers.find((l) => l.id === 'hook')!
    expect(hook.motion!.exit!.at).toBeLessThanOrEqual(3)
    expect(validateDesignAgainst(x, d, request()).join('\n')).not.toMatch(/hook and headline are on screen/)
  })
})
