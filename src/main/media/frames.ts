import { execFile } from 'node:child_process'
import { getFfmpegPath } from './ffmpeg'
import { probeMedia } from './probe'

interface RawFrame {
  data: Uint8Array
  width: number
  height: number
}

function runFfmpegBinary(args: string[]): Promise<Uint8Array> {
  const executable = getFfmpegPath()
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const stderrText = stderr.toString().trim()
          reject(
            new Error(`${executable} failed: ${stderrText || error.message}`, { cause: error })
          )
          return
        }
        resolve(Uint8Array.from(stdout))
      }
    )
  })
}

async function outputDimensions(
  mediaPath: string,
  maxWidth: number
): Promise<{ width: number; height: number }> {
  if (!Number.isInteger(maxWidth) || maxWidth <= 0) {
    throw new Error(`maxWidth must be a positive integer, got ${maxWidth}`)
  }
  const probe = await probeMedia(mediaPath)
  if (!probe.width || !probe.height) {
    throw new Error(`Could not determine media dimensions: ${mediaPath}`)
  }

  const width = Math.min(maxWidth, probe.width)
  const height = Math.max(1, Math.round((probe.height * width) / probe.width))
  return { width, height }
}

async function decodeRaw(
  mediaPath: string,
  maxWidth: number,
  seekSeconds?: number
): Promise<RawFrame> {
  const { width, height } = await outputDimensions(mediaPath, maxWidth)
  const seekArgs = seekSeconds === undefined ? [] : ['-ss', String(seekSeconds)]
  const data = await runFfmpegBinary([
    ...seekArgs,
    '-i',
    mediaPath,
    '-frames:v',
    '1',
    '-vf',
    `scale=${width}:${height}`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'bgr24',
    'pipe:1'
  ])
  const expectedByteLength = width * height * 3
  if (data.byteLength !== expectedByteLength) {
    throw new Error(
      `Raw frame size mismatch for ${mediaPath}: expected ${expectedByteLength} bytes (${width}x${height} BGR24), got ${data.byteLength}`
    )
  }
  return { data, width, height }
}

export async function extractRawFrame(
  videoPath: string,
  atSeconds: number,
  maxWidth: number
): Promise<RawFrame> {
  if (!Number.isFinite(atSeconds) || atSeconds < 0) {
    throw new Error(`atSeconds must be a non-negative finite number, got ${atSeconds}`)
  }
  return decodeRaw(videoPath, maxWidth, atSeconds)
}

export function decodeImageRaw(imagePath: string, maxWidth: number): Promise<RawFrame> {
  return decodeRaw(imagePath, maxWidth)
}
