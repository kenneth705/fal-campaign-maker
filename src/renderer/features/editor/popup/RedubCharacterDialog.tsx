import { useEffect, useMemo, useState } from 'react'
import {
  ELEVENLABS_STOCK_VOICES,
  REDUB_DRIFT_TOLERANCE_SECONDS,
  redubVoiceKey,
  summarizeRedubBatch,
  type AudioRedubEngine,
  type AudioRedubSegment
} from '@shared/domain/audio-redub'
import type { VoiceWithRevisions } from '@shared/domain/voices'
import { IpcError } from '@shared/ipc/envelope'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit/Toast'
import { useEditorStore } from '../store/context'

/**
 * Batch confirm for "Redub character": pick a character with tagged dialogue
 * segments on this timeline, an engine (Resemble = clone from a sample,
 * ElevenLabs = stock voice), and the voice, then convert every line in one
 * run. Lines already converted with that exact voice are reported, with
 * "Redo" (fresh conversions) and "Re-place" (no conversion — put the stored
 * takes back on the timeline) as explicit choices. Results land on the Redub
 * track automatically via useRedubLanding.
 */

interface CharacterOption {
  id: string
  name: string
  segmentIds: string[]
}

interface SampleOption {
  /** Asset revision id of the sample audio — what the endpoint hears. */
  revisionId: string
  label: string
  isActive: boolean
}

