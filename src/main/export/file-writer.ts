import { randomUUID } from 'node:crypto'
import { open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { AppError } from '@shared/ipc/envelope'

interface ExportSession {
  fh: FileHandle
  tempPath: string
  outputPath: string
  chain: Promise<void>
  state: 'writing' | 'committing' | 'aborting' | 'failed'
  failure: unknown
  commit?: Promise<{ outputPath: string }>
  abort?: Promise<ExportAbortResult>
}

export type ExportAbortResult =
  { outcome: 'aborted' | 'not-found' } | { outcome: 'committed'; outputPath: string }

function ioError(action: string, error: unknown): AppError {
  return new AppError(
    'IO_ERROR',
    `${action}: ${error instanceof Error ? error.message : String(error)}`
  )
}

async function unlinkTemp(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export class ExportFileWriter {
  private readonly sessions = new Map<string, ExportSession>()
  private readonly committed = new Map<string, string>()

  constructor(private readonly openFile: typeof open = open) {}

  async open(outputPath: string): Promise<{ exportId: string }> {
    const exportId = randomUUID()
    const extension = extname(outputPath)
    const tempPath = join(
      dirname(outputPath),
      `.${basename(outputPath, extension)}.${exportId}.exporting${extension}`
    )
    try {
      const fh = await this.openFile(tempPath, 'w')
      this.sessions.set(exportId, {
        fh,
        tempPath,
        outputPath,
        chain: Promise.resolve(),
        state: 'writing',
        failure: null
      })
      return { exportId }
    } catch (error) {
      throw ioError('Failed to open export file', error)
    }
  }

  async write(exportId: string, position: number, bytes: Uint8Array): Promise<void> {
    const session = this.sessions.get(exportId)
    if (!session) throw new AppError('NOT_FOUND', `Export session ${exportId} was not found`)
    if (session.state !== 'writing')
      throw new AppError('CONFLICT', 'Export is no longer accepting writes')
    const operation = session.chain.then(async () => {
      if (session.failure) throw session.failure
      let offset = 0
      while (offset < bytes.byteLength) {
        const result = await session.fh.write(
          bytes,
          offset,
          bytes.byteLength - offset,
          position + offset
        )
        if (result.bytesWritten === 0) throw new Error('Export write made no progress')
        offset += result.bytesWritten
      }
    })
    session.chain = operation.catch((error) => {
      session.failure ??= error
    })
    try {
      await operation
    } catch (error) {
      throw ioError('Failed to write export file', error)
    }
  }

  /** Once finalization starts it owns the session until the atomic rename finishes. */
  async commit(exportId: string): Promise<{ outputPath: string }> {
    const session = this.sessions.get(exportId)
    if (!session) throw new AppError('NOT_FOUND', `Export session ${exportId} was not found`)
    if (session.state !== 'writing')
      throw new AppError('CONFLICT', 'Export is already finalizing or aborted')
    session.state = 'committing'
    session.commit = (async () => {
      try {
        await session.chain
        if (session.failure) throw session.failure
        await session.fh.sync()
        await session.fh.close()
        await rename(session.tempPath, session.outputPath)
        this.sessions.delete(exportId)
        this.committed.set(exportId, session.outputPath)
        if (this.committed.size > 128) this.committed.delete(this.committed.keys().next().value!)
        return { outputPath: session.outputPath }
      } catch (error) {
        session.state = 'failed'
        session.failure = error
        await session.fh.close().catch(() => undefined)
        throw ioError('Failed to commit export file', error)
      }
    })()
    return session.commit
  }

  /** Cancellation wins before commit begins; afterwards report the actual committed result. */
  async abort(exportId: string): Promise<ExportAbortResult> {
    const outputPath = this.committed.get(exportId)
    if (outputPath) return { outcome: 'committed', outputPath }
    const session = this.sessions.get(exportId)
    if (!session) return { outcome: 'not-found' }
    if (session.state === 'committing') {
      const result = await session.commit!
      return { outcome: 'committed', outputPath: result.outputPath }
    }
    if (session.abort) return session.abort
    session.state = 'aborting'
    session.abort = (async () => {
      await session.chain
      await session.fh.close().catch(() => undefined)
      try {
        await unlinkTemp(session.tempPath)
      } catch (error) {
        throw ioError('Failed to abort export file', error)
      }
      this.sessions.delete(exportId)
      return { outcome: 'aborted' as const }
    })()
    return session.abort
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((exportId) => this.abort(exportId)))
  }
}
