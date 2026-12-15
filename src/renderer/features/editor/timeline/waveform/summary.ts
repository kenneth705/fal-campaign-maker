/**
 * Waveform summaries (RF-EDIT W3): a decoded audio buffer is reduced ONCE to
 * peak buckets (the "summary"); the timeline re-samples that summary per paint,
 * which is what makes live trims/zooms cheap.
 *
 * Adapted from OpenCut-classic `media/waveform-summary.ts` (MIT — see
 * THIRD_PARTY_NOTICES.md), simplified to our constant-speed clips.
 */

const DEFAULT_BUCKET_SIZE = 128

export interface SourceWaveformSummary {
  sampleRate: number
  totalSamples: number
  bucketSize: number
  /** Peak |amplitude| per bucket, 0..1. */
  amplitudes: Float32Array
}

export interface SampleBucket {
  bucketStart: number
  bucketEnd: number
}

export function buildSourceWaveformSummary(
  buffer: AudioBuffer,
  bucketSize: number = DEFAULT_BUCKET_SIZE
): SourceWaveformSummary {
  const safeBucketSize = Math.max(1, Math.floor(bucketSize))
  const bucketCount = Math.max(1, Math.ceil(buffer.length / safeBucketSize))
  const channels = buffer.numberOfChannels
  const channelData = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c))

  const amplitudes = new Float32Array(bucketCount)
  for (let bucket = 0; bucket < bucketCount; bucket++) {
    const start = bucket * safeBucketSize
    const end = Math.min(buffer.length, start + safeBucketSize)
    let peak = 0
    for (let c = 0; c < channels; c++) {
      const data = channelData[c]
      if (!data) continue
      for (let i = start; i < end; i++) {
        const abs = Math.abs(data[i] ?? 0)
        if (abs > peak) peak = abs
      }
    }
    amplitudes[bucket] = peak
  }

  return {
    sampleRate: buffer.sampleRate,
    totalSamples: buffer.length,
    bucketSize: safeBucketSize,
    amplitudes
  }
}

/**
 * Map a run of on-screen bars to source-sample buckets for a clip window.
 * `sourceIn`/`speed` are the clip's trim/retime; bar k covers timeline span
 * [barStart + k·barStep, …+barStep) seconds RELATIVE TO THE CLIP.
 */
export function buildClipSampleBuckets({
  barCount,
  barStartSeconds,
  barStepSeconds,
  sourceIn,
  speed,
  sampleRate,
  maxSampleExclusive
}: {
  barCount: number
  barStartSeconds: number
  barStepSeconds: number
  sourceIn: number
  speed: number
  sampleRate: number
  maxSampleExclusive: number
}): SampleBucket[] {
  return Array.from({ length: barCount }, (_, index) => {
    const clipStart = barStartSeconds + index * barStepSeconds
    const clipEnd = clipStart + barStepSeconds
    const sourceStart = sourceIn + clipStart * speed
    const sourceEnd = sourceIn + clipEnd * speed
    return {
      bucketStart: Math.max(0, Math.floor(sourceStart * sampleRate)),
      bucketEnd: Math.min(maxSampleExclusive, Math.max(0, Math.ceil(sourceEnd * sampleRate)))
    }
  })
}

export function sampleSourceWaveformSummary(
  summary: SourceWaveformSummary,
  buckets: SampleBucket[]
): number[] {
  return buckets.map(({ bucketStart, bucketEnd }) => {
    if (bucketEnd <= bucketStart) return 0
    const startIndex = Math.max(0, Math.floor(bucketStart / summary.bucketSize))
    const endIndex = Math.min(
      summary.amplitudes.length,
      Math.max(startIndex + 1, Math.ceil(bucketEnd / summary.bucketSize))
    )
    let max = 0
    for (let i = startIndex; i < endIndex; i++) {
      const amplitude = summary.amplitudes[i] ?? 0
      if (amplitude > max) max = amplitude
    }
    return max
  })
}
