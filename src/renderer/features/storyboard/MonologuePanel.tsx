import { useEffect, useMemo, useState } from 'react'
import type { StoryboardClip } from '@shared/domain/storyboard'
import { getProjectPref, setProjectPref } from '../../lib/prefs'
import { Button, Field, Select, Sheet } from '../../ui/kit'
import { useMonologueStore, type MonologueClipStatus } from './monologueStore'
import { ipc } from '../../lib/ipc'
import { loadSpeechPreferences } from './speechPreferences'
import { useSpeechOptions } from './useSpeechOptions'

// Zustand 5 selectors run as useSyncExternalStore snapshots: returning a fresh
// object ({}) on every call makes each render invalidate itself — an infinite
// re-render loop (React #185, black screen; field-hit 2026-09-02). One shared
// EMPTY reference keeps the "other project / nothing yet" snapshot stable.
const EMPTY_STATUS: Record<string, MonologueClipStatus> = {}

interface MonologuePanelProps {
  projectId: string
  /** DRAFT act id — prepareMonologueJobs selects clips through the draft tree. */
  actId: string
  actName: string
  /** The act's clips in story order; only ones with monologue text are listed. */
  clips: StoryboardClip[]
  onClose: () => void
}

/**
 * Speak an act's inner voice: every clip with monologue text, each in its own
 * character's assigned voice (narrator fallback for the rest), placed on the
 * Film timeline's Monologue track at the clip's own picture.
 *
 * Generation and placement run in monologueStore, OUTSIDE this panel — closing
 * mid-batch is safe, and "Place pending" picks up anything that landed while
 * nobody was watching.
 */
