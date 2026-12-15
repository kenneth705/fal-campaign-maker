import { describe, expect, it } from 'vitest'
import { conceptSchema } from './domain'
import { artDirectionWantsSuppliedFootage, detokenize, planSuppliedMedia, positionNear } from './supplied-plan'

const assets = [
  { assetId: 'clip1', name: 'take_01', role: 'footage', mediaKind: 'video', width: 1920, height: 1080, durationSec: 15, source: 'import' },
  { assetId: 'clip2', name: 'take_02', role: 'footage', mediaKind: 'video', width: 1920, height: 1080, durationSec: 15, source: 'import' },
  { assetId: 'logo', name: 'Logo_july', role: 'logo', mediaKind: 'image', width: 1200, height: 800, source: 'import' },
  { assetId: 'pl', name: 'PopperLeft', role: 'character', mediaKind: 'image', width: 1024, height: 1024, source: 'import' },
  { assetId: 'pr', name: 'PopperRight', role: 'character', mediaKind: 'image', width: 1024, height: 1024, source: 'import' },
  { assetId: 'gen', name: 'background 1:1', role: 'background', mediaKind: 'image', width: 2048, height: 2048, source: 'generated' }
]
const concept = (over: Record<string, unknown> = {}) =>
  conceptSchema.parse({ id: 'c', title: 't', hook: 'h', message: 'm', compositionIdea: 'c', headline: 'H', createdAt: '2026-09-30T00:00:00Z', ...over })

describe('concept schema back-compat', () => {
  it('parses older concepts without overlays or media plan sources', () => {
    const c = concept({ mediaPlan: [{ role: 'background', description: 'bg', prompt: 'p' }] })
    expect(c.overlays).toEqual([])
    expect(c.mediaPlan[0]).toMatchObject({ source: 'generate', assets: [], endpoint: null })
  })
  it('coerces unknown overlay positions/motions to safe defaults', () => {
    const c = concept({ overlays: [{ asset: 'PopperLeft', position: 'lower-left-ish', motion: 'wiggle' }] })
    expect(c.overlays[0]).toEqual({ asset: 'PopperLeft', position: 'bottom-left', motion: 'pop' })
  })
})

describe('planSuppliedMedia', () => {
  it('uses supplied footage when art direction asks for it, never generated video', () => {
    expect(artDirectionWantsSuppliedFootage('Use our gameplay footage, not generated video.')).toBe(true)
    const plan = planSuppliedMedia({ concept: concept(), artDirection: 'Use our gameplay footage, not generated video.', assets, wantsVideo: true })
    expect(plan.footage).toEqual(['clip1', 'clip2'])
  })

  it('uses supplied footage when the concept plans it, with the named clips', () => {
    const plan = planSuppliedMedia({ concept: concept({ mediaPlan: [{ role: 'footage', description: 'gameplay', source: 'supplied', assets: ['take_02'] }] }), artDirection: '', assets, wantsVideo: true })
    expect(plan.footage).toEqual(['clip2'])
  })

  it('generates footage when nothing asks for the supplied clips or video is off', () => {
    expect(planSuppliedMedia({ concept: concept(), artDirection: 'Bright and playful.', assets, wantsVideo: true }).footage).toBeNull()
    expect(planSuppliedMedia({ concept: concept(), artDirection: 'Use our gameplay footage.', assets, wantsVideo: false }).footage).toBeNull()
    expect(planSuppliedMedia({ concept: concept(), artDirection: "Don't use the gameplay footage, generate everything.", assets, wantsVideo: true }).footage).toBeNull()
  })

  it('places characters from overlays, #mentions with position words, or plain names', () => {
    const planned = planSuppliedMedia({ concept: concept({ overlays: [{ asset: 'PopperRight', position: 'top-right', motion: 'idle' }] }), artDirection: '', assets, wantsVideo: true })
    expect(planned.characters).toEqual([{ assetId: 'pr', position: 'top-right', motion: 'idle' }])
    const mentioned = planSuppliedMedia({ concept: concept(), artDirection: 'Show #PopperLeft animated in the bottom-right corner. Use #Logo_july.', assets, wantsVideo: true })
    expect(mentioned.characters).toEqual([{ assetId: 'pl', position: 'bottom-right', motion: 'pop' }])
    expect(mentioned.logo).toBe('logo')
    const named = planSuppliedMedia({ concept: concept(), artDirection: 'Poppers is the main character we want to see animated in the bottom left corner over the footage.', assets, wantsVideo: true })
    expect(named.characters).toHaveLength(1)
    expect(named.characters[0]!.position).toBe('bottom-left')
    const negated = planSuppliedMedia({ concept: concept(), artDirection: "Don't use PopperRight. Show #PopperLeft top-left. No #PopperRight either.", assets, wantsVideo: true })
    expect(negated.characters.map((c) => c.assetId)).toEqual(['pl'])
  })

  it('uses Logo_july once in the top logo slot, never as a character', () => {
    const art = "Use the real game's art style and actual gameplay footage as the visual bed, with Poppers #PopperLeft VO over it and the Harbor Haulers logo #Logo_july locked at the top. Drybrush font for display type. Burned-in Drybrush captions on all video."
    const plan = planSuppliedMedia({ concept: concept({ overlays: [{ asset: 'Logo_july', position: 'top-right', motion: 'pop' }] }), artDirection: art, assets, wantsVideo: true })
    expect(plan.logo).toBe('logo')
    expect(plan.logoPosition).toBe('top')
    expect(plan.characters).toEqual([{ assetId: 'pl', position: 'bottom-left', motion: 'pop' }])
  })

  it('steers generated imagery with supplied images (never logos or generated media)', () => {
    const plan = planSuppliedMedia({ concept: concept(), artDirection: 'Keep the pixel-art style.', assets, wantsVideo: false })
    expect(plan.styleRefs).toEqual(['pl', 'pr'])
    expect(plan.background).toBeNull()
  })

  it('takes stills backgrounds from the footage when the plan says supplied', () => {
    const plan = planSuppliedMedia({ concept: concept({ mediaPlan: [{ role: 'background', description: 'a gameplay frame', source: 'supplied' }] }), artDirection: 'Use our footage.', assets, wantsVideo: true })
    expect(plan.background).toEqual({ assetId: 'clip1', kind: 'video-frame' })
  })

  it('detokenizes #mentions for model prompts and parses positions', () => {
    expect(detokenize('Pixel art like #PopperLeft, #nope stays', assets)).toBe('Pixel art like the supplied character "PopperLeft", #nope stays')
    expect(positionNear('put him in the lower right please', 0)).toBe('bottom-right')
  })
})
