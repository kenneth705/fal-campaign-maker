import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import {
  createEmptyDocument,
  parseEditorDocument,
  serializeEditorDocument
} from '@shared/editor/document'

const ipc = vi.hoisted(() => ({
  listAssets: vi.fn(),
  getStoryboard: vi.fn(),
  getProjectSnapshot: vi.fn(),
  listEditorDocuments: vi.fn(),
  createEditorDocument: vi.fn(),
  getEditorDocumentById: vi.fn(),
  saveEditorDocumentById: vi.fn(),
  saveEditorDocumentWithProjectCommandBatch: vi.fn()
}))

vi.mock('../../lib/ipc', () => ({ ipc }))
import { documentCoordinator } from '../editor/store/documentCoordinator'
afterEach(async () => {
  await documentCoordinator.forget({ projectId: PROJECT_ID, documentId: FILM_DOCUMENT_ID }, true)
})

import {
  FULL_FILM_TIMELINE_NAME,
  previewFilmSync,
  syncStoryboardToFilm
} from './assembleToEditorV2'

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const FILM_DOCUMENT_ID = '00000000-0000-4000-8000-000000000011'
const CUSTOM_DOCUMENT_ID = '00000000-0000-4000-8000-000000000012'
const FOREIGN_DOCUMENT_ID = '00000000-0000-4000-8000-000000000013'
const ACT_ID = '00000000-0000-4000-8000-000000000020'
const SCENE_ID = '00000000-0000-4000-8000-000000000021'
const SLOT_ID = '00000000-0000-4000-8000-000000000022'
const SECOND_SLOT_ID = '00000000-0000-4000-8000-000000000023'
const NOW = '2026-08-16T12:00:00.000Z'

function snapshot(bindings: ProjectSnapshot['assemblyBindings'] = []): ProjectSnapshot {
  return {
    project: {
      id: PROJECT_ID,
      name: 'Film',
      promptText: '',
      promptDocument: { version: 1, nodes: [] },
      defaultSettings: {}
    },
    acts: [
      {
        id: ACT_ID,
        projectId: PROJECT_ID,
        name: 'Act II',
        orderKey: 'a',
        promptText: '',
        promptDocument: { version: 1, nodes: [] },
        defaultSettings: {},
        createdAt: NOW,
        updatedAt: NOW
      }
    ],
    scenes: [
      {
        id: SCENE_ID,
        actId: ACT_ID,
        name: 'Scene',
        orderKey: 'a',
        promptText: '',
        promptDocument: { version: 1, nodes: [] },
        defaultSettings: {},
        createdAt: NOW,
        updatedAt: NOW
      }
    ],
    clipSlots: [
      {
        id: SLOT_ID,
        sceneId: SCENE_ID,
        name: 'Shot',
        orderKey: 'a',
        promptText: '',
        promptDocument: { version: 1, nodes: [] },
        defaultSettings: {},
        audioPreference: 'model-audio',
        replacementAudioAssetId: null,
        activeAssetRevisionId: null,
        activeVideoTakeId: null,
        confirmedVideoTakeId: null,
        createdAt: NOW,
        updatedAt: NOW
      }
    ],
    assemblyBindings: bindings,
    referenceBindings: [],
    audioPlacements: [],
    dialogueScripts: []
  }
}

function emptySnapshot(): ProjectSnapshot {
  return { ...snapshot(), acts: [], scenes: [], clipSlots: [] }
}

const summary = (id: string, name: string, scopeType: 'film' | 'act' | 'custom') => ({
  id,
  name,
  scopeType,
  scopeId: null,
  revision: 1,
  createdAt: NOW,
  updatedAt: NOW
})

beforeEach(() => {
  for (const mock of Object.values(ipc)) mock.mockReset()
  ipc.listAssets.mockResolvedValue({ assets: [] })
  ipc.getStoryboard.mockResolvedValue({ draft: null })
  ipc.getProjectSnapshot.mockResolvedValue({ snapshot: snapshot() })
  ipc.saveEditorDocumentById.mockResolvedValue({ revision: 2 })
  ipc.saveEditorDocumentWithProjectCommandBatch.mockResolvedValue({
    revision: 2,
    snapshot: snapshot()
  })
})

