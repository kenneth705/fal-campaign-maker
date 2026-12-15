import { useEffect, useRef, useState } from 'react'
import type {
  AudioDialogueSegment,
  AudioDisassemblyClipEvidence
} from '@shared/domain/audio-disassembly'
import { effectiveCharacterColor } from '@shared/domain/character-colors'
import {
  TRANSITION_TYPES,
  isMediaClip,
  isVisualClip,
  type AudioClip,
  type ColorCorrection,
  type EditorClip,
  type ImageClip,
  type Mask,
  type TextClip,
  type TransitionType,
  type VideoClip
} from '@shared/editor/document'
import { listEditorFontFamilies } from '../preview-engine/font-loader'
import {
  applyTransitionToCuts,
  audioMixSummary,
  selectedAdjacentCuts,
  uniformTransition,
  type SelectedCut
} from '@shared/editor/multi-edit'
import { applyOp } from '@shared/editor/ops'
import {
  clipDuration,
  clipEnd,
  findAudibleSegmentSibling,
  sortedTrackClips,
  transitionForCut
} from '@shared/editor/query'
import { ipc } from '../../../lib/ipc'
import { mediaUrl } from '../../../lib/mediaUrl'
import { toast } from '../../../ui/kit/Toast'
import { CaptureVoiceDialog, FixOtherClipsDialog } from '../popup/VoiceCaptureDialogs'
import { suggestSegmentSpeaker } from '../lib/segmentSpeakerSuggestion'
import { useProjectStore } from '../../project/projectStore'
import { useEditor, useEditorStore } from '../store/context'
import { documentCoordinator } from '../store/documentCoordinator'
import { formatTimecode } from '../timeline/TimeRuler'

const TRANSITION_LABELS: Record<TransitionType, string> = {
  dissolve: 'Cross dissolve',
  'dip-to-black': 'Dip to black',
  'dip-to-white': 'Dip to white',
  'wipe-left': 'Wipe left',
  'wipe-right': 'Wipe right',
  'wipe-up': 'Wipe up',
  'wipe-down': 'Wipe down'
}

/** Slim properties panel: exactly what the brief allows — trim readouts,
 *  volume (0..1), speed, and the transition on the cut to the next clip. */
