import { ipc } from '../../lib/ipc'
import { listNarrationPlacements } from './insertVoiceover'
import type { SpeechPreferences } from '@shared/domain/speech-preferences'
import { loadSpeechPreferences, resolveNarrator } from '../storyboard/speechPreferences'
import type { SpeechOption } from '../storyboard/useSpeechOptions'
import { toast } from '../../ui/kit'
import { useMonologueStore, type MonologueStartResult } from '../storyboard/monologueStore'
import {
  narrationRunKey,
  useNarrationStore,
  waitForNarrationRun
} from '../storyboard/narrationStore'
import { loadSpeechOptions } from '../storyboard/useSpeechOptions'

/** Consume-once automation after Film sync. This module owns no queue landing:
 *  it submits through the same session-lifetime stores as the two VO panels. */
const running = new Map<string, Promise<void>>()
export function runAutoVoiceoverAfterSync(projectId: string): Promise<void> {
  const existing = running.get(projectId)
  if (existing) return existing
  const run = executeAutoVoiceover(projectId)
    .catch((error) => {
      toast({ title: 'Automatic voiceover could not start', detail: message(error), tone: 'error' })
    })
    .finally(() => running.delete(projectId))
  running.set(projectId, run)
  return run
}

async function executeAutoVoiceover(projectId: string): Promise<void> {
  const intent = await ipc.consumeOnboardingAutoVoiceover({
    projectId,
    acknowledge: { narration: false, monologue: false }
  })
  if (!intent.narration && !intent.monologue) return

  const [{ snapshot }, { draft }] = await Promise.all([
    ipc.getProjectSnapshot({ projectId }),
    ipc.getStoryboard({ projectId })
  ])
  const acts = [...snapshot.acts].sort((a, b) => a.orderKey.localeCompare(b.orderKey))
  const monologueClipIds =
    draft?.acts.flatMap((act) =>
      act.scenes.flatMap((scene) =>
        scene.clips.flatMap((clip) => (clip.monologue?.trim() ? [clip.id] : []))
      )
    ) ?? []
  const starting: string[] = []
  if (intent.narration) starting.push(`${acts.length} act narration${acts.length === 1 ? '' : 's'}`)
  if (intent.monologue) {
    starting.push(
      `${monologueClipIds.length} inner-voice clip${monologueClipIds.length === 1 ? '' : 's'}`
    )
  }
  toast({ title: 'Starting automatic voiceover', detail: starting.join(' · '), tone: 'info' })

  const [preferences, speech] = await Promise.all([
    loadSpeechPreferences(projectId),
    loadSpeechOptions(projectId)
  ])
  const monologue =
    intent.monologue &&
    (await startMonologues(projectId, monologueClipIds, preferences, speech.options))
  const narration = intent.narration && (await startNarration(projectId, acts, preferences, speech))
  if (monologue || narration)
    await ipc.consumeOnboardingAutoVoiceover({ projectId, acknowledge: { monologue, narration } })
}

async function startMonologues(
  projectId: string,
  clipIds: string[],
  preferences: SpeechPreferences,
  options: SpeechOption[]
): Promise<boolean> {
  if (clipIds.length === 0) return true
  const chosen = preferences.monologueFamilyId
    ? options.find((entry) => entry.family.id === preferences.monologueFamilyId)
    : options.find((entry) => entry.sample)
  if (!chosen) {
    toast({
      title: 'Automatic inner voice needs a speech model',
      detail: 'The request is saved. Choose a compatible model in Inner voice and sync again.',
      tone: 'warning'
    })
    return false
  }
  const familyId = chosen.family.id
  const fallback = preferences.monologueFallback ?? ''
  await ipc.setSpeechPreferences({ projectId, patch: { monologueFamilyId: familyId } })
  try {
    const result: MonologueStartResult = await useMonologueStore.getState().start({
      projectId,
      clipIds,
      familyId,
      ...(fallback.startsWith('voice:') ? { fallbackVoiceId: fallback.slice(6) } : {}),
      ...(fallback.startsWith('preset:') ? { fallbackPresetVoice: fallback.slice(7) } : {})
    })
    if (result.skipped.length > 0) {
      const reasons = result.skipped.slice(0, 3).map((skip) => skip.reason)
      toast({
        title: `${result.skipped.length} inner-voice clip${result.skipped.length === 1 ? '' : 's'} skipped`,
        detail: `${reasons.join(' · ')}${result.skipped.length > reasons.length ? ' · …' : ''}`,
        tone: 'warning'
      })
    }
    return result.skipped.length === 0
  } catch (error) {
    toast({ title: 'Automatic inner voice failed', detail: message(error), tone: 'error' })
    return false
  }
}

