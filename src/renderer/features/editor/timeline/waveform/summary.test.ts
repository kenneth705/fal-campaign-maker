import { describe, expect, it } from 'vitest'
import {
  buildClipSampleBuckets,
  buildSourceWaveformSummary,
  sampleSourceWaveformSummary
} from './summary'

function makeBuffer(samples: Float32Array, sampleRate = 8000): AudioBuffer {
  // Minimal AudioBuffer stand-in (jsdom has no AudioBuffer).
  return {
    length: samples.length,
    sampleRate,
    numberOfChannels: 1,
    getChannelData: () => samples
  } as unknown as AudioBuffer
}

describe('waveform summary', () => {
  it('reduces a buffer to per-bucket peaks', () => {
    const samples = new Float32Array(256)
    samples[10] = 0.5
    samples[200] = -0.9
    const summary = buildSourceWaveformSummary(makeBuffer(samples), 128)
    expect(summary.amplitudes.length).toBe(2)
    expect(summary.amplitudes[0]).toBeCloseTo(0.5)
    expect(summary.amplitudes[1]).toBeCloseTo(0.9)
    expect(summary.bucketSize).toBe(128)
    expect(summary.totalSamples).toBe(256)
  })

  it('maps clip bars through sourceIn at 1x speed', () => {
    const buckets = buildClipSampleBuckets({
      barCount: 2,
      barStartSeconds: 0,
      barStepSeconds: 1,
      sourceIn: 3,
      speed: 1,
      sampleRate: 8000,
      maxSampleExclusive: 8000 * 10
    })
    expect(buckets[0]).toEqual({ bucketStart: 3 * 8000, bucketEnd: 4 * 8000 })
    expect(buckets[1]).toEqual({ bucketStart: 4 * 8000, bucketEnd: 5 * 8000 })
  })

  it('maps clip bars through speed (2x covers twice the source per bar)', () => {
    const buckets = buildClipSampleBuckets({
      barCount: 1,
      barStartSeconds: 1,
      barStepSeconds: 0.5,
      sourceIn: 0,
      speed: 2,
      sampleRate: 8000,
      maxSampleExclusive: 8000 * 10
    })
    // Bar covers clip time [1, 1.5) → source time [2, 3) at 2x.
    expect(buckets[0]).toEqual({ bucketStart: 2 * 8000, bucketEnd: 3 * 8000 })
  })

  it('clamps buckets to the buffer end and samples peaks across summary buckets', () => {
    const samples = new Float32Array(400)
    samples[300] = 0.7
    const summary = buildSourceWaveformSummary(makeBuffer(samples), 100)
    const buckets = buildClipSampleBuckets({
      barCount: 1,
      barStartSeconds: 0,
      barStepSeconds: 10, // way past the buffer end
      sourceIn: 0,
      speed: 1,
      sampleRate: 8000,
      maxSampleExclusive: summary.totalSamples
    })
    expect(buckets[0]?.bucketEnd).toBe(400)
    const amplitudes = sampleSourceWaveformSummary(summary, buckets)
    expect(amplitudes[0]).toBeCloseTo(0.7)
  })

  it('returns 0 for empty/inverted buckets', () => {
    const summary = buildSourceWaveformSummary(makeBuffer(new Float32Array(128)), 128)
    expect(sampleSourceWaveformSummary(summary, [{ bucketStart: 50, bucketEnd: 50 }])).toEqual([0])
  })
})
