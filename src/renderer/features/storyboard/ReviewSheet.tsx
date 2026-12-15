import { useEffect, useMemo, useState } from 'react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { plannedRuntime, type StoryboardDraft } from '@shared/domain/storyboard'
import { ipc } from '../../lib/ipc'
import { Badge, Button, Field, Select, Sheet } from '../../ui/kit'
import { useProjectStore } from '../project/projectStore'
import { useStoryboardStore } from './storyboardStore'
import { formatRuntime, runtimeTone } from './runtimeDisplay'

interface RevisionPreview {
  kept: number
  changed: number
  added: string[]
  removed: string[]
}

interface ReviewSheetProps {
  projectId: string
  /** A ready draft: the LLM's proposal, not yet on the board. */
  draft: StoryboardDraft
  busy: boolean
  /** Accept = materialize into the project NOW (uuid = stamp this video model
   *  on the acts, null = project default). */
  onAccept: (videoFamilyId: string | null) => void
  onDecline: () => void
  onRevise: () => void
}

/**
 * The Review sheet: every breakdown and revision lands here before it touches
 * the project. Accept materializes immediately (the always-live board);
 * Decline archives the proposal — and for a revision restores the board it
 * revised. This is also where breakdown-time model targeting is VISIBLE:
 * the acts' video-model stamp is a labeled pick, not a hidden re-stamp.
 */
export function ReviewSheet({
  projectId,
  draft,
  busy,
  onAccept,
  onDecline,
  onRevise
}: ReviewSheetProps) {
  const snapshot = useProjectStore((s) => s.snapshot)
  const [videoFamilies, setVideoFamilies] = useState<FamilyWithEndpoints[]>([])
  const [pick, setPick] = useState<string | null>(draft.videoFamilyId ?? null)
  const [preview, setPreview] = useState<RevisionPreview | null>(null)
  const isRevision = Boolean(draft.revisedFromDraftId)

  useEffect(() => {
    let cancelled = false
    void ipc.listModelFamilies().then(({ families }) => {
      if (cancelled) return
      setVideoFamilies(
        families
          .filter((f) => f.enabled && f.mediaType === 'video')
          .sort(
            (a, b) =>
              Number(b.favorite) - Number(a.favorite) || a.displayName.localeCompare(b.displayName)
          )
      )
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!isRevision) return
    let cancelled = false
    void ipc
      .storyboardRevisionPreview({ projectId, draftId: draft.id })
      .then(({ preview }) => {
        if (!cancelled) setPreview(preview)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [projectId, draft.id, isRevision])

  const projectVideoFamily = useMemo(() => {
    const id = snapshot?.project.defaultSettings.videoModelFamilyId
    return id ? videoFamilies.find((f) => f.id === id) : undefined
  }, [snapshot, videoFamilies])

  const expandTowardTarget = useStoryboardStore((s) => s.expandTowardTarget)

  const runtime = useMemo(() => plannedRuntime(draft), [draft])
  const clipCount = runtime.clipCount
  const target = draft.targetFilmDurationSeconds
  const tone = runtimeTone(runtime.totalSeconds, target)

  return (
    <Sheet
      title={isRevision ? 'Review revision' : 'Review breakdown'}
      onClose={onDecline}
      width="lg"
      dismissable={false}
      showClose={false}
      footer={
        <>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onRevise}>
            Revise…
          </Button>
          <span className="flex-1" />
          <Button size="sm" disabled={busy} onClick={onDecline}>
            {isRevision ? 'Decline — keep the current board' : 'Decline'}
          </Button>
          <Button size="sm" variant="primary" busy={busy} onClick={() => onAccept(pick)}>
            Accept{isRevision ? ' & update the board' : ' & build the board'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {draft.revisionFeedback && (
          <p className="rounded-md bg-white/[0.04] px-3 py-2 text-xs leading-snug text-neutral-400">
            Your feedback: <span className="text-neutral-300">{draft.revisionFeedback}</span>
          </p>
        )}

        {isRevision && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {preview ? (
              <>
                <Badge tone="neutral">{preview.kept} kept</Badge>
                <Badge tone="accent">{preview.changed} changed</Badge>
                <Badge tone="accent">{preview.added.length} new</Badge>
                <Badge tone="warning">{preview.removed.length} removed</Badge>
                {preview.removed.length > 0 && (
                  <span className="w-full text-[11px] leading-snug text-amber-300/90">
                    Removed (their generated videos leave the timeline; media stays in the
                    library): {preview.removed.join(' · ')}
                  </span>
                )}
              </>
            ) : (
              <span className="text-neutral-500">Comparing against the current board…</span>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className={tone === 'ok' ? 'text-neutral-400' : 'text-amber-300/90'}>
            Planned runtime ≈ {formatRuntime(runtime.totalSeconds)}
            {target != null && ` of a ${formatRuntime(target)} target`}
          </span>
          {runtime.missingDurations > 0 && (
            <span className="text-neutral-500">
              · {runtime.missingDurations} clip{runtime.missingDurations === 1 ? '' : 's'} missing
              durations
            </span>
          )}
          {tone === 'short' && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              title="Auto-revise: restore omitted beats and expand acts until the plan sums to the target (±10%)"
              onClick={() => void expandTowardTarget()}
            >
              Expand toward target
            </Button>
          )}
          {tone === 'long' && (
            <span className="text-neutral-500">— over target; trim in Revise if it matters</span>
          )}
        </div>

        <Field
          label="Acts will default to"
          hint="Stamped once, visibly, on the acts this creates — change any level later from the model chips."
        >
          <Select
            value={pick ?? ''}
            onChange={(e) => setPick(e.target.value || null)}
            aria-label="Video model the acts will default to"
          >
            <option value="">
              {projectVideoFamily
                ? `Project default (${projectVideoFamily.displayName})`
                : 'Project default (none set!)'}
            </option>
            {videoFamilies.map((f) => (
              <option key={f.id} value={f.id}>
                {f.displayName}
              </option>
            ))}
          </Select>
        </Field>

        <div>
          <p className="mb-2 font-meta text-[10px] uppercase tracking-wide text-neutral-600">
            {draft.acts.length} act(s) · {clipCount} clips
          </p>
          <div className="space-y-3">
            {draft.acts.map((act) => (
              <div key={act.id} className="rounded-md border border-white/[0.06] p-3">
                <p className="text-sm font-medium text-neutral-200">{act.title}</p>
                {act.summary && (
                  <p className="mt-0.5 text-xs leading-snug text-neutral-500">{act.summary}</p>
                )}
                <div className="mt-2 space-y-2">
                  {act.scenes.map((scene) => (
                    <div key={scene.id}>
                      <p className="text-xs text-neutral-400">
                        {scene.title}
                        <span className="text-neutral-600"> · {scene.clips.length} clips</span>
                      </p>
                      <ul className="mt-1 space-y-0.5">
                        {scene.clips.map((clip) => (
                          <li key={clip.id} className="truncate text-[11px] text-neutral-500">
                            <span className="text-neutral-400">{clip.title}</span>
                            {clip.videoPrompt && ` — ${clip.videoPrompt}`}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Sheet>
  )
}