async function startNarration(
  projectId: string,
  acts: Array<{ id: string; name: string }>,
  preferences: SpeechPreferences,
  speech: Awaited<ReturnType<typeof loadSpeechOptions>>
): Promise<boolean> {
  // Restore successful/inflight jobs before considering another submission.
  // A collision leaves durable generated audio pending, not a reason to regenerate.
  await useNarrationStore.getState().placePending(projectId)
  const existingNarration = await listNarrationPlacements(projectId)
  if (acts.every((act) => existingNarration.has(act.id))) return true
  const pendingActs = acts.filter(
    (act) =>
      useNarrationStore.getState().runs[narrationRunKey(projectId, act.id)]?.phase === 'pending'
  )
  if (acts.every((act) => existingNarration.has(act.id) || pendingActs.includes(act))) {
    toast({
      title: 'Narration needs placement review',
      detail: `${pendingActs.length} saved recordings remain pending. Review speech timing in Film and place the saved audio manually from the library.`,
      tone: 'warning'
    })
    return true
  }
  const resolved = resolveNarrator(speech.options, speech.voices, preferences)
  if (!resolved) {
    toast({
      title: 'Automatic narration needs a narrator',
      detail:
        'The request is saved. Choose a sampled narrator or a compatible stock voice in Narration.',
      tone: 'warning'
    })
    return false
  }
  const { option, voiceId, presetVoice } = resolved
  await ipc.setSpeechPreferences({
    projectId,
    patch: {
      narrationFamilyId: option.family.id,
      narrator: voiceId ? `voice:${voiceId}` : `preset:${presetVoice}`
    }
  })

  let failed = 0
  const landings: Array<{
    act: { id: string; name: string }
    outcome: Promise<'placed' | 'pending' | 'failed'>
  }> = []
  for (const act of acts) {
    if (existingNarration.has(act.id)) continue
    try {
      const current = useNarrationStore.getState().runs[narrationRunKey(projectId, act.id)]
      if (current?.phase === 'pending') {
        landings.push({ act, outcome: Promise.resolve('pending') })
        continue
      }
      if (current && ['submitting', 'generating', 'placing'].includes(current.phase)) {
        landings.push({ act, outcome: waitForNarrationRun(projectId, act.id) })
        continue
      }
      const { narration } = await ipc.draftActNarration({ projectId, actId: act.id })
      await useNarrationStore.getState().start({
        projectId,
        actId: act.id,
        actName: act.name,
        text: narration,
        familyId: option.family.id,
        preserveExisting: true,
        avoidSpeechOverlap: true,
        ...(voiceId ? { voiceId } : { presetVoice: presetVoice! })
      })
      landings.push({ act, outcome: waitForNarrationRun(projectId, act.id) })
    } catch (error) {
      failed += 1
      toast({
        title: `${act.name}: automatic narration failed`,
        detail: message(error),
        tone: 'error'
      })
    }
  }
  const outcomes = await Promise.all(landings.map(({ outcome }) => outcome))
  const placed = outcomes.filter((outcome) => outcome === 'placed').length
  const pending = outcomes.filter((outcome) => outcome === 'pending').length
  failed += outcomes.filter((outcome) => outcome === 'failed').length
  outcomes.forEach((outcome, index) => {
    if (outcome !== 'failed') return
    const act = landings[index]!.act
    const detail = useNarrationStore.getState().runs[narrationRunKey(projectId, act.id)]?.error
    toast({
      title: `${act.name}: automatic narration failed`,
      detail: detail ?? 'Generation or timeline placement failed.',
      tone: 'error'
    })
  })
  toast({
    title: 'Automatic narration finished',
    detail: `${placed} placed · ${failed} failed${pending ? ` · ${pending} pending manual placement review` : ''}`,
    tone: failed > 0 || pending > 0 ? 'warning' : 'success'
  })
  return failed === 0
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
