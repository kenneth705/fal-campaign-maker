import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PresetVoiceDialog } from './PresetVoiceDialog'
vi.mock('../storyboard/useSpeechOptions', () => ({
  useSpeechOptions: () => ({
    loaded: true,
    error: null,
    voices: [],
    options: [
      {
        family: { id: 'family', displayName: 'Speech' },
        presets: ['Rachel', 'Adam'],
        sample: false
      }
    ]
  })
}))
vi.mock('../../lib/ipc', () => ({
  ipc: {
    prepareVoicePresetJob: vi.fn(async () => ({ request: { sample: true } })),
    submitGeneration: vi.fn(async () => ({ job: { id: 'job' } }))
  }
}))
import { ipc } from '../../lib/ipc'
afterEach(cleanup)
it('only queues a stock sample after the explicit Generate action', async () => {
  const close = vi.fn()
  render(<PresetVoiceDialog projectId="p" voiceId="v" voiceName="Guide" onClose={close} />)
  fireEvent.change(screen.getByLabelText('Stock voice'), { target: { value: 'Adam' } })
  expect(ipc.submitGeneration).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Generate sample' }))
  await waitFor(() => expect(close).toHaveBeenCalled())
  expect(ipc.prepareVoicePresetJob).toHaveBeenCalledWith(
    expect.objectContaining({ voiceId: 'v', presetVoice: 'Adam' })
  )
  expect(ipc.submitGeneration).toHaveBeenCalledTimes(1)
})
