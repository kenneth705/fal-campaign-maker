import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import {
  attachExportSessionCleanup,
  type ExportSessionServices
} from '@main/ipc/handlers'

function createHarness() {
  const emitter = new EventEmitter()
  const exportFileWriter = { disposeAll: vi.fn(async () => undefined) }
  const renderPipe = { disposeAll: vi.fn(async () => undefined) }
  const logger = { error: vi.fn() }
  attachExportSessionCleanup(
    emitter as unknown as WebContents,
    { exportFileWriter, renderPipe } as unknown as ExportSessionServices,
    logger
  )
  return { emitter, exportFileWriter, renderPipe, logger }
}

describe('renderer export-session cleanup', () => {
  it('disposes every process-global export session when the renderer dies', () => {
    const harness = createHarness()

    harness.emitter.emit('render-process-gone', {}, { reason: 'crashed' })

    expect(harness.exportFileWriter.disposeAll).toHaveBeenCalledOnce()
    expect(harness.renderPipe.disposeAll).toHaveBeenCalledOnce()
  })

  it('also disposes on webContents destruction', () => {
    const harness = createHarness()

    harness.emitter.emit('destroyed')
    harness.emitter.emit('destroyed')

    expect(harness.exportFileWriter.disposeAll).toHaveBeenCalledOnce()
    expect(harness.renderPipe.disposeAll).toHaveBeenCalledOnce()
  })
})
