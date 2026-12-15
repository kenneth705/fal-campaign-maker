import { useEffect, useRef, useState } from 'react'
import { Loader2, Paperclip, Sparkles } from 'lucide-react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import {
  DEFAULT_STORYBOARD_MODEL,
  MAX_STORY_CHARS,
  SUGGESTED_STORYBOARD_MODELS
} from '@shared/domain/storyboard'
import { ipc } from '../../lib/ipc'
import { getPref, getProjectPref, removeProjectPref, setPref, setProjectPref } from '../../lib/prefs'
import { useProjectStore } from '../project/projectStore'
import { useStoryboardStore } from './storyboardStore'

const CUSTOM = '__custom__'

// Story input + model picker + "Break down story". Used full-size on the
// empty stage and compact inside the board's story strip (re-run).

export function BreakdownPanel({
  projectId,
  compact,
  breakdownLabel,
  onPlan,
  onBreakdown
}: {
  projectId: string
  compact?: boolean
  breakdownLabel: string
  /** Start the planning conversation (recommended path). */
  onPlan: (input: { story: string; modelId: string; targetFilmDurationSeconds?: number }) => void
  /** Skip planning and break down immediately. */
  onBreakdown: (input: {
    story: string
    modelId: string
    targetFilmDurationSeconds?: number
  }) => void
}) {
  const draft = useStoryboardStore((s) => s.draft)
  const running = useStoryboardStore((s) => s.breakdownRunning)
  const planningBusy = useStoryboardStore((s) => s.planningBusy)
  const message = useStoryboardStore((s) => s.breakdownMessage)
  const videoFamilyId = useStoryboardStore((s) => s.videoFamilyId)
  const setVideoFamily = useStoryboardStore((s) => s.setVideoFamily)
  const snapshot = useProjectStore((s) => s.snapshot)

  const [story, setStory] = useState(draft?.sourceStory ?? '')
  const [selection, setSelection] = useState<string>(() => {
    const saved = getPref('storyboardModel') ?? DEFAULT_STORYBOARD_MODEL
    return SUGGESTED_STORYBOARD_MODELS.some((m) => m.id === saved) ? saved : CUSTOM
  })
  const [customId, setCustomId] = useState<string>(() => {
    const saved = getPref('storyboardModel') ?? ''
    return SUGGESTED_STORYBOARD_MODELS.some((m) => m.id === saved) ? '' : saved
  })
  const [targetMin, setTargetMin] = useState<string>(
    () => getProjectPref('storyboardTargetRuntimeMin', projectId) ?? ''
  )
  const [entityCounts, setEntityCounts] = useState<{ characters: number; locations: number } | null>(
    null
  )
  const [videoFamilies, setVideoFamilies] = useState<FamilyWithEndpoints[]>([])
  const fileInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      ipc.listEntities({ projectId, type: 'character' }),
      ipc.listEntities({ projectId, type: 'location' }),
      ipc.listModelFamilies()
    ]).then(([chars, locs, fams]) => {
      if (cancelled) return
      setEntityCounts({ characters: chars.entities.length, locations: locs.entities.length })
      setVideoFamilies(
        fams.families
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
  }, [projectId])

  const projectVideoFamily = videoFamilies.find(
    (f) => f.id === snapshot?.project.defaultSettings.videoModelFamilyId
  )

  const modelId = selection === CUSTOM ? customId.trim() : selection
  const busy = running || planningBusy
  const canSubmit = story.trim().length > 0 && modelId.length > 0 && !busy
  const tooLong = story.length > MAX_STORY_CHARS

  const parsedTargetMin = Number(targetMin)
  const targetSeconds =
    targetMin.trim() !== '' && Number.isFinite(parsedTargetMin) && parsedTargetMin > 0
      ? Math.round(parsedTargetMin * 60)
      : undefined

  const submit = (mode: 'plan' | 'breakdown') => {
    if (!canSubmit || tooLong) return
    setPref('storyboardModel', modelId)
    if (targetSeconds) setProjectPref('storyboardTargetRuntimeMin', projectId, targetMin.trim())
    else removeProjectPref('storyboardTargetRuntimeMin', projectId)
    ;(mode === 'plan' ? onPlan : onBreakdown)({
      story,
      modelId,
      ...(targetSeconds ? { targetFilmDurationSeconds: targetSeconds } : {})
    })
  }

  const onFile = async (file: File | undefined) => {
    if (!file) return
    setStory(await file.text())
  }

  return (
    <div className={compact ? 'space-y-3' : 'space-y-4'}>
      <textarea
        value={story}
        onChange={(e) => setStory(e.target.value)}
        disabled={running}
        placeholder="Type or paste your story here — a synopsis, short story, or full script…"
        className={
          'w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm leading-relaxed placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none disabled:opacity-50 ' +
          (compact ? 'min-h-32' : 'min-h-64')
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileInput}
          type="file"
          accept=".txt,.md,text/plain,text/markdown"
          className="hidden"
          onChange={(e) => void onFile(e.target.files?.[0])}
        />
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          disabled={running}
          className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
        >
          <Paperclip size={13} aria-hidden /> Upload file
        </button>
        <label className="flex items-center gap-1.5 text-xs text-neutral-500">
          Writer
          <select
            value={selection}
            onChange={(e) => setSelection(e.target.value)}
            disabled={running}
            aria-label="Breakdown model"
            className="rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-sm text-neutral-200 focus:border-accent/60 focus:outline-none disabled:opacity-50 [&>option]:bg-neutral-900"
          >
            {SUGGESTED_STORYBOARD_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
            <option value={CUSTOM}>Custom…</option>
          </select>
        </label>
        <label
          className="flex items-center gap-1.5 text-xs text-neutral-500"
          title="The video model the clips will render on — planning confirms it and every video prompt is written for it"
        >
          Video model
          <select
            value={videoFamilyId ?? ''}
            onChange={(e) => setVideoFamily(e.target.value || null)}
            disabled={running}
            aria-label="Video model the storyboard targets"
            className="rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-sm text-neutral-200 focus:border-accent/60 focus:outline-none disabled:opacity-50 [&>option]:bg-neutral-900"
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
          </select>
        </label>
        <label
          className="flex items-center gap-1.5 text-xs text-neutral-500"
          title="Total film length the breakdown budgets scenes and clip durations toward (±10%). Leave empty for no budget."
        >
          Target runtime
          <input
            type="number"
            min={1}
            step={1}
            value={targetMin}
            onChange={(e) => setTargetMin(e.target.value)}
            disabled={running}
            placeholder="—"
            aria-label="Target film runtime in minutes"
            className="w-16 rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-sm text-neutral-200 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none disabled:opacity-50"
          />
          min
        </label>
        {selection === CUSTOM && (
          <input
            type="text"
            value={customId}
            onChange={(e) => setCustomId(e.target.value)}
            disabled={running}
            placeholder="provider/model-id"
            aria-label="Custom OpenRouter model id"
            className="w-48 rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-sm placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none disabled:opacity-50"
          />
        )}
        <div className="ml-auto flex items-center gap-2">
          {draft?.usage && (draft.usage.inputTokens != null || draft.usage.outputTokens != null) && (
            <span className="mr-1 font-meta text-[10px] text-neutral-600">
              last run: in {formatTokens(draft.usage.inputTokens)} · out{' '}
              {formatTokens(draft.usage.outputTokens)}
            </span>
          )}
          <button
            type="button"
            onClick={() => submit('breakdown')}
            disabled={!canSubmit || tooLong}
            title="Skip the planning conversation and break the story down immediately"
            className="rounded-md border border-white/[0.08] px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {breakdownLabel}
          </button>
          <button
            type="button"
            onClick={() => submit('plan')}
            disabled={!canSubmit || tooLong}
            title="The model proposes a structure and asks you questions before breaking anything down"
            className="flex items-center gap-1.5 rounded-md bg-accent/90 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? (
              <Loader2 size={14} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={14} aria-hidden />
            )}
            Plan it with me
          </button>
        </div>
      </div>
      <div className="flex items-center gap-3 font-meta text-[10px] text-neutral-600">
        {entityCounts && (
          <span>
            Uses your project style, {entityCounts.characters} character
            {entityCounts.characters === 1 ? '' : 's'}, {entityCounts.locations} location
            {entityCounts.locations === 1 ? '' : 's'}, your screenwriting guidance and the target
            models&rsquo; prompting guides (Settings → Storyboard / Models) automatically. Planning
            confirms the video model and shows an example prompt before anything generates.
          </span>
        )}
        {tooLong && (
          <span className="text-red-400">
            Story is {story.length.toLocaleString()} characters — the limit is{' '}
            {MAX_STORY_CHARS.toLocaleString()}. Split it into parts.
          </span>
        )}
        {running && message && (
          <span className="flex items-center gap-1 text-neutral-500">
            <Loader2 size={10} className="animate-spin" aria-hidden /> {message}
          </span>
        )}
      </div>
    </div>
  )
}

function formatTokens(n: number | null): string {
  if (n == null) return '—'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`
}
