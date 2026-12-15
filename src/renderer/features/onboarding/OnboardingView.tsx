import { useRef, useState } from 'react'
import { Clapperboard, Loader2, Paperclip, Sparkles } from 'lucide-react'
import {
  DEFAULT_STORYBOARD_MODEL,
  MAX_STORY_CHARS,
  SUGGESTED_STORYBOARD_MODELS
} from '@shared/domain/storyboard'
import type { OnboardingStage } from '@shared/domain/onboarding'
import { ConfirmDialog } from '../../ui/Dialog'
import { getPref, setPref } from '../../lib/prefs'
import { STAGE_LABELS, StageRail } from './StageRail'
import { InterviewStage } from './InterviewStage'
import { ScriptStage } from './ScriptStage'
import { SheetStage } from './SheetStage'
import { VoicesStage } from './VoicesStage'
import { stageCount } from './proposalMath'
import { useOnboardingStore } from './onboardingStore'

const CUSTOM = '__custom__'

// The guided-onboarding surface inside the Storyboard tab. Two states:
//   Intake  (no session): story/idea in, interview out.
//   Stages  (active session): stage rail + the current stage's panel.
// Bailing never deletes — an active session is ARCHIVED (discardOnboarding)
// and the classic Write screen advertises the road back (OnboardingWriteNotice).

export function OnboardingView({ projectId }: { projectId: string }) {
  const session = useOnboardingStore((s) => s.session)
  const skippedStages = useOnboardingStore((s) => s.skippedStages)
  const advanceStage = useOnboardingStore((s) => s.advanceStage)
  const bail = useOnboardingStore((s) => s.bail)
  const dismissIntake = useOnboardingStore((s) => s.dismissIntake)
  const [confirmBail, setConfirmBail] = useState(false)

  const quickPathLink = (
    <button
      type="button"
      onClick={() => (session ? setConfirmBail(true) : dismissIntake())}
      className="text-xs text-neutral-500 underline decoration-neutral-700 underline-offset-2 transition-colors hover:text-neutral-300"
    >
      I already have a script — just break it down
    </button>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {session?.status === 'active' ? (
        <>
          <StageRail
            current={session.stage}
            skipped={skippedStages}
            onSelect={(stage) => void advanceStage(stage)}
            trailing={quickPathLink}
            counts={{
              characters: stageCount(session.state.characters),
              locations: stageCount(session.state.locations),
              props: stageCount(session.state.props)
            }}
            reachable={session.state.filmBible ? ['breakdown'] : []}
          />
          {session.stage === 'interview' ? (
            <InterviewStage projectId={projectId} />
          ) : session.stage === 'characters' ? (
            <SheetStage projectId={projectId} kind="characters" />
          ) : session.stage === 'voices' ? (
            <VoicesStage />
          ) : session.stage === 'locations' ? (
            <SheetStage projectId={projectId} kind="locations" />
          ) : session.stage === 'props' ? (
            <SheetStage projectId={projectId} kind="props" />
          ) : session.stage === 'breakdown' ? (
            <ScriptStage projectId={projectId} />
          ) : (
            <StagePlaceholder stage={session.stage} />
          )}
        </>
      ) : (
        <Intake quickPathLink={quickPathLink} />
      )}

      {confirmBail && (
        <ConfirmDialog
          title="Leave the guided setup?"
          body="Your interview and film bible are archived, never deleted — the Write screen offers a Resume. Anything already applied to the project stays."
          confirmLabel="Leave setup"
          danger
          onConfirm={() => {
            setConfirmBail(false)
            void bail()
          }}
          onCancel={() => setConfirmBail(false)}
        />
      )}
    </div>
  )
}

/** Stages whose panels land in later build phases render an honest placeholder
 *  rather than a dead end — the rail still navigates, the session still holds. */
function StagePlaceholder({ stage }: { stage: OnboardingStage }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <p className="text-sm text-neutral-300">{STAGE_LABELS[stage]} is coming online.</p>
      <p className="max-w-md text-xs leading-relaxed text-neutral-500">
        This stage ships in the next build phase. Your session is saved — jump back to the
        interview from the rail, or use the quick path to break your script down now.
      </p>
    </div>
  )
}

