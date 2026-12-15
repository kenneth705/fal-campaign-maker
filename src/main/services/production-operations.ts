import { randomUUID } from 'node:crypto'
import type { ProductionOperation } from '@shared/domain/production-operations'
import { AppError } from '@shared/ipc/envelope'
import type { ProjectSessionService } from './project-session'

interface OperationRow {
  id: string
  project_id: string
  kind: string
  target_id: string
  status: ProductionOperation['status']
  input_json: string
  result_json: string
  job_ids_json: string
  error: string | null
  created_at: string
  updated_at: string
}

/** Durable evidence for work that outlives a renderer view. Inputs never change. */
export class ProductionOperationsService {
  constructor(private readonly session: ProjectSessionService) {}

  start(
    projectId: string,
    input: {
      kind: string
      targetId: string
      input: Record<string, unknown>
    }
  ): { id: string } {
    const { db } = this.session.getOpenProjectContext(projectId)
    return db.transaction(() => {
      const active = db
        .prepare(
          `SELECT id FROM production_operations
        WHERE project_id = ? AND kind = ? AND target_id = ? AND status IN ('queued','running')`
        )
        .get(projectId, input.kind, input.targetId)
      if (active) throw new AppError('CONFLICT', 'This target already has an active operation')
      const id = randomUUID()
      const now = new Date().toISOString()
      db.prepare(
        `INSERT INTO production_operations
        (id,project_id,kind,target_id,status,input_json,created_at,updated_at)
        VALUES (?,?,?,?,'queued',?,?,?)`
      ).run(id, projectId, input.kind, input.targetId, JSON.stringify(input.input), now, now)
      return { id }
    })
  }

  update(
    projectId: string,
    id: string,
    patch: {
      status?: ProductionOperation['status']
      result?: Record<string, unknown>
      error?: string | null
      jobIds?: string[]
    }
  ): void {
    const { db } = this.session.getOpenProjectContext(projectId)
    db.transaction(() => {
      const row = db
        .prepare('SELECT * FROM production_operations WHERE project_id = ? AND id = ?')
        .get<OperationRow>(projectId, id)
      if (!row) throw new AppError('NOT_FOUND', 'Production operation was not found')
      db.prepare(
        `UPDATE production_operations SET status=?,result_json=?,error=?,job_ids_json=?,updated_at=?
        WHERE project_id=? AND id=?`
      ).run(
        patch.status ?? row.status,
        patch.result === undefined ? row.result_json : JSON.stringify(patch.result),
        patch.error === undefined ? row.error : patch.error,
        patch.jobIds === undefined ? row.job_ids_json : JSON.stringify(patch.jobIds),
        new Date().toISOString(),
        projectId,
        id
      )
    })
  }

  async run<T extends object>(
    projectId: string,
    kind: string,
    targetId: string,
    input: Record<string, unknown>,
    task: () => Promise<T>
  ): Promise<T> {
    const { id } = this.start(projectId, { kind, targetId, input })
    this.update(projectId, id, { status: 'running' })
    try {
      const result = await task()
      this.update(projectId, id, {
        status: 'ready',
        result: Object.fromEntries(Object.entries(result))
      })
      return result
    } catch (error) {
      this.update(projectId, id, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
  }

  list(projectId: string): ProductionOperation[] {
    const { db } = this.session.getOpenProjectContext(projectId)
    return db
      .prepare('SELECT * FROM production_operations WHERE project_id = ? ORDER BY updated_at DESC')
      .all<OperationRow>(projectId)
      .map((row) => ({
        id: row.id,
        projectId: row.project_id,
        kind: row.kind,
        targetId: row.target_id,
        status: row.status,
        input: JSON.parse(row.input_json),
        result: JSON.parse(row.result_json),
        jobIds: JSON.parse(row.job_ids_json),
        error: row.error,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }))
  }

  recover(projectId: string): void {
    const { db } = this.session.getOpenProjectContext(projectId)
    db.prepare(
      `UPDATE production_operations SET status='interrupted',
      error='The previous application session ended before this operation finished. Review saved results before retrying.',
      updated_at=? WHERE project_id=? AND status IN ('queued','running')`
    ).run(new Date().toISOString(), projectId)
  }
}
