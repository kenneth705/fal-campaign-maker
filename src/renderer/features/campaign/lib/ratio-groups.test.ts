import { describe, expect, it } from 'vitest'
import { groupByRatio, parseVersions, ratioHeading, versionsForCount } from './ratio-groups'

describe('groupByRatio', () => {
  it('groups same-ratio outputs but keeps every item separate', () => {
    const groups = groupByRatio([
      { key: 'ig-stories', label: 'Instagram Stories', width: 1440, height: 2560 },
      { key: 'tt', label: 'TikTok', width: 1080, height: 1920 },
      { key: 'li-vert', label: 'LinkedIn vertical', width: 720, height: 1280 },
      { key: 'fb-feed', label: 'Facebook Feed', width: 1440, height: 1800 },
      { key: 'li-portrait', label: 'LinkedIn portrait', width: 720, height: 900 },
      { key: 'li-wide', label: 'LinkedIn wide', width: 1200, height: 628 }
    ])
    expect(groups.map((g) => g.heading)).toEqual([
      '9:16 — shares layout with 2 others',
      '4:5 — shares layout with 1 other',
      '1.91:1'
    ])
    expect(groups[0]!.items.map((i) => i.key)).toEqual(['ig-stories', 'tt', 'li-vert'])
    expect(groups.flatMap((g) => g.items)).toHaveLength(6)
  })
  it('labels a lone ratio without a sharing note', () => {
    expect(ratioHeading('1:1', 1)).toBe('1:1')
  })
})

describe('creative versions', () => {
  it('maps the brief count to letters', () => {
    expect(versionsForCount(null)).toEqual(['A'])
    expect(versionsForCount(1)).toEqual(['A'])
    expect(versionsForCount(3)).toEqual(['A', 'B', 'C'])
  })
  it('parses user-edited versions', () => {
    expect(parseVersions('a, b b')).toEqual(['A', 'B'])
    expect(parseVersions('  ')).toEqual(['A'])
  })
})