export function PropertiesPanel() {
  const doc = useEditor((state) => state.doc)
  const selection = useEditor((state) => state.session.selection)
  const store = useEditorStore()

  const selected = doc.timeline.clips.filter((clip) => selection.has(clip.id))
  const clip = selected.length === 1 ? selected[0] : undefined

  if (!clip) {
    if (selected.length > 1) return <MultiClipSection clips={selected} />
    return <div className="p-3 text-xs text-neutral-500">Select a clip to see its properties.</div>
  }

  return (
    <div className="flex flex-col gap-3 p-3 text-xs">
      <div>
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">Clip</div>
        <div className="mt-0.5 truncate text-sm text-neutral-200">
          {clip.kind === 'placeholder' ? clip.label : clip.id}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 tabular-nums text-neutral-300">
        <div>
          <div className="text-[10px] text-neutral-500">Start</div>
          {formatTimecode(clip.timelineStart, doc.settings.fps)}
        </div>
        <div>
          <div className="text-[10px] text-neutral-500">Duration</div>
          {formatTimecode(clipDuration(clip), doc.settings.fps)}
        </div>
        {isMediaClip(clip) ? (
          <>
            <div>
              <div className="text-[10px] text-neutral-500">Source in</div>
              {formatTimecode(clip.sourceIn, doc.settings.fps)}
            </div>
            <div>
              <div className="text-[10px] text-neutral-500">Source out</div>
              {formatTimecode(clip.sourceOut, doc.settings.fps)}
            </div>
          </>
        ) : null}
      </div>
      {isMediaClip(clip) ? (
        <label className="block">
          <div className="text-[10px] uppercase tracking-wide text-neutral-500">Speed</div>
          <input
            type="number"
            min={0.1}
            max={10}
            step={0.1}
            value={clip.speed}
            onChange={(event) => {
              const speed = Number(event.target.value)
              if (!Number.isFinite(speed) || speed <= 0) return
              // Speed retimes the clip's timeline length — a linked A/V pair
              // must move together or the pair desyncs. ONE undo entry.
              const state = store.getState()
              const members =
                clip.linkId === null
                  ? [clip]
                  : state.doc.timeline.clips.filter(
                      (member) => member.linkId === clip.linkId && isMediaClip(member)
                    )
              // The edit is atomic across the group — a locked member's track
              // refuses the WHOLE change (excluding it would desync the pair).
              const lockedTracks = new Set(
                state.doc.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
              )
              if (members.some((member) => lockedTracks.has(member.trackId))) {
                toast({
                  tone: 'warning',
                  title: 'Speed change refused: a linked clip is on a locked track'
                })
                return
              }
              try {
                if (members.length <= 1) {
                  state.commit({ type: 'setClipProps', clipId: clip.id, speed })
                } else {
                  state.applyExternal((doc) =>
                    members.reduce(
                      (acc, member) =>
                        applyOp(acc, { type: 'setClipProps', clipId: member.id, speed }),
                      doc
                    )
                  )
                }
              } catch (error) {
                toast({
                  tone: 'warning',
                  title: `Speed change refused: ${error instanceof Error ? error.message : String(error)}`
                })
              }
            }}
            className="mt-1 w-20 rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
          />
        </label>
      ) : null}
      {clip.kind === 'audio' ? (
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={clip.pitchPreserve ?? true}
            onChange={(event) =>
              store.getState().commit({
                type: 'setClipProps',
                clipId: clip.id,
                pitchPreserve: event.target.checked
              })
            }
          />
          <span className="text-neutral-300">Preserve pitch when retimed</span>
        </label>
      ) : null}
      {clip.kind === 'video' ? (
        <div className="grid grid-cols-2 gap-2">
          {(['videoFadeIn', 'videoFadeOut'] as const).map((key) => (
            <label key={key} className="block">
              <div className="text-[10px] uppercase tracking-wide text-neutral-500">
                {key === 'videoFadeIn' ? 'Fade from black (s)' : 'Fade to black (s)'}
              </div>
              <input
                type="number"
                min={0}
                step={0.1}
                value={clip[key]}
                onChange={(event) => {
                  const value = Number(event.target.value)
                  if (Number.isFinite(value) && value >= 0) {
                    store.getState().commit({ type: 'setClipProps', clipId: clip.id, [key]: value })
                  }
                }}
                className="mt-1 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
              />
            </label>
          ))}
        </div>
      ) : null}
      {clip.kind === 'text' ? <TextSection clip={clip} /> : null}
      {isVisualClip(clip) ? <ColorSection clip={clip} /> : null}
      {isVisualClip(clip) ? <MasksSection clip={clip} /> : null}
      {/* Transitions only join video|image endpoints (validateDocument) — text is out. */}
      {clip.kind !== 'audio' && clip.kind !== 'text' ? (
        <TransitionSection clipId={clip.id} />
      ) : null}
      {clip.kind === 'audio' ? <AudioMixSection clip={clip} /> : null}
      {/* Stem clips carry a segment; the source video carries the disassembly
          itself — either selection opens the same review. */}
      {clip.kind === 'audio' && clip.segmentId !== null ? (
        <DisassemblyReviewSection
          projectId={doc.projectId}
          query={{ segmentId: clip.segmentId }}
          focusSegmentId={clip.segmentId}
        />
      ) : null}
      {clip.kind === 'video' && isMediaClip(clip) ? (
        <DisassemblyReviewSection
          projectId={doc.projectId}
          query={{ revisionId: clip.source.revisionId }}
          focusSegmentId={null}
        />
      ) : null}
      {clip.kind === 'audio' ? (
        <div className="grid grid-cols-2 gap-2">
          {(['fadeIn', 'fadeOut'] as const).map((key) => (
            <label key={key} className="block">
              <div className="text-[10px] uppercase tracking-wide text-neutral-500">
                {key === 'fadeIn' ? 'Fade in (s)' : 'Fade out (s)'}
              </div>
              <input
                type="number"
                min={0}
                step={0.1}
                value={clip[key]}
                onChange={(event) => {
                  const value = Number(event.target.value)
                  if (Number.isFinite(value) && value >= 0) {
                    store.getState().commit({ type: 'setClipProps', clipId: clip.id, [key]: value })
                  }
                }}
                className="mt-1 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
              />
            </label>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** Multi-select editing: batch edits over session.selection. Volume SETS one
 *  absolute value on every selected audio clip (one transientMany gesture =
 *  one undo entry); mute is a tri-state batch toggle; transitions apply the
 *  same type/duration to every cut BETWEEN adjacent selected video|image
 *  pairs. Per-cut refusals (too short) skip that cut and are counted in the
 *  toast — cuts are independent, unlike linked-speed's atomic group. */
function MultiClipSection({ clips }: { clips: EditorClip[] }) {
  const doc = useEditor((state) => state.doc)
  const selection = useEditor((state) => state.session.selection)
  const store = useEditorStore()
  const muteRef = useRef<HTMLInputElement>(null)
  // One refusal toast per drag gesture — honest without spamming per input event.
  const volumeRefusalToasted = useRef(false)

  const counts = new Map<string, number>()
  for (const clip of clips) counts.set(clip.kind, (counts.get(clip.kind) ?? 0) + 1)
  const breakdown = [...counts.entries()].map(([kind, count]) => `${count} ${kind}`).join(' · ')

  const audioClips = clips.filter((clip): clip is AudioClip => clip.kind === 'audio')
  const summary = audioMixSummary(audioClips)
  const cuts = selectedAdjacentCuts(doc, selection)

  useEffect(() => {
    if (muteRef.current) muteRef.current.indeterminate = summary?.muted === 'mixed'
  }, [summary?.muted])

  const setVolumeAll = (volume: number): void => {
    try {
      store
        .getState()
        .transientMany(
          audioClips.map((clip) => ({ type: 'setClipProps' as const, clipId: clip.id, volume }))
        )
    } catch (error) {
      if (!volumeRefusalToasted.current) {
        volumeRefusalToasted.current = true
        toast({
          tone: 'warning',
          title: `Volume change refused: ${error instanceof Error ? error.message : String(error)}`
        })
      }
    }
  }

  const endVolumeGesture = (): void => {
    volumeRefusalToasted.current = false
    store.getState().endGesture()
  }

  const setMutedAll = (muted: boolean): void => {
    try {
      store
        .getState()
        .applyExternal((current) =>
          audioClips.reduce(
            (acc, clip) => applyOp(acc, { type: 'setClipProps', clipId: clip.id, muted }),
            current
          )
        )
    } catch (error) {
      toast({
        tone: 'warning',
        title: `Mute change refused: ${error instanceof Error ? error.message : String(error)}`
      })
    }
  }

  const volumeMixed = summary !== null && summary.volumeMax - summary.volumeMin > 0.0001

  return (
    <div className="flex flex-col gap-3 p-3 text-xs">
      <div>
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">Selection</div>
        <div className="mt-0.5 text-sm text-neutral-200">{clips.length} clips selected</div>
        <div className="text-[10px] text-neutral-500">{breakdown}</div>
      </div>
      {summary ? (
        <div className="rounded-md border border-white/[0.08] bg-white/[0.03] p-2">
          <div className="text-[10px] uppercase tracking-wide text-neutral-500">
            Audio — {audioClips.length} clip{audioClips.length === 1 ? '' : 's'}
          </div>
          <label className="mt-1 block">
            <div className="flex items-center justify-between text-[10px] text-neutral-500">
              <span>Volume (sets all)</span>
              <span className="tabular-nums text-neutral-400">
                {volumeMixed
                  ? `${Math.round(summary.volumeMin * 100)}–${Math.round(summary.volumeMax * 100)}%`
                  : `${Math.round(summary.volumeMax * 100)}%`}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={summary.volumeMax}
              onChange={(event) => setVolumeAll(Number(event.target.value))}
              onPointerUp={endVolumeGesture}
              onPointerCancel={endVolumeGesture}
              onLostPointerCapture={endVolumeGesture}
              onBlur={endVolumeGesture}
              className="mt-0.5 w-full"
            />
          </label>
          <label className="mt-1 flex items-center gap-2">
            <input
              ref={muteRef}
              type="checkbox"
              checked={summary.muted === 'all'}
              onChange={() => setMutedAll(summary.muted !== 'all')}
            />
            <span className="text-neutral-300">
              {summary.muted === 'all' ? 'Muted — uncheck to unmute all' : 'Mute all'}
            </span>
          </label>
        </div>
      ) : null}
      {cuts.length > 0 ? (
        <MultiTransitionSection
          key={cuts.map((cut) => `${cut.leftClipId}>${cut.rightClipId}`).join('|')}
          cuts={cuts}
        />
      ) : null}
      {summary === null && cuts.length === 0 ? (
        <div className="text-neutral-600">
          Nothing batch-editable here yet — select audio clips (volume, mute) or adjacent
          video/image clips on one track (transitions).
        </div>
      ) : null}
    </div>
  )
}

/** The batch transition editor for the selection's adjacent cuts. Local
 *  type/duration state is keyed by the cut list (parent), so a selection
 *  change resets it; when every cut already agrees the controls prefill. */
function MultiTransitionSection({ cuts }: { cuts: SelectedCut[] }) {
  const doc = useEditor((state) => state.doc)
  const selection = useEditor((state) => state.session.selection)
  const store = useEditorStore()

  const uniform = uniformTransition(
    cuts.map((cut) => transitionForCut(doc, cut.leftClipId, cut.rightClipId))
  )
  const [type, setType] = useState<TransitionType | 'none'>(uniform?.type ?? 'dissolve')
  const [duration, setDuration] = useState(uniform?.duration ?? 0.5)

  const apply = (): void => {
    const state = store.getState()
    // Re-derive from the live doc so a document change since render stays honest.
    let liveCuts = selectedAdjacentCuts(state.doc, selection)
    if (type === 'none') {
      liveCuts = liveCuts.filter(
        (cut) => transitionForCut(state.doc, cut.leftClipId, cut.rightClipId) !== null
      )
    }
    const outcome = applyTransitionToCuts(
      state.doc,
      liveCuts,
      type === 'none' ? null : { type, duration }
    )
    if (outcome.document !== state.doc) state.applyExternal(() => outcome.document)
    const verb = type === 'none' ? 'Removed transitions on' : 'Applied to'
    toast({
      tone: outcome.skipped > 0 ? 'warning' : 'success',
      title: `${verb} ${outcome.applied} cut${outcome.applied === 1 ? '' : 's'}`,
      detail:
        outcome.skipped > 0
          ? `${outcome.skipped} skipped (transition too short for the clip)`
          : undefined
    })
  }

  return (
    <div className="rounded-md border border-white/[0.08] bg-white/[0.03] p-2">
      <div className="text-[10px] uppercase tracking-wide text-neutral-500">
        Transitions — {cuts.length} cut{cuts.length === 1 ? '' : 's'} between selected clips
      </div>
      <div className="mt-1 flex items-center gap-2">
        <select
          className="min-w-0 flex-1 rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-xs [&>option]:bg-neutral-900"
          value={type}
          onChange={(event) => setType(event.target.value as TransitionType | 'none')}
        >
          <option value="none">None (remove)</option>
          {TRANSITION_TYPES.map((candidate) => (
            <option key={candidate} value={candidate}>
              {TRANSITION_LABELS[candidate]}
            </option>
          ))}
        </select>
        {type !== 'none' ? (
          <input
            type="number"
            min={0.05}
            step={0.05}
            value={duration}
            onChange={(event) => {
              const next = Number(event.target.value)
              if (Number.isFinite(next) && next > 0) setDuration(next)
            }}
            className="w-16 rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
            title="Duration (seconds)"
          />
        ) : null}
        <button
          type="button"
          onClick={apply}
          className="rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-[11px] text-neutral-200 hover:bg-white/[0.1]"
        >
          Apply
        </button>
      </div>
    </div>
  )
}

/** Volume + mute for an audio clip. Muting a clip previously had NO UI at all
 *  (only redub/disassembly set it programmatically), so a muted original looked
 *  identical to a live clip and its volume slider silently did nothing audible
 *  — the reported "can't adjust volume after redub". The section labels the
 *  muted state, offers the toggle, and points at the audible same-segment take
 *  (redub places one on another track) with an explicit select — never a magic
 *  cross-clip edit. */
function AudioMixSection({ clip }: { clip: AudioClip }) {
  const doc = useEditor((state) => state.doc)
  const store = useEditorStore()
  const sibling = clip.muted ? findAudibleSegmentSibling(doc, clip) : null
  return (
    <div className="flex flex-col gap-2">
      <label className={`block ${clip.muted ? 'opacity-60' : ''}`}>
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">
          Volume ({Math.round(clip.volume * 100)}%)
          {clip.muted ? (
            <span className="ml-1 normal-case text-amber-400">— muted, not audible</span>
          ) : null}
        </div>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={clip.volume}
          onChange={(event) =>
            store.getState().transient({
              type: 'setClipProps',
              clipId: clip.id,
              volume: Number(event.target.value)
            })
          }
          onPointerUp={() => store.getState().endGesture()}
          onPointerCancel={() => store.getState().endGesture()}
          onLostPointerCapture={() => store.getState().endGesture()}
          onKeyUp={() => store.getState().endGesture()}
          onBlur={() => store.getState().endGesture()}
          className="mt-1 w-full"
        />
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={clip.muted}
          onChange={(event) =>
            store.getState().commit({
              type: 'setClipProps',
              clipId: clip.id,
              muted: event.target.checked
            })
          }
        />
        <span className="text-neutral-300">Mute clip</span>
      </label>
      {sibling ? (
        <div className="rounded border border-amber-400/30 bg-amber-400/10 p-2 text-amber-200">
          The audible take of this line is on “{sibling.track.name}”.
          <button
            type="button"
            className="ml-2 rounded border border-amber-400/40 px-1.5 py-0.5 text-amber-100 hover:bg-amber-400/20"
            onClick={() => store.getState().select([sibling.clip.id])}
          >
            Select it
          </button>
        </div>
      ) : null}
    </div>
  )
}

/** Every dialogue segment a disassembly produced, with the script evidence
 *  behind the speaker guess: what the screenplay says is spoken, who thinks the
 *  inner voice, which entities are tagged. Tagging goes through the project
 *  command (undoable via the project stack); the panel refetches when the
 *  project snapshot changes, which covers undo/redo of the tag.
 *
 *  Unmatched segments are shown AS unmatched with a suggestion the user has to
 *  accept — nothing here writes a guess on its own (spec §12). */
function DisassemblyReviewSection({
  projectId,
  query,
  focusSegmentId
}: {
  projectId: string
  query: { segmentId: string } | { revisionId: string }
  focusSegmentId: string | null
}) {
  const editorStore = useEditorStore()
  const snapshot = useProjectStore((state) => state.snapshot)
  const [segments, setSegments] = useState<AudioDialogueSegment[]>([])
  const [evidence, setEvidence] = useState<AudioDisassemblyClipEvidence | null>(null)
  const [stemRevisionId, setStemRevisionId] = useState<string | null>(null)
  const [characters, setCharacters] = useState<
    Array<{ id: string; name: string; color: string | null }>
  >([])
  const [assignedVoices, setAssignedVoices] = useState<
    Array<{ voiceId: string; name: string; assignedCharacterIds: string[] }>
  >([])
  // Voice assignments are not project commands, so the snapshot never moves for
  // them — a manual tick refetches after a capture.
  const [voicesTick, setVoicesTick] = useState(0)
  const [captureFor, setCaptureFor] = useState<{ id: string; name: string } | null>(null)
  const [fixFor, setFixFor] = useState<{ id: string; name: string } | null>(null)
  const key = 'segmentId' in query ? query.segmentId : query.revisionId

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [result, entities, { voices }] = await Promise.all([
          ipc.getAudioDisassembly({ projectId, ...query }),
          ipc.listEntities({ projectId, type: 'character' }),
          ipc.listVoices({ projectId })
        ])
        if (cancelled) return
        setSegments(result.segments)
        setEvidence(result.clipEvidence)
        setStemRevisionId(result.stemRevisionIds.dialogue)
        setCharacters(
          entities.entities.map(({ entity }) => ({
            id: entity.id,
            name: entity.name,
            color: entity.color
          }))
        )
        setAssignedVoices(
          voices.map(({ voice }) => ({
            voiceId: voice.id,
            name: voice.name,
            assignedCharacterIds: voice.assignedCharacterIds
          }))
        )
      } catch {
        if (!cancelled) {
          setSegments([])
          setEvidence(null)
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // `query` is a fresh object each render; `key` is its stable identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, key, snapshot, voicesTick])

  if (segments.length === 0) return null

  const setCharacter = (segment: AudioDialogueSegment, characterId: string | null): void => {
    const previous = segment.characterId
    if (characterId === previous) return
    const applyCharacter = async (next: string | null): Promise<void> => {
      await ipc.projectCommand({
        projectId,
        command: { type: 'audioSegment.setCharacter', segmentId: segment.id, characterId: next }
      })
      await useProjectStore.getState().refresh()
    }
    void documentCoordinator
      .semantic(
        { projectId, documentId: editorStore.getState().documentId },
        {
          redo: () => applyCharacter(characterId),
          undo: () => applyCharacter(previous)
        }
      )
      .then(() =>
        setSegments((current) =>
          current.map((item) => (item.id === segment.id ? { ...item, characterId } : item))
        )
      )
      .catch((error: unknown) =>
        toast({
          title: 'Could not tag the segment',
          detail: error instanceof Error ? error.message : String(error),
          tone: 'error'
        })
      )
  }

  const untagged = segments.filter((segment) => segment.characterId === null).length

  return (
    <div className="rounded-md border border-white/[0.08] bg-white/[0.03] p-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">
          Dialogue segments
        </div>
        <div className="text-[10px] text-neutral-500">
          {untagged > 0
            ? `${untagged} of ${segments.length} untagged`
            : `${segments.length} tagged`}
        </div>
      </div>

      {evidence ? <ClipEvidenceBlock evidence={evidence} /> : null}

      <div className="mt-2 space-y-2">
        {segments.map((segment) => (
          <SegmentRow
            key={segment.id}
            projectId={projectId}
            segment={segment}
            characters={characters}
            evidence={evidence}
            stemRevisionId={stemRevisionId}
            focused={segment.id === focusSegmentId}
            onSetCharacter={setCharacter}
          />
        ))}
      </div>

      {stemRevisionId ? (
        <VoiceCaptureBlock
          segments={segments}
          characters={characters}
          assignedVoices={assignedVoices}
          onCapture={setCaptureFor}
          onFix={setFixFor}
        />
      ) : null}

      {/* Overlays are "mounted = open" — render only while active. */}
      {captureFor && stemRevisionId ? (
        <CaptureVoiceDialog
          projectId={projectId}
          character={captureFor}
          segments={segments
            .filter((segment) => segment.characterId === captureFor.id)
            .map(({ id, text, startSeconds, endSeconds }) => ({
              id,
              text,
              startSeconds,
              endSeconds
            }))}
          stemRevisionId={stemRevisionId}
          assignedVoices={assignedVoices
            .filter(({ assignedCharacterIds }) => assignedCharacterIds.includes(captureFor.id))
            .map(({ voiceId, name }) => ({ voiceId, name }))}
          onClose={() => setCaptureFor(null)}
          onCaptured={() => {
            setCaptureFor(null)
            setVoicesTick((tick) => tick + 1)
          }}
        />
      ) : null}
      {fixFor ? (
        <FixOtherClipsDialog
          projectId={projectId}
          character={fixFor}
          excludeSegmentIds={segments.map(({ id }) => id)}
          onClose={() => setFixFor(null)}
        />
      ) : null}
    </div>
  )
}

/** One row per character with tagged lines in this clip: capture their voice
 *  from the stem, and — once they have any assigned voice — convert their other
 *  lines to it. Both actions sit behind explicit confirms. */
function VoiceCaptureBlock({
  segments,
  characters,
  assignedVoices,
  onCapture,
  onFix
}: {
  segments: AudioDialogueSegment[]
  characters: Array<{ id: string; name: string; color: string | null }>
  assignedVoices: Array<{ voiceId: string; name: string; assignedCharacterIds: string[] }>
  onCapture: (character: { id: string; name: string }) => void
  onFix: (character: { id: string; name: string }) => void
}) {
  const tagged = characters.filter((character) =>
    segments.some((segment) => segment.characterId === character.id)
  )
  if (tagged.length === 0) return null
  return (
    <div className="mt-2 space-y-1 rounded border border-white/[0.06] bg-black/20 p-1.5">
      <div className="text-[10px] uppercase tracking-wide text-neutral-500">Voice capture</div>
      {tagged.map((character) => {
        const hasVoice = assignedVoices.some(({ assignedCharacterIds }) =>
          assignedCharacterIds.includes(character.id)
        )
        return (
          <div key={character.id} className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-[11px] text-neutral-300">
              {character.name}
            </span>
            <button
              type="button"
              onClick={() => onCapture(character)}
              className="shrink-0 rounded border border-white/[0.08] px-1.5 py-px text-[10px] text-neutral-300 hover:bg-white/[0.06]"
            >
              Use this voice for {character.name}
            </button>
            <button
              type="button"
              disabled={!hasVoice}
              title={
                hasVoice
                  ? undefined
                  : `${character.name} has no assigned voice yet — capture one first.`
              }
              onClick={() => onFix(character)}
              className="shrink-0 rounded border border-white/[0.08] px-1.5 py-px text-[10px] text-neutral-300 hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40"
            >
              Fix other clips
            </button>
          </div>
        )
      })}
    </div>
  )
}

/** The screenplay side of the clip, verbatim — the thing the speaker guess was
 *  made from, so the user can check it rather than trust it. */
function ClipEvidenceBlock({ evidence }: { evidence: AudioDisassemblyClipEvidence }) {
  const tags = evidence.entityTags.filter((tag) => tag.entityType === 'character')
  if (!evidence.dialogue && !evidence.monologue && tags.length === 0) return null
  return (
    <div className="mt-2 space-y-1 rounded border border-white/[0.06] bg-black/20 p-1.5">
      <div className="text-[10px] uppercase tracking-wide text-neutral-500">Script says</div>
      {evidence.dialogue ? (
        <div className="whitespace-pre-wrap text-[11px] leading-snug text-neutral-300">
          {evidence.dialogue}
        </div>
      ) : (
        <div className="text-[11px] text-neutral-500">No dialogue written for this clip.</div>
      )}
      {evidence.monologue ? (
        <div className="whitespace-pre-wrap text-[11px] leading-snug text-neutral-400">
          <span className="text-neutral-500">Inner voice — </span>
          {evidence.monologue}
        </div>
      ) : null}
      {tags.length > 0 ? (
        <div className="flex flex-wrap gap-1 pt-0.5">
          {tags.map((tag) => (
            <span
              key={`${tag.name}:${tag.entityId ?? 'unlinked'}`}
              className="rounded-full border border-white/[0.08] px-1.5 py-px text-[10px] text-neutral-400"
            >
              {tag.name}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function SegmentRow({
  projectId,
  segment,
  characters,
  evidence,
  stemRevisionId,
  focused,
  onSetCharacter
}: {
  projectId: string
  segment: AudioDialogueSegment
  characters: Array<{ id: string; name: string; color: string | null }>
  evidence: AudioDisassemblyClipEvidence | null
  stemRevisionId: string | null
  focused: boolean
  onSetCharacter: (segment: AudioDialogueSegment, characterId: string | null) => void
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const tagged = segment.characterId
    ? (characters.find((candidate) => candidate.id === segment.characterId) ?? null)
    : null
  const suggestion = tagged ? null : suggestSegmentSpeaker(evidence, characters)

  /** Play only this segment's span of the shared stem: seek, then stop at the
   *  end. The media protocol already serves Range, so no new IPC is needed. */
  const playSpan = (): void => {
    const element = audioRef.current
    if (!element) return
    element.currentTime = segment.startSeconds
    const stopAtEnd = (): void => {
      if (element.currentTime >= segment.endSeconds) {
        element.pause()
        element.removeEventListener('timeupdate', stopAtEnd)
      }
    }
    element.addEventListener('timeupdate', stopAtEnd)
    void element.play().catch(() => element.removeEventListener('timeupdate', stopAtEnd))
  }

  return (
    <div
      className={`rounded border p-1.5 ${
        focused ? 'border-white/20 bg-white/[0.04]' : 'border-white/[0.06]'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 text-[11px] leading-snug text-neutral-200">
          “{segment.text}”
        </div>
        {stemRevisionId ? (
          <>
            <button
              type="button"
              onClick={playSpan}
              className="shrink-0 rounded border border-white/[0.08] px-1.5 py-px text-[10px] text-neutral-300 hover:bg-white/[0.06]"
            >
              Listen
            </button>
            <audio ref={audioRef} src={mediaUrl(projectId, stemRevisionId)} preload="none" />
          </>
        ) : null}
      </div>
      <div className="mt-1 flex items-center gap-1.5 text-[10px] text-neutral-500">
        <span>{segment.speakerKey}</span>
        <span>·</span>
        <span>
          {segment.startSeconds.toFixed(1)}s–{segment.endSeconds.toFixed(1)}s
        </span>
        {tagged ? (
          <span
            className="ml-auto h-2 w-2 rounded-full"
            style={{ backgroundColor: effectiveCharacterColor(tagged) }}
            title="Timeline color (set in Library → Characters)"
          />
        ) : (
          <span className="ml-auto text-amber-400/80">Unmatched</span>
        )}
      </div>
      {suggestion ? (
        <button
          type="button"
          onClick={() => onSetCharacter(segment, suggestion.characterId)}
          className="mt-1 w-full rounded border border-amber-400/30 bg-amber-400/[0.06] px-1.5 py-1 text-left text-[10px] text-amber-200/90 hover:bg-amber-400/[0.12]"
        >
          Looks like {suggestion.characterName} — {suggestion.reason}. Assign?
        </button>
      ) : null}
      <select
        aria-label="Character"
        className="mt-1 w-full rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-xs [&>option]:bg-neutral-900"
        value={segment.characterId ?? ''}
        onChange={(event) =>
          onSetCharacter(segment, event.target.value === '' ? null : event.target.value)
        }
      >
        <option value="">Untagged</option>
        {characters.map((character) => (
          <option key={character.id} value={character.id}>
            {character.name}
          </option>
        ))}
      </select>
    </div>
  )
}

/** Transition on the cut FROM the selected clip TO its adjacent next clip.
 *  Writes the per-cut object — a half-declared transition is unrepresentable. */
function TransitionSection({ clipId }: { clipId: string }) {
  const doc = useEditor((state) => state.doc)
  const store = useEditorStore()

  const clip = doc.timeline.clips.find((candidate) => candidate.id === clipId)
  if (!clip) return null
  const siblings = sortedTrackClips(doc, clip.trackId).filter((c) => c.kind !== 'audio')
  const index = siblings.findIndex((candidate) => candidate.id === clipId)
  const next = index >= 0 ? siblings[index + 1] : undefined
  const adjacent =
    next !== undefined &&
    Math.abs(next.timelineStart - clipEnd(clip)) < 0.05 &&
    clip.kind !== 'placeholder' &&
    next.kind !== 'placeholder'
  const transition = next ? transitionForCut(doc, clipId, next.id) : null

  const write = (type: TransitionType | 'none', duration: number): void => {
    if (!next) return
    try {
      store.getState().commit({
        type: 'setTransition',
        trackId: clip.trackId,
        leftClipId: clipId,
        rightClipId: next.id,
        transition: type === 'none' ? null : { type, duration }
      })
    } catch {
      // refused (too short / not adjacent anymore) — leave as-is
    }
  }

  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-neutral-500">Transition to next</div>
      {!adjacent ? (
        <div className="mt-1 text-neutral-600">
          {next ? 'Clips must touch to add a transition.' : 'No following clip on this track.'}
        </div>
      ) : (
        <div className="mt-1 flex items-center gap-2">
          <select
            className="min-w-0 flex-1 rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-xs [&>option]:bg-neutral-900"
            value={transition?.type ?? 'none'}
            onChange={(event) =>
              write(event.target.value as TransitionType | 'none', transition?.duration ?? 0.5)
            }
          >
            <option value="none">None</option>
            {TRANSITION_TYPES.map((type) => (
              <option key={type} value={type}>
                {TRANSITION_LABELS[type]}
              </option>
            ))}
          </select>
          {transition ? (
            <input
              type="number"
              min={0.05}
              step={0.05}
              value={transition.duration}
              onChange={(event) => {
                const duration = Number(event.target.value)
                if (Number.isFinite(duration) && duration > 0) write(transition.type, duration)
              }}
              className="w-16 rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
              title="Duration (seconds)"
            />
          ) : null}
        </div>
      )}
    </div>
  )
}

const NEUTRAL_COLOR: ColorCorrection = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
  tint: 0,
  exposure: 0,
  highlights: 0,
  shadows: 0
}

const COLOR_FIELDS: Array<{ key: keyof ColorCorrection; label: string }> = [
  { key: 'brightness', label: 'Brightness' },
  { key: 'contrast', label: 'Contrast' },
  { key: 'saturation', label: 'Saturation' },
  { key: 'exposure', label: 'Exposure' },
  { key: 'temperature', label: 'Temperature' },
  { key: 'tint', label: 'Tint' },
  { key: 'shadows', label: 'Shadows' },
  { key: 'highlights', label: 'Highlights' }
]

/** W10 color correction: -100..100 sliders over the clip's colorCorrection.
 *  Drags run through the transient/gestureBase discipline — one undo entry per
 *  slider gesture; Reset commits a null (clears the whole correction). */
function ColorSection({ clip }: { clip: VideoClip | ImageClip }) {
  const store = useEditorStore()
  // Read defensively: in-memory docs without a zod round-trip omit v2 defaults.
  const color = clip.colorCorrection ?? null
  const active = color !== null

  const setField = (key: keyof ColorCorrection, value: number, kind: 'transient' | 'commit') => {
    const next = { ...(color ?? NEUTRAL_COLOR), [key]: value }
    try {
      store.getState()[kind]({ type: 'setColorCorrection', clipId: clip.id, colorCorrection: next })
    } catch {
      // op refused — leave the slider where the doc is
    }
  }

  return (
    <div className="rounded-md border border-white/[0.08] bg-white/[0.03] p-2">
      <div className="flex items-center justify-between">
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">Color</div>
        {active ? (
          <button
            className="text-[10px] text-neutral-400 hover:text-neutral-200"
            onClick={() => {
              try {
                store
                  .getState()
                  .commit({ type: 'setColorCorrection', clipId: clip.id, colorCorrection: null })
              } catch {
                // op refused
              }
            }}
          >
            Reset
          </button>
        ) : null}
      </div>
      <div className="mt-1 flex flex-col gap-1.5">
        {COLOR_FIELDS.map(({ key, label }) => {
          const value = color?.[key] ?? 0
          return (
            <label key={key} className="block">
              <div className="flex items-center justify-between text-[10px] text-neutral-500">
                <span>{label}</span>
                <span className="tabular-nums text-neutral-400">{Math.round(value)}</span>
              </div>
              <input
                type="range"
                min={-100}
                max={100}
                step={1}
                value={value}
                onChange={(event) => setField(key, Number(event.target.value), 'transient')}
                onPointerUp={() => store.getState().endGesture()}
                onBlur={() => store.getState().endGesture()}
                onDoubleClick={() => setField(key, 0, 'commit')}
                className="mt-0.5 w-full"
              />
            </label>
          )
        })}
      </div>
    </div>
  )
}

const MASK_KIND_LABELS: Record<Mask['type'], string> = {
  rectangle: 'Rectangle',
  ellipse: 'Ellipse',
  freeform: 'Freeform'
}

/** W10e masks: one active mask per clip (renderer parity with upstream's
 *  masks[0]). Add/remove/invert and numeric geometry commit directly; the
 *  feather slider runs the transient/gestureBase discipline. Percent fields
 *  are fractions of the FRAME (feather: of frame height — the wasm-pixel
 *  conversion lives in mask-render, not here). */
function MasksSection({ clip }: { clip: VideoClip | ImageClip }) {
  const doc = useEditor((state) => state.doc)
  const store = useEditorStore()
  // Read defensively: in-memory docs without a zod round-trip omit v2 defaults.
  const masks = clip.masks ?? []
  const mask = masks[0] ?? null

  const write = (nextMasks: Mask[], kind: 'transient' | 'commit') => {
    try {
      store.getState()[kind]({ type: 'setClipMasks', clipId: clip.id, masks: nextMasks })
    } catch {
      // op refused — leave the controls where the doc is
    }
  }
  const patch = (changes: Partial<Mask>, kind: 'transient' | 'commit' = 'commit') => {
    if (!mask) return
    write(
      masks.map((candidate) =>
        candidate.id === mask.id ? ({ ...candidate, ...changes } as Mask) : candidate
      ),
      kind
    )
  }

  const addMask = (type: 'rectangle' | 'ellipse' | 'freeform') => {
    if (type === 'freeform') {
      write(
        [
          {
            id: crypto.randomUUID(),
            type,
            centerX: 0.5,
            centerY: 0.5,
            rotation: 0,
            scale: 1,
            feather: 0,
            inverted: false,
            closed: true,
            points: [
              [-0.25, -0.25],
              [0.25, -0.25],
              [0.25, 0.25],
              [-0.25, 0.25]
            ].map(([x, y]) => ({
              id: crypto.randomUUID(),
              x: x!,
              y: y!,
              inX: 0,
              inY: 0,
              outX: 0,
              outY: 0
            }))
          }
        ],
        'commit'
      )
      return
    }
    // Square-by-default like upstream: 0.6 of the frame's short side.
    const { width: docWidth, height: docHeight } = doc.settings
    const side = Math.min(docWidth, docHeight) * 0.6
    write(
      [
        {
          id: globalThis.crypto.randomUUID(),
          type,
          centerX: 0.5,
          centerY: 0.5,
          width: side / docWidth,
          height: side / docHeight,
          rotation: 0,
          feather: 0,
          inverted: false
        }
      ],
      'commit'
    )
  }

  const numberField = (
    label: string,
    value: number,
    onCommit: (next: number) => void,
    options: { min?: number; max?: number; step?: number; scale?: number } = {}
  ) => {
    const scale = options.scale ?? 1
    return (
      <label key={label} className="block">
        <div className="text-[10px] text-neutral-500">{label}</div>
        <input
          type="number"
          min={options.min}
          max={options.max}
          step={options.step ?? 1}
          value={Math.round(value * scale * 100) / 100}
          onChange={(event) => {
            const next = Number(event.target.value)
            if (Number.isFinite(next)) onCommit(next / scale)
          }}
          className="mt-0.5 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1"
        />
      </label>
    )
  }

  return (
    <div className="rounded-md border border-white/[0.08] bg-white/[0.03] p-2">
      <div className="flex items-center justify-between">
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">
          Mask{mask ? ` — ${MASK_KIND_LABELS[mask.type]}` : ''}
        </div>
        {mask ? (
          <button
            className="text-[10px] text-neutral-400 hover:text-neutral-200"
            // Remove only the ACTIVE mask — schema-valid sibling masks survive
            // (the next one becomes active), matching the drag edits.
            onClick={() => write(masks.slice(1), 'commit')}
          >
            Remove
          </button>
        ) : null}
      </div>
      {!mask ? (
        <div className="mt-1 flex gap-2">
          {(['rectangle', 'ellipse', 'freeform'] as const).map((type) => (
            <button
              key={type}
              className="rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-[11px] text-neutral-300 hover:bg-white/[0.1]"
              onClick={() => addMask(type)}
            >
              + {MASK_KIND_LABELS[type]}
            </button>
          ))}
        </div>
      ) : (
        <div className="mt-1 flex flex-col gap-1.5">
          {mask.type === 'freeform' && (
            <div className="text-[11px] text-neutral-400">
              Drag points in the preview. Double-click the outline to add a point; select a point
              for curve or removal controls.
              <label className="mt-1 flex gap-2">
                <input
                  type="checkbox"
                  checked={mask.closed ?? true}
                  onChange={(event) => patch({ closed: event.target.checked })}
                />
                Closed path
              </label>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            {numberField(
              'X (%)',
              mask.centerX ?? 0.5,
              (v) => patch({ centerX: Math.min(1, Math.max(0, v)) }),
              { min: 0, max: 100, scale: 100 }
            )}
            {numberField(
              'Y (%)',
              mask.centerY ?? 0.5,
              (v) => patch({ centerY: Math.min(1, Math.max(0, v)) }),
              { min: 0, max: 100, scale: 100 }
            )}
            {mask.type !== 'freeform' ? (
              <>
                {numberField(
                  'Width (%)',
                  mask.width,
                  (v) => patch({ width: Math.min(1, Math.max(0.01, v)) }),
                  { min: 1, max: 100, scale: 100 }
                )}
                {numberField(
                  'Height (%)',
                  mask.height,
                  (v) => patch({ height: Math.min(1, Math.max(0.01, v)) }),
                  { min: 1, max: 100, scale: 100 }
                )}
              </>
            ) : (
              numberField(
                'Scale (%)',
                mask.scale ?? 1,
                (v) => patch({ scale: Math.max(0.01, v) }),
                { min: 1, scale: 100 }
              )
            )}
            {numberField(
              'Rotation (°)',
              mask.rotation ?? 0,
              (v) => patch({ rotation: ((v % 360) + 360) % 360 }),
              { min: 0, max: 360 }
            )}
          </div>
          <label className="block">
            <div className="flex items-center justify-between text-[10px] text-neutral-500">
              <span>Feather</span>
              <span className="tabular-nums text-neutral-400">
                {Math.round((mask.feather ?? 0) * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={0.5}
              step={0.005}
              value={mask.feather ?? 0}
              onChange={(event) => patch({ feather: Number(event.target.value) }, 'transient')}
              onPointerUp={() => store.getState().endGesture()}
              onPointerCancel={() => store.getState().endGesture()}
              onLostPointerCapture={() => store.getState().endGesture()}
              onBlur={() => store.getState().endGesture()}
              onDoubleClick={() => patch({ feather: 0 }, 'commit')}
              className="mt-0.5 w-full"
            />
          </label>
          <label className="flex items-center gap-2 text-[11px] text-neutral-300">
            <input
              type="checkbox"
              checked={mask.inverted ?? false}
              onChange={(event) => patch({ inverted: event.target.checked }, 'commit')}
            />
            Invert
          </label>
        </div>
      )}
    </div>
  )
}

/** W10 text clip editor: content, typography, background, position. Content
 *  typing runs transient (one undo entry per focus session, ended on blur);
 *  discrete controls commit directly. Style patches: the reducer shallow-
 *  merges style, so nested `background` edits always send the whole object. */
function TextSection({ clip }: { clip: TextClip }) {
  const store = useEditorStore()
  const [families, setFamilies] = useState<string[]>([])

  useEffect(() => {
    let cancelled = false
    void listEditorFontFamilies()
      .then((names) => {
        if (!cancelled) setFamilies(names)
      })
      .catch(() => {
        if (!cancelled) setFamilies([clip.style.fontFamily])
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const patchStyle = (style: Partial<TextClip['style']>): void => {
    try {
      store.getState().commit({ type: 'setTextProps', clipId: clip.id, style })
    } catch {
      // op refused
    }
  }

  const controlClass = 'mt-1 w-full rounded border border-white/[0.08] bg-white/[0.06] px-2 py-1'

  return (
    <div className="rounded-md border border-white/[0.08] bg-white/[0.03] p-2">
      <div className="flex items-center justify-between">
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">Text</div>
        <select
          value={clip.role}
          onChange={(event) => {
            try {
              store.getState().commit({
                type: 'setTextProps',
                clipId: clip.id,
                role: event.target.value as 'title' | 'caption'
              })
            } catch {
              // op refused
            }
          }}
          className="rounded border border-white/[0.08] bg-white/[0.06] px-1 py-0.5 text-[10px] [&>option]:bg-neutral-900"
        >
          <option value="title">Title</option>
          <option value="caption">Caption</option>
        </select>
      </div>
      <textarea
        value={clip.content}
        rows={2}
        placeholder="Text…"
        onChange={(event) => {
          try {
            store
              .getState()
              .transient({ type: 'setTextProps', clipId: clip.id, content: event.target.value })
          } catch {
            // op refused
          }
        }}
        onBlur={() => store.getState().endGesture()}
        className={`${controlClass} resize-y font-medium`}
      />
      <div className="mt-2 grid grid-cols-2 gap-2">
        <label className="col-span-2 block">
          <div className="text-[10px] text-neutral-500">Font</div>
          <select
            value={clip.style.fontFamily}
            onChange={(event) => patchStyle({ fontFamily: event.target.value })}
            className={`${controlClass} [&>option]:bg-neutral-900`}
          >
            {families.includes(clip.style.fontFamily) ? null : (
              <option value={clip.style.fontFamily}>{clip.style.fontFamily}</option>
            )}
            {families.map((family) => (
              <option key={family} value={family}>
                {family}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <div className="text-[10px] text-neutral-500">Size (px)</div>
          <input
            type="number"
            min={4}
            step={1}
            value={clip.style.fontSize}
            onChange={(event) => {
              const fontSize = Number(event.target.value)
              if (Number.isFinite(fontSize) && fontSize > 0) patchStyle({ fontSize })
            }}
            className={controlClass}
          />
        </label>
        <label className="block">
          <div className="text-[10px] text-neutral-500">Color</div>
          <input
            type="color"
            value={clip.style.color}
            onChange={(event) => patchStyle({ color: event.target.value })}
            className="mt-1 h-7 w-full rounded border border-white/[0.08] bg-white/[0.06]"
          />
        </label>
        <div className="flex items-end gap-3 pb-1">
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={clip.style.fontWeight === 'bold'}
              onChange={(event) =>
                patchStyle({ fontWeight: event.target.checked ? 'bold' : 'normal' })
              }
            />
            <span className="font-bold">B</span>
          </label>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={clip.style.italic}
              onChange={(event) => patchStyle({ italic: event.target.checked })}
            />
            <span className="italic">I</span>
          </label>
        </div>
        <label className="block">
          <div className="text-[10px] text-neutral-500">Align</div>
          <select
            value={clip.style.align}
            onChange={(event) =>
              patchStyle({ align: event.target.value as 'left' | 'center' | 'right' })
            }
            className={`${controlClass} [&>option]:bg-neutral-900`}
          >
            <option value="left">Left</option>
            <option value="center">Center</option>
            <option value="right">Right</option>
          </select>
        </label>
        <label className="block">
          <div className="text-[10px] text-neutral-500">Letter spacing</div>
          <input
            type="number"
            step={0.5}
            value={clip.style.letterSpacing}
            onChange={(event) => {
              const letterSpacing = Number(event.target.value)
              if (Number.isFinite(letterSpacing)) patchStyle({ letterSpacing })
            }}
            className={controlClass}
          />
        </label>
        <label className="block">
          <div className="text-[10px] text-neutral-500">Line height</div>
          <input
            type="number"
            min={0.5}
            step={0.1}
            value={clip.style.lineHeight}
            onChange={(event) => {
              const lineHeight = Number(event.target.value)
              if (Number.isFinite(lineHeight) && lineHeight > 0) patchStyle({ lineHeight })
            }}
            className={controlClass}
          />
        </label>
        <label className="block">
          <div className="text-[10px] text-neutral-500">Position X (0–1)</div>
          <input
            type="number"
            min={0}
            max={1}
            step={0.01}
            value={clip.position.x}
            onChange={(event) => {
              const x = Number(event.target.value)
              if (Number.isFinite(x) && x >= 0 && x <= 1) {
                try {
                  store.getState().commit({
                    type: 'setTextProps',
                    clipId: clip.id,
                    position: { x, y: clip.position.y }
                  })
                } catch {
                  // op refused
                }
              }
            }}
            className={controlClass}
          />
        </label>
        <label className="block">
          <div className="text-[10px] text-neutral-500">Position Y (0–1)</div>
          <input
            type="number"
            min={0}
            max={1}
            step={0.01}
            value={clip.position.y}
            onChange={(event) => {
              const y = Number(event.target.value)
              if (Number.isFinite(y) && y >= 0 && y <= 1) {
                try {
                  store.getState().commit({
                    type: 'setTextProps',
                    clipId: clip.id,
                    position: { x: clip.position.x, y }
                  })
                } catch {
                  // op refused
                }
              }
            }}
            className={controlClass}
          />
        </label>
      </div>
      <div className="mt-2 border-t border-white/[0.06] pt-2">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={clip.style.background.enabled}
            onChange={(event) =>
              patchStyle({
                background: { ...clip.style.background, enabled: event.target.checked }
              })
            }
          />
          <span className="text-[10px] uppercase tracking-wide text-neutral-500">Background</span>
        </label>
        {clip.style.background.enabled ? (
          <div className="mt-1 grid grid-cols-2 gap-2">
            <label className="block">
              <div className="text-[10px] text-neutral-500">Color</div>
              <input
                type="color"
                value={clip.style.background.color}
                onChange={(event) =>
                  patchStyle({
                    background: { ...clip.style.background, color: event.target.value }
                  })
                }
                className="mt-1 h-7 w-full rounded border border-white/[0.08] bg-white/[0.06]"
              />
            </label>
            <label className="block">
              <div className="text-[10px] text-neutral-500">Corner radius</div>
              <input
                type="number"
                min={0}
                step={1}
                value={clip.style.background.cornerRadius}
                onChange={(event) => {
                  const cornerRadius = Number(event.target.value)
                  if (Number.isFinite(cornerRadius) && cornerRadius >= 0) {
                    patchStyle({ background: { ...clip.style.background, cornerRadius } })
                  }
                }}
                className={controlClass}
              />
            </label>
            <label className="block">
              <div className="text-[10px] text-neutral-500">Padding X</div>
              <input
                type="number"
                min={0}
                step={1}
                value={clip.style.background.paddingX}
                onChange={(event) => {
                  const paddingX = Number(event.target.value)
                  if (Number.isFinite(paddingX) && paddingX >= 0) {
                    patchStyle({ background: { ...clip.style.background, paddingX } })
                  }
                }}
                className={controlClass}
              />
            </label>
            <label className="block">
              <div className="text-[10px] text-neutral-500">Padding Y</div>
              <input
                type="number"
                min={0}
                step={1}
                value={clip.style.background.paddingY}
                onChange={(event) => {
                  const paddingY = Number(event.target.value)
                  if (Number.isFinite(paddingY) && paddingY >= 0) {
                    patchStyle({ background: { ...clip.style.background, paddingY } })
                  }
                }}
                className={controlClass}
              />
            </label>
          </div>
        ) : null}
      </div>
    </div>
  )
}
