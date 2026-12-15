import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { SettingsRepository } from '@main/repositories/settings'

const databases: Database[] = []

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

describe('SettingsRepository', () => {
  it('roundtrips and deletes JSON values', () => {
    const db = openDatabase(':memory:')
    databases.push(db)
    runMigrations(db, globalMigrations)
    const settings = new SettingsRepository(db)
    const value = { enabled: true, retries: 3, labels: ['one', 'two'] }

    expect(settings.get('example')).toBeUndefined()
    settings.set('example', value)
    expect(settings.get<typeof value>('example')).toEqual(value)

    settings.set('example', { replaced: true })
    expect(settings.get('example')).toEqual({ replaced: true })

    settings.delete('example')
    expect(settings.get('example')).toBeUndefined()
  })
})
