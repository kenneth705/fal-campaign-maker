import type { SafeStorage } from 'electron'
import { AppError } from '@shared/ipc/envelope'
import type { SettingsRepository } from '../repositories/settings'
import type { Logger } from './logger'

const encryptedFalKeySetting = 'fal_key_encrypted'

export interface CredentialTestResult {
  ok: boolean
  message: string
}

export class SecureCredentialService {
  private readonly env: NodeJS.ProcessEnv
  private readonly fetchFn: typeof fetch

  constructor(
    private readonly deps: {
      settings: SettingsRepository
      safeStorage: Pick<SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>
      logger: Pick<Logger, 'warn'>
      env?: NodeJS.ProcessEnv
      fetchFn?: typeof fetch
    }
  ) {
    this.env = deps.env ?? process.env
    this.fetchFn = deps.fetchFn ?? fetch
  }

  getFalKey(): { source: 'environment' | 'keychain' | 'missing'; value?: string } {
    const environmentValue = this.env['FAL_KEY']?.trim()
    if (environmentValue) return { source: 'environment', value: environmentValue }

    const encrypted = this.deps.settings.get<string>(encryptedFalKeySetting)
    if (!encrypted) return { source: 'missing' }

    try {
      const value = this.deps.safeStorage.decryptString(Buffer.from(encrypted, 'base64')).trim()
      if (value) return { source: 'keychain', value }
      this.deps.logger.warn('Deleting empty encrypted fal credential')
    } catch (error) {
      if (!this.deps.safeStorage.isEncryptionAvailable()) {
        this.deps.logger.warn('Fal key decryption unavailable; preserving encrypted credential', {
          cause: error instanceof Error ? error.message : String(error)
        })
        return { source: 'missing' }
      }
      this.deps.logger.warn('Deleting corrupt encrypted fal credential', {
        cause: error instanceof Error ? error.message : String(error)
      })
    }

    this.deps.settings.delete(encryptedFalKeySetting)
    return { source: 'missing' }
  }

  setFalKey(value: string): void {
    const trimmed = value.trim()
    if (!trimmed) throw new AppError('INVALID_INPUT', 'fal key must not be empty')
    if (!this.deps.safeStorage.isEncryptionAvailable()) {
      throw new AppError('IO_ERROR', 'OS keychain encryption unavailable')
    }

    const encrypted = this.deps.safeStorage.encryptString(trimmed)
    this.deps.settings.set(encryptedFalKeySetting, encrypted.toString('base64'))
  }

  deleteFalKey(): void {
    this.deps.settings.delete(encryptedFalKeySetting)
  }

  async testFalKey(): Promise<CredentialTestResult> {
    const credential = this.getFalKey()
    if (!credential.value) return { ok: false, message: 'No fal key configured' }

    try {
      const response = await this.fetchFn('https://fal.ai/api/models?limit=1', {
        method: 'GET',
        headers: { Authorization: `Key ${credential.value}` },
        signal: AbortSignal.timeout(10_000)
      })
      if (response.ok) return { ok: true, message: 'Connected to fal' }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, message: 'Key rejected by fal' }
      }
      return { ok: false, message: `fal returned status ${response.status}` }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      const safeMessage = rawMessage.split(credential.value).join('[REDACTED]')
      return { ok: false, message: safeMessage }
    }
  }
}
