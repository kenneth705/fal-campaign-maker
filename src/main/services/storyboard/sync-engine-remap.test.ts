import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'
import type { StoryboardClip, StoryboardDraft } from '@shared/domain/storyboard'
import { StoryboardSyncEngine } from './sync-engine'

const clip = (id: string): StoryboardClip => ({ id, title: id } as StoryboardClip)

describe('scene-card ledger reconcile remap', () => {
  it('deletes covered clips that moved away from the card winning scene', () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE scene_cards (id TEXT PRIMARY KEY, scene_id TEXT, updated_at TEXT);
      CREATE TABLE scene_ledger_rows (id TEXT PRIMARY KEY, card_id TEXT, clip_id TEXT, updated_at TEXT);
      INSERT INTO scene_cards VALUES ('card-1', 'old-scene', 'now');
      INSERT INTO scene_ledger_rows VALUES ('row-1', 'card-1', 'old-1', 'now');
      INSERT INTO scene_ledger_rows VALUES ('row-2', 'card-1', 'old-2', 'now');
      INSERT INTO scene_ledger_rows VALUES ('row-3', 'card-1', 'old-3', 'now');
    `)
    const predecessorClips = [clip('old-1'), clip('old-2'), clip('old-3')]
    const predecessor = {
      acts: [{ scenes: [{ id: 'old-scene', title: 'Room', clips: predecessorClips }] }]
    } as StoryboardDraft
    const revision = {
      acts: [{ scenes: [
        { id: 'winner-scene', title: 'Room', clips: [clip('new-1'), clip('new-2')] },
        { id: 'other-scene', title: 'Hall', clips: [clip('new-3')] }
      ] }]
    } as StoryboardDraft
    const matches = new Map<string, StoryboardClip>([
      ['new-1', predecessorClips[0]!],
      ['new-2', predecessorClips[1]!],
      ['new-3', predecessorClips[2]!]
    ])
    const engine = new StoryboardSyncEngine(
      { logger: { warn: vi.fn() } } as never,
      {} as never
    )

    ;(engine as unknown as {
      remapSceneCardsAfterReconcile: (
        database: Database.Database,
        next: StoryboardDraft,
        previous: StoryboardDraft,
        clipMatches: Map<string, StoryboardClip>
      ) => void
    }).remapSceneCardsAfterReconcile(db, revision, predecessor, matches)

    expect(db.prepare('SELECT scene_id FROM scene_cards').get()).toEqual({
      scene_id: 'winner-scene'
    })
    expect(db.prepare('SELECT id, clip_id FROM scene_ledger_rows ORDER BY id').all()).toEqual([
      { id: 'row-1', clip_id: 'new-1' },
      { id: 'row-2', clip_id: 'new-2' }
    ])
  })
})
