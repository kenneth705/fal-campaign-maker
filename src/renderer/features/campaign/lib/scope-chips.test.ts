import { describe, expect, it } from 'vitest'
import { NO_SELECTION_HINT, selectionScope } from './scope-chips'
import { deliverable } from './fixtures.test-helpers'

const all = [
  deliverable({ id: 'a', label: 'Facebook Feed image 4:5' }),
  deliverable({ id: 'b', label: 'Instagram Stories image 9:16', width: 1440, height: 2560 }),
  deliverable({
    id: 'c',
    label: 'TikTok in-feed 9:16',
    kind: 'video',
    width: 1080,
    height: 1920,
    duration: 15
  })
]

describe('selectionScope', () => {
  it('shows the hint when nothing is selected', () => {
    expect(selectionScope([], all)).toEqual({ label: null, detail: NO_SELECTION_HINT, count: 0 })
  })
  it('names a single selected tile', () => {
    const s = selectionScope(['b'], all)
    expect(s.label).toBe('Instagram Stories image 9:16')
    expect(s.detail).toContain('1440×2560')
    expect(s.count).toBe(1)
  })
  it('counts several and breaks them down by kind', () => {
    expect(selectionScope(['a', 'b', 'c'], all)).toEqual({
      label: '3 selected',
      detail: '2 stills, 1 video',
      count: 3
    })
  })
  it('ignores ids that no longer exist', () => {
    expect(selectionScope(['a', 'gone'], all).label).toBe('Facebook Feed image 4:5')
    expect(selectionScope(['gone'], all).label).toBeNull()
  })
})
