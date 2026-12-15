import { useEffect, useRef, useState } from 'react'
import { clsx } from 'clsx'
import {
  Check,
  FolderOpen,
  Loader2,
  MessageSquareText,
  Paperclip,
  RotateCcw,
  Sparkles,
  Star,
  Trash2,
  X
} from 'lucide-react'
import { CHARACTER_COLOR_PALETTE } from '@shared/domain/character-colors'
import type { OnboardingProposal, ProposalKind } from '@shared/domain/onboarding'
import { ipc } from '../../lib/ipc'
import { mediaUrl, thumbUrl } from '../../lib/mediaUrl'
import { MediaPicker, Popover, toast } from '../../ui/kit'
import { AttemptFilmstrip, JudgeChip } from './AttemptFilmstrip'
import { CharacterSheetSection } from './CharacterSheetSection'
import { LocationCoverageRow } from './LocationCoverageRow'
import { cardMode, defaultAttemptIndex } from './proposalMath'
import { useOnboardingStore } from './onboardingStore'
import { VoiceProfileHint } from './VoiceProfileHint'

// One proposal's whole life: editable text card → "Looks right → Generate"
// (approve commits the REAL entity, then queues the sheet image) → in-grid
// image gate (reviewing dailies: big frame, attempt filmstrip, approve/retry/
// upload/browse) → approved thumb with judge provenance and the style-anchor
// affordance. All card state derives from the session; the only local UI state
// is filmstrip selection and open overlays.

const KIND_NOUN: Record<ProposalKind, string> = {
  characters: 'Character',
  locations: 'Location',
  props: 'Object'
}

/** What the pending spinner says it's making — mirrors each kind's image role. */
const KIND_IMAGE_NOUN: Record<ProposalKind, string> = {
  characters: 'character sheet',
  locations: 'location master',
  props: 'prop reference'
}

