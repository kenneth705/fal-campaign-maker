import { describe, expect, it } from 'vitest'
import { syncChipLabel } from './SyncChip'
import type { FilmSyncPreview } from './assembleToEditorV2'

const base: FilmSyncPreview = {
  hasFilmTimeline: true,
  inSync: false,
  inserted: 0,
  replaced: 0,
  placeholders: 0,
  behindActIds: []
}

describe('syncChipLabel', () => {
  it('reports in sync', () => {
    expect(syncChipLabel({ ...base, inSync: true })).toEqual({
      text: 'Timeline in sync',
      behind: false
    })
  })

  it('counts every kind of pending change as "behind"', () => {
    expect(syncChipLabel({ ...base, inserted: 2, replaced: 1, placeholders: 1 })).toEqual({
      text: 'Timeline: 4 clips behind',
      behind: true
    })
    expect(syncChipLabel({ ...base, inserted: 1 })).toEqual({
      text: 'Timeline: 1 clip behind',
      behind: true
    })
  })

  it('marker-only drift still reads as out of date', () => {
    // e.g. an act rename: no clip ops, but the plan is not empty.
    expect(syncChipLabel(base)).toEqual({ text: 'Timeline out of date', behind: true })
  })

  it('says the timeline is not built yet when the film document is missing', () => {
    expect(
      syncChipLabel({ ...base, hasFilmTimeline: false, inserted: 3 })
    ).toEqual({ text: 'Timeline not built — 3 clips', behind: true })
    expect(syncChipLabel({ ...base, hasFilmTimeline: false })).toEqual({
      text: 'Timeline not built',
      behind: true
    })
  })
})
