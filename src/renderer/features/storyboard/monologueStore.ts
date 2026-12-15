import { create } from 'zustand'
import type { AssetWithRevisions } from '@shared/domain/media'
import { ipc } from '../../lib/ipc'
import { useQueueStore } from '../generation/queueStore'
import { insertMonologueIntoEditor, listMonologuePlacements } from '../assembly/insertMonologue'

// Inner-voice generation engine, deliberately OUTSIDE any panel component:
// like narration placement, a batch of N clips keeps landing after the panel
// is gone. Session-lifetime only — a restart forgets un-placed jobs, and
// "Place pending" re-scans what the queue still knows.

export type MonologuePhase =
  | 'submitting'
  | 'generating'
  | 'placing'
  | 'placed'
  | 'failed'
  | 'no-anchor'
  | 'no-film'
  | 'skipped'

export interface MonologueClipStatus {
  slotId: string | null
  phase: MonologuePhase
  /** Human reason/result — skip reasons, failure messages, trim notes. */
  detail?: string
  jobId?: string
  speaker?: string | null
  voiceId?: string | null
  usedFallback?: boolean
}

export interface MonologueRunInput {
  projectId: string
  actId?: string
  clipIds?: string[]
  familyId: string
  fallbackVoiceId?: string
  fallbackPresetVoice?: string
}

export interface MonologueStartResult {
  submitted: number
  skipped: Array<{ clipId: string; reason: string }>
}

interface MonologueState {
  /** The project the status map describes; a switch resets it. */
  projectId: string | null
  /** By DRAFT clip id. */
  status: Record<string, MonologueClipStatus>
  /** Jobs submitted and not yet terminal+placed — the "still working" count. */
  inFlight: () => number
  start: (input: MonologueRunInput) => Promise<MonologueStartResult>
  /** Re-place succeeded jobs whose slot has no Monologue-track audio yet. */
  placePending: (projectId: string) => Promise<number>
}

/** jobId → routing, so landings can be placed without any panel mounted. */
const ledger = new Map<string, { projectId: string; clipId: string; slotId: string }>()

/** Editor-document writes are read-modify-write; parallel landings must not
 *  CONFLICT each other out, so placements run single-file. */
let placeChain: Promise<unknown> = Promise.resolve()

const ACTIVE_PHASES: ReadonlySet<MonologuePhase> = new Set(['submitting', 'generating', 'placing'])

export const useMonologueStore = create<MonologueState>((set, get) => ({
  projectId: null,
  status: {},

  inFlight: () => Object.values(get().status).filter((s) => ACTIVE_PHASES.has(s.phase)).length,

  start: async (input) => {
    ensureLandingWatcher()
    const { projectId } = input
    const targeted = input.clipIds ?? []
    set((s) => ({
      projectId,
      status: {
        // A different project's leftovers never bleed into this one's panel.
        ...(s.projectId === projectId ? s.status : {}),
        ...Object.fromEntries(
          targeted.map((clipId) => [clipId, { slotId: null, phase: 'submitting' as const }])
        )
      }
    }))
    let result
    try {
      result = await ipc.prepareMonologueJobs(input)
    } catch (err) {
      // Submit failed wholesale — every targeted clip reports it (an act batch
      // has no per-clip targets yet, so surface on none and rethrow for the UI).
      set((s) => ({
        status: {
          ...s.status,
          ...Object.fromEntries(
            targeted.map((clipId) => [
              clipId,
              { slotId: null, phase: 'failed' as const, detail: (err as Error).message }
            ])
          )
        }
      }))
      throw err
    }
    const next: Record<string, MonologueClipStatus> = {}
    const resolutionByClip = new Map(result.resolutions.map((r) => [r.clipId, r]))
    for (const job of result.jobs) {
      ledger.set(job.jobId, { projectId, clipId: job.clipId, slotId: job.slotId })
      const resolution = resolutionByClip.get(job.clipId)
      next[job.clipId] = {
        slotId: job.slotId,
        phase: 'generating',
        jobId: job.jobId,
        speaker: resolution?.speaker ?? null,
        voiceId: resolution?.voiceId ?? null,
        usedFallback: resolution?.usedFallback ?? false
      }
    }
    for (const skip of result.skipped) {
      next[skip.clipId] = { slotId: null, phase: 'skipped', detail: skip.reason }
    }
    set((s) => ({ status: { ...s.status, ...next } }))
    // A landing can beat the submit response (fast TTS): sweep immediately.
    sweepLandings()
    return { submitted: result.jobs.length, skipped: result.skipped }
  },

  placePending: async (projectId) => {
    ensureLandingWatcher()
    const [placements, durable, assetsResult] = await Promise.all([
      listMonologuePlacements(projectId),
      ipc.listMonologueJobs({ projectId }),
      ipc.listAssets({ projectId })
    ])
    const queueJobs = useQueueStore.getState().jobs
    const occupiedSlotIds = new Set(placements.keys())
    const sessionSlots = new Set(
      [...ledger.values()]
        .filter((entry) => entry.projectId === projectId)
        .map((entry) => entry.slotId)
    )
    const durableByJobId = new Map(durable.jobs.map((job) => [job.jobId, job]))
    const candidates = [
      ...[...ledger].flatMap(([jobId, entry]) => {
        if (entry.projectId !== projectId) return []
        const job = queueJobs[jobId] ?? durableByJobId.get(jobId)
        return job?.state === 'succeeded' && job.resultAssetId
          ? [{ jobId, entry, resultAssetId: job.resultAssetId }]
          : []
      }),
      ...durable.jobs.flatMap((job) =>
        job.state === 'succeeded' && job.resultAssetId && !sessionSlots.has(job.monologueSlotId)
          ? [
              {
                jobId: job.jobId,
                entry: {
                  projectId,
                  clipId: job.monologueClipId,
                  slotId: job.monologueSlotId
                },
                resultAssetId: job.resultAssetId
              }
            ]
          : []
      )
    ]
    let placed = 0
    for (const { jobId, entry, resultAssetId } of candidates) {
      if (occupiedSlotIds.has(entry.slotId)) continue
      const current = get().status[entry.clipId]
      if (current && ACTIVE_PHASES.has(current.phase)) continue
      // A project switch reset the map: re-seed so the outcome has a row to land on.
      set((s) => ({
        projectId,
        status: {
          ...(s.projectId === projectId ? s.status : {}),
          [entry.clipId]: { slotId: entry.slotId, phase: 'placing' as const, jobId }
        }
      }))
      await placeLanding(jobId, entry, resultAssetId, assetsResult.assets)
      if (useMonologueStore.getState().status[entry.clipId]?.phase === 'placed') {
        placed += 1
        occupiedSlotIds.add(entry.slotId)
      }
    }
    return placed
  }
}))

