import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { GenerationJob } from '@shared/domain/jobs'
import { createEmptyDocument, serializeEditorDocument } from '@shared/editor/document'

const ipc = vi.hoisted(() => ({
  getNarrationSession: vi.fn(),
  getSpeechPreferences: vi.fn(),
  setSpeechPreferences: vi.fn(),
  saveNarrationSession: vi.fn(),
  voiceoverChat: vi.fn(),
  listEditorDocuments: vi.fn(),
  getEditorDocumentById: vi.fn(),
  listVoices: vi.fn(),
  listModelFamilies: vi.fn(),
  getEndpointControls: vi.fn(),
  prepareVoiceoverJob: vi.fn(),
  submitGeneration: vi.fn(),
  listAssets: vi.fn()
}))
const insertVoiceoverIntoEditor = vi.hoisted(() => vi.fn())

vi.mock('../../lib/ipc', () => ({ ipc }))
vi.mock('../assembly/insertVoiceover', () => ({ insertVoiceoverIntoEditor }))

import { useQueueStore } from '../generation/queueStore'
import { NarrationPanel } from './NarrationPanel'
import { useNarrationStore } from './narrationStore'

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const ACT_ID = '00000000-0000-4000-8000-000000000020'
const JOB_ID = 'job-narration-1'
const NOW = '2026-08-24T12:00:00.000Z'

afterEach(cleanup)

// jsdom has no Element.scrollTo; the transcript pane auto-scrolls on every render.
Object.defineProperty(Element.prototype, 'scrollTo', { value: () => {}, writable: true })

function filmBody(): string {
  const document = createEmptyDocument(PROJECT_ID)
  document.timeline.markers = [
    { id: 'marker-act-1', kind: 'act', refId: ACT_ID, name: 'Act I', time: 0 }
  ]
  return serializeEditorDocument(document)
}

function job(overrides: Partial<GenerationJob>): GenerationJob {
  return {
    id: JOB_ID,
    projectId: PROJECT_ID,
    ownerType: 'free',
    ownerId: ACT_ID,
    state: 'running',
    mediaKind: 'audio',
    ...overrides
  } as GenerationJob
}

async function renderPanel(onClose = vi.fn()) {
  render(<NarrationPanel projectId={PROJECT_ID} actId={ACT_ID} actName="Act I" onClose={onClose} />)
  // Let the mount effects (session, timeline check, model list) settle.
  await act(async () => {})
  return onClose
}

/** The header X and the footer button share the accessible name "Close". */
const closeControls = () => screen.getAllByRole('button', { name: 'Close' })
const closeButton = () => {
  const footer = closeControls().find((button) => button.textContent === 'Close')
  if (!footer) throw new Error('footer Close button not found')
  return footer
}

beforeEach(() => {
  for (const mock of Object.values(ipc)) mock.mockReset()
  ipc.getSpeechPreferences.mockResolvedValue({
    preferences: {
      monologueFamilyId: null,
      monologueFallback: null,
      narrationFamilyId: 'family-1',
      narrator: 'voice:voice-1'
    }
  })
  ipc.setSpeechPreferences.mockResolvedValue({})
  insertVoiceoverIntoEditor.mockReset()
  useQueueStore.setState({ jobs: {}, projectId: PROJECT_ID })
  useNarrationStore.setState({ runs: {} })
  ipc.getNarrationSession.mockResolvedValue({
    session: { transcript: [], narration: 'The rabbit was already gone.' }
  })
  ipc.saveNarrationSession.mockResolvedValue({})
  ipc.listEditorDocuments.mockResolvedValue({
    documents: [
      {
        id: '00000000-0000-4000-8000-000000000011',
        name: 'Film',
        scopeType: 'film',
        scopeId: null,
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW
      }
    ]
  })
  ipc.getEditorDocumentById.mockResolvedValue({ body: filmBody(), revision: 1 })
  ipc.listVoices.mockResolvedValue({ voices: [{ voice: { id: 'voice-1', name: 'Narrator' } }] })
  ipc.listModelFamilies.mockResolvedValue({
    families: [
      {
        id: 'family-1',
        displayName: 'Chatterbox',
        enabled: true,
        endpoints: [
          { endpointId: 'fal-ai/chatterbox', capability: 'text-to-speech', status: 'active' }
        ]
      }
    ]
  })
  ipc.getEndpointControls.mockResolvedValue({
    controls: [{ control: 'text' }, { control: 'voiceSample' }]
  })
  ipc.prepareVoiceoverJob.mockResolvedValue({ request: { kind: 'voiceover' } })
  ipc.submitGeneration.mockResolvedValue({ job: job({ state: 'queued' }) })
  insertVoiceoverIntoEditor.mockResolvedValue({
    trackName: 'VO',
    timelineStart: 0,
    durationSeconds: 5,
    replaced: false
  })
})