export function MonologuePanel({ projectId, actId, actName, clips, onClose }: MonologuePanelProps) {
  const { voices, options, loaded } = useSpeechOptions(projectId)
  const [familyId, setFamilyId] = useState(() => getProjectPref('monologueFamily', projectId) ?? '')
  const [fallback, setFallback] = useState(
    () => getProjectPref('monologueFallback', projectId) ?? ''
  )
  useEffect(() => {
    let active = true
    void loadSpeechPreferences(projectId)
      .then((preferences) => {
        if (!active) return
        setFamilyId(preferences.monologueFamilyId ?? '')
        setFallback(preferences.monologueFallback ?? '')
      })
      .catch((error: Error) => {
        if (active) setError(error.message)
      })
    return () => {
      active = false
    }
  }, [projectId])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [placingPending, setPlacingPending] = useState(false)
  const [pendingNote, setPendingNote] = useState<string | null>(null)
  const status = useMonologueStore((s) => (s.projectId === projectId ? s.status : EMPTY_STATUS))
  const start = useMonologueStore((s) => s.start)
  const placePending = useMonologueStore((s) => s.placePending)

  const withMonologue = useMemo(() => clips.filter((c) => c.monologue?.trim()), [clips])
  const voiceNameById = useMemo(
    () => new Map(voices.map(({ voice }) => [voice.id, voice.name])),
    [voices]
  )

  const selected = options.find((o) => o.family.id === familyId) ?? options[0]
  const effectiveFamilyId = selected?.family.id ?? ''
  // `voice:<id>` clones/uploads a Library voice; `preset:<name>` is the model's
  // own stock voice. Which kinds are offered depends on the selected model.
  const fallbackChoices = useMemo(() => {
    if (!selected) return []
    const entries: Array<{ value: string; label: string }> = []
    if (selected.sample) {
      for (const { voice } of voices) {
        entries.push({ value: `voice:${voice.id}`, label: voice.name })
      }
    }
    for (const preset of selected.presets) {
      entries.push({ value: `preset:${preset}`, label: `${preset} (stock)` })
    }
    return entries
  }, [selected, voices])
  const effectiveFallback = fallbackChoices.some((c) => c.value === fallback) ? fallback : ''

  const generating = Object.values(status).some(
    (s) => s.phase === 'submitting' || s.phase === 'generating' || s.phase === 'placing'
  )

  const generate = async () => {
    if (!effectiveFamilyId || withMonologue.length === 0) return
    setError(null)
    setSubmitting(true)
    setProjectPref('monologueFamily', projectId, effectiveFamilyId)
    setProjectPref('monologueFallback', projectId, effectiveFallback)
    try {
      await ipc.setSpeechPreferences({
        projectId,
        patch: { monologueFamilyId: effectiveFamilyId, monologueFallback: effectiveFallback }
      })
      await start({
        projectId,
        actId,
        familyId: effectiveFamilyId,
        ...(effectiveFallback.startsWith('voice:')
          ? { fallbackVoiceId: effectiveFallback.slice('voice:'.length) }
          : {}),
        ...(effectiveFallback.startsWith('preset:')
          ? { fallbackPresetVoice: effectiveFallback.slice('preset:'.length) }
          : {})
      })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  const runPlacePending = async () => {
    setPlacingPending(true)
    setPendingNote(null)
    try {
      const placed = await placePending(projectId)
      setPendingNote(
        placed > 0
          ? `Placed ${placed} pending inner-voice clip${placed === 1 ? '' : 's'}.`
          : 'Nothing pending — every generated inner voice is already on the timeline.'
      )
    } catch (err) {
      setPendingNote((err as Error).message)
    } finally {
      setPlacingPending(false)
    }
  }

  return (
    <Sheet
      title={`Inner voice — ${actName}`}
      onClose={onClose}
      width="lg"
      footer={
        <>
          {generating && (
            <span className="mr-auto self-center text-xs text-amber-300/90">
              Speaking — closing is safe, placement continues in the background.
            </span>
          )}
          <Button size="sm" onClick={runPlacePending} busy={placingPending}>
            Place pending
          </Button>
          <Button size="sm" onClick={onClose}>
            Close
          </Button>
          <Button
            size="sm"
            variant="primary"
            busy={submitting || generating}
            disabled={!effectiveFamilyId || withMonologue.length === 0}
            onClick={() => void generate()}
          >
            {generating
              ? 'Working…'
              : `Speak ${withMonologue.length} clip${withMonologue.length === 1 ? '' : 's'}`}
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3">
        <div className="flex gap-3">
          <Field label="Speech model" className="flex-1">
            <Select value={effectiveFamilyId} onChange={(e) => setFamilyId(e.target.value)}>
              {options.length === 0 && (
                <option value="">{loaded ? 'No speech model available' : 'Loading…'}</option>
              )}
              {options.map(({ family, sample }) => (
                <option key={family.id} value={family.id}>
                  {family.displayName}
                  {sample ? '' : ' (own voices)'}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Narrator fallback (for unassigned speakers)" className="flex-1">
            <Select value={effectiveFallback} onChange={(e) => setFallback(e.target.value)}>
              <option value="">No fallback — skip unassigned</option>
              {fallbackChoices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {withMonologue.length === 0 ? (
          <p className="py-8 text-center text-sm text-neutral-500">
            No clip in this act has inner-voice text yet — add it in a clip&apos;s Inner voice
            field.
          </p>
        ) : (
          <ul className="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
            {withMonologue.map((clip) => (
              <li
                key={clip.id}
                className="hairline flex items-baseline gap-3 rounded-md bg-black/20 px-3 py-2"
              >
                <span className="min-w-0 flex-1 truncate text-sm text-neutral-200">
                  {clip.title}
                </span>
                <span className="max-w-[45%] truncate text-right font-meta text-[11px] text-neutral-500">
                  <StatusLine status={status[clip.id]} voiceNameById={voiceNameById} />
                </span>
              </li>
            ))}
          </ul>
        )}

        {pendingNote && <p className="text-xs text-neutral-400">{pendingNote}</p>}
        {error && (
          <p className="text-xs text-red-400" role="alert">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  )
}

function StatusLine({
  status,
  voiceNameById
}: {
  status: MonologueClipStatus | undefined
  voiceNameById: Map<string, string>
}) {
  if (!status) return <span>—</span>
  const voice =
    status.voiceId != null
      ? (voiceNameById.get(status.voiceId) ?? 'Library voice')
      : status.usedFallback
        ? 'fallback voice'
        : null
  const speakerNote =
    voice && status.phase !== 'skipped'
      ? `${status.speaker ?? 'inner voice'} · ${voice}${status.usedFallback ? ' (fallback)' : ''} — `
      : ''
  switch (status.phase) {
    case 'submitting':
      return <span>{speakerNote}submitting…</span>
    case 'generating':
      return <span className="text-amber-300/90">{speakerNote}speaking…</span>
    case 'placing':
      return <span className="text-amber-300/90">{speakerNote}placing…</span>
    case 'placed':
      return (
        <span className="text-emerald-400/90">
          {speakerNote}
          {status.detail}
        </span>
      )
    case 'no-anchor':
    case 'no-film':
      return <span className="text-amber-300/90">{status.detail}</span>
    case 'skipped':
      return <span className="text-red-400/90">{status.detail}</span>
    case 'failed':
      return <span className="text-red-400/90">{status.detail ?? 'failed'}</span>
  }
}
