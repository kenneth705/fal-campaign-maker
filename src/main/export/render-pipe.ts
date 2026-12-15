import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { open, rename, rm, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { AppError } from '@shared/ipc/envelope'
import { getFfmpegPath } from '../media/ffmpeg'

/**
 * ProRes render pipe (RF-EDIT W12a): one ffmpeg per session eating raw RGBA
 * frames on stdin (`-f rawvideo`) plus an optional WAV temp for audio, encoding
 * prores_ks into a dot-temp beside the target with an atomic rename on commit
 * (RenderService's install pattern).
 *
 * Backpressure is the whole point: writeFrame resolves only when stdin has
 * drained, so the renderer's frame loop can never outrun the encoder or pile
 * frames up in main-process memory. Every wait races against process death —
 * a crashed ffmpeg must fail the invoke with its stderr tail, never hang it.
 */

export interface RenderPipeVideoParams {
  width: number
  height: number
  fps: number
  proresProfile: number
}

interface PipeSession {
  state: 'audio' | 'streaming' | 'committing'
  video: RenderPipeVideoParams
  outputPath: string
  tempPath: string
  wavPath: string
  wavHandle: FileHandle | null
  wavWritten: boolean
  proc: ChildProcess | null
  stderrTail: string
  exit: { code: number | null; signal: NodeJS.Signals | null } | null
  spawnError: Error | null
  aborted: boolean
  /** Serializes writes per session (house pattern from ExportFileWriter). */
  chain: Promise<void>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ioError(action: string, error: unknown): AppError {
  return new AppError('IO_ERROR', `${action}: ${errorMessage(error)}`)
}

export class RenderPipeService {
  private readonly sessions = new Map<string, PipeSession>()

  constructor(private readonly ffmpegPath: () => string = getFfmpegPath) {}

  /** Create the session + temp paths. ffmpeg spawns later, at start(). */
  async open(outputPath: string, video: RenderPipeVideoParams): Promise<{ pipeId: string }> {
    const pipeId = randomUUID()
    const extension = extname(outputPath)
    const stem = `.${basename(outputPath, extension)}.${pipeId}`
    this.sessions.set(pipeId, {
      state: 'audio',
      video,
      outputPath,
      tempPath: join(dirname(outputPath), `${stem}.exporting${extension}`),
      wavPath: join(dirname(outputPath), `${stem}.audio.wav`),
      wavHandle: null,
      wavWritten: false,
      proc: null,
      stderrTail: '',
      exit: null,
      spawnError: null,
      aborted: false,
      chain: Promise.resolve()
    })
    return { pipeId }
  }

  /** Append WAV bytes (lazily creates the temp). Only valid before start(). */
  async writeAudio(pipeId: string, bytes: Uint8Array): Promise<void> {
    const session = this.get(pipeId)
    await this.enqueue(session, 'Failed to write pipe audio', async () => {
      if (session.state !== 'audio') {
        throw new AppError('CONFLICT', 'renderPipeWriteAudio after start')
      }
      session.wavHandle ??= await open(session.wavPath, 'w')
      await session.wavHandle.write(bytes, 0, bytes.byteLength)
      session.wavWritten = true
    })
  }

  /** Close the WAV (if any) and spawn ffmpeg reading rawvideo from stdin. */
  async start(pipeId: string): Promise<void> {
    const session = this.get(pipeId)
    await this.enqueue(session, 'Failed to start render pipe', async () => {
      if (session.state !== 'audio') throw new AppError('CONFLICT', 'renderPipeStart called twice')
      // Abort may have landed while this start was queued — spawning now would
      // orphan an ffmpeg nobody can reach.
      if (session.aborted) throw new AppError('CONFLICT', 'Render pipe aborted')
      if (session.wavHandle) {
        await session.wavHandle.close()
        session.wavHandle = null
      }
      const { width, height, fps, proresProfile } = session.video
      const args = [
        '-y',
        '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', String(fps),
        '-i', 'pipe:0',
        ...(session.wavWritten ? ['-i', session.wavPath] : []),
        '-map', '0:v', ...(session.wavWritten ? ['-map', '1:a'] : []),
        '-c:v', 'prores_ks', '-profile:v', String(proresProfile),
        // The compositor hands us full-range RGB; tag + convert as BT.709 so
        // ProRes matches what WebCodecs produces on the mp4 path (swscale
        // would otherwise pick BT.601 coefficients silently).
        '-vf', 'scale=out_color_matrix=bt709:out_range=tv',
        '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
        '-pix_fmt', 'yuv422p10le',
        ...(session.wavWritten ? ['-c:a', 'pcm_s16le'] : []),
        '-f', 'mov', session.tempPath
      ]
      const proc = spawn(this.ffmpegPath(), args, { stdio: ['pipe', 'ignore', 'pipe'] })
      session.proc = proc
      proc.stderr?.setEncoding('utf8')
      proc.stderr?.on('data', (chunk: string) => {
        session.stderrTail = (session.stderrTail + chunk).slice(-64_000)
      })
      // Persistent no-op error listeners: an EPIPE after ffmpeg dies must mark
      // the session failed, not crash the main process as 'unhandled error'.
      proc.stdin?.on('error', () => undefined)
      proc.once('error', (error) => {
        session.spawnError = error
        session.exit ??= { code: null, signal: null }
      })
      proc.once('close', (code, signal) => {
        session.exit = { code, signal }
      })
      session.state = 'streaming'
    })
  }

  /** One raw frame → stdin. Resolves on drain (the invoke-ack backpressure). */
  async writeFrame(pipeId: string, bytes: Uint8Array): Promise<void> {
    const session = this.get(pipeId)
    await this.enqueue(session, 'Failed to write pipe frame', async () => {
      if (session.state !== 'streaming' || !session.proc) {
        throw new AppError('CONFLICT', 'renderPipeWriteFrame before start')
      }
      const expected = session.video.width * session.video.height * 4
      if (bytes.byteLength !== expected) {
        throw new AppError(
          'INVALID_INPUT',
          `Frame is ${bytes.byteLength} bytes, expected ${expected} (${session.video.width}x${session.video.height} RGBA)`
        )
      }
      if (session.exit) throw this.encoderFailure(session)
      await this.pushToStdin(session, bytes)
    })
  }

  /** End stdin, await exit 0, atomically install; cleans up temps on failure.
   *  The session stays registered while ffmpeg flushes so abort()/disposeAll()
   *  can still kill a stalled finalize — it unregisters only when settled. */
  async commit(pipeId: string): Promise<{ outputPath: string }> {
    const session = this.get(pipeId)
    if (session.state !== 'streaming' || !session.proc) {
      // Session stays registered: the caller's abort must still be able to
      // close the WAV handle and sweep temps after this refusal.
      throw new AppError('CONFLICT', 'renderPipeCommit before start')
    }
    session.state = 'committing'
    try {
      await this.enqueue(session, 'Failed to commit render pipe', async () => {
        if (session.aborted) throw this.encoderFailure(session)
        session.proc!.stdin?.end()
        await this.waitForExit(session)
        if (session.exit?.code !== 0) throw this.encoderFailure(session)
        await rename(session.tempPath, session.outputPath)
      })
      this.sessions.delete(pipeId)
      return { outputPath: session.outputPath }
    } catch (error) {
      this.sessions.delete(pipeId)
      await this.cleanup(session)
      throw error
    } finally {
      await rm(session.wavPath, { force: true }).catch(() => undefined)
    }
  }

  /** Kill ffmpeg + delete temps. Idempotent; unknown id is a no-op. */
  async abort(pipeId: string): Promise<void> {
    const session = this.sessions.get(pipeId)
    if (!session) return
    this.sessions.delete(pipeId)
    session.aborted = true
    // Kill OUTSIDE the serialized chain: a pending writeFrame may be parked on
    // 'drain', and only the process dying releases it — chaining the kill
    // behind that write would deadlock the session.
    if (session.proc && session.exit === null) session.proc.kill('SIGKILL')
    const operation = session.chain.then(async () => {
      // A queued start() may have spawned AFTER the kill above ran (proc was
      // still null then) — re-check and kill before waiting, or the wait (and
      // ffmpeg, parked on stdin) never ends.
      if (session.proc && session.exit === null) session.proc.kill('SIGKILL')
      if (session.proc) await this.waitForExit(session)
      if (session.wavHandle) {
        await session.wavHandle.close().catch(() => undefined)
        session.wavHandle = null
      }
      await this.cleanup(session)
    })
    session.chain = operation.catch(() => undefined)
    try {
      await operation
    } catch (error) {
      throw ioError('Failed to abort render pipe', error)
    }
  }

  /** Abort every open session (app-quit hook — no orphaned ffmpeg). */
  async disposeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((pipeId) => this.abort(pipeId)))
  }

  private get(pipeId: string): PipeSession {
    const session = this.sessions.get(pipeId)
    if (!session) throw new AppError('NOT_FOUND', `Render pipe ${pipeId} was not found`)
    return session
  }

  private async enqueue(
    session: PipeSession,
    action: string,
    task: () => Promise<void>
  ): Promise<void> {
    const operation = session.chain.then(task)
    session.chain = operation.catch(() => undefined)
    try {
      await operation
    } catch (error) {
      if (error instanceof AppError) throw error
      throw ioError(action, error)
    }
  }

  private pushToStdin(session: PipeSession, bytes: Uint8Array): Promise<void> {
    const proc = session.proc!
    const stdin = proc.stdin!
    return new Promise<void>((resolvePush, rejectPush) => {
      let settled = false
      const settle = (error?: AppError): void => {
        if (settled) return
        settled = true
        stdin.off('drain', onDrain)
        stdin.off('error', onError)
        proc.off('close', onClose)
        if (error) rejectPush(error)
        else resolvePush()
      }
      const onDrain = (): void => settle()
      const onError = (): void => settle(this.encoderFailure(session))
      const onClose = (): void => settle(this.encoderFailure(session))
      const ok = stdin.write(bytes, (error) => {
        if (error) onError()
      })
      if (ok) {
        settle()
        return
      }
      stdin.on('drain', onDrain)
      stdin.on('error', onError)
      proc.on('close', onClose)
    })
  }

  private waitForExit(session: PipeSession): Promise<void> {
    if (session.exit) return Promise.resolve()
    return new Promise((resolveWait) => {
      session.proc!.once('close', () => resolveWait())
      if (session.exit) resolveWait()
    })
  }

  private encoderFailure(session: PipeSession): AppError {
    if (session.aborted) return new AppError('CONFLICT', 'Render pipe aborted')
    const detail = session.spawnError
      ? errorMessage(session.spawnError)
      : session.stderrTail.trim().split('\n').slice(-12).join('\n') ||
        `exit ${session.exit?.signal ?? session.exit?.code ?? 'unknown'}`
    return new AppError('IO_ERROR', `FFmpeg ProRes encode failed: ${detail}`)
  }

  private async cleanup(session: PipeSession): Promise<void> {
    await Promise.all(
      [session.tempPath, session.wavPath].map((path) =>
        rm(path, { force: true }).catch(() => undefined)
      )
    )
  }
}
