import type { EntityWithViews } from '@shared/domain/entities'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import type { OnboardingSession } from '@shared/domain/onboarding'
import type { ProductionOperation } from '@shared/domain/production-operations'
import type { SceneCard } from '@shared/domain/scene-card'
import type { StoryboardDraft } from '@shared/domain/storyboard'
import type { SpeechPreferences } from '@shared/domain/speech-preferences'
import type { ImageJudgement } from '@shared/domain/image-judgement'
import type { ClipQcResult } from '@shared/domain/clip-qc'
import { parseEditorDocument, type EditorDocument } from '@shared/editor/document'
import { narrationPlacementEvidence } from '@shared/editor/narration-placements'
import { speechCollisions, innerVoiceDialogueCollisions } from '@shared/editor/speech-placement'
import { clipDuration } from '@shared/editor/query'
import { ipc } from '../../lib/ipc'
import { isClipQcAttention, latestClipQcResults } from '../storyboard/clipQcStore'

type NarrationJob = Awaited<ReturnType<typeof ipc.listNarrationJobs>>['jobs'][number]
type MonologueJob = Awaited<ReturnType<typeof ipc.listMonologueJobs>>['jobs'][number]
export interface ReadinessData {
  snapshot: ProjectSnapshot
  draft: StoryboardDraft | null
  onboarding: OnboardingSession | null
  characters: EntityWithViews[]
  voiceSamples: Awaited<ReturnType<typeof ipc.listCharacterVoiceSamples>>['samples']
  judgements: ImageJudgement[]
  clipQcResults: ClipQcResult[]
  speechPreferences: SpeechPreferences
  operations: ProductionOperation[]
  cards: SceneCard[]
  film: EditorDocument | null
  narrationJobs: NarrationJob[]
  monologueJobs: MonologueJob[]
}
export interface ReadinessRow {
  id: string
  label: string
  count: string
  blockers: string[]
  next: string
}

export async function loadProductionReadiness(projectId: string): Promise<ReadinessData> {
  const [
    snapshot,
    storyboard,
    onboarding,
    characters,
    voices,
    operations,
    narration,
    monologue,
    documents,
    speechPreferences
  ] = await Promise.all([
    ipc.getProjectSnapshot({ projectId }),
    ipc.getStoryboard({ projectId }),
    ipc.getOnboarding({ projectId }),
    ipc.listEntities({ projectId, type: 'character' }),
    ipc.listCharacterVoiceSamples({ projectId }),
    ipc.listProductionOperations({ projectId }),
    ipc.listNarrationJobs({ projectId }),
    ipc.listMonologueJobs({ projectId }),
    ipc.listEditorDocuments({ projectId }),
    ipc.getSpeechPreferences({ projectId })
  ])
  const filmId = documents.documents.find((document) => document.scopeType === 'film')?.id
  const sheetRevisionIds = [
    ...new Set(
      characters.entities
        .flatMap((entry) =>
          entry.views
            .filter((view) => view.label.toLowerCase() === 'character sheet')
            .flatMap((view) => (view.activeRevisionId ? [view.activeRevisionId] : []))
        )
        .concat(
          operations.operations.flatMap((operation) =>
            operation.kind === 'character-sheet' &&
            typeof operation.result['revisionId'] === 'string'
              ? [operation.result['revisionId']]
              : []
          )
        )
    )
  ]
  const [film, cards, judgements, clipQc] = await Promise.all([
    filmId
      ? ipc
          .getEditorDocumentById({ projectId, documentId: filmId })
          .then((saved) => parseEditorDocument(saved.body))
      : null,
    Promise.all(
      (storyboard.draft?.acts.flatMap((act) => act.scenes) ?? []).map((scene) =>
        ipc.getSceneCard({ projectId, sceneId: scene.id })
      )
    ),
    ipc.listImageJudgements({ projectId, revisionIds: sheetRevisionIds }),
    ipc.listClipQcResults({ projectId })
  ])
  return {
    snapshot: snapshot.snapshot,
    draft: storyboard.draft,
    onboarding: onboarding.session,
    characters: characters.entities,
    voiceSamples: voices.samples,
    judgements: judgements.judgements,
    clipQcResults: clipQc.results,
    speechPreferences: speechPreferences.preferences,
    operations: operations.operations,
    narrationJobs: narration.jobs,
    monologueJobs: monologue.jobs,
    film,
    cards: cards.flatMap(({ card }) => (card ? [card] : []))
  }
}

