import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import {
  parseEditorDocument,
  serializeEditorDocument,
  type EditorDocument,
  type AudioClip
} from '../../src/shared/editor/document'
import { clipDuration, validateDocument } from '../../src/shared/editor/query'
import type { ProjectCommand } from '../../src/shared/domain/hierarchy'
import { sceneExperimentSourceSchema } from './scene-dialogue-experiment'
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const resultSchema = z.object({
  revisionId: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  durationSeconds: z.number().positive(),
  jobId: z.string().uuid()
})
const readResult = (path: string) => resultSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
export interface SceneSwap {
  slotId: string
  priorRevisionId: string
  revisionId: string
  durationSeconds: number
  inner?: { revisionId: string; durationSeconds: number; startOffset: number }
  muteEmbedded: boolean
}
/** Explicit editorial placement: preserves the user's cuts and all unrelated
 * clips. Unlike auto placement this uses the reviewed actual spoken window. */
export function buildSeparatedSceneDocument(
  before: EditorDocument,
  swaps: SceneSwap[]
): EditorDocument {
  if (swaps.length !== 5 || new Set(swaps.map((s) => s.slotId)).size !== 5)
    throw Error('Exactly five distinct scene slots required')
  const after = structuredClone(before)
  const tracks = new Map(after.timeline.tracks.map((t) => [t.id, t]))
  const innerTracks = after.timeline.tracks.filter(
    (t) => t.type === 'audio' && !t.assemblyManaged && t.name === 'Monologue'
  )
  if (innerTracks.length !== 1 || innerTracks[0]!.muted || innerTracks[0]!.locked)
    throw Error('Expected one available Monologue track')
  const innerTrackId = innerTracks[0]!.id
  for (const swap of swaps) {
    const pictures = after.timeline.clips.filter(
      (c) =>
        c.slotId === swap.slotId && c.kind === 'video' && tracks.get(c.trackId)?.assemblyManaged
    )
    const audios = after.timeline.clips.filter(
      (c) =>
        c.slotId === swap.slotId && c.kind === 'audio' && tracks.get(c.trackId)?.assemblyManaged
    )
    if (pictures.length !== 1 || audios.length !== 1)
      throw Error('Expected one linked A/V pair per scene slot')
    const picture = pictures[0]!,
      audio = audios[0]!
    if (
      picture.kind !== 'video' ||
      audio.kind !== 'audio' ||
      !picture.linkId ||
      picture.linkId !== audio.linkId ||
      picture.source.revisionId !== swap.priorRevisionId ||
      audio.source.revisionId !== swap.priorRevisionId ||
      picture.timelineStart !== audio.timelineStart ||
      clipDuration(picture) !== clipDuration(audio) ||
      picture.speed !== 1 ||
      audio.speed !== 1 ||
      picture.sourceIn !== 0 ||
      audio.sourceIn !== 0
    )
      throw Error('Scene source or linked timing changed')
    if (swap.durationSeconds + 1e-6 < Math.max(picture.sourceOut, audio.sourceOut))
      throw Error('New source is shorter than preserved Film window')
    picture.source = { revisionId: swap.revisionId }
    audio.source = { revisionId: swap.revisionId }
    if (swap.muteEmbedded) audio.muted = true
    if (!swap.inner) continue
    const candidates = after.timeline.clips.filter(
      (c) => c.trackId === innerTrackId && c.slotId === swap.slotId
    )
    if (candidates.length > 1) throw Error('Ambiguous existing inner-voice placement')
    const start = picture.timelineStart + swap.inner.startOffset
    if (
      swap.inner.startOffset < 0 ||
      start + swap.inner.durationSeconds > picture.timelineStart + clipDuration(picture) + 1e-6
    )
      throw Error('Reviewed inner voice does not fit the unchanged scene cut')
    const old = candidates[0]
    if (old) {
      if (
        old.kind !== 'audio' ||
        old.timelineStart !== start ||
        old.sourceIn !== 0 ||
        old.speed !== 1 ||
        old.muted ||
        old.volume !== 1
      )
        throw Error('Existing inner voice has manual timing/mix edits; review before replacement')
      old.source = { revisionId: swap.inner.revisionId }
      old.sourceOut = swap.inner.durationSeconds
    } else {
      const hex = sha(before.projectId + swap.slotId + swap.inner.revisionId).slice(0, 32)
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`
      const clip: AudioClip = {
        id,
        trackId: innerTrackId,
        timelineStart: start,
        linkId: null,
        slotId: swap.slotId,
        kind: 'audio',
        source: { revisionId: swap.inner.revisionId },
        sourceIn: 0,
        sourceOut: swap.inner.durationSeconds,
        speed: 1,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: false,
        segmentId: null
      }
      after.timeline.clips.push(clip)
    }
  }
  const problems = validateDocument(after)
  if (problems.length) throw Error('Separated scene document invalid: ' + JSON.stringify(problems))
  return after
}
export function prepareSceneSeparatedVoFilm(app: AppServices, experimentDir: string) {
  const dir = realpathSync(experimentDir)
  const sourcePath = resolve(dir, 'source-plan.json'),
    source = sceneExperimentSourceSchema.parse(JSON.parse(readFileSync(sourcePath, 'utf8')))
  const film = app.projectSession
    .listEditorDocuments(source.projectId)
    .find((d) => d.scopeType === 'film')
  if (!film) throw Error('Film missing')
  const stored = app.projectSession.getEditorDocumentById(source.projectId, film.id)
  if (stored.revision !== 107)
    throw Error('Expected reviewed Film revision107; re-review changed Film')
  const before = parseEditorDocument(stored.body)
  const { db, projectPath } = app.projectSession.getOpenProjectContext(source.projectId)
  const projectRoot = realpathSync(projectPath)
  const resultFiles = source.clips.map((_, index) =>
    index === 0
      ? resolve(dir, '../act1-scene1-separated-vo-20260904/result.json')
      : resolve(dir, `video-${String(index + 1).padStart(2, '0')}-result.json`)
  )
  const evidence: Array<{
    sidecar: string
    sidecarSha: string
    revisionId: string
    sha256: string
    durationSeconds: number
    jobId: string
  }> = []
  const load = (path: string, kind: 'audio' | 'video') => {
    const result = readResult(path)
    const row = db
      .prepare(
        'SELECT r.relative_path,r.duration_seconds,a.kind,a.project_id,a.id AS asset_id FROM asset_revisions r JOIN assets a ON a.id=r.asset_id WHERE r.id=?'
      )
      .get<{
        relative_path: string
        duration_seconds: number
        kind: string
        project_id: string
        asset_id: string
      }>(result.revisionId)
    const job = db
      .prepare('SELECT state,result_asset_id,owner_type FROM generation_jobs WHERE id=?')
      .get<{ state: string; result_asset_id: string; owner_type: string }>(result.jobId)
    if (
      !row ||
      row.project_id !== source.projectId ||
      row.kind !== kind ||
      row.duration_seconds !== result.durationSeconds ||
      job?.state !== 'succeeded' ||
      job.result_asset_id !== row.asset_id ||
      job.owner_type !== 'free'
    )
      throw Error('Result is not exact successful free project media')
    const file = realpathSync(resolve(projectRoot, row.relative_path))
    if (!file.startsWith(projectRoot + sep) || sha(readFileSync(file)) !== result.sha256)
      throw Error('Media SHA/path mismatch')
    evidence.push({ sidecar: path, sidecarSha: sha(readFileSync(path)), ...result })
    return result
  }
  const spoken = load(resolve(dir, 'audio-01-spoken-result.json'), 'audio')
  if (0.25 + spoken.durationSeconds > 5.683)
    throw Error('Reviewed INNER start overlaps full spoken recording')
  const snapshot = app.projectSession.getSnapshot(source.projectId)
  const swaps: SceneSwap[] = source.clips.map((clip, index) => {
    const result = load(resultFiles[index]!, 'video')
    const slot = snapshot.clipSlots.find((s) => s.id === clip.slotId)
    if (!slot?.activeAssetRevisionId) throw Error('Source slot missing active revision')
    const prior = clip.currentVideoRevisionId
    if (typeof prior !== 'string' || slot.activeAssetRevisionId !== prior)
      throw Error('Active source take changed since scene review')
    const inner = [0, 2, 4].includes(index)
      ? load(resolve(dir, `audio-${String(index + 1).padStart(2, '0')}-inner-result.json`), 'audio')
      : null
    return {
      slotId: clip.slotId,
      priorRevisionId: prior,
      revisionId: result.revisionId,
      durationSeconds: result.durationSeconds,
      muteEmbedded: index === 2 || index === 4,
      ...(inner
        ? {
            inner: {
              revisionId: inner.revisionId,
              durationSeconds: inner.durationSeconds,
              startOffset: index === 0 ? 5.683 : 0
            }
          }
        : {})
    }
  })
  const after = buildSeparatedSceneDocument(before, swaps)
  const commands: ProjectCommand[] = swaps.flatMap((s) => [
    {
      type: 'assembly.setPinned' as const,
      editorDocumentId: film.id,
      clipSlotId: s.slotId,
      pinned: true
    },
    ...(s.muteEmbedded
      ? [
          {
            type: 'slot.setAudioPreference' as const,
            slotId: s.slotId,
            preference: 'muted' as const
          }
        ]
      : [])
  ])
  return {
    kind: 'scene-separated-vo-film' as const,
    projectId: source.projectId,
    documentId: film.id,
    expectedRevision: stored.revision,
    sourceSha: sha(readFileSync(sourcePath)),
    beforeBodySha: sha(stored.body),
    beforeBody: stored.body,
    body: serializeEditorDocument(after),
    swaps,
    priorSlots: snapshot.clipSlots.filter((slot) => swaps.some((swap) => swap.slotId === slot.id)),
    priorBindings: snapshot.assemblyBindings.filter(
      (binding) =>
        binding.editorDocumentId === film.id &&
        swaps.some((swap) => swap.slotId === binding.clipSlotId)
    ),
    evidence,
    commands
  }
}
export type SceneSeparatedVoPlan = ReturnType<typeof prepareSceneSeparatedVoFilm>
export const hashSceneSeparatedVoPlan = (plan: SceneSeparatedVoPlan) => sha(JSON.stringify(plan))
/** Services share this open project's transaction. No await can split source
 * checks, take attachment, command changes or expected-revision Film save. */
export function applySceneSeparatedVoFilm(
  app: AppServices,
  dir: string,
  reviewed: SceneSeparatedVoPlan,
  approvedSha: string
) {
  if (hashSceneSeparatedVoPlan(reviewed) !== approvedSha) throw Error('Reviewed plan SHA mismatch')
  const { db } = app.projectSession.getOpenProjectContext(reviewed.projectId)
  return db.transaction(() => {
    const current = prepareSceneSeparatedVoFilm(app, dir)
    if (hashSceneSeparatedVoPlan(current) !== approvedSha)
      throw Error('Scene/Film/media changed since approval')
    const takes = current.swaps.map((s) =>
      app.projectSession.attachVideoTake(current.projectId, s.slotId, s.revisionId)
    )
    const saved = app.projectSession.saveEditorDocumentWithProjectCommandBatch(
      current.projectId,
      current.documentId,
      current.body,
      current.expectedRevision,
      current.commands
    )
    return { revision: saved.revision, takes, planSha: approvedSha }
  })
}
