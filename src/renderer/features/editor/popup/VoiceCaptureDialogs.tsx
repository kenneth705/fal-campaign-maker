import { useEffect, useMemo, useState } from 'react'
import { redubVoiceKey, summarizeRedubBatch, type AudioRedubSegment } from '@shared/domain/audio-redub'
import { IpcError } from '@shared/ipc/envelope'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit/Toast'
import { useEditorStore } from '../store/context'
import {
  APPROX_REDUB_COST_PER_LINE_USD,
  isShortForCloning,
  pickCaptureSpan,
  type CaptureSpanSegment
} from '../lib/voiceCapture'

/**
 * The two confirms behind the disassembly review's voice actions.
 *
 * CaptureVoiceDialog: this clip's dialogue stem becomes the character's voice —
 * one explicit confirm that quotes exactly which span will be sampled and what
 * assignments change. When the character already has a voice, capturing REPLACES
 * the assignment (the old voice stays in the Library): `listCharacterVoiceSamples`
 * resolves by earliest surviving assignment, so replacement is only deterministic
 * if the old assignments are removed — which is what "make it their voice" means.
 *
 * FixOtherClipsDialog: voice-CONVERT the character's other tagged lines on this
 * timeline against the captured sample (chatterboxhd speech-to-speech — never a
 * re-synthesis of the script text). Same explicit-choice doctrine as
 * RedubCharacterDialog: the voice and the exact line count are named before
 * anything runs, and results land via the existing redub sweep.
 */

export interface CaptureCharacter {
  id: string
  name: string
}

