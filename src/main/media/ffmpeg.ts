import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'

export interface FfmpegPathConfig {
  isPackaged: boolean
  resourcesPath: string
}

export interface MediaProcessResult {
  stdout: string
  stderr: string
}

export interface MediaProcessOptions {
  cwd?: string
  timeout?: number
}

const require = createRequire(import.meta.url)
let pathConfig: FfmpegPathConfig = { isPackaged: false, resourcesPath: '' }

export function configureFfmpeg(config: FfmpegPathConfig): void {
  pathConfig = config
}

export function getFfmpegPath(config: FfmpegPathConfig = pathConfig): string {
  if (config.isPackaged) return join(config.resourcesPath, 'ffmpeg', 'ffmpeg')
  return require('ffmpeg-static') as string
}

export function getFfprobePath(config: FfmpegPathConfig = pathConfig): string {
  if (config.isPackaged) return join(config.resourcesPath, 'ffmpeg', 'ffprobe')
  return (require('ffprobe-static') as { path: string }).path
}

function run(
  executable: string,
  args: string[],
  opts: MediaProcessOptions = {}
): Promise<MediaProcessResult> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      { cwd: opts.cwd, timeout: opts.timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const wrapped = new Error(
            `${executable} failed: ${stderr.trim() || error.message}`,
            { cause: error }
          ) as Error & { stderr?: string; stdout?: string }
          wrapped.stderr = stderr
          wrapped.stdout = stdout
          reject(wrapped)
          return
        }
        resolve({ stdout, stderr })
      }
    )
  })
}

export function runFfmpeg(
  args: string[],
  opts?: MediaProcessOptions
): Promise<MediaProcessResult> {
  return run(getFfmpegPath(), args, opts)
}

export function runFfprobe(args: string[]): Promise<MediaProcessResult> {
  return run(getFfprobePath(), args)
}
