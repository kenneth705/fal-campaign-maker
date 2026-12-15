import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '@shared/ipc/envelope'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { SettingsRepository } from '@main/repositories/settings'
import { SecureCredentialService } from '@main/services/credentials'

const databases: Database[] = []
const logger = { warn: vi.fn() }

function createSettings(): SettingsRepository {
  const db = openDatabase(':memory:')
  databases.push(db)
  runMigrations(db, globalMigrations)
  return new SettingsRepository(db)
}

function createSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8')
  }
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  vi.clearAllMocks()
})

describe('SecureCredentialService', () => {
  it('prefers a non-empty environment key over the keychain', () => {
    const settings = createSettings()
    const safeStorage = createSafeStorage()
    const keychainService = new SecureCredentialService({ settings, safeStorage, logger, env: {} })
    keychainService.setFalKey('stored-value')

    const service = new SecureCredentialService({
      settings,
      safeStorage,
      logger,
      env: { FAL_KEY: ' environment-value ' }
    })
    expect(service.getFalKey()).toEqual({ source: 'environment', value: 'environment-value' })
  })

  it('roundtrips and deletes a keychain key', () => {
    const settings = createSettings()
    const service = new SecureCredentialService({
      settings,
      safeStorage: createSafeStorage(),
      logger,
      env: {}
    })

    service.setFalKey(' stored-value ')
    expect(service.getFalKey()).toEqual({ source: 'keychain', value: 'stored-value' })
    service.deleteFalKey()
    expect(service.getFalKey()).toEqual({ source: 'missing' })
  })

  it('returns missing when no credential exists', () => {
    const service = new SecureCredentialService({
      settings: createSettings(),
      safeStorage: createSafeStorage(),
      logger,
      env: { FAL_KEY: '   ' }
    })
    expect(service.getFalKey()).toEqual({ source: 'missing' })
  })

  it('deletes a corrupt encrypted blob and returns missing', () => {
    const settings = createSettings()
    settings.set('fal_key_encrypted', Buffer.from('corrupt').toString('base64'))
    const safeStorage = {
      ...createSafeStorage(),
      decryptString: () => {
        throw new Error('cannot decrypt')
      }
    }
    const service = new SecureCredentialService({ settings, safeStorage, logger, env: {} })

    expect(service.getFalKey()).toEqual({ source: 'missing' })
    expect(settings.get('fal_key_encrypted')).toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith(
      'Deleting corrupt encrypted fal credential',
      expect.objectContaining({ cause: 'cannot decrypt' })
    )
  })

  it('preserves an encrypted blob when keychain encryption is temporarily unavailable', () => {
    const settings = createSettings()
    const encrypted = Buffer.from('still-encrypted').toString('base64')
    settings.set('fal_key_encrypted', encrypted)
    const safeStorage = {
      ...createSafeStorage(false),
      decryptString: () => {
        throw new Error('keychain locked')
      }
    }
    const service = new SecureCredentialService({ settings, safeStorage, logger, env: {} })

    expect(service.getFalKey()).toEqual({ source: 'missing' })
    expect(settings.get('fal_key_encrypted')).toBe(encrypted)
    expect(logger.warn).toHaveBeenCalledWith(
      'Fal key decryption unavailable; preserving encrypted credential',
      expect.objectContaining({ cause: 'keychain locked' })
    )
  })

  it('rejects empty values', () => {
    const service = new SecureCredentialService({
      settings: createSettings(),
      safeStorage: createSafeStorage(),
      logger,
      env: {}
    })

    expect(() => service.setFalKey('  ')).toThrowError(AppError)
    try {
      service.setFalKey('  ')
      expect.fail('Expected empty input to fail')
    } catch (error) {
      expect((error as AppError).code).toBe('INVALID_INPUT')
    }
  })

  it('fails when OS encryption is unavailable', () => {
    const service = new SecureCredentialService({
      settings: createSettings(),
      safeStorage: createSafeStorage(false),
      logger,
      env: {}
    })

    try {
      service.setFalKey('configured-value')
      expect.fail('Expected unavailable encryption to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).code).toBe('IO_ERROR')
      expect((error as Error).message).toBe('OS keychain encryption unavailable')
    }
  })

  it.each([
    { status: 200, ok: true, expected: { ok: true, message: 'Connected to fal' } },
    { status: 401, ok: false, expected: { ok: false, message: 'Key rejected by fal' } }
  ])('maps fal HTTP status $status without exposing the credential', async (testCase) => {
    const credential = 'credential-value-for-http-test'
    const fetchFn = vi.fn(async () => ({ status: testCase.status, ok: testCase.ok }) as Response)
    const service = new SecureCredentialService({
      settings: createSettings(),
      safeStorage: createSafeStorage(),
      logger,
      env: { FAL_KEY: credential },
      fetchFn: fetchFn as typeof fetch
    })

    const result = await service.testFalKey()
    expect(result).toEqual(testCase.expected)
    expect(result.message).not.toContain(credential)
    expect(fetchFn).toHaveBeenCalledWith(
      'https://fal.ai/api/models?limit=1',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: `Key ${credential}` },
        signal: expect.any(AbortSignal)
      })
    )
  })

  it('reports a redacted network error', async () => {
    const credential = 'credential-value-for-network-test'
    const fetchFn = vi.fn(async () => {
      throw new Error(`request failed for ${credential}`)
    })
    const service = new SecureCredentialService({
      settings: createSettings(),
      safeStorage: createSafeStorage(),
      logger,
      env: { FAL_KEY: credential },
      fetchFn: fetchFn as typeof fetch
    })

    const result = await service.testFalKey()
    expect(result).toEqual({ ok: false, message: 'request failed for [REDACTED]' })
    expect(result.message).not.toContain(credential)
  })

  it('does not call fal when the credential is missing', async () => {
    const fetchFn = vi.fn()
    const service = new SecureCredentialService({
      settings: createSettings(),
      safeStorage: createSafeStorage(),
      logger,
      env: {},
      fetchFn: fetchFn as typeof fetch
    })

    expect(await service.testFalKey()).toEqual({ ok: false, message: 'No fal key configured' })
    expect(fetchFn).not.toHaveBeenCalled()
  })
})