export function SheetProposalCard({
  projectId,
  kind,
  proposal
}: {
  projectId: string
  kind: ProposalKind
  proposal: OnboardingProposal
}) {
  const anchorRevisionId = useOnboardingStore((s) => s.session?.state.styleAnchorRevisionId ?? null)
  const sheetBusy = useOnboardingStore((s) => s.sheetBusy.includes(proposal.key))
  const updateProposal = useOnboardingStore((s) => s.updateProposal)
  const discardProposal = useOnboardingStore((s) => s.discardProposal)
  const approveProposal = useOnboardingStore((s) => s.approveProposal)
  const reviewSheet = useOnboardingStore((s) => s.reviewSheet)
  const generateSheet = useOnboardingStore((s) => s.generateSheet)
  const setAnchor = useOnboardingStore((s) => s.setAnchor)
  const refresh = useOnboardingStore((s) => s.refresh)
  const autoCharacterSheet = useOnboardingStore((s) => s.autoCharacterSheet)
  const setAutoCharacterSheet = useOnboardingStore((s) => s.setAutoCharacterSheet)

  const mode = cardMode(proposal)
  const attempts = proposal.sheet.attempts

  // null = "the view's current image" (newest attempt, or whatever was
  // uploaded/browsed in). Only an explicit filmstrip click pins an index —
  // so Approve never clobbers a fresh upload with an older attempt.
  const [pinnedAttempt, setPinnedAttempt] = useState<number | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [anchorPromptDismissed, setAnchorPromptDismissed] = useState(false)
  const [retryAnchor, setRetryAnchor] = useState<HTMLElement | null>(null)
  const [retryNote, setRetryNote] = useState('')
  const [retryMode, setRetryMode] = useState<'regenerate' | 'edit'>('regenerate')
  const [judgeBusy, setJudgeBusy] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingColor, setPendingColor] = useState<string | null>(null)
  const [name, setName] = useState(proposal.name)
  const [description, setDescription] = useState(proposal.description)
  const busyRef = useRef(false)

  useEffect(() => setName(proposal.name), [proposal.name])
  useEffect(() => setDescription(proposal.description), [proposal.description])

  const selectedIndex = attempts.findIndex(
    (attempt) => attempt.revisionId === proposal.sheet.selectedRevisionId
  )
  const shownIndex =
    pinnedAttempt ?? (selectedIndex >= 0 ? selectedIndex : defaultAttemptIndex(attempts))
  const shownAttempt = attempts[shownIndex] ?? null
  const wide = mode === 'gate' || mode === 'failed' || (mode === 'approved' && reviewOpen)
  const isAnchor =
    proposal.sheet.approvedRevisionId !== null &&
    proposal.sheet.approvedRevisionId === anchorRevisionId

  const guarded = async (fn: () => Promise<unknown>) => {
    if (busyRef.current) return
    busyRef.current = true
    try {
      await fn()
    } finally {
      busyRef.current = false
    }
  }

  const approveShown = () =>
    guarded(async () => {
      if (!shownAttempt?.revisionId) return
      const ok = await reviewSheet(
        kind,
        proposal.key,
        'approve',
        undefined,
        undefined,
        shownAttempt.revisionId
      )
      if (ok) setPinnedAttempt(null)
    })

  const submitRetry = () =>
    guarded(async () => {
      const note = retryNote.trim()
      setRetryAnchor(null)
      setRetryNote('')
      const ok = await reviewSheet(
        kind,
        proposal.key,
        'retry',
        note.length > 0 ? note : undefined,
        retryMode,
        shownAttempt?.revisionId ?? undefined
      )
      if (ok) setPinnedAttempt(null)
    })

  const uploadInstead = () =>
    guarded(async () => {
      if (!proposal.sheet.viewId) return
      try {
        await ipc.uploadEntityViewImage({ projectId, viewId: proposal.sheet.viewId })
        setPinnedAttempt(null)
        toast({
          title: 'Image uploaded',
          detail: 'It is now the sheet image — Approve locks it in.',
          tone: 'success'
        })
        await refresh()
      } catch (err) {
        toast({ title: 'Upload failed', detail: (err as Error).message, tone: 'error' })
      }
    })

  // ---- proposed: the editable text card ----------------------------------
  if (mode === 'editing') {
    return (
      <div className="glass-panel flex flex-col gap-2.5 p-3.5">
        <div className="flex items-center gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              const trimmed = name.trim()
              if (trimmed && trimmed !== proposal.name)
                void updateProposal(kind, proposal.key, { name: trimmed })
            }}
            aria-label={`${KIND_NOUN[kind]} name`}
            className="w-full min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1 py-0.5 text-sm font-medium text-neutral-100 transition-colors hover:border-white/[0.08] focus:border-accent/50 focus:outline-none"
          />
          {kind === 'characters' && (
            <label
              className="flex shrink-0 items-center gap-1 font-meta text-[10px] text-neutral-500"
              title="This character has dialogue — they'll appear in the Voices stage"
            >
              <input
                type="checkbox"
                checked={proposal.speaks}
                onChange={(e) =>
                  void updateProposal(kind, proposal.key, { speaks: e.target.checked })
                }
                className="accent-accent"
              />
              speaks
            </label>
          )}
        </div>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onBlur={() => {
            if (description !== proposal.description)
              void updateProposal(kind, proposal.key, { description })
          }}
          rows={5}
          aria-label={`${proposal.name} description`}
          placeholder="Concrete, visual, present-tense — this text IS the image prompt."
          className="w-full resize-y rounded-md border border-white/[0.06] bg-black/30 px-2.5 py-2 text-xs leading-relaxed text-neutral-300 placeholder:text-neutral-600 focus:border-accent/50 focus:outline-none"
        />
        {kind === 'characters' && <VoiceProfileHint profile={proposal.voiceProfile} />}
        {kind === 'characters' && (
          <div className="flex items-center gap-1.5">
            {CHARACTER_COLOR_PALETTE.map((swatch) => (
              <button
                key={swatch}
                type="button"
                onClick={() => setPendingColor(pendingColor === swatch ? null : swatch)}
                className={clsx(
                  'h-4 w-4 rounded-full transition-transform hover:scale-110',
                  pendingColor === swatch && 'ring-2 ring-white/80 ring-offset-1 ring-offset-black'
                )}
                style={{ backgroundColor: swatch }}
                aria-label={`Timeline color ${swatch}`}
                title="Timeline color (applied when approved)"
              />
            ))}
          </div>
        )}
        <div className="mt-0.5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void approveProposal(kind, proposal.key, pendingColor)}
            disabled={sheetBusy || description.trim().length === 0}
            className="flex items-center gap-1.5 rounded-md bg-accent/90 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            {sheetBusy ? (
              <Loader2 size={12} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={12} aria-hidden />
            )}
            Looks right → Generate
          </button>
          <button
            type="button"
            onClick={() => void discardProposal(kind, proposal.key)}
            aria-label={`Remove ${proposal.name}`}
            className="ml-auto rounded-md p-1.5 text-neutral-600 transition-colors hover:bg-white/[0.06] hover:text-red-400"
          >
            <Trash2 size={13} aria-hidden />
          </button>
        </div>
      </div>
    )
  }

  // ---- approved entity: header shared by every post-approval mode --------
  const header = (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 truncate text-sm font-medium text-neutral-100">
          {proposal.name}
          {isAnchor && (
            <span
              className="flex items-center gap-0.5 rounded bg-accent/15 px-1 py-px font-meta text-[9px] text-accent"
              title="Style anchor — every later generation matches this image"
            >
              <Star size={9} fill="currentColor" aria-hidden /> style anchor
            </span>
          )}
        </p>
        <p className="font-meta text-[10px] text-neutral-600">
          In your Library — edits here are edits there.
        </p>
        {kind === 'characters' && <VoiceProfileHint profile={proposal.voiceProfile} />}
      </div>
      {mode === 'approved' && (
        <button
          type="button"
          onClick={() => setReviewOpen(!reviewOpen)}
          className="shrink-0 rounded border border-white/[0.08] px-2 py-1 text-[10px] text-neutral-400 transition-colors hover:bg-white/[0.06]"
        >
          {reviewOpen ? 'Close' : 'Review'}
        </button>
      )}
    </div>
  )

  // Editable description persists into the Library after approval.
  const descriptionEditor = (
    <textarea
      value={description}
      onChange={(e) => setDescription(e.target.value)}
      onBlur={() => {
        if (description !== proposal.description)
          void updateProposal(kind, proposal.key, { description })
      }}
      rows={3}
      aria-label={`${proposal.name} description`}
      className="w-full resize-y rounded-md border border-white/[0.06] bg-black/30 px-2.5 py-2 text-xs leading-relaxed text-neutral-300 focus:border-accent/50 focus:outline-none"
    />
  )

  // ---- generating / queued -------------------------------------------------
  if (mode === 'generating' || mode === 'no-image') {
    return (
      <div className="glass-panel flex flex-col gap-2.5 p-3.5">
        {header}
        <div className="flex aspect-[4/3] items-center justify-center rounded-md bg-black/40">
          {mode === 'generating' ? (
            <span className="flex flex-col items-center gap-2 text-neutral-500">
              <Loader2 size={18} className="animate-spin text-accent/80" aria-hidden />
              <span className="text-xs">Generating {KIND_IMAGE_NOUN[kind]}…</span>
            </span>
          ) : (
            <button
              type="button"
              disabled={sheetBusy}
              onClick={() => void guarded(() => generateSheet(kind, proposal.key))}
              className="flex items-center gap-1.5 rounded-md border border-accent/40 px-3 py-1.5 text-xs text-accent transition-colors hover:bg-accent/10 disabled:opacity-50"
            >
              <Sparkles size={12} aria-hidden /> Generate sheet image
            </button>
          )}
        </div>
        {attempts.length > 0 && (
          <AttemptFilmstrip
            projectId={projectId}
            attempts={attempts}
            selected={shownIndex}
            onSelect={setPinnedAttempt}
          />
        )}
      </div>
    )
  }

  // ---- gate / failed / approved-review: the dailies view -------------------
  const gateActions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => void approveShown()}
        disabled={sheetBusy || !shownAttempt?.revisionId}
        className="flex items-center gap-1.5 rounded-md bg-emerald-600/90 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-600 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Check size={12} aria-hidden /> Approve
      </button>
      <button
        type="button"
        disabled={sheetBusy || judgeBusy || !shownAttempt?.revisionId}
        onClick={() => {
          void guarded(async () => {
            const sessionId = useOnboardingStore.getState().session?.id
            if (!sessionId || !shownAttempt?.revisionId) return
            setJudgeBusy(true)
            try {
              await ipc.judgeOnboardingImage({
                projectId,
                sessionId,
                kind,
                key: proposal.key,
                revisionId: shownAttempt.revisionId
              })
              await refresh()
            } catch (error) {
              toast({
                title: 'Image review failed',
                detail: (error as Error).message,
                tone: 'error'
              })
            } finally {
              setJudgeBusy(false)
            }
          })
        }}
        className="rounded-md border border-white/10 px-3 py-1.5 text-xs text-neutral-300 disabled:opacity-40"
      >
        {judgeBusy ? 'Reviewing…' : 'Judge this image'}
      </button>
      <button
        type="button"
        onClick={(e) => setRetryAnchor(retryAnchor ? null : e.currentTarget)}
        disabled={sheetBusy}
        className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-3 py-1.5 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
      >
        <MessageSquareText size={12} aria-hidden /> Retry with note
      </button>
      <button
        type="button"
        onClick={() => void uploadInstead()}
        disabled={sheetBusy}
        className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
      >
        <Paperclip size={12} aria-hidden /> Upload instead
      </button>
      <button
        type="button"
        onClick={() => setPickerOpen(true)}
        disabled={sheetBusy}
        className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
      >
        <FolderOpen size={12} aria-hidden /> Browse media
      </button>
    </div>
  )

  return (
    <div className={clsx('glass-panel flex flex-col gap-3 p-3.5', wide && 'col-span-full')}>
      {header}

      {wide ? (
        <div className="flex flex-col gap-3 sm:flex-row">
          <div className="relative shrink-0 sm:w-[360px]">
            {shownAttempt?.revisionId ? (
              <img
                src={mediaUrl(projectId, shownAttempt.revisionId)}
                alt={`${proposal.name} — attempt ${shownIndex + 1}`}
                className="w-full rounded-md bg-black/40 object-contain"
              />
            ) : (
              <div className="flex aspect-[4/3] items-center justify-center rounded-md bg-black/40 text-xs text-neutral-600">
                {mode === 'failed' ? 'Generation failed' : 'No image yet'}
              </div>
            )}
            {shownAttempt && (
              <JudgeChip
                score={shownAttempt.judgementScore}
                className="absolute left-1.5 top-1.5"
              />
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            {mode === 'failed' && (
              <p
                className="rounded-md border border-red-500/25 bg-red-500/[0.07] px-2.5 py-1.5 text-xs text-red-300"
                role="alert"
              >
                The last generation failed — retry, upload, or browse an image in.
              </p>
            )}
            {descriptionEditor}
            {shownAttempt?.judgementIssues?.length ? (
              <p className="text-xs text-amber-300">{shownAttempt.judgementIssues.join(' ')}</p>
            ) : null}
            {shownAttempt?.judgementError && (
              <p role="alert" className="text-xs text-red-300">
                Review unavailable: {shownAttempt.judgementError}
              </p>
            )}
            <AttemptFilmstrip
              projectId={projectId}
              attempts={attempts}
              selected={shownIndex}
              onSelect={setPinnedAttempt}
            />
            {mode === 'approved' ? (
              <div className="flex flex-wrap items-center gap-1.5">{gateActions}</div>
            ) : (
              gateActions
            )}
          </div>
        </div>
      ) : (
        // compact approved card
        <>
          <div className="relative">
            {proposal.sheet.approvedRevisionId && (
              <img
                src={thumbUrl(projectId, proposal.sheet.approvedRevisionId)}
                alt={proposal.name}
                className="aspect-[4/3] w-full rounded-md bg-black/40 object-cover"
                loading="lazy"
              />
            )}
            <span
              className="absolute right-1.5 top-1.5 rounded bg-black/70 p-1 text-emerald-400"
              title="Approved"
            >
              <Check size={12} aria-hidden />
            </span>
            {shownAttempt && (
              <JudgeChip
                score={shownAttempt.judgementScore}
                className="absolute left-1.5 top-1.5"
              />
            )}
          </div>
          {!isAnchor &&
            anchorRevisionId === null &&
            !anchorPromptDismissed &&
            proposal.sheet.approvedRevisionId && (
              <div className="flex items-center gap-2 rounded-md border border-accent/25 bg-accent/[0.06] px-2.5 py-1.5">
                <p className="min-w-0 flex-1 text-[11px] text-neutral-200">Use as style anchor?</p>
                <button
                  type="button"
                  onClick={() => void setAnchor(proposal.sheet.approvedRevisionId)}
                  className="flex shrink-0 items-center gap-1 rounded border border-accent/40 px-1.5 py-0.5 text-[10px] text-accent transition-colors hover:bg-accent/10"
                >
                  <Star size={10} aria-hidden /> Anchor
                </button>
                <button
                  type="button"
                  onClick={() => setAnchorPromptDismissed(true)}
                  aria-label="Dismiss anchor prompt"
                  className="shrink-0 text-neutral-600 hover:text-neutral-300"
                >
                  <X size={11} aria-hidden />
                </button>
              </div>
            )}
          {!isAnchor && anchorRevisionId !== null && proposal.sheet.approvedRevisionId && (
            <button
              type="button"
              onClick={() => void setAnchor(proposal.sheet.approvedRevisionId)}
              className="self-start font-meta text-[10px] text-neutral-600 underline decoration-neutral-700 underline-offset-2 transition-colors hover:text-neutral-300"
            >
              Make style anchor
            </button>
          )}
        </>
      )}

      {kind === 'characters' && (
        <label className="flex items-center gap-2 font-meta text-[10px] text-neutral-500">
          <input
            type="checkbox"
            checked={autoCharacterSheet}
            onChange={(event) => setAutoCharacterSheet(event.target.checked)}
            className="accent-accent"
          />
          Build character sheet automatically on approval
        </label>
      )}

      {kind === 'characters' && proposal.entityId && (
        <CharacterSheetSection
          projectId={projectId}
          entityId={proposal.entityId}
          entityName={proposal.name}
          sheetBuild={proposal.sheetBuild}
        />
      )}

      {kind === 'locations' && proposal.sheet.approvedRevisionId && (
        <LocationCoverageRow projectId={projectId} proposal={proposal} />
      )}

      {retryAnchor && (
        <Popover
          anchorEl={retryAnchor}
          onClose={() => setRetryAnchor(null)}
          role="dialog"
          autoFocus
        >
          <div className="flex w-72 flex-col gap-2 p-3">
            <p className="text-xs font-medium text-neutral-200">What should change?</p>
            <textarea
              value={retryNote}
              onChange={(e) => setRetryNote(e.target.value)}
              rows={3}
              autoFocus
              aria-label="Retry note"
              placeholder="e.g. jacket should be orange, not red; lose the second katana"
              className="w-full resize-y rounded-md border border-white/[0.08] bg-black/40 px-2 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-accent/50 focus:outline-none"
            />
            <div
              className="flex items-center gap-1 rounded-md bg-black/30 p-0.5"
              role="radiogroup"
              aria-label="Retry mode"
            >
              {(['regenerate', 'edit'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={retryMode === m}
                  onClick={() => setRetryMode(m)}
                  title={
                    m === 'regenerate'
                      ? 'Fresh generation with your note folded in'
                      : 'Edit this exact image — keeps composition, applies your note'
                  }
                  className={clsx(
                    'flex-1 rounded px-2 py-1 text-[11px] transition-colors',
                    retryMode === m
                      ? 'bg-white/[0.1] text-neutral-100'
                      : 'text-neutral-500 hover:text-neutral-300'
                  )}
                >
                  {m === 'regenerate' ? 'Regenerate' : 'Edit this image'}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void submitRetry()}
              className="flex items-center justify-center gap-1.5 rounded-md bg-accent/90 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent"
            >
              <RotateCcw size={12} aria-hidden /> Retry
            </button>
          </div>
        </Popover>
      )}

      {pickerOpen && proposal.sheet.viewId && (
        <MediaPicker
          projectId={projectId}
          kinds={['image']}
          title={`Pick an image for ${proposal.name}`}
          onClose={() => setPickerOpen(false)}
          onPick={(revisionId) => {
            const viewId = proposal.sheet.viewId as string
            setPickerOpen(false)
            void guarded(async () => {
              try {
                await ipc.setEntityViewImageFromMedia({ projectId, viewId, revisionId })
                setPinnedAttempt(null)
                toast({
                  title: 'Image set from Media',
                  detail: 'It is now the sheet image — Approve locks it in.',
                  tone: 'success'
                })
                await refresh()
              } catch (err) {
                toast({
                  title: 'Could not use that image',
                  detail: (err as Error).message,
                  tone: 'error'
                })
              }
            })
          }}
        />
      )}
    </div>
  )
}
