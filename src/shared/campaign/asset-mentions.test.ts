import { describe, expect, it } from 'vitest'
import {
  activeMentionQuery,
  extractMentionTokens,
  filterMentionCandidates,
  insertMention,
  mentionPromptLines,
  mentionTokens,
  resolveMentions,
  tokenBase,
  unknownMentionNote
} from './asset-mentions'

const assets = [
  { assetId: 'a1', name: 'Logo_july', role: 'logo', mediaKind: 'image', width: 1200, height: 800 },
  { assetId: 'a2', name: 'PopperLeft', role: 'character', mediaKind: 'image', width: 1024, height: 1024 },
  { assetId: 'a3', name: 'take 01', role: 'footage', mediaKind: 'video', width: 1920, height: 1080, durationSec: 15 },
  { assetId: 'a4', name: 'Logo_july', role: 'logo', mediaKind: 'image', width: 600, height: 400 }
]

describe('asset mentions', () => {
  it('derives readable, unique tokens (duplicates get a short suffix)', () => {
    expect(tokenBase('take 01')).toBe('take_01')
    expect(tokenBase('Logo_july.webp')).toBe('Logo_july')
    expect([...mentionTokens(assets).keys()]).toEqual(['Logo_july', 'PopperLeft', 'take_01', 'Logo_july-2'])
  })

  it('resolves #tokens case-insensitively, ignoring extensions, and reports unknown ones', () => {
    const text = 'Use #logo_july.webp top-left, show #PopperLeft bottom left over #take_01. Not #Nope. Email me@x.com #Logo_july-2'
    expect(extractMentionTokens(text)).toEqual(['logo_july.webp', 'PopperLeft', 'take_01', 'Nope', 'Logo_july-2'])
    const r = resolveMentions(text, assets)
    expect(r.mentions.map((m) => m.asset.assetId)).toEqual(['a1', 'a2', 'a3', 'a4'])
    expect(r.unknown).toEqual(['Nope'])
    expect(mentionPromptLines(r)[0]).toBe("#logo_july.webp = asset 'Logo_july' (logo, image 1200×800)")
    expect(mentionPromptLines(r)[2]).toBe("#take_01 = asset 'take 01' (footage, video 15.0 s 1920×1080)")
    expect(unknownMentionNote(r.unknown)).toBe("#Nope isn't one of this campaign's assets — type # to pick from the list.")
  })

  it('ignores # inside words, hex colours and URLs fragments are not mentions of assets', () => {
    expect(extractMentionTokens('colour&#35; abc#def')).toEqual([])
  })

  it('finds the query being typed and inserts a token', () => {
    expect(activeMentionQuery('show #Pop', 9)).toEqual({ start: 5, query: 'Pop' })
    expect(activeMentionQuery('show #Pop now', 13)).toBeNull()
    expect(activeMentionQuery('#', 1)).toEqual({ start: 0, query: '' })
    const out = insertMention('show #Pop over it', 5, 9, 'PopperLeft')
    expect(out.text).toBe('show #PopperLeft over it')
    expect(out.caret).toBe('show #PopperLeft'.length)
    expect(insertMention('use #', 4, 5, 'Logo_july').text).toBe('use #Logo_july ')
  })

  it('ranks candidates by prefix, then substring, then role', () => {
    expect(filterMentionCandidates(assets, 'pop').map((c) => c.token)).toEqual(['PopperLeft'])
    expect(filterMentionCandidates(assets, 'july').map((c) => c.token)).toEqual(['Logo_july', 'Logo_july-2'])
    expect(filterMentionCandidates(assets, 'foot').map((c) => c.token)).toEqual(['take_01'])
    expect(filterMentionCandidates(assets, '')).toHaveLength(4)
  })
})
