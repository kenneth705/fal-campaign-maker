import type { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import type { IpcHandlers } from '../../src/main/ipc/register'
import { ipcChannels, type IpcChannelName } from '../../src/shared/ipc/schema'
import { createInvokeHandler } from '../../src/shared/ipc/envelope'
import { parseEditorDocument } from '../../src/shared/editor/document'
import { clipDuration, validateDocument } from '../../src/shared/editor/query'
import { syncStoryboardToFilm } from '../../src/renderer/features/assembly/assembleToEditorV2'
import {
  insertMonologueIntoEditor,
  monologueSlotIdsIn
} from '../../src/renderer/features/assembly/insertMonologue'
import { documentCoordinator } from '../../src/renderer/features/editor/store/documentCoordinator'
import { insertVoiceoverIntoEditor } from '../../src/renderer/features/assembly/insertVoiceover'
import { placedProductionSpeech } from './voices'
import {
  innerVoiceDialogueCollisions,
  speechCollisions,
  type SpeechCollision
} from './speech-placement'

/** The actual renderer coordinator and assembly driver, with the same validated
 * service boundary. This prepares documents; it does not render/export pixels. */
export async function prepareFilm(app: AppServices, projectId: string) {
  const handlers = {
    listAssets: ({ projectId }) => ({ assets: app.media.listAssets(projectId) }),
    listEditorDocuments: ({ projectId }) => ({
      documents: app.projectSession.listEditorDocuments(projectId)
    }),
    createEditorDocument: ({ projectId, name, body, scopeType }) =>
      app.projectSession.createEditorDocument(projectId, name, body, { type: scopeType }),
    getEditorDocumentById: ({ projectId, documentId }) =>
      app.projectSession.getEditorDocumentById(projectId, documentId),
    saveEditorDocumentById: ({ projectId, documentId, body, expectedRevision }) =>
      app.projectSession.saveEditorDocumentById(projectId, documentId, body, expectedRevision),
    saveEditorDocumentWithProjectCommandBatch: ({
      projectId,
      documentId,
      body,
      expectedRevision,
      commands
    }) =>
      app.projectSession.saveEditorDocumentWithProjectCommandBatch(
        projectId,
        documentId,
        body,
        expectedRevision,
        commands
      ),
    getProjectSnapshot: ({ projectId }) => ({
      snapshot: app.projectSession.getSnapshot(projectId)
    }),
    getStoryboard: ({ projectId }) => ({ draft: app.storyboard.getDraft(projectId) })
  } satisfies Pick<
    IpcHandlers,
    | 'listAssets'
    | 'listEditorDocuments'
    | 'createEditorDocument'
    | 'getEditorDocumentById'
    | 'saveEditorDocumentById'
    | 'saveEditorDocumentWithProjectCommandBatch'
    | 'getProjectSnapshot'
    | 'getStoryboard'
  >
  const bridge = Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [
      name,
      createInvokeHandler(
        ipcChannels[name as IpcChannelName] as { input: z.ZodType; output: z.ZodType },
        handler as (input: unknown) => unknown
      )
    ])
  )
  const previousWindow = Reflect.get(globalThis, 'window')
  Reflect.set(globalThis, 'window', { falmm: bridge })
  try {
    const sync = await syncStoryboardToFilm({
      projectId,
      snapshot: app.projectSession.getSnapshot(projectId)
    })
    const key = { projectId, documentId: sync.documentId }
    const store = await documentCoordinator.open(key)
    const preservedSlots = monologueSlotIdsIn(store.getState().doc)
    const { db } = app.projectSession.getOpenProjectContext(projectId)
    const rows = db
      .prepare(
        `SELECT id, provenance_json, result_asset_id FROM generation_jobs
      WHERE project_id=? AND state='succeeded' AND result_asset_id IS NOT NULL
      ORDER BY created_at DESC,rowid DESC`
      )
      .all<{ id: string; provenance_json: string; result_asset_id: string }>(projectId)
    const initialDocument = store.getState().doc
    const managedTracks = new Set(
      initialDocument.timeline.tracks
        .filter((track) => track.type === 'video' && track.assemblyManaged)
        .map((track) => track.id)
    )
    const anchors = new Map(
      initialDocument.timeline.clips
        .filter((clip) => clip.slotId && managedTracks.has(clip.trackId))
        .map((clip) => [clip.slotId!, clip.timelineStart])
    )
    const rowAnchor = (row: (typeof rows)[number]): number => {
      const slotId = (
        JSON.parse(row.provenance_json) as { normalizedSettings?: { monologueSlotId?: string } }
      ).normalizedSettings?.monologueSlotId
      return slotId ? (anchors.get(slotId) ?? -1) : -1
    }
    // Place later anchors first so each earlier long line is trimmed against its
    // already-known neighbour; stable order keeps the newest take per slot.
    rows.sort((a, b) => rowAnchor(b) - rowAnchor(a))
    const assets = new Map(app.media.listAssets(projectId).map((a) => [a.asset.id, a]))
    const handled = new Set<string>()
    const placed: Array<{ jobId: string; slotId: string; result: unknown }> = []
    const skipped: Array<{ jobId: string; reason: string }> = []
    for (const row of rows) {
      const settings = (
        JSON.parse(row.provenance_json) as { normalizedSettings?: Record<string, unknown> }
      ).normalizedSettings
      const slotId = settings?.monologueSlotId
      if (typeof slotId !== 'string' || handled.has(slotId)) continue
      handled.add(slotId)
      if (preservedSlots.has(slotId)) {
        skipped.push({ jobId: row.id, reason: 'Existing placed inner voice preserved' })
        continue
      }
      const asset = assets.get(row.result_asset_id)
      const revision = asset?.revisions.find((r) => r.id === asset.asset.activeRevisionId)
      if (!revision?.durationSeconds || asset?.asset.kind !== 'audio') {
        skipped.push({ jobId: row.id, reason: 'No usable audio revision' })
        continue
      }
      const result = await insertMonologueIntoEditor({
        projectId,
        slotId,
        revisionId: revision.id,
        durationSeconds: revision.durationSeconds
      })
      if (result.placed) placed.push({ jobId: row.id, slotId, result })
      else skipped.push({ jobId: row.id, reason: result.reason })
    }
    const innerVoicePending = skipped.filter((entry) => entry.reason === 'dialogue-overlap')
    const narratedActs = placedProductionSpeech(store.getState().doc).narrationActs
    const dialogueSlotIds = new Set(
      (app.storyboard.getDraft(projectId)?.acts ?? []).flatMap((act) =>
        act.scenes.flatMap((scene) =>
          scene.clips.flatMap((clip) =>
            clip.appliedSlotId && clip.dialogue?.trim() ? [clip.appliedSlotId] : []
          )
        )
      )
    )
    const innerVoiceCollisions = innerVoiceDialogueCollisions(store.getState().doc, dialogueSlotIds)
    const narrationPending: Array<{ jobId: string; actId: string; collisions: SpeechCollision[] }> =
      []
    const narrationHandled = new Set<string>()
    const narrationPlaced: Array<{ jobId: string; actId: string; result: unknown }> = []
    // The job query is newest first; the stable monologue sort leaves narration
    // jobs in that order, so recovery picks one latest recording per act.
    for (const row of rows) {
      const settings = (
        JSON.parse(row.provenance_json) as { normalizedSettings?: Record<string, unknown> }
      ).normalizedSettings
      const actId = settings?.voiceoverActId
      if (typeof actId !== 'string' || narrationHandled.has(actId)) continue
      narrationHandled.add(actId)
      if (narratedActs.has(actId)) {
        skipped.push({ jobId: row.id, reason: 'Existing placed narration preserved' })
        continue
      }
      const asset = assets.get(row.result_asset_id)
      const revision = asset?.revisions.find((r) => r.id === asset.asset.activeRevisionId)
      if (!revision?.durationSeconds || asset?.asset.kind !== 'audio') {
        skipped.push({ jobId: row.id, reason: 'No usable narration audio revision' })
        continue
      }
      const document = store.getState().doc
      const marker = document.timeline.markers.find((m) => m.kind === 'act' && m.refId === actId)
      if (!marker) {
        skipped.push({ jobId: row.id, reason: 'Narration act is not on the Film timeline' })
        continue
      }
      const pictureEnd = document.timeline.clips
        .filter((clip) => managedTracks.has(clip.trackId))
        .reduce((end, clip) => Math.max(end, clip.timelineStart + clipDuration(clip)), marker.time)
      const next = document.timeline.markers
        .filter((m) => m.kind === 'act' && m.time > marker.time)
        .reduce((end, m) => Math.min(end, m.time), pictureEnd)
      if (revision.durationSeconds > next - marker.time) {
        skipped.push({
          jobId: row.id,
          reason: 'Narration is longer than its act; place and trim manually'
        })
        continue
      }
      const collisions = speechCollisions(
        document,
        marker.time,
        revision.durationSeconds,
        dialogueSlotIds
      )
      if (collisions.length) {
        narrationPending.push({ jobId: row.id, actId, collisions })
        skipped.push({
          jobId: row.id,
          reason: `Narration left pending: act-start placement overlaps ${collisions.length} inner-voice/dialogue interval(s). Place or edit it after reviewing clips ${collisions.map((collision) => collision.clipId).join(', ')}.`
        })
        continue
      }
      const result = await insertVoiceoverIntoEditor({
        projectId,
        actId,
        revisionId: revision.id,
        durationSeconds: revision.durationSeconds,
        label: 'Act narration',
        voKey: actId,
        preserveExisting: true
      })
      narratedActs.add(actId)
      narrationPlaced.push({ jobId: row.id, actId, result })
    }
    await documentCoordinator.flushAll()
    const saved = app.projectSession.getEditorDocumentById(projectId, sync.documentId)
    const document = parseEditorDocument(saved.body)
    const issues = validateDocument(document)
    if (issues.length) throw new Error(`Prepared Film failed validation: ${issues.join('; ')}`)
    return {
      sync,
      placed,
      narrationPlaced,
      narrationPending,
      innerVoiceDialogueCollisions: innerVoiceCollisions,
      innerVoicePending,
      skipped,
      revision: saved.revision,
      validationIssues: issues,
      videoClips: document.timeline.clips.filter((c) => c.kind === 'video').length,
      placeholders: document.timeline.clips.filter((c) => c.kind === 'placeholder').length,
      exported: false
    }
  } finally {
    await documentCoordinator.forgetProject(projectId)
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Reflect.set(globalThis, 'window', previousWindow)
  }
}