function Intake({ quickPathLink }: { quickPathLink: React.ReactNode }) {
  const start = useOnboardingStore((s) => s.start)
  const startBusy = useOnboardingStore((s) => s.startBusy)

  const [story, setStory] = useState('')
  const [selection, setSelection] = useState<string>(() => {
    const saved = getPref('storyboardModel') ?? DEFAULT_STORYBOARD_MODEL
    return SUGGESTED_STORYBOARD_MODELS.some((m) => m.id === saved) ? saved : CUSTOM
  })
  const [customId, setCustomId] = useState<string>(() => {
    const saved = getPref('storyboardModel') ?? ''
    return SUGGESTED_STORYBOARD_MODELS.some((m) => m.id === saved) ? '' : saved
  })
  const fileInput = useRef<HTMLInputElement>(null)

  const modelId = selection === CUSTOM ? customId.trim() : selection
  const tooLong = story.length > MAX_STORY_CHARS
  const canStart = story.trim().length > 0 && modelId.length > 0 && !startBusy && !tooLong

  const begin = () => {
    if (!canStart) return
    setPref('storyboardModel', modelId)
    void start({ story, modelId })
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center p-6">
      <div className="mb-6 flex items-center gap-3">
        <Clapperboard size={24} className="text-accent" aria-hidden />
        <div>
          <h1 className="text-xl font-medium text-neutral-100">Let&rsquo;s make a film.</h1>
          <p className="mt-0.5 text-xs text-neutral-500">
            Paste a script or just tell me the idea — we&rsquo;ll shape the genre, style, cast, and
            places together before a single frame generates.
          </p>
        </div>
      </div>

      <textarea
        value={story}
        onChange={(e) => setStory(e.target.value)}
        disabled={startBusy}
        placeholder="Paste your script — or just tell me the idea…"
        className="min-h-56 w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm leading-relaxed placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none disabled:opacity-50"
      />

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          ref={fileInput}
          type="file"
          accept=".txt,.md,text/plain,text/markdown"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void file.text().then(setStory)
          }}
        />
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          disabled={startBusy}
          className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
        >
          <Paperclip size={13} aria-hidden /> Upload file
        </button>
        <label className="flex items-center gap-1.5 text-xs text-neutral-500">
          Writer
          <select
            value={selection}
            onChange={(e) => setSelection(e.target.value)}
            disabled={startBusy}
            aria-label="Interview model"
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
        {selection === CUSTOM && (
          <input
            type="text"
            value={customId}
            onChange={(e) => setCustomId(e.target.value)}
            disabled={startBusy}
            placeholder="provider/model-id"
            aria-label="Custom OpenRouter model id"
            className="w-48 rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-sm placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none disabled:opacity-50"
          />
        )}
        <button
          type="button"
          onClick={begin}
          disabled={!canStart}
          className="ml-auto flex items-center gap-1.5 rounded-md bg-accent/90 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
        >
          {startBusy ? (
            <Loader2 size={14} className="animate-spin" aria-hidden />
          ) : (
            <Sparkles size={14} aria-hidden />
          )}
          Start the interview
        </button>
      </div>

      <div className="mt-4 flex items-center justify-between">
        <p className="font-meta text-[10px] text-neutral-600">
          {tooLong ? (
            <span className="text-red-400">
              {story.length.toLocaleString()} characters — the limit is{' '}
              {MAX_STORY_CHARS.toLocaleString()}.
            </span>
          ) : (
            'The interview asks a few questions per turn, drafts your film bible, then builds cast, voices, and locations before the script breaks down.'
          )}
        </p>
        {quickPathLink}
      </div>
    </div>
  )
}

/**
 * The road back, on the classic Write screen (ArchivedBoardsNotice precedent):
 *  - an archived, never-completed session → Resume (starts a fresh session
 *    from the same story; the old transcript stays archived in the DB);
 *  - the intake was dismissed on a still-pristine project → a quiet re-entry.
 */
export function OnboardingWriteNotice() {
  const session = useOnboardingStore((s) => s.session)
  const dismissed = useOnboardingStore((s) => s.dismissed)
  const startBusy = useOnboardingStore((s) => s.startBusy)
  const resume = useOnboardingStore((s) => s.resume)
  const undismiss = useOnboardingStore((s) => s.undismissIntake)

  if (session?.status === 'archived') {
    return (
      <div className="mb-5 flex items-center gap-3 rounded-lg border border-accent/25 bg-accent/[0.06] p-3.5">
        <Sparkles size={14} className="shrink-0 text-accent" aria-hidden />
        <p className="min-w-0 flex-1 text-sm text-neutral-200">
          You have a paused production setup — the interview picks the story back up.
        </p>
        <button
          type="button"
          disabled={startBusy}
          onClick={() => void resume()}
          className="shrink-0 rounded-md border border-accent/40 px-2.5 py-1 text-xs text-accent transition-colors hover:bg-accent/10 disabled:opacity-50"
        >
          {startBusy ? 'Resuming…' : 'Resume setup'}
        </button>
      </div>
    )
  }

  if (dismissed && !session) {
    return (
      <p className="mb-5 font-meta text-[11px] text-neutral-600">
        Prefer a guided start?{' '}
        <button
          type="button"
          onClick={undismiss}
          className="text-accent underline decoration-accent/40 underline-offset-2 hover:text-accent/80"
        >
          Begin the production interview
        </button>
        .
      </p>
    )
  }

  return null
}
