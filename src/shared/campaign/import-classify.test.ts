import { describe, expect, it } from 'vitest'
import { classifyImport } from './import-classify'

const role = (name: string, rel: string) => {
  const r = classifyImport(name, rel)
  return 'skip' in r ? 'skip' : r.role
}

describe('classifyImport — footage and character roles', () => {
  it('classifies supplied clips as footage by folder or name', () => {
    expect(role('take_01.mp4', 'ad-footage/live/take_01.mp4')).toBe('footage')
    expect(role('boss-fight.mov', 'Gameplay/boss-fight.mov')).toBe('footage')
    expect(role('clip3.mp4', 'clips/clip3.mp4')).toBe('footage')
    expect(role('city-broll.mp4', 'b-roll/city-broll.mp4')).toBe('footage')
    expect(role('launch_trailer.mp4', 'video/launch_trailer.mp4')).toBe('footage')
    expect(role('screen capture.mov', 'screen capture.mov')).toBe('footage')
  })

  it('classifies character / mascot art as character', () => {
    expect(role('PopperLeft.png', 'public/assets/NPC/PopperLeft.png')).toBe('character')
    expect(role('hero.png', 'Characters/hero.png')).toBe('character')
    expect(role('mascot_wave.webp', 'art/mascot_wave.webp')).toBe('character')
    expect(role('lead.png', 'cast/lead.png')).toBe('character')
  })

  it('keeps logos, backgrounds and unrelated files as before', () => {
    expect(role('Seaglass_Logo.png', 'public/assets/NPC/Seaglass_Logo.png')).toBe('logo')
    expect(role('Logo_july.webp', 'SplashscreenParts/Logo_july.webp')).toBe('logo')
    expect(role('sunset_bg.mp4', 'sunset_bg.mp4')).toBe('background')
    expect(role('random.mp4', 'stuff/random.mp4')).toBe('reference')
    expect(role('npcmap.json', 'npc/npcmap.json')).toBe('reference')
    // "live" must be a whole word, "clips" not part of "eclipse".
    expect(role('olive.mp4', 'olive/olive.mp4')).toBe('reference')
    expect(role('eclipse.mp4', 'eclipse.mp4')).toBe('reference')
  })
})
