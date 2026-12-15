import { describe, expect, it } from 'vitest'
import type { AssetWithRevisions, MediaKind } from '@shared/domain/media'
import { formatMediaDuration, mediaPickerItems } from './MediaPicker'

function asset(
  name: string,
  kind: MediaKind,
  revision: Partial<AssetWithRevisions['activeRevision']> = {}
): AssetWithRevisions {
  const assetId = `asset-${name}`
  return {
    asset: {
      id: assetId,
      projectId: 'p1',
      kind,
      displayName: name,
      origin: 'generated',
      activeRevisionId: `rev-${name}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    revisions: [],
    activeRevision: {
      id: `rev-${name}`,
      assetId,
      version: 1,
      relativePath: `media/${name}`,
      mimeType: 'image/png',
      checksum: 'x',
      byteSize: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...revision
    }
  } as AssetWithRevisions
}

describe('mediaPickerItems', () => {
  const assets = [
    asset('Rob close-up', 'image', { thumbnailRelativePath: 'thumb/a.jpg' }),
    asset('Alley wide', 'video', { durationSeconds: 8 }),
    asset('Narration', 'audio')
  ]

  it('keeps only the requested kinds', () => {
    expect(mediaPickerItems(assets, ['image'], '').map((i) => i.name)).toEqual(['Rob close-up'])
    expect(mediaPickerItems(assets, ['image', 'video'], '').map((i) => i.kind)).toEqual([
      'image',
      'video'
    ])
  })

  it('searches names case-insensitively and ignores surrounding space', () => {
    expect(mediaPickerItems(assets, ['image', 'video', 'audio'], '  ALLEY ')).toHaveLength(1)
    expect(mediaPickerItems(assets, ['image', 'video', 'audio'], 'nope')).toEqual([])
  })

  it('carries the active revision id, duration, and thumbnail presence', () => {
    const [image] = mediaPickerItems(assets, ['image'], '')
    expect(image).toMatchObject({
      assetId: 'asset-Rob close-up',
      revisionId: 'rev-Rob close-up',
      hasThumbnail: true
    })
    expect(image?.durationSeconds).toBeUndefined()

    const [video] = mediaPickerItems(assets, ['video'], '')
    expect(video).toMatchObject({ durationSeconds: 8, hasThumbnail: false })
  })
})

describe('formatMediaDuration', () => {
  it('formats m:ss and returns null for absent or zero durations', () => {
    expect(formatMediaDuration(8)).toBe('0:08')
    expect(formatMediaDuration(125)).toBe('2:05')
    expect(formatMediaDuration(0)).toBeNull()
    expect(formatMediaDuration(undefined)).toBeNull()
  })
})
