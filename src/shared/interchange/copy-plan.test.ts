import { describe, expect, it } from 'vitest'
import { buildMediaCopyPlan, sanitizeFileStem } from './copy-plan'

describe('buildMediaCopyPlan', () => {
  it('deduplicates revisions and sorts for deterministic output', () => {
    const entries = [
      { revisionId: 'bbbbbbbb-2', displayName: 'Second', extension: '.mov' },
      { revisionId: 'aaaaaaaa-1', displayName: 'First', extension: 'mp4' },
      { revisionId: 'bbbbbbbb-2', displayName: 'Ignored', extension: 'wav' }
    ]
    expect(buildMediaCopyPlan(entries)).toEqual([
      { revisionId: 'aaaaaaaa-1', targetRelativePath: 'media/First-aaaaaaaa.mp4' },
      { revisionId: 'bbbbbbbb-2', targetRelativePath: 'media/Ignored-bbbbbbbb.wav' }
    ])
    expect(buildMediaCopyPlan([...entries].reverse())).toEqual(buildMediaCopyPlan(entries))
  })

  it('sanitizes names, caps stems, and handles empty and reserved basenames', () => {
    expect(sanitizeFileStem('  bad \\/:*?"<>|  name... ')).toBe('bad-name')
    expect(sanitizeFileStem('\u0000\u001f...')).toBe('clip')
    expect(sanitizeFileStem('CON')).toBe('_CON')
    expect(sanitizeFileStem('lpt9')).toBe('_lpt9')
    expect(sanitizeFileStem('x'.repeat(100))).toHaveLength(80)
  })

  it('keeps duplicate display names distinct with revision prefixes', () => {
    expect(
      buildMediaCopyPlan([
        { revisionId: '11111111-a', displayName: 'Shot', extension: 'mp4' },
        { revisionId: '22222222-b', displayName: 'Shot', extension: 'mp4' }
      ]).map((entry) => entry.targetRelativePath)
    ).toEqual(['media/Shot-11111111.mp4', 'media/Shot-22222222.mp4'])
  })

  it('suffixes residual collisions case-insensitively', () => {
    expect(
      buildMediaCopyPlan([
        { revisionId: 'ABCDEF12-one', displayName: 'Shot', extension: 'MP4' },
        { revisionId: 'abcdef12-two', displayName: 'shot', extension: 'mp4' }
      ])
    ).toEqual([
      { revisionId: 'ABCDEF12-one', targetRelativePath: 'media/Shot-ABCDEF12.MP4' },
      { revisionId: 'abcdef12-two', targetRelativePath: 'media/shot-abcdef12-2.mp4' }
    ])
  })
})
