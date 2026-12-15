import { create } from 'zustand'
import type { AssetWithRevisions } from '@shared/domain/media'
import { ipc } from '../../lib/ipc'
import { toast } from '../../ui/kit'
import { insertVoiceoverIntoEditor, listNarrationPlacements } from '../assembly/insertVoiceover'
import { useQueueStore } from '../generation/queueStore'

// Narration generation and placement deliberately live outside the panel. A
// user can close it while TTS runs and this session-lifetime store still owns
// the queue landing and the editor-document write.

export type NarrationPhase =
  'submitting' | 'generating' | 'placing' | 'placed' | 'pending' | 'failed'

export interface NarrationRunStatus {
  phase: NarrationPhase
  status: string | null
  error: string | null
  jobId?: string
}

interface NarrationStartInput {
  projectId: string
  actId: string
  actName: string
  text: string
  familyId: string
  voiceId?: string
  presetVoice?: string
  /** Automatic/recovery runs must not replace audio edited while generation runs. */
  preserveExisting?: boolean
  avoidSpeechOverlap?: boolean
}

interface NarrationState {
  runs: Record<string, NarrationRunStatus>
  start: (input: NarrationStartInput) => Promise<void>
  placePending: (projectId: string) => Promise<number>
}

type NarrationPlacementInput = Pick<
  NarrationStartInput,
  'projectId' | 'actId' | 'actName' | 'preserveExisting' | 'avoidSpeechOverlap'
>
const ledger = new Map<string, NarrationPlacementInput>()
const observers = new Map<string, number>()
let placeChain: Promise<unknown> = Promise.resolve()

export function narrationRunKey(projectId: string, actId: string): string {
  return `${projectId}:${actId}`
}

/** Track whether a panel can show an outcome inline; closed-panel outcomes use a toast. */
export function observeNarrationRun(projectId: string, actId: string): () => void {
  const key = narrationRunKey(projectId, actId)
  observers.set(key, (observers.get(key) ?? 0) + 1)
  return () => {
    const remaining = (observers.get(key) ?? 1) - 1
    if (remaining > 0) observers.set(key, remaining)
    else observers.delete(key)
  }
}

/** Resolve after the store-owned queue watcher has placed or failed a run. */
export function waitForNarrationRun(
  projectId: string,
  actId: string
): Promise<'placed' | 'pending' | 'failed'> {
  const key = narrationRunKey(projectId, actId)
  const read = () => useNarrationStore.getState().runs[key]
  const current = read()
  if (current?.phase === 'placed' || current?.phase === 'pending' || current?.phase === 'failed') {
    return Promise.resolve(current.phase)
  }
  return new Promise((resolve) => {
    const unsubscribe = useNarrationStore.subscribe(() => {
      const run = read()
      if (run?.phase !== 'placed' && run?.phase !== 'pending' && run?.phase !== 'failed') return
      unsubscribe()
      resolve(run.phase)
    })
  })
}

export const useNarrationStore = create<NarrationState>(() => ({
  runs: {},

  placePending: async (projectId) => {
    ensureLandingWatcher()
    const [occupied, { jobs }, { snapshot }] = await Promise.all([
      listNarrationPlacements(projectId),
      ipc.listNarrationJobs({ projectId }),
      ipc.getProjectSnapshot({ projectId })
    ])
    const acts = new Map(snapshot.acts.map((act) => [act.id, act.name]))
    const seen = new Set<string>()
    let placed = 0
    for (const job of jobs) {
      if (seen.has(job.actId)) continue
      seen.add(job.actId)
      if (occupied.has(job.actId) || !acts.has(job.actId)) continue
      const key = narrationRunKey(projectId, job.actId)
      const current = useNarrationStore.getState().runs[key]
      if (current?.phase === 'placing' || current?.phase === 'submitting') continue
      const input = {
        projectId,
        actId: job.actId,
        actName: acts.get(job.actId)!,
        preserveExisting: true,
        avoidSpeechOverlap: true
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        patchRun(key, {
          phase: 'failed',
          status: null,
          error:
            'The saved narration generation did not complete. Review its queue entry before retrying.',
          jobId: job.jobId
        })
      } else if (job.state === 'succeeded' && job.resultAssetId) {
        patchRun(key, {
          phase: 'placing',
          status: 'Placing saved narration…',
          error: null,
          jobId: job.jobId
        })
        await placeLanding(job.jobId, input, job.resultAssetId, true)
        if (useNarrationStore.getState().runs[key]?.phase === 'placed') placed++
      } else {
        ledger.set(job.jobId, input)
        patchRun(key, {
          phase: 'generating',
          status: 'Waiting for saved narration generation…',
          error: null,
          jobId: job.jobId
        })
      }
    }
    sweepLandings()
    return placed
  },

  start: async (input) => {
    ensureLandingWatcher()
    const key = narrationRunKey(input.projectId, input.actId)
    patchRun(key, {
      phase: 'submitting',
      status: 'Generating narration audio…',
      error: null
    })
    try {
      const { request } = await ipc.prepareVoiceoverJob({
        projectId: input.projectId,
        actId: input.actId,
        text: input.text,
        familyId: input.familyId,
        ...(input.voiceId ? { voiceId: input.voiceId } : { presetVoice: input.presetVoice! })
      })
      const { job } = await ipc.submitGeneration({ request })
      ledger.set(job.id, input)
      patchRun(key, {
        phase: 'generating',
        status: 'Generating narration audio…',
        error: null,
        jobId: job.id
      })
      // A fast job can finish before submitGeneration returns and the ledger is seeded.
      sweepLandings()
    } catch (err) {
      reportFailure(key, (err as Error).message)
    }
  }
}))