export function CaptureVoiceDialog({
  projectId,
  character,
  segments,
  stemRevisionId,
  assignedVoices,
  onClose,
  onCaptured
}: {
  projectId: string
  character: CaptureCharacter
  /** This character's tagged segments in THIS clip's disassembly. */
  segments: CaptureSpanSegment[]
  stemRevisionId: string
  /** Voices currently assigned to the character (name + id), for the replace copy. */
  assignedVoices: Array<{ voiceId: string; name: string }>
  onClose: () => void
  onCaptured: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const span = useMemo(() => pickCaptureSpan(segments), [segments])
  const replacing = assignedVoices.length > 0

  const capture = async (): Promise<void> => {
    if (!span) return
    setBusy(true)
    setError(null)
    // Each step is awaited and reported by name — a half-finished capture must
    // say exactly how far it got (spec §12), because a created-but-empty voice
    // is visible in the Library either way.
    let voiceId: string | null = null
    try {
      const created = await ipc.createVoice({
        projectId,
        name: `${character.name} (captured)`,
        description: `Captured from a disassembled clip's dialogue stem (“${truncate(span.text, 80)}”).`
      })
      voiceId = created.voice.voice.id
      await ipc.createVoiceRevisionFromMedia({
        projectId,
        voiceId,
        revisionId: stemRevisionId,
        spanStart: span.startSeconds,
        spanEnd: span.endSeconds
      })
      await ipc.assignVoiceCharacter({ projectId, voiceId, characterId: character.id })
    } catch (cause) {
      setBusy(false)
      setError(
        voiceId === null
          ? message(cause)
          : `${message(cause)} — the voice “${character.name} (captured)” was created and is in Library → Voices; finish or delete it there.`
      )
      return
    }
    // Replacement: with the new assignment in place, drop the old ones so the
    // earliest-assignment-wins rule resolves to the capture. Ordered this way a
    // failure below never leaves the character voiceless.
    const failedUnassign: string[] = []
    for (const previous of assignedVoices) {
      try {
        await ipc.unassignVoiceCharacter({
          projectId,
          voiceId: previous.voiceId,
          characterId: character.id
        })
      } catch {
        failedUnassign.push(previous.name)
      }
    }
    if (failedUnassign.length > 0) {
      toast({
        title: `Captured, but ${failedUnassign.join(', ')} still wins for ${character.name}`,
        detail:
          'The earlier assignment could not be removed, so it still resolves first. Unassign it in Library → Voices.',
        tone: 'error'
      })
    } else {
      toast({
        title: `“${character.name} (captured)” is now ${character.name}’s voice`,
        detail: `Sampled ${span.durationSeconds.toFixed(1)}s from this clip's dialogue stem.`
      })
    }
    onCaptured()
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
        <div className="text-base text-neutral-100">Use this voice for {character.name}</div>
        {error ? <div className="text-xs text-red-300">{error}</div> : null}
        {!span ? (
          <div className="text-xs text-neutral-400">
            None of {character.name}’s segments in this clip has a usable span.
          </div>
        ) : (
          <>
            <div className="rounded-md border border-white/10 bg-black/20 px-2 py-1.5 text-xs text-neutral-300">
              <div className="text-[10px] uppercase tracking-wide text-neutral-500">
                Sample — longest single line
              </div>
              <div className="mt-0.5 leading-snug">“{span.text}”</div>
              <div className="mt-1 tabular-nums text-neutral-500">
                {span.startSeconds.toFixed(1)}s–{span.endSeconds.toFixed(1)}s ·{' '}
                {span.durationSeconds.toFixed(1)}s
                {segments.length > 1
                  ? ` — ${segments.length} tagged lines here; one clean span beats stitched fragments`
                  : ''}
              </div>
            </div>
            {isShortForCloning(span.durationSeconds) ? (
              <div className="rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-1.5 text-xs text-amber-200">
                Under 10 seconds — too short for MiniMax voice cloning. Chatterbox-family
                speech and voice conversion still work with it.
              </div>
            ) : null}
            <div className="text-xs text-neutral-400">
              {replacing ? (
                <>
                  {character.name} already has{' '}
                  <span className="text-neutral-200">
                    {assignedVoices.map(({ name }) => name).join(', ')}
                  </span>{' '}
                  assigned. Capturing creates “{character.name} (captured)” and makes it{' '}
                  {character.name}’s voice — the previous assignment is removed, but the voice
                  itself stays in Library → Voices.
                </>
              ) : (
                <>
                  Creates the voice “{character.name} (captured)” from this clip’s dialogue
                  stem and assigns it to {character.name}.
                </>
              )}
            </div>
          </>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button
            className="rounded-md px-3 py-1.5 text-xs text-neutral-400 hover:bg-white/[0.06]"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            className="glass-panel-raised rounded-md px-4 py-1.5 text-xs disabled:opacity-40"
            disabled={busy || !span}
            onClick={() => void capture()}
          >
            {busy
              ? 'Capturing…'
              : replacing
                ? `Capture and make it ${character.name}’s voice`
                : 'Capture voice'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function FixOtherClipsDialog({
  projectId,
  character,
  /** Segments belonging to THIS clip's disassembly — excluded from the fix scope
   *  (this clip's audio is the sample; it is already right). */
  excludeSegmentIds,
  onClose
}: {
  projectId: string
  character: CaptureCharacter
  excludeSegmentIds: string[]
  onClose: () => void
}) {
  const store = useEditorStore()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scope, setScope] = useState<{
    segmentIds: string[]
    voiceName: string
    sampleRevisionId: string
    redubRows: AudioRedubSegment[]
  } | null>(null)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [{ segments }, { samples }, { redubs }] = await Promise.all([
        ipc.listDialogueSegmentTags({ projectId }),
        ipc.listCharacterVoiceSamples({ projectId }),
        ipc.listAudioRedubs({ projectId })
      ])
      if (cancelled) return
      // Convert only lines that can LAND: segments carried by audio clips on
      // this timeline (the redub sweep places onto those). Project-wide
      // segments with no timeline clip would convert into nowhere.
      const onTimeline = new Set(
        store
          .getState()
          .doc.timeline.clips.flatMap((clip) =>
            clip.kind === 'audio' && (clip.segmentId ?? null) !== null
              ? [clip.segmentId as string]
              : []
          )
      )
      const excluded = new Set(excludeSegmentIds)
      const segmentIds = segments
        .filter(
          (segment) =>
            segment.characterId === character.id &&
            onTimeline.has(segment.id) &&
            !excluded.has(segment.id)
        )
        .map((segment) => segment.id)
      // The character's effective voice, resolved by the SAME server-side rule
      // TTS uses (earliest surviving assignment, preview-preferred sample) —
      // never re-derived here, so the dialog names exactly what would speak.
      const sample = samples.find((row) => row.characterId === character.id)
      if (!sample) {
        setError(
          `${character.name} has no assigned voice with sample audio — capture one from a clip or add one in Library → Voices.`
        )
        setLoaded(true)
        return
      }
      setScope({
        segmentIds,
        redubRows: redubs,
        voiceName: sample.voiceName,
        sampleRevisionId: sample.revisionId
      })
      setLoaded(true)
    })().catch((cause: unknown) => {
      if (!cancelled) {
        setError(message(cause))
        setLoaded(true)
      }
    })
    return () => {
      cancelled = true
    }
    // `character` comes from the opener's state and is stable while mounted.
  }, [store, projectId, character, excludeSegmentIds])

  const summary = useMemo(() => {
    if (!scope) return null
    return summarizeRedubBatch(
      scope.segmentIds,
      scope.redubRows,
      'resemble',
      redubVoiceKey('resemble', { voiceRevisionId: scope.sampleRevisionId })
    )
  }, [scope])

  const start = async (): Promise<void> => {
    if (!scope || !summary || summary.pending === 0) return
    setBusy(true)
    try {
      const result = await ipc.startAudioRedub({
        projectId,
        characterId: character.id,
        engine: 'resemble',
        voiceRevisionId: scope.sampleRevisionId,
        segmentIds: scope.segmentIds,
        redo: false
      })
      const converting = result.total - result.alreadyDone
      toast({
        title: `Converting ${converting} line${converting === 1 ? '' : 's'} to ${scope.voiceName}`,
        detail: 'Converted lines land on the Redub track as the batch finishes.'
      })
      onClose()
    } catch (cause) {
      setBusy(false)
      setError(
        cause instanceof IpcError && cause.code === 'CONFLICT'
          ? 'A redub batch is already running for this project.'
          : message(cause)
      )
    }
  }

  const cost = summary ? summary.pending * APPROX_REDUB_COST_PER_LINE_USD : 0

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/60"
      onPointerDown={onClose}
    >
      <div
        className="glass-panel-raised flex w-[min(26rem,90vw)] flex-col gap-3 rounded-xl p-4 text-sm"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="text-base text-neutral-100">Fix {character.name}’s other clips</div>
        {error ? <div className="text-xs text-red-300">{error}</div> : null}
        {!loaded ? (
          <div className="text-xs text-neutral-400">Checking the timeline…</div>
        ) : scope && summary ? (
          <>
            <div className="text-xs text-neutral-400">
              Voice-converts {character.name}’s other tagged lines on this timeline to{' '}
              <span className="text-neutral-200">{scope.voiceName}</span> (chatterboxhd
              speech-to-speech — the recorded audio is converted, the script text is not
              re-spoken). Results land on the Redub track; originals stay muted for A/B.
            </div>
            <div className="rounded-md border border-white/10 bg-black/20 px-2 py-1.5 text-xs text-neutral-300 tabular-nums">
              {summary.pending} line{summary.pending === 1 ? '' : 's'} to convert
              {summary.done > 0 ? ` · ${summary.done} already converted with this voice` : ''}
              {excludeSegmentIds.length > 0 ? ` · this clip's own lines excluded` : ''}
              <div className="mt-0.5 text-neutral-500">
                Ballpark cost ~${cost.toFixed(2)} (rough estimate, not a quote)
              </div>
            </div>
            {summary.pending === 0 ? (
              <div className="text-xs text-neutral-500">
                Nothing to convert — every tagged line on this timeline already has a take
                with this voice.
              </div>
            ) : null}
          </>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <button
            className="rounded-md px-3 py-1.5 text-xs text-neutral-400 hover:bg-white/[0.06]"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            className="glass-panel-raised rounded-md px-4 py-1.5 text-xs disabled:opacity-40"
            disabled={busy || !scope || !summary || summary.pending === 0}
            onClick={() => void start()}
          >
            {busy ? 'Starting…' : `Convert ${summary?.pending ?? 0} line${summary?.pending === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  )
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
