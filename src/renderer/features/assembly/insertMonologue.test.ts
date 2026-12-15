import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmptyDocument, type EditorDocument } from '@shared/editor/document'

const mocks = vi.hoisted(() => ({
  listEditorDocuments: vi.fn(),
  getStoryboard: vi.fn(),
  mutate: vi.fn()
}))
vi.mock('../../lib/ipc', () => ({ ipc: mocks }))
vi.mock('../editor/store/documentCoordinator', () => ({
  documentCoordinator: { mutate: mocks.mutate }
}))
import { insertMonologueIntoEditor } from './insertMonologue'

let document: EditorDocument
const slot = '00000000-0000-4000-8000-000000000010'
const nextSlot = '00000000-0000-4000-8000-000000000011'
const revision = '00000000-0000-4000-8000-000000000012'
function dialogue(slotId: string | null, text: string | null) {
  mocks.getStoryboard.mockResolvedValue({
    draft: {
      acts: [
        {
          scenes: [
            {
              clips: [
                {
                  appliedSlotId: slotId,
                  dialogue: text,
                  videoPrompt: 'A sign says "Come home now".'
                }
              ]
            }
          ]
        }
      ]
    }
  })
}
function place(durationSeconds = 4) {
  return insertMonologueIntoEditor({
    projectId: document.projectId,
    slotId: slot,
    revisionId: revision,
    durationSeconds
  })
}
beforeEach(() => {
  vi.clearAllMocks()
  document = createEmptyDocument('00000000-0000-4000-8000-000000000001')
  const trackId = document.timeline.tracks.find((t) => t.type === 'video' && t.assemblyManaged)!.id
  document.timeline.clips = [slot, nextSlot].map((slotId, index) => ({
    id: `picture-${index}`,
    kind: 'placeholder',
    slotId,
    trackId,
    timelineStart: index * 5,
    duration: 5,
    label: 'Picture',
    linkId: null
  }))
  mocks.listEditorDocuments.mockResolvedValue({ documents: [{ id: 'film', scopeType: 'film' }] })
  mocks.mutate.mockImplementation(async (_key, transform) => {
    const outcome = transform(document)
    document = outcome.document
    return outcome.result
  })
  dialogue(null, null)
})

describe('automatic inner voice dialogue protection', () => {
  it('refuses same-slot dialogue without changing the document', async () => {
    dialogue(slot, 'Jasmine: Keep the original spoken words.')
    const original = document
    expect(await place()).toMatchObject({ placed: false, reason: 'dialogue-overlap' })
    expect(document).toBe(original)
  })
  it('refuses spill into a neighboring dialogue shot', async () => {
    dialogue(nextSlot, 'Pushti: This is spoken.')
    expect(await place(7)).toMatchObject({ placed: false, reason: 'dialogue-overlap' })
    expect(document.timeline.clips).toHaveLength(2)
  })
  it('permits no declared speech and ignores quoted prompt prose', async () => {
    expect(await place()).toMatchObject({ placed: true, trimmed: false })
    expect(document.timeline.clips.filter((c) => c.kind === 'audio')).toHaveLength(1)
  })
  it('allows ending exactly at the next dialogue start', async () => {
    dialogue(nextSlot, 'Latoya Comfort: Another line.')
    expect(await place(5)).toMatchObject({ placed: true })
  })
  it('retains an existing manually positioned recording when replacement is refused', async () => {
    await place()
    const old = document.timeline.clips.find((c) => c.kind === 'audio')!
    old.timelineStart = 1
    const original = structuredClone(document)
    dialogue(slot, 'Jasmine: Preserve my dialogue.')
    const result = await place()
    expect(result).toMatchObject({
      placed: false,
      reason: 'dialogue-overlap',
      detail: expect.stringContaining('retained in the library')
    })
    expect(document).toEqual(original)
  })
  it('does not place on failure to read current storyboard', async () => {
    mocks.getStoryboard.mockRejectedValueOnce(new Error('Project unavailable'))
    await expect(place()).rejects.toThrow('Project unavailable')
    expect(mocks.mutate).not.toHaveBeenCalled()
  })
})
