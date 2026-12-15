import { describe, expect, it } from 'vitest'
import { renderPipeChannels } from './render-pipe'

describe('renderPipe schema', () => {
  it('accepts dimensions whose RGBA frames fit the 64MiB write cap', () => {
    const open = renderPipeChannels.renderPipeOpen.input.safeParse({
      defaultName: 'movie',
      outputPath: null,
      video: { width: 4096, height: 4096, fps: 24, proresProfile: 3 }
    })
    expect(open.success).toBe(true)
    const frame = renderPipeChannels.renderPipeWriteFrame.input.safeParse({
      pipeId: 'p',
      bytes: new Uint8Array(4096 * 4096 * 4)
    })
    expect(frame.success).toBe(true)
  })

  it('rejects dimensions whose frames the write schema could never carry (8K)', () => {
    const open = renderPipeChannels.renderPipeOpen.input.safeParse({
      defaultName: 'movie',
      outputPath: null,
      video: { width: 7680, height: 4320, fps: 24, proresProfile: 3 }
    })
    expect(open.success).toBe(false)
  })

  it('rejects oversized frame chunks', () => {
    const frame = renderPipeChannels.renderPipeWriteFrame.input.safeParse({
      pipeId: 'p',
      bytes: new Uint8Array(64 * 1024 * 1024 + 4)
    })
    expect(frame.success).toBe(false)
  })
})
