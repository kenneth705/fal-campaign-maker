import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'

const tempDirs: string[] = []
const databases: Database[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'falmm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      db.close()
    } catch {
      // A test may already have closed it.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('database driver', () => {
  it('creates an on-disk database with WAL and foreign keys enabled', () => {
    const db = openDatabase(join(makeTempDir(), 'nested', 'app.sqlite'))
    databases.push(db)

    expect(db.pragma<string>('journal_mode', { simple: true })).toBe('wal')
    db.exec(`
      CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parents(id)
      );
    `)
    expect(() =>
      db.prepare('INSERT INTO children (id, parent_id) VALUES (?, ?)').run(1, 99)
    ).toThrow()
  })

  it('rolls back a failed transaction', () => {
    const db = openDatabase(':memory:')
    databases.push(db)
    db.exec('CREATE TABLE values_table (value TEXT NOT NULL)')

    expect(() =>
      db.transaction(() => {
        db.prepare('INSERT INTO values_table (value) VALUES (?)').run('temporary')
        throw new Error('stop')
      })
    ).toThrow('stop')

    expect(db.prepare('SELECT value FROM values_table').all()).toEqual([])
  })
})