describe('syncStoryboardToFilm', () => {
  it('finds the Film timeline by scope, keeps its actual label, and filters bindings by id', async () => {
    ipc.listEditorDocuments.mockResolvedValue({
      documents: [
        summary(CUSTOM_DOCUMENT_ID, FULL_FILM_TIMELINE_NAME, 'custom'),
        summary(FILM_DOCUMENT_ID, 'Director cut', 'film')
      ]
    })
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(createEmptyDocument(PROJECT_ID)),
      revision: 1
    })
    const foreignBinding: ProjectSnapshot['assemblyBindings'][number] = {
      editorDocumentId: FOREIGN_DOCUMENT_ID,
      clipSlotId: SLOT_ID,
      timelineItemIds: ['foreign-clip'],
      pinned: true
    }

    ipc.getProjectSnapshot.mockResolvedValue({ snapshot: snapshot([foreignBinding]) })
    const result = await syncStoryboardToFilm({
      projectId: PROJECT_ID,
      snapshot: snapshot([foreignBinding])
    })

    expect(ipc.createEditorDocument).not.toHaveBeenCalled()
    expect(ipc.getEditorDocumentById).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      documentId: FILM_DOCUMENT_ID
    })
    expect(ipc.saveEditorDocumentWithProjectCommandBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: FILM_DOCUMENT_ID,
        expectedRevision: 1,
        commands: expect.arrayContaining([
          expect.objectContaining({
            type: 'assembly.bind',
            editorDocumentId: FILM_DOCUMENT_ID,
            clipSlotId: SLOT_ID
          })
        ])
      })
    )
    expect(result).toMatchObject({
      documentId: FILM_DOCUMENT_ID,
      timelineName: 'Director cut',
      placeholders: 1
    })
  })

  it('creates a missing Film timeline with Film scope and an empty serialized body', async () => {
    ipc.listEditorDocuments.mockResolvedValue({ documents: [] })
    ipc.createEditorDocument.mockResolvedValue({ documentId: FILM_DOCUMENT_ID, revision: 1 })
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(createEmptyDocument(PROJECT_ID)),
      revision: 1
    })

    await syncStoryboardToFilm({ projectId: PROJECT_ID, snapshot: snapshot() })

    const createInput = ipc.createEditorDocument.mock.calls[0]?.[0]
    expect(createInput).toMatchObject({
      projectId: PROJECT_ID,
      name: FULL_FILM_TIMELINE_NAME,
      scopeType: 'film'
    })
    expect(parseEditorDocument(createInput.body)).toEqual(createEmptyDocument(PROJECT_ID))
  })

  it('refuses to save when relayout overlaps a loose clip on the managed track', async () => {
    ipc.listEditorDocuments.mockResolvedValue({
      documents: [summary(FILM_DOCUMENT_ID, 'Film', 'film')]
    })
    const document = createEmptyDocument(PROJECT_ID)
    document.timeline.clips = [
      {
        kind: 'placeholder',
        id: 'bound-placeholder',
        trackId: 'track-v1',
        timelineStart: 0,
        linkId: null,
        slotId: SLOT_ID,
        duration: 5,
        label: 'Shot'
      },
      {
        kind: 'video',
        id: 'user-b-roll',
        trackId: 'track-v1',
        timelineStart: 5,
        linkId: null,
        slotId: null,
        source: { revisionId: '00000000-0000-4000-8000-000000000099' },
        sourceIn: 0,
        sourceOut: 2,
        speed: 1,
        videoFadeIn: 0,
        videoFadeOut: 0,
        opacity: 1,
        flipH: false,
        flipV: false,
        colorCorrection: null,
        masks: []
      }
    ]
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(document),
      revision: 1
    })
    const project = snapshot([
      {
        editorDocumentId: FILM_DOCUMENT_ID,
        clipSlotId: SLOT_ID,
        timelineItemIds: ['bound-placeholder'],
        pinned: false
      }
    ])
    project.clipSlots.push({
      ...project.clipSlots[0]!,
      id: SECOND_SLOT_ID,
      name: 'Second shot',
      orderKey: 'b'
    })

    ipc.getProjectSnapshot.mockResolvedValue({ snapshot: project })
    await expect(
      syncStoryboardToFilm({ projectId: PROJECT_ID, snapshot: project })
    ).rejects.toThrow(
      /Sync produced an invalid timeline:.*user-b-roll.*Move clip "user-b-roll" off assembly track "V1".*Nothing was saved\./
    )
    expect(ipc.saveEditorDocumentById).not.toHaveBeenCalled()
    expect(ipc.saveEditorDocumentWithProjectCommandBatch).not.toHaveBeenCalled()
  })
})

describe('previewFilmSync', () => {
  it('reports an existing empty Film document with an empty project as in sync', async () => {
    ipc.listEditorDocuments.mockResolvedValue({
      documents: [summary(FILM_DOCUMENT_ID, 'Film', 'film')]
    })
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(createEmptyDocument(PROJECT_ID)),
      revision: 1
    })

    await expect(
      previewFilmSync({ projectId: PROJECT_ID, snapshot: emptySnapshot() })
    ).resolves.toEqual({
      hasFilmTimeline: true,
      inSync: true,
      inserted: 0,
      replaced: 0,
      placeholders: 0,
      behindActIds: []
    })
  })

  it('maps an out-of-sync slot through its scene to the project act', async () => {
    ipc.listEditorDocuments.mockResolvedValue({
      documents: [summary(FILM_DOCUMENT_ID, 'Film', 'film')]
    })
    ipc.getEditorDocumentById.mockResolvedValue({
      body: serializeEditorDocument(createEmptyDocument(PROJECT_ID)),
      revision: 1
    })

    await expect(previewFilmSync({ projectId: PROJECT_ID, snapshot: snapshot() })).resolves.toEqual(
      {
        hasFilmTimeline: true,
        inSync: false,
        inserted: 0,
        replaced: 0,
        placeholders: 1,
        behindActIds: [ACT_ID]
      }
    )
  })

  it('does not create a missing Film timeline and counts against an empty document', async () => {
    ipc.listEditorDocuments.mockResolvedValue({ documents: [] })

    await expect(previewFilmSync({ projectId: PROJECT_ID, snapshot: snapshot() })).resolves.toEqual(
      {
        hasFilmTimeline: false,
        inSync: false,
        inserted: 0,
        replaced: 0,
        placeholders: 1,
        behindActIds: [ACT_ID]
      }
    )
    expect(ipc.createEditorDocument).not.toHaveBeenCalled()
    expect(ipc.getEditorDocumentById).not.toHaveBeenCalled()
  })
})
