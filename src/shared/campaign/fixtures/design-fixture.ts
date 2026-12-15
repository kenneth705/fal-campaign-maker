/**
 * A realistic campaign-design-v1 master (fal H3 Max launch-ish) used by tests
 * and `scripts/hf-fixture.mjs`. Revision ids are placeholders (`rev-*`).
 */
import { campaignDesignSchema, type CampaignDesign, type CampaignDesignInput } from '../design'

export const DESIGN_FIXTURE_INPUT: CampaignDesignInput = {
  format: 'campaign-design-v1',
  mechanism: 'product-as-hero split proof',
  seed: 4127,
  fps: 30,
  duration: 8,
  background: { color: '#0B0A10' },
  base: { width: 1080, height: 1080 },
  fonts: [
    { family: 'Focal', revisionId: 'rev-font-focal', weight: 500 },
    { family: 'HAL Timezone', revisionId: 'rev-font-hal', weight: 400 }
  ],
  layers: [
    {
      id: 'plate',
      role: 'plate',
      kind: 'image',
      z: 0,
      box: { x: 0, y: 0, w: 100, h: 100 },
      src: { revisionId: 'rev-plate-square', slot: 'plate-square' },
      fit: 'cover',
      style: { objectPosition: '50% 40%' },
      motion: { start: 0, end: 8, enter: { preset: 'fade', at: 0, dur: 0.6, ease: 'out' }, keyframes: [{ t: 8, scale: 1.06 }] }
    },
    {
      id: 'scrim',
      role: 'shape',
      kind: 'shape',
      z: 1,
      box: { x: 0, y: 55, w: 100, h: 45 },
      style: { background: 'linear-gradient(180deg, rgba(11,10,16,0) 0%, rgba(11,10,16,0.85) 70%)' }
    },
    {
      id: 'character',
      role: 'character',
      kind: 'image',
      z: 2,
      box: { x: 58, y: 18, w: 40, h: 62 },
      src: { revisionId: 'rev-character' },
      fit: 'contain',
      motion: { start: 0.4, end: 8, enter: { preset: 'rise', at: 0.4, dur: 0.8, ease: 'expo-out' }, loop: 'float' }
    },
    {
      id: 'headline',
      role: 'headline',
      kind: 'text',
      z: 3,
      box: { x: 6, y: 60, w: 60, h: 18 },
      text: 'Video at the speed\nof thought.',
      style: {
        fontFamily: 'Focal',
        fontWeight: 500,
        fontSize: 6.4,
        lineHeight: 1.02,
        letterSpacing: -0.02,
        color: '#FFFFFF',
        verticalAlign: 'bottom',
        textShadow: '0 0.3cqmin 1.2cqmin rgba(0,0,0,0.45)'
      },
      motion: { start: 0.8, end: 8, enter: { preset: 'rise', at: 0.8, dur: 0.7, ease: 'expo-out' } }
    },
    {
      id: 'subhead',
      role: 'subhead',
      kind: 'text',
      z: 4,
      box: { x: 6, y: 79, w: 55, h: 7 },
      text: 'H3 Max renders 1080p in seconds — on fal.',
      style: { fontFamily: 'HAL Timezone', fontSize: 2.6, lineHeight: 1.25, color: 'rgba(255,255,255,0.82)', verticalAlign: 'top' },
      motion: { start: 1.3, end: 8, enter: { preset: 'fade', at: 1.3, dur: 0.6 } }
    },
    {
      id: 'cta',
      role: 'cta',
      kind: 'text',
      z: 5,
      box: { x: 6, y: 88, w: 24, h: 6.5 },
      text: 'Try H3 Max',
      style: {
        fontFamily: 'HAL Timezone',
        fontWeight: 400,
        fontSize: 2.4,
        textAlign: 'center',
        color: '#0B0A10',
        background: '#FFFFFF',
        borderRadius: 50,
        boxShadow: '0 0.4cqmin 1.6cqmin rgba(0,0,0,0.35)'
      },
      motion: { start: 1.8, end: 8, enter: { preset: 'pop', at: 1.8, dur: 0.5, ease: 'back-out' }, loop: 'pulse' }
    },
    {
      id: 'logo',
      role: 'logo',
      kind: 'image',
      z: 6,
      box: { x: 6, y: 6, w: 14, h: 6 },
      src: { revisionId: 'rev-logo' },
      fit: 'contain',
      style: { objectPosition: 'left center' },
      motion: { start: 0, end: 8, enter: { preset: 'fade', at: 0.2, dur: 0.5 } }
    }
  ],
  audio: [
    { id: 'vo', role: 'vo', revisionId: 'rev-vo', start: 0.6, volume: 1, fadeIn: 0, fadeOut: 0.3 },
    { id: 'music', role: 'music', revisionId: 'rev-music', start: 0, volume: 0.35, fadeIn: 0.5, fadeOut: 1.2 }
  ],
  variants: {
    square: { width: 1080, height: 1080, layers: {} },
    tall: {
      width: 1080,
      height: 1920,
      layers: {
        character: { box: { x: 30, y: 14, w: 66, h: 46 } },
        scrim: { box: { y: 50, h: 50 } },
        headline: { box: { x: 7, y: 58, w: 86, h: 14 }, fontSize: 7.6 },
        subhead: { box: { x: 7, y: 73, w: 80, h: 6 }, fontSize: 3 },
        cta: { box: { x: 7, y: 82, w: 40, h: 5 }, fontSize: 3 },
        logo: { box: { x: 7, y: 4, w: 22, h: 4 } }
      }
    },
    landscape: {
      width: 1920,
      height: 1080,
      layers: {
        character: { box: { x: 62, y: 8, w: 34, h: 86 } },
        scrim: { box: { x: 0, y: 0, w: 60, h: 100 } },
        headline: { box: { x: 5, y: 40, w: 50, h: 24 }, fontSize: 7.2 },
        subhead: { box: { x: 5, y: 66, w: 45, h: 8 } },
        cta: { box: { x: 5, y: 78, w: 16, h: 8 } },
        logo: { box: { x: 5, y: 8, w: 10, h: 8 } }
      }
    }
  },
  plateBriefs: [
    {
      id: 'plate-square',
      family: 'square',
      prompt: 'Dark violet studio set with soft rim light, glitch dust drifting, calm lower-left for copy',
      copyZones: [{ x: 4, y: 58, w: 60, h: 38 }],
      aspect: '1:1'
    }
  ],
  mediaSlots: { 'plate-square': 'rev-plate-square' }
}

export const DESIGN_FIXTURE: CampaignDesign = campaignDesignSchema.parse(DESIGN_FIXTURE_INPUT)
