import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import BetterSqlite3 from 'better-sqlite3'

export interface RunResult {
  changes: number
  lastInsertRowid: number | bigint
}

export interface Statement {
  run(...params: unknown[]): RunResult
  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined
  all<T = Record<string, unknown>>(...params: unknown[]): T[]
}

export interface Database {
  exec(sql: string): void
  prepare(sql: string): Statement
  transaction<T>(fn: () => T): T
  pragma<T = unknown>(source: string, opts?: { simple?: boolean }): T
  close(): void
  readonly path: string
}

class BetterSqliteDatabase implements Database {
  readonly path: string
  private readonly inner: BetterSqlite3.Database

  constructor(filePath: string) {
    this.path = filePath
    this.inner = new BetterSqlite3(filePath)
  }

  exec(sql: string): void {
    this.inner.exec(sql)
  }

  prepare(sql: string): Statement {
    const statement = this.inner.prepare<unknown[], unknown>(sql)
    return {
      run: (...params) => statement.run(...params),
      get: <T>(...params: unknown[]) => statement.get(...params) as T | undefined,
      all: <T>(...params: unknown[]) => statement.all(...params) as T[]
    }
  }

  transaction<T>(fn: () => T): T {
    return this.inner.transaction(fn)()
  }

  pragma<T = unknown>(source: string, opts?: { simple?: boolean }): T {
    return this.inner.pragma(source, opts) as T
  }

  close(): void {
    this.inner.close()
  }
}

export function openDatabase(filePath: string): Database {
  if (filePath !== ':memory:') mkdirSync(dirname(filePath), { recursive: true })

  const db = new BetterSqliteDatabase(filePath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  return db
}
