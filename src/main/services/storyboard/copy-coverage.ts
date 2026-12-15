import { randomUUID } from 'node:crypto'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../../db/driver'

type Row = Record<string, string | number | null>
type CoverageTable = 'scene_cards' | 'scene_setups' | 'scene_setup_attempts' | 'scene_ledger_rows'

export function assertCoverageSettled(db: Database, sceneId: string): void {
  const pending = db
    .prepare(
      `SELECT c.id FROM scene_cards c WHERE c.scene_id = ? AND
    (c.status = 'generating' OR EXISTS (SELECT 1 FROM scene_setups s WHERE s.card_id = c.id
      AND (s.still_status IN ('queued','generating') OR s.still_job_id IS NOT NULL)))`
    )
    .get(sceneId)
  if (pending)
    throw new AppError(
      'CONFLICT',
      'An unchanged scene still has coverage work running. Wait for it to finish, then revise this act.'
    )
}

/** Clone the untouched scene's complete coverage graph with the candidate's IDs.
 * The archived predecessor keeps its own graph so declining remains lossless. */
export function copySceneCoverage(
  db: Database,
  sourceSceneId: string,
  targetSceneId: string,
  clipIds: Map<string, string>
): void {
  assertCoverageSettled(db, sourceSceneId)
  const card = db.prepare('SELECT * FROM scene_cards WHERE scene_id = ?').get<Row>(sourceSceneId)
  if (!card) return
  const insert = (table: CoverageTable, row: Row, overrides: Row): string => {
    const id = randomUUID()
    const copy: Row = { ...row, ...overrides, id }
    const columns = Object.keys(copy)
    db.prepare(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`
    ).run(...columns.map((column) => copy[column]))
    return id
  }
  const cardId = insert('scene_cards', card, { scene_id: targetSceneId })
  const setupIds = new Map<string, string>()
  for (const setup of db
    .prepare('SELECT * FROM scene_setups WHERE card_id = ?')
    .all<Row>(card.id)) {
    const setupId = insert('scene_setups', setup, { card_id: cardId })
    setupIds.set(String(setup.id), setupId)
    for (const attempt of db
      .prepare('SELECT * FROM scene_setup_attempts WHERE setup_id = ?')
      .all<Row>(setup.id))
      insert('scene_setup_attempts', attempt, { setup_id: setupId })
  }
  for (const ledger of db
    .prepare('SELECT * FROM scene_ledger_rows WHERE card_id = ?')
    .all<Row>(card.id)) {
    const clipId = clipIds.get(String(ledger.clip_id))
    if (!clipId)
      throw new AppError(
        'CONFLICT',
        'The untouched scene coverage no longer matches its clips. Refresh before revising.'
      )
    insert('scene_ledger_rows', ledger, {
      card_id: cardId,
      clip_id: clipId,
      setup_id: ledger.setup_id ? (setupIds.get(String(ledger.setup_id)) ?? null) : null
    })
  }
}
