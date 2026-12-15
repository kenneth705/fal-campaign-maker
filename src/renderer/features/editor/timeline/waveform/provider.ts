/**
 * Waveform summary provider (RF-EDIT W3): fetch the revision over
 * falmm-media://, decode at 8 kHz in an OfflineAudioContext (plenty for peak
 * buckets, bounds memory), reduce to a summary, cache forever by revisionId
 * (revisions are immutable). Module-level cache survives editor remounts.
 *
 * The interface is deliberately thin so the mediabunny decode path (compositor
 * engine work package) can replace the decode without touching consumers.
 */
import { mediaUrl } from '../../../../lib/mediaUrl'
import { buildSourceWaveformSummary, type SourceWaveformSummary } from './summary'

const DECODE_SAMPLE_RATE = 8000
const MAX_CONCURRENT_DECODES = 2

const cache = new Map<string, Promise<SourceWaveformSummary | null>>()

let active = 0
const queue: (() => void)[] = []

function acquireSlot(): Promise<void> {
  if (active < MAX_CONCURRENT_DECODES) {
    active++
    return Promise.resolve()
  }
  return new Promise((resolve) =>
    queue.push(() => {
      active++
      resolve()
    })
  )
}

function releaseSlot(): void {
  active--
  queue.shift()?.()
}

async function decodeSummary(
  projectId: string,
  revisionId: string
): Promise<SourceWaveformSummary | null> {
  await acquireSlot()
  try {
    const response = await fetch(mediaUrl(projectId, revisionId))
    if (!response.ok) return null
    const bytes = await response.arrayBuffer()
    // Length/channel args are for rendering, irrelevant to decodeAudioData —
    // the context's sampleRate is what makes the decode resample to 8 kHz.
    const context = new OfflineAudioContext(1, DECODE_SAMPLE_RATE, DECODE_SAMPLE_RATE)
    const buffer = await context.decodeAudioData(bytes)
    return buildSourceWaveformSummary(buffer)
  } catch (error) {
    console.warn('[waveform] decode failed', revisionId, error)
    return null
  } finally {
    releaseSlot()
  }
}

export function getWaveformSummary(
  projectId: string,
  revisionId: string
): Promise<SourceWaveformSummary | null> {
  const existing = cache.get(revisionId)
  if (existing) return existing
  const promise = decodeSummary(projectId, revisionId)
  cache.set(revisionId, promise)
  return promise
}