let watching = false
function ensureLandingWatcher(): void {
  if (watching) return
  watching = true
  useQueueStore.subscribe(() => sweepLandings())
}

function sweepLandings(): void {
  const jobs = useQueueStore.getState().jobs
  for (const [jobId, input] of ledger) {
    const key = narrationRunKey(input.projectId, input.actId)
    const current = useNarrationStore.getState().runs[key]
    if (!current || current.jobId !== jobId || current.phase !== 'generating') continue
    const job = jobs[jobId]
    if (!job) continue
    if (job.state === 'failed' || job.state === 'cancelled') {
      ledger.delete(jobId)
      reportFailure(
        key,
        job.state === 'cancelled'
          ? 'Voiceover generation was cancelled — nothing was placed.'
          : (job.errorMessage ?? 'Voiceover generation failed')
      )
      continue
    }
    if (job.state !== 'succeeded') continue
    if (!job.resultAssetId) {
      ledger.delete(jobId)
      reportFailure(key, 'The voiceover job finished without any audio to place.')
      continue
    }
    // Claim synchronously so another queue update cannot place the same result twice.
    patchRun(key, { ...current, phase: 'placing', status: 'Placing it on the Film timeline…' })
    void placeLanding(jobId, input, job.resultAssetId)
  }
}

function placeLanding(
  jobId: string,
  input: NarrationPlacementInput,
  resultAssetId: string,
  preserveExisting = input.preserveExisting ?? false
): Promise<void> {
  const run = placeChain.then(async () => {
    const key = narrationRunKey(input.projectId, input.actId)
    try {
      const { assets } = await ipc.listAssets({ projectId: input.projectId })
      const revision = latestRevision(assets, resultAssetId)
      if (!revision) throw new Error('The generated audio has no revision to place')
      const placed = await insertVoiceoverIntoEditor({
        projectId: input.projectId,
        actId: input.actId,
        revisionId: revision.id,
        durationSeconds: revision.durationSeconds ?? 0,
        label: `${input.actName} — voiceover`,
        voKey: input.actId,
        preserveExisting,
        avoidSpeechOverlap: input.avoidSpeechOverlap ?? false
      })
      if (placed.placed === false) {
        const reason = placed.reason ?? 'Narration remains pending for manual placement review.'
        patchRun(key, { phase: 'pending', status: reason, error: null, jobId })
        if (!observers.has(key))
          toast({ title: 'Narration needs placement review', detail: reason, tone: 'warning' })
        ledger.delete(jobId)
        return
      }
      const status = placed.preserved
        ? 'Existing narration was preserved. Review it in Film; the generated audio remains in the library.'
        : `Dropped onto track ${placed.trackName} at ${placed.timelineStart.toFixed(1)}s — trim and move it in the Editor tab.`
      patchRun(key, { phase: 'placed', status, error: null, jobId })
      if (!observers.has(key))
        toast({
          title: placed.preserved ? 'Existing narration preserved' : 'Narration placed',
          detail: status,
          tone: 'success'
        })
      ledger.delete(jobId)
    } catch (err) {
      ledger.delete(jobId)
      reportFailure(key, (err as Error).message)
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

function reportFailure(key: string, message: string): void {
  patchRun(key, { phase: 'failed', status: null, error: message })
  if (!observers.has(key)) toast({ title: 'Narration failed', detail: message, tone: 'error' })
}

function patchRun(key: string, run: NarrationRunStatus): void {
  useNarrationStore.setState((state) => ({ runs: { ...state.runs, [key]: run } }))
}