async function startGeneration() {
  fireEvent.click(screen.getByRole('button', { name: /Generate & place on timeline/ }))
  await act(async () => {})
}

describe('NarrationPanel close behavior', () => {
  it('allows closing while a narration job is in flight', async () => {
    const onClose = await renderPanel()
    expect(closeButton()).not.toBeDisabled()

    await startGeneration()

    expect(closeButton()).not.toBeDisabled()
    expect(
      screen.getByText(/Generating narration — it will be placed on the timeline when done\./)
    ).toBeTruthy()
    expect(closeControls()).toHaveLength(2)

    fireEvent.click(closeButton())
    await act(async () => {})
    expect(onClose).toHaveBeenCalled()
  })

  it('says why when the job fails', async () => {
    await renderPanel()
    await startGeneration()

    await act(async () => {
      useQueueStore.setState({ jobs: { [JOB_ID]: job({ state: 'failed', errorMessage: 'boom' }) } })
    })

    expect(screen.getByRole('alert').textContent).toContain('boom')
  })

  it('reports when the job is cancelled', async () => {
    await renderPanel()
    await startGeneration()

    await act(async () => {
      useQueueStore.setState({ jobs: { [JOB_ID]: job({ state: 'cancelled' }) } })
    })

    expect(closeButton()).not.toBeDisabled()
    expect(screen.getByRole('alert').textContent).toContain('cancelled')
  })

  it('places a successful job after the panel closes', async () => {
    const onClose = await renderPanel()
    await startGeneration()
    fireEvent.click(closeButton())
    await act(async () => {})
    expect(onClose).toHaveBeenCalled()
    cleanup()

    ipc.listAssets.mockResolvedValue({
      assets: [
        {
          asset: { id: 'asset-1' },
          revisions: [
            {
              id: '00000000-0000-4000-8000-000000000030',
              version: 1,
              durationSeconds: 5
            }
          ]
        }
      ]
    })
    await act(async () => {
      useQueueStore.setState({
        jobs: { [JOB_ID]: job({ state: 'succeeded', resultAssetId: 'asset-1' }) }
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(insertVoiceoverIntoEditor).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID, actId: ACT_ID, voKey: ACT_ID })
    )
  })
})

describe('NarrationPanel session persistence', () => {
  it('awaits saving the edited draft and next transcript before requesting a follow-up', async () => {
    await renderPanel()
    const edited = 'Three days.\nKeep these edited words.'
    fireEvent.change(screen.getByLabelText(/Narration to speak/), { target: { value: edited } })
    fireEvent.change(screen.getByPlaceholderText('Talk to the writer…'), {
      target: { value: 'Shorten the ending.' }
    })
    let finishSave!: () => void
    ipc.saveNarrationSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve
        })
    )
    ipc.voiceoverChat.mockResolvedValue({ reply: 'Which ending?', narration: null })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
    const next = [{ role: 'user', content: 'Shorten the ending.' }]
    expect(ipc.saveNarrationSession).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      actId: ACT_ID,
      transcript: next,
      narration: edited
    })
    expect(ipc.voiceoverChat).not.toHaveBeenCalled()
    await act(async () => {
      finishSave()
    })
    expect(ipc.voiceoverChat).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      actId: ACT_ID,
      messages: next
    })
    expect(screen.getByLabelText(/Narration to speak/)).toHaveValue(edited)
  })

  it('keeps edited words and the requested turn when the pre-chat save fails', async () => {
    await renderPanel()
    fireEvent.change(screen.getByLabelText(/Narration to speak/), {
      target: { value: 'My corrected draft.' }
    })
    fireEvent.change(screen.getByPlaceholderText('Talk to the writer…'), {
      target: { value: 'Keep the facts.' }
    })
    ipc.saveNarrationSession.mockRejectedValueOnce(new Error('Save unavailable'))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await act(async () => {})
    expect(ipc.voiceoverChat).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Save unavailable')
    expect(screen.getByLabelText(/Narration to speak/)).toHaveValue('My corrected draft.')
    expect(screen.getByText('Keep the facts.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Send' })).not.toHaveAttribute('aria-busy', 'true')
  })

  it('flushes the session before closing and surfaces a refused save instead of dropping it', async () => {
    const onClose = await renderPanel()
    // Touch the draft so the session is dirty.
    fireEvent.change(screen.getByLabelText(/Narration to speak/), {
      target: { value: 'A longer draft.' }
    })
    ipc.saveNarrationSession.mockRejectedValueOnce(new Error('transcript too long'))

    fireEvent.click(closeButton())
    await act(async () => {})

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('transcript too long')

    // A second Close leaves anyway, rather than trapping the panel open.
    fireEvent.click(closeButton())
    await act(async () => {})
    expect(onClose).toHaveBeenCalled()
  })
})