/** One queue subscription for the whole session, attached on first use. */
let watching = false
function ensureLandingWatcher(): void {
  if (watching) return
  watching = true
  useQueueStore.subscribe(() => sweepLandings())
}

function sweepLandings(): void {
  const jobs = useQueueStore.getState().jobs
  const { status } = useMonologueStore.getState()
  for (const [jobId, entry] of ledger) {
    const current = status[entry.clipId]
    if (!current || current.jobId !== jobId || current.phase !== 'generating') continue
    const job = jobs[jobId]
    if (!job) continue
    if (job.state === 'failed' || job.state === 'cancelled') {
      patchStatus(entry.clipId, {
        phase: 'failed',
        detail:
          job.state === 'cancelled'
            ? 'Generation was cancelled — nothing was placed.'
            : (job.errorMessage ?? 'Inner-voice generation failed')
      })
      continue
    }
    if (job.state !== 'succeeded') continue
    if (!job.resultAssetId) {
      patchStatus(entry.clipId, {
        phase: 'failed',
        detail: 'The job finished without any audio to place.'
      })
      continue
    }
    // Claim synchronously so a second store update cannot double-place.
    patchStatus(entry.clipId, { phase: 'placing' })
    void placeLanding(jobId, entry, job.resultAssetId)
  }
}

function placeLanding(
  jobId: string,
  entry: { projectId: string; clipId: string; slotId: string },
  resultAssetId: string,
  knownAssets?: AssetWithRevisions[]
): Promise<void> {
  const run = placeChain.then(async () => {
    try {
      const assets = knownAssets ?? (await ipc.listAssets({ projectId: entry.projectId })).assets
      const revision = latestRevision(assets, resultAssetId)
      if (!revision) throw new Error('The generated audio has no revision to place')
      const result = await insertMonologueIntoEditor({
        projectId: entry.projectId,
        slotId: entry.slotId,
        revisionId: revision.id,
        durationSeconds: revision.durationSeconds ?? 0
      })
      if (!result.placed) {
        if (result.reason === 'dialogue-overlap') {
          patchStatus(entry.clipId, { phase: 'failed', detail: result.detail })
          return
        }
        patchStatus(entry.clipId, {
          phase: result.reason === 'no-film' ? 'no-film' : 'no-anchor',
          detail:
            result.reason === 'no-film'
              ? 'The Film timeline does not exist yet — sync from the Storyboard, then Place pending.'
              : 'This clip is not on the Film timeline yet — sync its act, then Place pending.'
        })
        return
      }
      patchStatus(entry.clipId, {
        phase: 'placed',
        detail: result.trimmed
          ? `Placed at ${result.timelineStart.toFixed(1)}s — trimmed where the next clip's inner voice begins.`
          : `Placed at ${result.timelineStart.toFixed(1)}s${result.replaced ? ' (replaced the previous take)' : ''}.`
      })
      ledger.delete(jobId)
    } catch (err) {
      patchStatus(entry.clipId, { phase: 'failed', detail: (err as Error).message })
    }
  })
  placeChain = run
  return run
}

function latestRevision(
  assets: AssetWithRevisions[],
  assetId: string
): AssetWithRevisions['revisions'][number] | undefined {
  let latest: AssetWithRevisions['revisions'][number] | undefined
  for (const revision of assets.find(({ asset }) => asset.id === assetId)?.revisions ?? []) {
    if (!latest || revision.version > latest.version) latest = revision
  }
  return latest
}

function patchStatus(clipId: string, patch: Partial<MonologueClipStatus>): void {
  useMonologueStore.setState((s) => {
    const current = s.status[clipId]
    if (!current) return s
    return { status: { ...s.status, [clipId]: { ...current, ...patch } } }
  })
}
