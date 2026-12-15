import { describe, expect, it } from 'vitest'
import { mergeClipChunks, type MixdownChunk } from './audio-mixdown'

// Minimal AudioBuffer stand-in: jsdom has no AudioContext, and mergeClipChunks
// only needs the sample math, not the audio stack.
class FakeBuffer {
  readonly channels: Float32Array[]
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number
  ) {
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
  }
  get duration(): number {
    return this.length / this.sampleRate
  }
  getChannelData(channel: number): Float32Array {
    const data = this.channels[channel]
    if (!data) throw new Error(`no channel ${channel}`)
    return data
  }
}

const createBuffer = (channels: number, length: number, sampleRate: number) =>
  new FakeBuffer(channels, length, sampleRate)

function chunk(timestamp: number, samples: number[], sampleRate = 10, channels = 1): MixdownChunk {
  const buffer = new FakeBuffer(channels, samples.length, sampleRate)
  for (let c = 0; c < channels; c += 1) buffer.getChannelData(c).set(samples)
  return { buffer, timestamp }
}

describe('mergeClipChunks', () => {
  it('tiles consecutive packets into one buffer at the right offsets', () => {
    // 10Hz "audio": each packet is 3 samples = 0.3s of source time.
    const merged = mergeClipChunks(
      [chunk(1.0, [1, 2, 3]), chunk(1.3, [4, 5, 6]), chunk(1.6, [7, 8, 9])],
      1.0,
      1.9,
      createBuffer
    )
    expect(merged).not.toBeNull()
    expect(merged?.length).toBe(9)
    expect([...merged!.getChannelData(0)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('drops samples before sourceStart (packet alignment) and clips past sourceEnd', () => {
    // First packet starts 0.2s BEFORE the trim; last packet overruns the end.
    const merged = mergeClipChunks(
      [chunk(0.8, [9, 9, 1, 2]), chunk(1.2, [3, 4, 5, 6])],
      1.0,
      1.5,
      createBuffer
    )
    expect(merged?.length).toBe(5)
    expect([...merged!.getChannelData(0)]).toEqual([1, 2, 3, 4, 5])
  })

  it('duplicates mono packets into every output channel when others are stereo', () => {
    const mono = chunk(0, [1, 1], 10, 1)
    const stereo = chunk(0.2, [2, 2], 10, 2)
    const merged = mergeClipChunks([mono, stereo], 0, 0.4, createBuffer)
    expect(merged?.numberOfChannels).toBe(2)
    expect([...merged!.getChannelData(0)]).toEqual([1, 1, 2, 2])
    expect([...merged!.getChannelData(1)]).toEqual([1, 1, 2, 2])
  })

  it('returns null for no chunks or an empty span', () => {
    expect(mergeClipChunks([], 0, 1, createBuffer)).toBeNull()
    expect(mergeClipChunks([chunk(0, [1])], 1, 1, createBuffer)).toBeNull()
  })
})