export function RedubCharacterDialog({
  onClose,
  projectId
}: {
  onClose: () => void
  projectId: string
}) {
  const store = useEditorStore()
  const [characters, setCharacters] = useState<CharacterOption[] | null>(null)
  const [voices, setVoices] = useState<VoiceWithRevisions[]>([])
  const [redubRows, setRedubRows] = useState<AudioRedubSegment[]>([])
  const [characterId, setCharacterId] = useState<string | null>(null)
  const [engine, setEngine] = useState<AudioRedubEngine>('resemble')
  const [sampleRevisionId, setSampleRevisionId] = useState<string | null>(null)
  const [elVoice, setElVoice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [{ entities }, { segments }, { voices: voiceList }, { redubs }] = await Promise.all([
        ipc.listEntities({ projectId, type: 'character' }),
        ipc.listDialogueSegmentTags({ projectId }),
        ipc.listVoices({ projectId }),
        ipc.listAudioRedubs({ projectId })
      ])
      if (cancelled) return
      // Segments actually on this timeline: audio clips carrying a segmentId.
      const onTimeline = new Set(
        store
          .getState()
          .doc.timeline.clips.flatMap((clip) =>
            clip.kind === 'audio' && (clip.segmentId ?? null) !== null ? [clip.segmentId as string] : []
          )
      )
      const byCharacter = new Map<string, string[]>()
      for (const segment of segments) {
        if (!segment.characterId || !onTimeline.has(segment.id)) continue
        const list = byCharacter.get(segment.characterId) ?? []
        list.push(segment.id)
        byCharacter.set(segment.characterId, list)
      }
      const options = entities
        .filter(({ entity }) => entity.type === 'character' && byCharacter.has(entity.id))
        .map(({ entity }) => ({
          id: entity.id,
          name: entity.name,
          segmentIds: byCharacter.get(entity.id)!
        }))
        .sort((a, b) => b.segmentIds.length - a.segmentIds.length)
      setCharacters(options)
      setVoices(voiceList)
      setRedubRows(redubs)
      setCharacterId(options[0]?.id ?? null)
    })().catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => {
      cancelled = true
    }
  }, [store, projectId])

  const samples = useMemo<SampleOption[]>(() => {
    if (!characterId) return []
    const options: SampleOption[] = []
    for (const { voice, revisions } of voices) {
      if (!voice.assignedCharacterIds.includes(characterId)) continue
      for (const revision of [...revisions].sort((a, b) => b.version - a.version)) {
        const sample = revision.sourceAudioRevisionIds[0]
        if (!sample) continue
        options.push({
          revisionId: sample,
          label: `${voice.name} — v${revision.version} (${revision.source})`,
          isActive: voice.activeRevisionId === revision.id
        })
      }
    }
    return options
  }, [voices, characterId])

  // NO default voice: converting 10+ lines against the wrong voice is an
  // expensive mistake, so the voice is an explicit choice every time.
  useEffect(() => {
    setSampleRevisionId(null)
  }, [samples])
  useEffect(() => {
    setElVoice(null)
  }, [engine, characterId])

  const character = characters?.find((option) => option.id === characterId) ?? null
  const voiceKey = useMemo(() => {
    try {
      return engine === 'resemble'
        ? sampleRevisionId
          ? redubVoiceKey('resemble', { voiceRevisionId: sampleRevisionId })
          : null
        : elVoice
          ? redubVoiceKey('elevenlabs', { elVoice })
          : null
    } catch {
      return null
    }
  }, [engine, sampleRevisionId, elVoice])

  const summary = useMemo(
    () =>
      character && voiceKey
        ? summarizeRedubBatch(character.segmentIds, redubRows, engine, voiceKey)
        : null,
    [character, voiceKey, redubRows, engine]
  )
  const voiceChosen = engine === 'resemble' ? sampleRevisionId !== null : elVoice !== null
  const toleranceMs = Math.round(REDUB_DRIFT_TOLERANCE_SECONDS[engine] * 1000)

  const start = async (redo: boolean): Promise<void> => {
    if (!character || !voiceChosen) return
    setBusy(true)
    try {
      const result = await ipc.startAudioRedub({
        projectId,
        characterId: character.id,
        engine,
        ...(engine === 'resemble'
          ? { voiceRevisionId: sampleRevisionId! }
          : { elVoice: elVoice! }),
        segmentIds: character.segmentIds,
        redo
      })
      const converting = result.total - result.alreadyDone
      if (result.state === 'running') {
        toast({
          title: `${redo ? 'Redoing' : 'Redubbing'} ${converting} line${converting === 1 ? '' : 's'} as ${character.name}`,
          detail: 'Converted lines land on the Redub track as the batch finishes.'
        })
      } else {
        // Nothing to convert — everything finished earlier. Sweep in case any
        // finished rows are still unplaced.
        toast({
          title: 'Already redubbed with this voice',
          detail: 'Use “Re-place existing” to put the stored takes back on the timeline.'
        })
        const { placeFinishedRedubs, toastRedubPlacement } = await import('../lib/insertRedub')
        toastRedubPlacement(await placeFinishedRedubs(store, projectId))
      }
      onClose()
    } catch (cause) {
      if (cause instanceof IpcError && cause.code === 'CONFLICT') {
        setError('A redub batch is already running for this project.')
      } else {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
      setBusy(false)
    }
  }

  const replaceExisting = async (): Promise<void> => {
    if (!summary || summary.doneRedubIds.length === 0) return
    setBusy(true)
    try {
      await ipc.resetAudioRedubPlacement({ projectId, redubIds: summary.doneRedubIds })
      const { placeFinishedRedubs, toastRedubPlacement } = await import('../lib/insertRedub')
      const outcome = await placeFinishedRedubs(store, projectId)
      if (outcome.placed === 0 && !outcome.overlap && outcome.partiallyCovered === 0) {
        toast({
          title: 'Nothing to re-place',
          detail: 'The stored takes are already on the timeline.',
          tone: 'warning'
        })
      } else {
        toastRedubPlacement(outcome)
      }
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/60"
      onPointerDown={onClose}
    >
      <div
        className="glass-panel-raised flex w-[min(26rem,90vw)] flex-col gap-3 rounded-xl p-4 text-sm"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="text-base text-neutral-100">Redub character</div>
        {error ? <div className="text-xs text-red-300">{error}</div> : null}
        {!characters ? (
          <div className="text-xs text-neutral-400">Checking the timeline…</div>
        ) : characters.length === 0 ? (
          <div className="text-xs text-neutral-400">
            No character-tagged dialogue lines on this timeline. Disassemble clips and tag
            their segments to a character first.
          </div>
        ) : (
          <>
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Character
              <select
                className="rounded-md border border-white/10 bg-neutral-900 px-2 py-1.5 text-neutral-100"
                value={characterId ?? ''}
                onChange={(event) => setCharacterId(event.target.value)}
              >
                {characters.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name} — {option.segmentIds.length} line
                    {option.segmentIds.length === 1 ? '' : 's'}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex flex-col gap-1 text-xs text-neutral-400">
              Engine
              <div className="flex gap-1 rounded-md border border-white/10 bg-neutral-900 p-1">
                {(
                  [
                    ['resemble', 'Resemble (clone from sample)'],
                    ['elevenlabs', 'ElevenLabs (stock voice)']
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    className={`flex-1 rounded px-2 py-1 ${
                      engine === key
                        ? 'bg-white/10 text-neutral-100'
                        : 'text-neutral-400 hover:bg-white/[0.04]'
                    }`}
                    onClick={() => setEngine(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {engine === 'resemble' ? (
              <label className="flex flex-col gap-1 text-xs text-neutral-400">
                Target voice sample
                {samples.length === 0 ? (
                  <span className="rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-1.5 text-amber-200">
                    This character has no voice with sample audio. Add or import one in
                    Library → Voices and assign it to the character.
                  </span>
                ) : (
                  <select
                    className="rounded-md border border-white/10 bg-neutral-900 px-2 py-1.5 text-neutral-100"
                    value={sampleRevisionId ?? ''}
                    onChange={(event) => setSampleRevisionId(event.target.value || null)}
                  >
                    <option value="">Choose a voice sample…</option>
                    {samples.map((sample) => (
                      <option key={sample.revisionId} value={sample.revisionId}>
                        {sample.label}
                        {sample.isActive ? ' — active' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </label>
            ) : (
              <label className="flex flex-col gap-1 text-xs text-neutral-400">
                Stock voice
                <select
                  className="rounded-md border border-white/10 bg-neutral-900 px-2 py-1.5 text-neutral-100"
                  value={elVoice ?? ''}
                  onChange={(event) => setElVoice(event.target.value || null)}
                >
                  <option value="">Choose a stock voice…</option>
                  {ELEVENLABS_STOCK_VOICES.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {summary && summary.done > 0 && character ? (
              <div className="rounded-md border border-sky-400/30 bg-sky-400/10 px-2 py-1.5 text-xs text-sky-200">
                {summary.done} of {character.segmentIds.length} line
                {character.segmentIds.length === 1 ? '' : 's'} were already redubbed with this
                voice. “Redo” converts them again from scratch; “Re-place” puts the stored
                takes back on the timeline without converting.
              </div>
            ) : null}
            <div className="text-[11px] text-neutral-500">
              {engine === 'resemble'
                ? 'Voice conversion via chatterboxhd. Only the first 10 seconds of the sample are used.'
                : 'Voice conversion via the ElevenLabs voice-changer (stock voices only).'}{' '}
              Takes drifting more than {toleranceMs}ms from the line length fail instead of
              breaking lip sync. Originals stay on their stem track, muted.
            </div>
          </>
        )}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button
            className="rounded-md px-3 py-1.5 text-xs text-neutral-400 hover:bg-white/[0.06]"
            onClick={onClose}
          >
            Cancel
          </button>
          {summary && summary.done > 0 ? (
            <button
              className="rounded-md border border-white/10 px-3 py-1.5 text-xs text-neutral-200 hover:bg-white/[0.06] disabled:opacity-40"
              disabled={busy}
              onClick={() => void replaceExisting()}
            >
              Re-place existing ({summary.done})
            </button>
          ) : null}
          {summary && summary.done > 0 ? (
            <button
              className="rounded-md border border-white/10 px-3 py-1.5 text-xs text-neutral-200 hover:bg-white/[0.06] disabled:opacity-40"
              disabled={busy || !character || !voiceChosen}
              onClick={() => void start(true)}
            >
              Redo {character?.segmentIds.length ?? 0} fresh
            </button>
          ) : null}
          <button
            className="glass-panel-raised rounded-md px-4 py-1.5 text-xs disabled:opacity-40"
            disabled={
              busy || !character || !voiceChosen || (summary !== null && summary.pending === 0)
            }
            onClick={() => void start(false)}
          >
            {busy
              ? 'Working…'
              : character
                ? summary && summary.done > 0
                  ? `Redub ${summary.pending} remaining`
                  : `Redub ${character.segmentIds.length} line${
                      character.segmentIds.length === 1 ? '' : 's'
                    }`
                : 'Redub'}
          </button>
        </div>
      </div>
    </div>
  )
}
