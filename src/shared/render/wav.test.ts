import { describe, expect, it } from 'vitest'
import { encodeWavPcm16 } from './wav'

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length))
}

describe('encodeWavPcm16', () => {
  it('writes a canonical 44-byte PCM header', () => {
    const bytes = encodeWavPcm16([new Float32Array(4), new Float32Array(4)], 48000)
    const v = view(bytes)
    expect(bytes.byteLength).toBe(44 + 4 * 2 * 2)
    expect(ascii(bytes, 0, 4)).toBe('RIFF')
    expect(v.getUint32(4, true)).toBe(36 + 16)
    expect(ascii(bytes, 8, 4)).toBe('WAVE')
    expect(ascii(bytes, 12, 4)).toBe('fmt ')
    expect(v.getUint32(16, true)).toBe(16)
    expect(v.getUint16(20, true)).toBe(1) // PCM
    expect(v.getUint16(22, true)).toBe(2)
    expect(v.getUint32(24, true)).toBe(48000)
    expect(v.getUint32(28, true)).toBe(48000 * 4)
    expect(v.getUint16(32, true)).toBe(4)
    expect(v.getUint16(34, true)).toBe(16)
    expect(ascii(bytes, 36, 4)).toBe('data')
    expect(v.getUint32(40, true)).toBe(16)
  })

  it('interleaves channels frame by frame', () => {
    const left = Float32Array.from([0.5, -0.5])
    const right = Float32Array.from([1, -1])
    const v = view(encodeWavPcm16([left, right], 44100))
    expect(v.getInt16(44, true)).toBe(Math.round(0.5 * 32767))
    expect(v.getInt16(46, true)).toBe(32767)
    expect(v.getInt16(48, true)).toBe(Math.round(-0.5 * 32768))
    expect(v.getInt16(50, true)).toBe(-32768)
  })

  it('clamps out-of-range samples instead of wrapping', () => {
    const v = view(encodeWavPcm16([Float32Array.from([2, -2])], 48000))
    expect(v.getInt16(44, true)).toBe(32767)
    expect(v.getInt16(46, true)).toBe(-32768)
  })

  it('supports mono', () => {
    const bytes = encodeWavPcm16([Float32Array.from([0])], 22050)
    const v = view(bytes)
    expect(v.getUint16(22, true)).toBe(1)
    expect(v.getUint16(32, true)).toBe(2)
    expect(bytes.byteLength).toBe(46)
  })

  it('rejects empty channel lists, mismatched lengths and bad rates', () => {
    expect(() => encodeWavPcm16([], 48000)).toThrow()
    expect(() =>
      encodeWavPcm16([new Float32Array(2), new Float32Array(3)], 48000)
    ).toThrow(/share one length/)
    expect(() => encodeWavPcm16([new Float32Array(1)], 0)).toThrow(/sample rate/)
    expect(() => encodeWavPcm16([new Float32Array(1)], 48000.5)).toThrow(/sample rate/)
  })
})
