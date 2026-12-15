/** Test fixtures for the design generation step (mock Opus output + request). */
import { conceptSchema, emptyBrief } from '@shared/campaign/domain'
import { llmDesignSchema, type DesignRequest, type LlmDesign } from '../design-prompt'

export const concept = conceptSchema.parse({
  id: 'c1', title: 'Pick three', hook: 'h', message: 'm', compositionIdea: 'triangle', headline: 'Pick three.', subhead: 'Fast, sharp and cheap.',
  cta: 'Experience the triangle', voScript: 'Fast. Sharp. Cheap. Pick three.', createdAt: '2026-10-01T00:00:00.000Z',
  montage: [{ subject: 'Food', prompt: 'food' }, { subject: 'Sports', prompt: 'sports' }]
})

export function request(over: Partial<DesignRequest> = {}): DesignRequest {
  return {
    brief: { ...emptyBrief(), brand: 'fal', product: 'H3 Max', cta: 'Experience the triangle' },
    concept,
    fonts: [
      { family: 'Focal', revisionId: 'font-focal', style: 'normal', weight: '100 900' },
      { family: 'HAL Timezone', revisionId: 'font-hal', style: 'normal', weight: '400' }
    ],
    fontDirection: { display: 'Focal' },
    assets: [{ key: 'logo-1', role: 'logo', name: 'fal lockup white', revisionId: 'rev-logo', width: 800, height: 240 }],
    families: ['square', 'tall', 'landscape'],
    motionFamily: 'tall',
    duration: 10,
    plateSource: 'generate',
    montage: [{ subject: 'Food' }, { subject: 'Sports' }],
    audio: { vo: true, music: true, sfx: false, captions: true },
    isFal: true,
    palette: null,
    previous: [],
    seed: 42,
    artDirection: '',
    ...over
  }
}

export function llmDesign(mechanism = 'type-as-image over a cropped subject'): LlmDesign {
  return llmDesignSchema.parse({
    mechanism,
    spine: 'For marketers, H3 Max offers all three; we prove it with a montage; they should try it.',
    firstRead: 'Pick three.',
    secondRead: 'the montage',
    layoutIdea: 'Huge headline left, subject right',
    background: '#0B0A10',
    duration: 10,
    plateMotion: 'h3',
    footagePrompt: 'slow push in',
    layers: [
      { id: 'plate', role: 'plate', kind: 'image', z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, asset: 'plate', fit: 'cover' },
      { id: 'cut-1', role: 'footage', kind: 'video', z: 1, box: { x: 0, y: 0, w: 100, h: 100 }, asset: 'montage-2', only: 'video', motion: { start: 1, end: 2.5 } },
      { id: 'headline', role: 'headline', kind: 'text', z: 3, box: { x: 6, y: 50, w: 60, h: 24 }, text: 'Pick\nthree.', style: { fontFamily: 'Focal', fontSize: 10, lineHeight: 1 }, motion: { start: 0.5, end: 10, enter: { preset: 'rise', at: 0.5, dur: 0.6 } } },
      { id: 'cta', role: 'cta', kind: 'text', z: 4, box: { x: 6, y: 84, w: 40, h: 7 }, text: 'Experience the triangle', style: { fontFamily: 'HAL Timezone', fontSize: 2.6, background: '#FFFFFF', color: '#0B0A10', borderRadius: 50, textAlign: 'center' }, motion: { start: 6, end: 10, enter: { preset: 'fade', at: 6, dur: 0.4 } } },
      { id: 'logo', role: 'logo', kind: 'image', z: 5, box: { x: 6, y: 6, w: 16, h: 6 }, asset: 'logo-1', fit: 'contain' },
      { id: 'caption', role: 'caption', kind: 'text', z: 6, box: { x: 10, y: 40, w: 80, h: 6 }, text: '(captions)', style: { fontFamily: 'HAL Timezone', fontSize: 3 }, only: 'video' }
    ],
    variants: {
      tall: { headline: { box: { x: 7, y: 48, w: 86, h: 18 }, fontSize: 12 }, cta: { box: { x: 7, y: 74, w: 60, h: 4 }, fontSize: 3.4 }, logo: { box: { x: 7, y: 10, w: 26, h: 4 } }, caption: { box: { y: 30, h: 5 } } },
      landscape: { headline: { box: { x: 5, y: 30, w: 45, h: 40 } }, cta: { box: { x: 5, y: 80, w: 22, h: 9 } } }
    },
    plates: [
      { family: 'square', prompt: 'A glowing triangle prism on the right half, dark violet room', subjectZone: { x: 60, y: 20, w: 36, h: 60 } },
      { family: 'tall', prompt: 'A glowing triangle prism in the upper half, dark violet room', subjectZone: { x: 20, y: 12, w: 60, h: 30 } },
      { family: 'landscape', prompt: 'A glowing triangle prism on the right third', subjectZone: { x: 62, y: 10, w: 34, h: 80 } }
    ],
    audio: [{ role: 'vo', start: 0.5, volume: 1 }, { role: 'music', start: 0, volume: 0.3, fadeOut: 1 }]
  })
}

