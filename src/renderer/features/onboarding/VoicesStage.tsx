import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, ExternalLink, Loader2, Mic, Sparkles } from 'lucide-react'
import type { VoiceWithRevisions } from '@shared/domain/voices'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { ipc } from '../../lib/ipc'
import { Popover, toast } from '../../ui/kit'
import { useAppStore } from '../../app/store'
import { requestLibrarySubtab } from '../project/ProjectView'
import {
  VoiceCastingPlanCards,
  type VoiceCastingPlanEntry,
  type VoiceCastingSkipped
} from '../project/VoiceCastingPlanCards'
import { speakingCharacters } from './proposalMath'
import { useOnboardingStore } from './onboardingStore'
import { VoiceProfileHint } from './VoiceProfileHint'
import { recoverVoiceCasting } from '../project/castingRecovery'

// The light Voices stage: only approved, SPEAKING characters appear. Assign an
// existing project voice, jump to the Voices tab for designing/cloning, or
// skip — the stage never blocks. A voice rides as the character's reference
// audio only on models that take a sample (the request builder gates that).

export function VoicesStage() {
  const projectId = useOnboardingStore((s) => s.projectId)
  const session = useOnboardingStore((s) => s.session)
  const advanceStage = useOnboardingStore((s) => s.advanceStage)
  const skipStage = useOnboardingStore((s) => s.skipStage)
  const navigate = useAppStore((s) => s.navigate)

  const [voices, setVoices] = useState<VoiceWithRevisions[] | null>(null)
  const [assignAnchor, setAssignAnchor] = useState<{ el: HTMLElement; entityId: string } | null>(
    null
  )
  const [busyEntity, setBusyEntity] = useState<string | null>(null)
  const [designFamilies, setDesignFamilies] = useState<FamilyWithEndpoints[]>([])
  const [casting, setCasting] = useState<{
    plan: VoiceCastingPlanEntry[]
    skipped: VoiceCastingSkipped[]
  } | null>(null)
  const [castingBusy, setCastingBusy] = useState(false)
  /** Cards dismissed by a manual pick — the override path. */
  const [dismissedCards, setDismissedCards] = useState<ReadonlySet<string>>(new Set())
  /** Durable casting rationale, valid while the accepted voice stays assigned. */
  const [autoCastRationale, setAutoCastRationale] = useState<Record<string, string>>({})

  const refreshVoices = useCallback(async () => {
    if (!projectId) return
    try {
      const { voices } = await ipc.listVoices({ projectId })
      setVoices(voices)
      const { operations } = await ipc.listProductionOperations({ projectId })
      const saved = recoverVoiceCasting(operations, voices)
      setAutoCastRationale(saved.rationale)
      setCasting((current) => current ?? saved.plan)
    } catch (err) {
      toast({ title: 'Could not load voices', detail: (err as Error).message, tone: 'error' })
      setVoices([])
    }
  }, [projectId])

  useEffect(() => {
    void ipc
      .listModelFamilies()
      .then((fams) =>
        setDesignFamilies(
          fams.families.filter(
            (f) =>
              f.enabled &&
              f.endpoints.some((e) => e.capability === 'voice-design' && e.status === 'active')
          )
        )
      )
  }, [])

  useEffect(() => {
    void refreshVoices()
  }, [refreshVoices])

  if (!projectId || !session) return null
  const speakers = speakingCharacters(session.state.characters)

  const voiceFor = (entityId: string): VoiceWithRevisions | null =>
    voices?.find((v) => v.voice.assignedCharacterIds.includes(entityId)) ?? null

  const assign = async (voiceId: string, entityId: string) => {
    setAssignAnchor(null)
    setBusyEntity(entityId)
    try {
      const current = voiceFor(entityId)
      if (current && current.voice.id !== voiceId) {
        await ipc.unassignVoiceCharacter({
          projectId,
          voiceId: current.voice.id,
          characterId: entityId
        })
      }
      await ipc.assignVoiceCharacter({ projectId, voiceId, characterId: entityId })
      // A manual pick overrides the auto-cast plan for this character.
      setDismissedCards((prev) => new Set(prev).add(entityId))
      setAutoCastRationale((prev) => {
        if (!(entityId in prev)) return prev
        const next = { ...prev }
        delete next[entityId]
        return next
      })
      await refreshVoices()
    } catch (err) {
      toast({ title: 'Could not assign voice', detail: (err as Error).message, tone: 'error' })
    } finally {
      setBusyEntity(null)
    }
  }

  const autoCast = async () => {
    setCastingBusy(true)
    try {
      const result = await ipc.proposeVoiceCasting({ projectId })
      setDismissedCards(new Set())
      setCasting(result)
    } catch (err) {
      toast({ title: 'Auto-cast failed', detail: (err as Error).message, tone: 'error' })
    } finally {
      setCastingBusy(false)
    }
  }

  const openVoicesTab = () => {
    requestLibrarySubtab('Voices')
    navigate('project')
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl p-6">
        <div className="mb-1 flex items-center gap-2.5">
          <Mic size={18} className="text-accent" aria-hidden />
          <h1 className="text-lg font-medium text-neutral-100">Voices</h1>
        </div>
        <p className="mb-5 max-w-2xl text-xs leading-relaxed text-neutral-500">
          These characters have dialogue. A voice rides into generation as reference audio on models
          that can clone from a sample — design or clone one on the Voices tab, then assign it here.
          Entirely skippable; you can voice the cast any time.
        </p>

        {speakers.some((s) => s.entityId && !voiceFor(s.entityId)) && (
          <div className="mb-4">
            <button
              type="button"
              disabled={castingBusy || voices === null}
              onClick={() => void autoCast()}
              className="flex items-center gap-1.5 rounded-md border border-accent/50 px-3 py-1.5 text-xs text-accent transition-colors hover:bg-accent/10 disabled:opacity-50"
            >
              {castingBusy ? (
                <Loader2 size={12} className="animate-spin" aria-hidden />
              ) : (
                <Sparkles size={12} aria-hidden />
              )}
              Auto-cast unassigned
            </button>
            {casting && (
              <div className="mt-3">
                <VoiceCastingPlanCards
                  projectId={projectId}
                  plan={casting.plan}
                  skipped={casting.skipped}
                  designFamilies={designFamilies}
                  hiddenIds={dismissedCards}
                  onApplied={(entry) => {
                    setAutoCastRationale((prev) => ({
                      ...prev,
                      [entry.characterId]: entry.rationale
                    }))
                    void refreshVoices()
                  }}
                />
              </div>
            )}
          </div>
        )}

        {speakers.length === 0 ? (
          <div className="rounded-lg border border-dashed border-white/[0.1] py-14 text-center">
            <p className="text-sm text-neutral-400">No speaking characters yet.</p>
            <p className="mt-1 text-xs text-neutral-600">
              Mark a character as “speaks” on the Cast stage and they&rsquo;ll appear here.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {speakers.map((speaker) => {
              const assigned = speaker.entityId ? voiceFor(speaker.entityId) : null
              return (
                <div
                  key={speaker.key}
                  className="glass-panel flex items-center gap-3 px-3.5 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-neutral-100">{speaker.name}</p>
                    <VoiceProfileHint profile={speaker.voiceProfile} />
                    <p className="truncate font-meta text-[11px] text-neutral-500">
                      {assigned ? (
                        <>
                          voiced by <span className="text-neutral-300">{assigned.voice.name}</span>
                        </>
                      ) : (
                        'no voice assigned'
                      )}
                    </p>
                    {speaker.entityId && autoCastRationale[speaker.entityId] && (
                      <p className="truncate font-meta text-[11px] text-neutral-600">
                        auto-cast: {autoCastRationale[speaker.entityId]}
                      </p>
                    )}
                  </div>
                  {busyEntity === speaker.entityId ? (
                    <Loader2 size={14} className="animate-spin text-neutral-500" aria-hidden />
                  ) : (
                    <button
                      type="button"
                      onClick={(e) =>
                        speaker.entityId &&
                        setAssignAnchor(
                          assignAnchor?.entityId === speaker.entityId
                            ? null
                            : { el: e.currentTarget, entityId: speaker.entityId }
                        )
                      }
                      className="rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06]"
                    >
                      {assigned ? 'Change…' : 'Assign existing…'}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}

        <div className="mt-5 flex items-center gap-3">
          <button
            type="button"
            onClick={openVoicesTab}
            className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-3 py-1.5 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06]"
          >
            <ExternalLink size={12} aria-hidden /> Open Voices tab — design or clone
          </button>
        </div>

        <div className="mt-6 flex items-center gap-3 border-t border-white/[0.06] pt-4">
          <button
            type="button"
            onClick={() => void skipStage(session.stage, 'locations')}
            className="text-xs text-neutral-500 underline decoration-neutral-700 underline-offset-2 transition-colors hover:text-neutral-300"
          >
            Skip for now
          </button>
          <button
            type="button"
            onClick={() => void advanceStage('locations')}
            className="ml-auto flex items-center gap-1.5 rounded-md bg-accent/90 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent"
          >
            Continue to Locations <ArrowRight size={14} aria-hidden />
          </button>
        </div>
      </div>

      {assignAnchor && (
        <Popover
          anchorEl={assignAnchor.el}
          onClose={() => setAssignAnchor(null)}
          role="listbox"
          autoFocus
        >
          <div className="max-h-64 w-56 overflow-y-auto p-1">
            {voices && voices.length > 0 ? (
              voices.map((v) => (
                <button
                  key={v.voice.id}
                  type="button"
                  onClick={() => void assign(v.voice.id, assignAnchor.entityId)}
                  className="block w-full rounded px-2.5 py-1.5 text-left text-xs text-neutral-200 transition-colors hover:bg-white/[0.08]"
                >
                  {v.voice.name}
                  {v.voice.description && (
                    <span className="block truncate font-meta text-[10px] text-neutral-500">
                      {v.voice.description}
                    </span>
                  )}
                </button>
              ))
            ) : (
              <p className="px-2.5 py-2 text-xs text-neutral-500">
                No voices in this project yet — design or clone one on the Voices tab first.
              </p>
            )}
          </div>
        </Popover>
      )}
    </div>
  )
}
