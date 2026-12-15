import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from './driver'

export interface Migration {
  version: number
  name: string
  destructive: boolean
  up(db: Database): void
}

export interface MigrationResult {
  fromVersion: number
  toVersion: number
  applied: string[]
  backupPath?: string
}

interface VersionRow {
  version: number
}

const migrationsTableSql = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )
`

function validateMigrations(migrations: Migration[]): Migration[] {
  const sorted = [...migrations].sort((left, right) => left.version - right.version)
  for (let index = 0; index < sorted.length; index += 1) {
    const migration = sorted[index]
    const expectedVersion = index + 1
    if (!migration || migration.version !== expectedVersion) {
      throw new Error(
        `Migration versions must be unique and contiguous starting at 1 (expected ${expectedVersion})`
      )
    }
  }
  return sorted
}

function hasMigrationsTable(db: Database): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('schema_migrations')
  )
}

export function getSchemaVersion(db: Database): number {
  if (!hasMigrationsTable(db)) return 0
  return (
    db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get<VersionRow>()
      ?.version ?? 0
  )
}

function backupDatabase(db: Database, fromVersion: number, backupDir?: string): string {
  db.pragma('wal_checkpoint(TRUNCATE)')
  const directory = backupDir ?? dirname(db.path)
  mkdirSync(directory, { recursive: true })
  const backupPath = join(directory, `${basename(db.path)}.bak.v${fromVersion}`)
  copyFileSync(db.path, backupPath)
  return backupPath
}

function restoreDatabase(db: Database, backupPath: string): void {
  db.close()
  rmSync(`${db.path}-wal`, { force: true })
  rmSync(`${db.path}-shm`, { force: true })
  copyFileSync(backupPath, db.path)
}

export function runMigrations(
  db: Database,
  migrations: Migration[],
  opts: { backupDir?: string } = {}
): MigrationResult {
  const sorted = validateMigrations(migrations)
  const fromVersion = getSchemaVersion(db)
  const highestKnownVersion = sorted.at(-1)?.version ?? 0

  if (fromVersion > highestKnownVersion) {
    throw new AppError(
      'CONFLICT',
      `Database was created by a newer version (schema ${fromVersion}, supported ${highestKnownVersion})`
    )
  }

  const pending = sorted.filter((migration) => migration.version > fromVersion)
  let backupPath: string | undefined
  if (db.path !== ':memory:' && pending.some((migration) => migration.destructive)) {
    backupPath = backupDatabase(db, fromVersion, opts.backupDir)
  }

  db.exec(migrationsTableSql)
  const applied: string[] = []

  try {
    for (const migration of pending) {
      db.transaction(() => {
        migration.up(db)
        db.prepare(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
        ).run(migration.version, migration.name, new Date().toISOString())
      })
      applied.push(migration.name)
    }
  } catch (error) {
    let restoreError: unknown
    if (backupPath) {
      try {
        restoreDatabase(db, backupPath)
      } catch (caught) {
        restoreError = caught
      }
    }

    throw new AppError('IO_ERROR', 'Failed to apply database migrations', {
      fromVersion,
      backupPath,
      cause: error instanceof Error ? error.message : String(error),
      restoreError:
        restoreError instanceof Error
          ? restoreError.message
          : restoreError
            ? String(restoreError)
            : undefined
    })
  }

  return {
    fromVersion,
    toVersion: getSchemaVersion(db),
    applied,
    ...(backupPath ? { backupPath } : {})
  }
}
