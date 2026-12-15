/**
 * Minimal PCM16 WAV encoder (RF-EDIT W12a).
 *
 * The ProRes pipe feeds ffmpeg raw video on stdin, so audio travels as a
 * plain WAV temp file: the renderer encodes the offline mixdown here and
 * streams the bytes over IPC. Pure — no DOM/Node APIs — so it is shared and
 * unit-tested; ffmpeg reads sampleRate/channels from this header, keeping the
 * IPC surface free of duplicated audio metadata.
 */

const HEADER_BYTES = 44
const BYTES_PER_SAMPLE = 2

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i)
}

/** Interleave float channels ([-1,1], clamped) into a complete PCM16 WAV file. */
export function encodeWavPcm16(
  channels: readonly Float32Array[],
  sampleRate: number
): Uint8Array<ArrayBuffer> {
  if (channels.length === 0) throw new Error('encodeWavPcm16 requires at least one channel')
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isInteger(sampleRate)) {
    throw new Error(`Invalid WAV sample rate: ${sampleRate}`)
  }
  const frames = channels[0]!.length
  for (const channel of channels) {
    if (channel.length !== frames) throw new Error('encodeWavPcm16 channels must share one length')
  }

  const channelCount = channels.length
  const blockAlign = channelCount * BYTES_PER_SAMPLE
  const dataBytes = frames * blockAlign
  const bytes = new Uint8Array(HEADER_BYTES + dataBytes)
  const view = new DataView(bytes.buffer)

  writeAscii(bytes, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(bytes, 8, 'WAVE')
  writeAscii(bytes, 12, 'fmt ')
  view.setUint32(16, 16, true) // fmt chunk size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channelCount, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, BYTES_PER_SAMPLE * 8, true)
  writeAscii(bytes, 36, 'data')
  view.setUint32(40, dataBytes, true)

  let offset = HEADER_BYTES
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channelCount; channel++) {
      const sample = Math.max(-1, Math.min(1, channels[channel]![frame]!))
      // Standard asymmetric scaling: -1 → -32768, +1 → 32767.
      view.setInt16(offset, Math.round(sample < 0 ? sample * 32768 : sample * 32767), true)
      offset += BYTES_PER_SAMPLE
    }
  }
  return bytes
}
