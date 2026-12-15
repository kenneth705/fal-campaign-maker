import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { GenerationJob } from '@shared/domain/jobs'
import { Recorder, isVoiceLanding } from './VoicesTab'

afterEach(cleanup)

function job(overrides: Partial<GenerationJob>): GenerationJob {
  return {
    id: 'job-1',
    projectId: 'project-1',
    ownerType: 'voice',
    ownerId: 'voice-1',
    state: 'ingesting-result',
    mediaKind: 'audio',
    ...overrides
  } as GenerationJob
}

describe('isVoiceLanding', () => {
  it('accepts the states that have written the revision', () => {
    expect(isVoiceLanding(job({}))).toBe(true)
    expect(isVoiceLanding(job({ state: 'succeeded' }))).toBe(true)
  })

  it('rejects in-flight and failed states (the queue emits every transition)', () => {
    expect(isVoiceLanding(job({ state: 'queued' }))).toBe(false)
    expect(isVoiceLanding(job({ state: 'running' }))).toBe(false)
    expect(isVoiceLanding(job({ state: 'failed' }))).toBe(false)
    expect(isVoiceLanding(job({ state: 'cancelled' }))).toBe(false)
  })

  it('rejects other owner types (dialogue lands on its own path)', () => {
    expect(isVoiceLanding(job({ ownerType: 'dialogue' }))).toBe(false)
    expect(isVoiceLanding(job({ ownerType: 'clip', mediaKind: 'video' }))).toBe(false)
  })
})

// jsdom has neither MediaRecorder nor mediaDevices; these fakes only need the
// surface the Recorder touches — plus the real one's InvalidStateError throw.
class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = []
  state: 'inactive' | 'recording' = 'inactive'
  mimeType = 'audio/webm'
  ondataavailable: (() => void) | null = null
  onstop: (() => void) | null = null
  constructor(readonly stream: { getTracks: () => { stop: () => void }[] }) {
    FakeMediaRecorder.instances.push(this)
  }
  start() {
    this.state = 'recording'
  }
  stop() {
    if (this.state === 'inactive') throw new Error('InvalidStateError')
    this.state = 'inactive'
    this.onstop?.()
  }
}

// jsdom's Blob has no arrayBuffer(), which the recorder's onstop encoder calls.
if (!Blob.prototype.arrayBuffer) {
  Blob.prototype.arrayBuffer = async () => new ArrayBuffer(0)
}

function fakeStream() {
  const track = { stop: vi.fn() }
  return { track, stream: { getTracks: () => [track] } }
}

function installMediaMocks(getUserMedia: () => Promise<unknown>) {
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia }
  })
}

describe('Recorder lifecycle', () => {
  beforeEach(() => {
    FakeMediaRecorder.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('tolerates unmounting after the user already stopped the recording', async () => {
    const { track, stream } = fakeStream()
    installMediaMocks(() => Promise.resolve(stream))
    const { unmount } = render(<Recorder onFinished={() => {}} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    fireEvent.click(screen.getByRole('button', { name: /stop/i }))
    expect(FakeMediaRecorder.instances[0]!.state).toBe('inactive')

    // Would throw InvalidStateError out of a passive-effect destroy — which,
    // with no ErrorBoundary in the renderer, blanks the window.
    expect(() => unmount()).not.toThrow()
    expect(track.stop).toHaveBeenCalled()
  })

  it('stops a stream that resolves after unmount instead of leaking the mic', async () => {
    const { track, stream } = fakeStream()
    let resolveStream: (value: unknown) => void = () => {}
    installMediaMocks(() => new Promise((resolve) => (resolveStream = resolve)))
    const { unmount } = render(<Recorder onFinished={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: /record/i }))
    unmount()
    await act(async () => {
      resolveStream(stream)
    })

    expect(FakeMediaRecorder.instances).toHaveLength(0)
    expect(track.stop).toHaveBeenCalled()
  })

  it('closes the recording and its stream when unmounted mid-recording', async () => {
    const { track, stream } = fakeStream()
    installMediaMocks(() => Promise.resolve(stream))
    const { unmount } = render(<Recorder onFinished={() => {}} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    expect(FakeMediaRecorder.instances[0]!.state).toBe('recording')

    expect(() => unmount()).not.toThrow()
    expect(FakeMediaRecorder.instances[0]!.state).toBe('inactive')
    expect(track.stop).toHaveBeenCalled()
  })
})
