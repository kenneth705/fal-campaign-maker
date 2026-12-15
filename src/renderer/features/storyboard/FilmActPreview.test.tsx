import '@testing-library/jest-dom/vitest'
import { act as reactAct, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PlaybackEngineDeps } from '../editor/playback/transport'
import type { StoryboardAct } from '@shared/domain/storyboard'
import { audio, doc, video, PROJECT_ID } from '@shared/editor/test-fixtures'
import { captureFilmAct } from './filmActSnapshot'

const mock = vi.hoisted(() => ({
  engines: [] as Array<{
    deps: PlaybackEngineDeps
    time: number
    playing: boolean
    emit: (time: number, playing: boolean) => void
    detach: ReturnType<typeof vi.fn>
  }>
}))
vi.mock('../project/projectStore', () => ({ useProjectStore: () => null }))
vi.mock('./ActPreviewRail', () => ({ ActPreviewRail: () => <div>Regeneration rail</div> }))
vi.mock('../editor/preview-engine/CompositorPlaybackEngine', () => ({
  CompositorPlaybackEngine: class {
    time = 0
    playing = false
    callback: (time: number, playing: boolean) => void = () => undefined
    detach = vi.fn()
    constructor(readonly deps: PlaybackEngineDeps) {
      mock.engines.push(this)
    }
    attach() {
      this.deps.onReady?.()
    }
    get currentTime() {
      return this.time
    }
    emit(time: number, playing: boolean) {
      this.time = time
      this.playing = playing
      this.callback(time, playing)
    }
    subscribeTime(callback: (time: number, playing: boolean) => void) {
      this.callback = callback
      return () => undefined
    }
    seek(time: number) {
      this.emit(time, this.playing)
    }
    play() {
      this.emit(this.time, true)
    }
    pause() {
      this.emit(this.time, false)
    }
    togglePlay() {
      this.emit(this.time, !this.playing)
    }
  }
}))
import { FilmActPreview } from './FilmActPreview'

afterEach(() => {
  cleanup()
  mock.engines.length = 0
})

it('plays the complete immutable Film through picture cuts, clamps act end, and reloads only explicitly', () => {
  const document = doc({
    markers: [
      { id: 'a', kind: 'act', refId: 'a', name: 'A', time: 10 },
      { id: 'b', kind: 'act', refId: 'b', name: 'B', time: 20 }
    ],
    clips: [
      video({ id: 'one', timelineStart: 10 }),
      video({ id: 'two', timelineStart: 15 }),
      audio({ id: 'narration', timelineStart: 10, sourceOut: 14 }),
      audio({ id: 'inner', timelineStart: 13, sourceOut: 7 })
    ]
  })
  const captured = captureFilmAct(document, 'a', 'film', 3)!
  const props = {
    projectId: PROJECT_ID,
    captured,
    updated: false,
    act: { title: 'A', scenes: [] } as unknown as StoryboardAct,
    onClose: vi.fn(),
    onReload: vi.fn(),
    onRegenerate: vi.fn()
  }
  const view = render(<FilmActPreview {...props} />)
  const engine = mock.engines[0]!
  expect(engine.deps.getDocument()).toBe(captured.document)
  expect(engine.time).toBe(10)
  expect(engine.playing).toBe(true)
  reactAct(() => engine.emit(16, true))
  expect(engine.playing).toBe(true)
  expect(
    engine.deps.getDocument().timeline.clips.filter((clip) => clip.kind === 'audio')
  ).toHaveLength(2)
  view.rerender(<FilmActPreview {...props} updated />)
  expect(mock.engines).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Reload Film preview' }))
  expect(props.onReload).toHaveBeenCalledOnce()
  reactAct(() => engine.emit(20.1, true))
  expect(engine.playing).toBe(false)
  expect(engine.time).toBe(20)
  reactAct(() => engine.deps.onError?.(new Error('decode failed')))
  expect(screen.getByRole('alert')).toHaveTextContent('decode failed')
  expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()
  view.unmount()
  expect(engine.detach).toHaveBeenCalledOnce()
})
