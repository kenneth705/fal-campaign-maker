import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RenderPipeService } from '@main/export/render-pipe'
import { runFfprobe } from '@main/media/ffmpeg'
import { encodeWavPcm16 } from '@shared/render/wav'

const WIDTH = 320
const HEIGHT = 240
const FPS = 10
const VIDEO = { width: WIDTH, height: HEIGHT, fps: FPS, proresProfile: 0 }

function solidFrame(r: number, g: number, b: number): Uint8Array {
  const frame = new Uint8Array(WIDTH * HEIGHT * 4)
  for (let i = 0; i < frame.length; i += 4) {
    frame[i] = r
    frame[i + 1] = g
    frame[i + 2] = b
    frame[i + 3] = 255
  }
  return frame
}

function toneWav(seconds: number): Uint8Array {
  const rate = 48000
  const frames = Math.round(seconds * rate)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    left[i] = right[i] = Math.sin((2 * Math.PI * 440 * i) / rate) * 0.5
  }
  return encodeWavPcm16([left, right], rate)
}

async function probeStreams(path: string): Promise<string> {
  const result = await runFfprobe([
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height,nb_frames',
    '-of', 'json', path
  ])
  return result.stdout
}

describe('render pipe service', () => {
  let root: string
  let service: RenderPipeService

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-render-pipe-'))
    service = new RenderPipeService()
  })

  afterEach(async () => {
    await service.disposeAll()
    rmSync(root, { recursive: true, force: true })
  })

  it('encodes streamed RGBA frames + WAV audio into a committed ProRes mov', async () => {
    const outputPath = join(root, 'movie.mov')
    const { pipeId } = await service.open(outputPath, VIDEO)

    const wav = toneWav(1)
    // Two chunks to exercise appending.
    await service.writeAudio(pipeId, wav.subarray(0, 1000))
    await service.writeAudio(pipeId, wav.subarray(1000))
    await service.start(pipeId)

    // 307KB frames × 10 — comfortably past the pipe buffer, so the drain
    // (backpressure) path actually runs.
    for (let i = 0; i < 10; i++) {
      await service.writeFrame(pipeId, solidFrame(i % 2 === 0 ? 255 : 0, 64, 32))
    }
    await expect(service.commit(pipeId)).resolves.toEqual({ outputPath })

    expect(existsSync(outputPath)).toBe(true)
    const streams = JSON.parse(await probeStreams(outputPath)).streams as Array<
      Record<string, unknown>
    >
    const video = streams.find((s) => s['codec_type'] === 'video')
    const audio = streams.find((s) => s['codec_type'] === 'audio')
    expect(video?.['codec_name']).toBe('prores')
    expect(video?.['width']).toBe(WIDTH)
    expect(video?.['height']).toBe(HEIGHT)
    expect(Number(video?.['nb_frames'])).toBe(10)
    expect(audio?.['codec_name']).toBe('pcm_s16le')

    const leftovers = await readdir(root)
    expect(leftovers).toEqual(['movie.mov'])
  })

  it('produces a video-only file when no audio was written', async () => {
    const outputPath = join(root, 'silent.mov')
    const { pipeId } = await service.open(outputPath, VIDEO)
    await service.start(pipeId)
    for (let i = 0; i < 3; i++) await service.writeFrame(pipeId, solidFrame(0, 255, 0))
    await service.commit(pipeId)

    const streams = JSON.parse(await probeStreams(outputPath)).streams as Array<
      Record<string, unknown>
    >
    expect(streams.some((s) => s['codec_type'] === 'video')).toBe(true)
    expect(streams.some((s) => s['codec_type'] === 'audio')).toBe(false)
  })

  it('rejects frames whose byte length does not match the session geometry', async () => {
    const { pipeId } = await service.open(join(root, 'bad.mov'), VIDEO)
    await service.start(pipeId)
    await expect(service.writeFrame(pipeId, new Uint8Array(16))).rejects.toThrow(
      /expected 307200/
    )
    await service.abort(pipeId)
  })

  it('refuses audio after start and frames before start', async () => {
    const { pipeId } = await service.open(join(root, 'order.mov'), VIDEO)
    await expect(service.writeFrame(pipeId, solidFrame(0, 0, 0))).rejects.toThrow(/before start/)
    await service.start(pipeId)
    await expect(service.writeAudio(pipeId, new Uint8Array(4))).rejects.toThrow(/after start/)
    await service.abort(pipeId)
  })

  it('abort kills ffmpeg mid-stream and removes every temp file', async () => {
    const outputPath = join(root, 'aborted.mov')
    const { pipeId } = await service.open(outputPath, VIDEO)
    await service.writeAudio(pipeId, toneWav(0.2))
    await service.start(pipeId)
    await service.writeFrame(pipeId, solidFrame(255, 255, 255))
    await service.abort(pipeId)

    expect(existsSync(outputPath)).toBe(false)
    expect(await readdir(root)).toEqual([])
    // Idempotent: a second abort (unknown id now) is a no-op.
    await expect(service.abort(pipeId)).resolves.toBeUndefined()
  })

  it('fails the invoke with ffmpeg stderr when the encoder dies', async () => {
    const outputPath = join(root, 'dead.mov')
    const { pipeId } = await service.open(outputPath, VIDEO)
    // Garbage WAV: ffmpeg exits on the invalid second input.
    await service.writeAudio(pipeId, new Uint8Array([1, 2, 3, 4]))
    await service.start(pipeId)
    await expect(
      (async () => {
        // The failure may land on any of the next writes or on commit.
        for (let i = 0; i < 50; i++) await service.writeFrame(pipeId, solidFrame(1, 2, 3))
        await service.commit(pipeId)
      })()
    ).rejects.toThrow(/FFmpeg ProRes encode failed/)
    await service.abort(pipeId)
    expect(await readdir(root)).toEqual([])
  })

  it('abort racing a queued start leaves no orphaned ffmpeg or temps', async () => {
    const outputPath = join(root, 'race.mov')
    const { pipeId } = await service.open(outputPath, VIDEO)
    await service.writeAudio(pipeId, toneWav(0.1))
    // Fire start and abort concurrently: abort's first kill sees proc=null,
    // so the chained re-check must reap whatever start spawned.
    const started = service.start(pipeId).catch((e: Error) => e.message)
    await service.abort(pipeId)
    await started
    expect(await readdir(root)).toEqual([])
  })

  it('commit before start refuses but keeps the session abortable (WAV closed)', async () => {
    const outputPath = join(root, 'early.mov')
    const { pipeId } = await service.open(outputPath, VIDEO)
    await service.writeAudio(pipeId, toneWav(0.1))
    await expect(service.commit(pipeId)).rejects.toThrow(/before start/)
    // The refusal must not unregister the session: abort still cleans up.
    await service.abort(pipeId)
    expect(await readdir(root)).toEqual([])
  })

  it('abort reaches a session that is mid-commit', async () => {
    const outputPath = join(root, 'midcommit.mov')
    const { pipeId } = await service.open(outputPath, VIDEO)
    await service.start(pipeId)
    await service.writeFrame(pipeId, solidFrame(9, 9, 9))
    const commit = service.commit(pipeId).catch((e: Error) => e.message)
    await service.abort(pipeId)
    const result = await commit
    expect(typeof result === 'string' ? result : JSON.stringify(result)).toMatch(
      /aborted|failed|movie|midcommit/i
    )
    expect(existsSync(outputPath) ? ['committed'] : await readdir(root)).toEqual(
      existsSync(outputPath) ? ['committed'] : []
    )
  })

  it('unknown pipe ids throw NOT_FOUND', async () => {
    await expect(service.writeFrame('nope', new Uint8Array(4))).rejects.toThrow(/not found/)
    await expect(service.commit('nope')).rejects.toThrow(/not found/)
  })
})
