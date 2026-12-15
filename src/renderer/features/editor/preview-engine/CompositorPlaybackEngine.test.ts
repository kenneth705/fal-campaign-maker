import { expect, it, vi } from 'vitest'
import { doc } from '@shared/editor/test-fixtures'

const state = vi.hoisted(() => ({ release: vi.fn(), initialize: vi.fn() }))
vi.mock('./wasm', () => ({ ensureCompositorWasm: () => Promise.resolve() }))
vi.mock('./compositor', () => ({
  Compositor: class {
    ensureInitialized = state.initialize
    releaseAll = state.release
  }
}))
vi.mock('./frame-builder', () => ({
  FrameSources: class {
    clearAll = vi.fn()
  },
  buildFrame: vi.fn()
}))
vi.mock('./audio-manager', () => ({
  PreviewAudioManager: class {
    stop = vi.fn()
    dispose = vi.fn()
  }
}))
vi.mock('./export-diagnostics', () => ({ installExportDiagnostics: vi.fn() }))
import { CompositorPlaybackEngine } from './CompositorPlaybackEngine'

it('leases the real engine lifecycle and never lets stale detach tear down a newer engine', async () => {
  const deps = { getDocument: () => doc(), playbackUrl: (id: string) => id, onSettle: vi.fn() }
  const editor = new CompositorPlaybackEngine(deps)
  const film = new CompositorPlaybackEngine(deps)
  editor.attach(document.createElement('div'))
  expect(() => film.attach(document.createElement('div'))).toThrow(/Another preview or export/)
  editor.detach()
  expect(state.release).toHaveBeenCalledTimes(1)
  film.attach(document.createElement('div'))
  editor.detach()
  expect(state.release).toHaveBeenCalledTimes(1)
  film.detach()
  expect(state.release).toHaveBeenCalledTimes(2)
  await Promise.resolve()
  expect(state.initialize).not.toHaveBeenCalled()
})