const missing = (count: number, message: string) => (count ? [`${count} ${message}`] : [])
const active = (status: string) =>
  [
    'queued',
    'running',
    'draft',
    'submitting',
    'uploading-inputs',
    'downloading-result',
    'ingesting-result',
    'cancelling'
  ].includes(status)

/** Counts evidence for exact saved revisions. Availability alone is never approval. */
export function productionReadiness(data: ReadinessData): ReadinessRow[] {
  const { characters, onboarding, operations, film } = data
  const latestQc = latestClipQcResults(data.clipQcResults)
  const qcAttention = latestQc.filter((result) => isClipQcAttention(result.status)).length
  const proposals = onboarding?.state.characters ?? []
  const scenes = data.draft?.acts.flatMap((act) => act.scenes) ?? []
  const clips = scenes.flatMap((scene) => scene.clips)
  const slots = new Map(data.snapshot.clipSlots.map((slot) => [slot.id, slot]))
  const orderedOperations = [...operations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const portraitApproved = characters.filter(
    ({ entity }) =>
      proposals.find((proposal) => proposal.entityId === entity.id)?.sheet.approvedRevisionId
  ).length
  const portraitAvailable = characters.filter(
    ({ entity, views }) => views.find((view) => view.id === entity.defaultViewId)?.activeRevisionId
  ).length
  let sheets = 0,
    reviewedSheets = 0,
    unjudgedSheets = 0,
    workingSheets = 0,
    interruptedSheets = 0
  for (const { entity, views } of characters) {
    const build = orderedOperations.find(
      (item) => item.kind === 'character-sheet' && item.targetId === entity.id
    )
    if (build && active(build.status)) workingSheets++
    if (build?.status === 'interrupted' || build?.status === 'failed') interruptedSheets++
    const result = proposals.find((proposal) => proposal.entityId === entity.id)?.sheetBuild?.result
    const pendingDescriptionRevision =
      build?.input['mode'] === 'description' && typeof build.result['revisionId'] === 'string'
        ? build.result['revisionId']
        : null
    const revision =
      pendingDescriptionRevision ??
      views.find((view) => view.label.toLowerCase() === 'character sheet')?.activeRevisionId ??
      (typeof build?.result['revisionId'] === 'string'
        ? build.result['revisionId']
        : result?.revisionId)
    if (!revision) continue
    sheets++
    const relevant = operations.filter(
      (operation) => operation.targetId === entity.id && operation.result['revisionId'] === revision
    )
    const human = relevant.some(
      (operation) =>
        operation.kind === 'character-sheet-review' && operation.result['approved'] === true
    )
    const judged =
      data.judgements.some(
        (judgement) =>
          judgement.candidateRevisionId === revision &&
          judgement.rubricKind === 'character-turnaround' &&
          judgement.status === 'judged'
      ) ||
      relevant.some(
        (operation) =>
          (operation.kind === 'character-sheet' &&
            typeof operation.result['judgementScore'] === 'number' &&
            operation.result['judgeOutcome'] !== 'unjudged') ||
          (operation.kind === 'character-sheet-review' &&
            operation.input['verdict'] === 'judge' &&
            typeof operation.result['score'] === 'number')
      ) ||
      (result?.revisionId === revision &&
        typeof result.judgementScore === 'number' &&
        result.judgeOutcome !== 'unjudged')
    if (!judged) unjudgedSheets++
    if (human && judged) reviewedSheets++
  }
  const locationProposals = onboarding?.state.locations ?? []
  const coverageViews = locationProposals.flatMap((proposal) => proposal.coverageViews)
  const coverageExpected = locationProposals.reduce(
    (total, proposal) =>
      total + Math.max(proposal.coverageLabels.length, proposal.coverageViews.length),
    0
  )
  const coverageApproved = coverageViews.filter((view) => view.imageStatus === 'approved').length
  const setups = data.cards.flatMap((card) => card.setups)
  const setupReady = setups.filter((setup) => setup.approvedRevisionId && !setup.stale).length
  const speaking = new Set(
    proposals
      .filter((proposal) => proposal.speaks && proposal.entityId)
      .map((proposal) => proposal.entityId!)
  )
  let unresolvedSpeakers = 0
  for (const clip of clips) {
    const text = [clip.dialogue, clip.monologue].filter(Boolean).join('\n')
    if (!text.trim()) continue
    const names = [...text.matchAll(/^\s*([^:\n]{1,100}):/gm)].map((match) =>
      match[1]!.trim().toLowerCase()
    )
    const matched = characters.filter(({ entity }) =>
      names.includes(entity.name.trim().toLowerCase())
    )
    if (matched.length) matched.forEach(({ entity }) => speaking.add(entity.id))
    else {
      const tagged = clip.entityTags.filter((tag) => tag.entityType === 'character' && tag.entityId)
      if (tagged.length === 1) speaking.add(tagged[0]!.entityId!)
      else unresolvedSpeakers++
    }
  }
  const cast = [...speaking].filter((id) =>
    data.voiceSamples.some(
      (sample) =>
        sample.characterId === id && sample.durationSeconds !== null && sample.durationSeconds > 0
    )
  ).length
  const voTracks = new Set(
    film?.timeline.tracks
      .filter((track) => track.type === 'audio' && track.name === 'VO')
      .map((track) => track.id)
  )
  const monologueTracks = new Set(
    film?.timeline.tracks
      .filter((track) => track.type === 'audio' && track.name === 'Monologue')
      .map((track) => track.id)
  )
  const narrationEvidence = film ? narrationPlacementEvidence(film) : null
  const narrationPlaced = narrationEvidence?.occupiedActIds ?? new Set<string>()
  const monologuePlaced = new Set(
    film?.timeline.clips.flatMap((clip) =>
      clip.kind === 'audio' && monologueTracks.has(clip.trackId) && clip.slotId ? [clip.slotId] : []
    )
  )
  const acts = data.snapshot.acts
  const narrationCount = acts.filter((act) => narrationPlaced.has(act.id)).length
  const manualNarrationCount = acts.filter((act) =>
    narrationEvidence?.manualActIds.has(act.id)
  ).length
  const innerClips = clips.filter((clip) => clip.monologue?.trim())
  const innerPlaced = innerClips.filter(
    (clip) => clip.appliedSlotId && monologuePlaced.has(clip.appliedSlotId)
  ).length
  // Slot provenance identifies placed inner voice, but does not record whether the user
  // later chose an offset. Report a review need, never an error or an instruction to move it.
  // Compare the first segment per slot so split continuations do not create false offsets.
  const innerStarts = new Map<string, number>()
  const pictureStarts = new Map<string, number>()
  const managedPictureTracks = new Set(
    film?.timeline.tracks
      .filter((track) => track.type === 'video' && track.assemblyManaged)
      .map((track) => track.id)
  )
  for (const clip of film?.timeline.clips ?? []) {
    if (!clip.slotId) continue
    const starts =
      clip.kind === 'audio' && monologueTracks.has(clip.trackId)
        ? innerStarts
        : managedPictureTracks.has(clip.trackId) && clip.kind !== 'audio'
          ? pictureStarts
          : null
    if (starts) {
      starts.set(clip.slotId, Math.min(starts.get(clip.slotId) ?? Infinity, clip.timelineStart))
    }
  }
  const placedInnerSlots = new Set(
    innerClips.flatMap((clip) =>
      clip.appliedSlotId && innerStarts.has(clip.appliedSlotId) ? [clip.appliedSlotId] : []
    )
  )
  const timingTolerance = 0.5 / (film?.settings.fps ?? 24)
  let offsetInner = 0,
    unanchoredInner = 0
  for (const slotId of placedInnerSlots) {
    const pictureStart = pictureStarts.get(slotId)
    if (pictureStart === undefined) unanchoredInner++
    else if (Math.abs(innerStarts.get(slotId)! - pictureStart) > timingTolerance + 1e-9) {
      offsetInner++
    }
  }
  const latestNarration = [
    ...new Map([...data.narrationJobs].reverse().map((job) => [job.actId, job])).values()
  ]
  const latestMonologue = [
    ...new Map([...data.monologueJobs].reverse().map((job) => [job.monologueClipId, job])).values()
  ]
  const pendingNarration = latestNarration.filter(
    (job) => job.state === 'succeeded' && job.resultAssetId && !narrationPlaced.has(job.actId)
  ).length
  const pendingInner = latestMonologue.filter(
    (job) =>
      job.state === 'succeeded' && job.resultAssetId && !monologuePlaced.has(job.monologueSlotId)
  ).length
  const videos = clips.filter(
    (clip) => clip.appliedSlotId && slots.get(clip.appliedSlotId)?.activeAssetRevisionId
  )
  const confirmedVideos = videos.filter((clip) => {
    const slot = slots.get(clip.appliedSlotId!)!
    return slot.activeVideoTakeId && slot.activeVideoTakeId === slot.confirmedVideoTakeId
  }).length
  const images = clips.filter((clip) => clip.imageAssetRevisionId)
  const confirmedImages = images.filter(
    (clip) => clip.imageAssetRevisionId === clip.confirmedImageRevisionId
  ).length
  const savedVideos = film?.timeline.clips.filter((clip) => clip.kind === 'video') ?? []
  const unplacedVideos = videos.filter(
    (clip) =>
      !savedVideos.some(
        (saved) =>
          saved.slotId === clip.appliedSlotId &&
          saved.source.revisionId === slots.get(clip.appliedSlotId!)?.activeAssetRevisionId
      )
  ).length
  const mutedAudio =
    film?.timeline.clips.filter(
      (clip) =>
        clip.kind === 'audio' &&
        (voTracks.has(clip.trackId) || monologueTracks.has(clip.trackId)) &&
        (clip.muted || film.timeline.tracks.find((track) => track.id === clip.trackId)?.muted)
    ).length ?? 0
  const dialogueSlotIds = new Set(
    clips.flatMap((clip) =>
      clip.appliedSlotId && clip.dialogue?.trim() ? [clip.appliedSlotId] : []
    )
  )
  const narrationCollisions =
    film?.timeline.clips.filter(
      (clip) =>
        clip.kind === 'audio' &&
        voTracks.has(clip.trackId) &&
        !clip.muted &&
        clip.volume > 0 &&
        !film.timeline.tracks.find((track) => track.id === clip.trackId)?.muted &&
        speechCollisions(film, clip.timelineStart, clipDuration(clip), dialogueSlotIds).length > 0
    ).length ?? 0
  const innerDialogueCollisions = film
    ? innerVoiceDialogueCollisions(film, dialogueSlotIds).length
    : 0
  return [
    {
      id: 'portraits',
      label: 'Portrait approval',
      count: `${portraitApproved}/${characters.length} approved · ${portraitAvailable} images available`,
      blockers: missing(
        characters.length - portraitApproved,
        'characters lack recorded portrait approval'
      ),
      next: 'Onboarding → Sheets: inspect and approve the intended portrait revision. Existing images without approval evidence stay unverified.'
    },
    {
      id: 'sheets',
      label: 'Character sheets',
      count: `${reviewedSheets}/${characters.length} judged and human approved · ${sheets} available`,
      blockers: [
        ...missing(characters.length - sheets, 'missing sheets'),
        ...missing(
          characters.filter(({ entity }) => !entity.description?.trim()).length,
          'characters need a description before sheet generation'
        ),
        ...missing(sheets - reviewedSheets, 'sheets need judgement or human review'),
        ...missing(unjudgedSheets, 'unjudged sheets'),
        ...missing(workingSheets, 'builds running or queued'),
        ...missing(interruptedSheets, 'failed or interrupted builds')
      ],
      next: 'Onboarding → Sheets: build missing sheets; use Judge and Approve sheet for the displayed revision. Review saved interrupted results before rebuilding.'
    },
    {
      id: 'coverage',
      label: 'Coverage',
      count: `${coverageApproved}/${coverageExpected} location views approved · ${setupReady}/${setups.length} setup stills approved and current`,
      blockers: [
        ...missing(coverageExpected - coverageApproved, 'location views await approval'),
        ...missing(
          locationProposals.filter((proposal) => !proposal.sheet.approvedRevisionId).length,
          'location masters await approval'
        ),
        ...missing(setups.filter((setup) => setup.stale).length, 'setup stills are stale'),
        ...missing(setups.length - setupReady, 'setup stills need generation or review'),
        ...missing(scenes.length - data.cards.length, 'scenes have no coverage plan')
      ],
      next: 'Onboarding → location coverage; Storyboard → scene card: plan needed setups, approve the master, then review derived stills.'
    },
    {
      id: 'casting',
      label: 'Voice casting',
      count: `${cast}/${speaking.size} speaking characters have assigned voice samples`,
      blockers: [
        ...missing(speaking.size - cast, 'speaking characters need an assigned, playable voice'),
        ...missing(unresolvedSpeakers, 'spoken clips have an unresolved speaker')
      ],
      next: 'Library → Voices: review the casting plan and audition/assign voices. Label ambiguous dialogue or inner voice with the speaker name.'
    },
    {
      id: 'narration',
      label: 'Narration placement',
      count: `${narrationCount}/${acts.length} acts have saved Film narration${manualNarrationCount ? ` · ${manualNarrationCount} contain manual VO to review` : ''}`,
      blockers: [
        ...(!film ? ['Film has not been assembled'] : []),
        ...missing(
          narrationCollisions,
          'placed narration clips overlap audible inner voice or dialogue-bearing shots; review the mix and timing'
        ),
        ...missing(
          manualNarrationCount,
          'acts contain unkeyed manual VO; preserved from automatic/pending placement, review whether it is the intended narration'
        ),
        ...(acts.length > 0 && !data.speechPreferences.narrationFamilyId
          ? ['No narration model preference saved']
          : []),
        ...(acts.length > 0 && !data.speechPreferences.narrator
          ? ['No narrator preference saved']
          : []),
        ...missing(pendingNarration, 'completed narration jobs can be placed without regeneration'),
        ...missing(
          latestNarration.filter((job) => ['failed', 'cancelled'].includes(job.state)).length,
          'narration jobs failed or were cancelled'
        ),
        ...missing(
          latestNarration.filter((job) => active(job.state)).length,
          'narration jobs are in progress'
        )
      ],
      next: manualNarrationCount
        ? 'Editor → Film: review existing manual VO before requesting new narration. Automatic narration and Place pending preserve occupied acts. Storyboard → Narration: place or generate narration for remaining acts.'
        : 'Storyboard → Narration: Place pending for completed audio, or generate the act narration you intend to include. Sync Film first if absent.'
    },
    {
      id: 'monologue',
      label: 'Inner voice placement',
      count: `${innerPlaced}/${innerClips.length} scripted inner-voice clips placed in Film`,
      blockers: [
        ...missing(innerClips.length - innerPlaced, 'scripted inner-voice clips are not placed'),
        ...missing(
          innerDialogueCollisions,
          'placed inner-voice clips overlap dialogue-bearing shots; review the mix and timing'
        ),
        ...missing(
          offsetInner,
          'placed inner-voice slots start away from their current picture anchor; review timing (manual offsets may be intentional)'
        ),
        ...missing(
          unanchoredInner,
          'placed inner-voice slots have no current picture anchor; review timing'
        ),
        ...(innerClips.length > 0 && !data.speechPreferences.monologueFamilyId
          ? ['No inner-voice model preference saved']
          : []),
        ...missing(pendingInner, 'completed inner-voice jobs can be placed without regeneration'),
        ...missing(
          latestMonologue.filter((job) => ['failed', 'cancelled'].includes(job.state)).length,
          'inner-voice jobs failed or were cancelled'
        ),
        ...missing(
          latestMonologue.filter((job) => active(job.state)).length,
          'inner-voice jobs are in progress'
        )
      ],
      next:
        offsetInner || unanchoredInner
          ? 'Editor → Film: review inner-voice timing after Sync changes picture durations. Existing audio positions are preserved; adjust only offsets you do not intend. Storyboard → Inner voice: Place pending for saved audio.'
          : 'Storyboard → Inner voice: Place pending for saved audio; choose the speech model and resolve casting before generating missing clips.'
    },
    {
      id: 'clip-qc',
      label: 'Clip quality control',
      count: `${qcAttention}/${latestQc.length} QC chains need attention`,
      blockers: missing(qcAttention, 'clip QC chains have unresolved failures or await review'),
      next: 'Storyboard: inspect QC details on the clip and its takes. Retry QC after resolving failures; review setup stills that need approval.'
    },
    {
      id: 'visuals',
      label: 'Visuals and Film',
      count: `${videos.length}/${clips.length} video takes available · ${confirmedVideos} confirmed · ${confirmedImages}/${images.length} stills confirmed`,
      blockers: [
        ...missing(clips.length - videos.length, 'clips lack a video take'),
        ...missing(videos.length - confirmedVideos, 'video takes await confirmation'),
        ...missing(images.length - confirmedImages, 'storyboard stills await confirmation'),
        ...missing(unplacedVideos, 'current video takes are absent or different in saved Film'),
        ...missing(mutedAudio, 'placed voiceover clips or their tracks are muted'),
        ...(!data.draft ? ['No storyboard draft'] : [])
      ],
      next: 'Storyboard: generate missing media, inspect and Confirm new takes, then Sync Film. Preview the saved Film and review audio before exporting.'
    }
  ]
}
