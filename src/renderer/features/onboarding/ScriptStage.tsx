import { useEffect, useMemo, useState } from 'react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import type { OnboardingProposal } from '@shared/domain/onboarding'
import type { VoiceWithRevisions } from '@shared/domain/voices'
import { Clapperboard, FileText, Loader2, MessageSquareText, Pencil, Star } from 'lucide-react'
import { ipc } from '../../lib/ipc'
import { thumbUrl } from '../../lib/mediaUrl'
import { ConfirmDialog } from '../../ui/Dialog'
import { Field, Select, toast } from '../../ui/kit'
import { ChatThread } from '../storyboard/ChatThread'
import { speakingCharacters, storyIsSubstantial, visibleProposals } from './proposalMath'
import { useOnboardingStore } from './onboardingStore'

// The Script stage: everything approved at a glance, the story itself
// (editable, or drafted in-chat for idea-only projects), and the handoff —
// "Break it down" completes onboarding into the classic breakdown/ReviewSheet
// flow. The backend compensates fully if the breakdown fails to start, so the
// error path can honestly say nothing was lost.

export function ScriptStage({ projectId }: { projectId: string }) {
  const session = useOnboardingStore((s) => s.session)
  const turnBusy = useOnboardingStore((s) => s.turnBusy)
  const completeBusy = useOnboardingStore((s) => s.completeBusy)
  const sendMessage = useOnboardingStore((s) => s.sendMessage)
  const updateStory = useOnboardingStore((s) => s.updateStory)
  const complete = useOnboardingStore((s) => s.complete)
  const advanceStage = useOnboardingStore((s) => s.advanceStage)

  const [videoFamilies, setVideoFamilies] = useState<FamilyWithEndpoints[]>([])
  const [familyPick, setFamilyPick] = useState<string | null>(null)
  const [voices, setVoices] = useState<VoiceWithRevisions[]>([])
  const [editingStory, setEditingStory] = useState(false)
  const [storyDraft, setStoryDraft] = useState('')
  const [drafting, setDrafting] = useState(false)
  const [useAsStory, setUseAsStory] = useState<string | null>(null)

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
    void ipc
      .listVoices({ projectId })
      .then(({ voices }) => !cancelled && setVoices(voices))
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [projectId])

  const bible = session?.state.filmBible ?? null

  useEffect(() => {
    setFamilyPick((prev) => prev ?? bible?.videoFamilyId ?? null)
  }, [bible?.videoFamilyId])

  const cast = useMemo(
    () => visibleProposals(session?.state.characters ?? []).filter((p) => p.status === 'approved'),
    [session?.state.characters]
  )
  const locations = useMemo(
    () => visibleProposals(session?.state.locations ?? []).filter((p) => p.status === 'approved'),
    [session?.state.locations]
  )
  if (!session) return null
  const anchorId = session.state.styleAnchorRevisionId ?? null
  const speakers = speakingCharacters(session.state.characters)
  const assignedSpeakers = speakers.filter((p) =>
    voices.some((v) => p.entityId && v.voice.assignedCharacterIds.includes(p.entityId))
  )
  const substantial = storyIsSubstantial(session.story)

  const breakItDown = async () => {
    const ok = await complete(familyPick)
    if (!ok) {
      toast({
        title: 'The breakdown could not start',
        detail:
          'Nothing was lost — your setup is still active with everything approved. Try again.',
        tone: 'error',
        sticky: true
      })
    }
  }

  const saveStory = async () => {
    const ok = await updateStory(storyDraft)
    if (ok) setEditingStory(false)
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6">
      <div className="flex items-center gap-3">
        <Clapperboard size={20} className="text-accent" aria-hidden />
        <div>
          <h2 className="text-lg font-medium text-neutral-100">Ready to break it down</h2>
          <p className="text-xs text-neutral-500">
            Everything below rides into the screenwriter — the interview, the bible, and your
            approved cast and places.
          </p>
        </div>
      </div>

      {/* Film bible digest */}
      <section className="rounded-lg border border-white/[0.06] bg-white/[0.03] p-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Film bible
          </p>
          <button
            type="button"
            onClick={() => void advanceStage('interview')}
            className="text-[11px] text-accent underline decoration-accent/40 underline-offset-2 hover:text-accent/80"
          >
            Edit in Interview
          </button>
        </div>
        {bible ? (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-3">
            <BibleFact label="Genre" value={bible.genre} />
            <BibleFact label="Audience" value={bible.audience} />
            <BibleFact label="Tone" value={bible.tone} />
            <BibleFact label="Visual style" value={bible.visualStyle} />
            <BibleFact
              label="Format"
              value={[
                bible.aspectRatio,
                bible.targetDurationSeconds ? `~${Math.round(bible.targetDurationSeconds / 60)} min` : null
              ]
                .filter(Boolean)
                .join(' · ')}
            />
            <BibleFact label="Themes" value={bible.themes.join(', ')} />
          </dl>
        ) : (
          <p className="text-sm text-neutral-500">
            No bible yet — wrap up the interview first; the screenwriter needs it.
          </p>
        )}
        {bible?.targetDurationSeconds != null && (
          <p className="mt-2 text-[11px] leading-snug text-neutral-500">
            Target runtime: {Math.round(bible.targetDurationSeconds / 60)} min — the breakdown
            budgets scenes and clip durations to this (the review screen shows the planned total).
          </p>
        )}
      </section>

      {/* Cast / locations / voices strips */}
      <section className="grid gap-3 sm:grid-cols-2">
        <SheetStrip
          title={`Cast — ${cast.length} approved`}
          proposals={cast}
          projectId={projectId}
          anchorId={anchorId}
        />
        <SheetStrip
          title={`Locations — ${locations.length} approved`}
          proposals={locations}
          projectId={projectId}
          anchorId={anchorId}
          coverage
        />
      </section>
      {speakers.length > 0 && (
        <p className="font-meta text-[11px] text-neutral-500">
          Voices: {assignedSpeakers.length}/{speakers.length} speaking characters assigned.
        </p>
      )}

      {/* The story */}
      <section className="rounded-lg border border-white/[0.06] bg-white/[0.03] p-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="flex items-center gap-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            <FileText size={11} aria-hidden /> The story
            {!substantial && !editingStory && (
              <span className="rounded bg-amber-400/10 px-1.5 py-px text-[9px] normal-case tracking-normal text-amber-400">
                reads like a logline — draft it below, or break it down as-is
              </span>
            )}
          </p>
          {!editingStory && (
            <button
              type="button"
              onClick={() => {
                setStoryDraft(session.story)
                setEditingStory(true)
              }}
              className="flex items-center gap-1 text-[11px] text-neutral-400 hover:text-neutral-200"
            >
              <Pencil size={10} aria-hidden /> Edit
            </button>
          )}
        </div>
        {editingStory ? (
          <>
            <textarea
              value={storyDraft}
              onChange={(e) => setStoryDraft(e.target.value)}
              aria-label="Story text"
              className="min-h-48 w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm leading-relaxed focus:border-accent/60 focus:outline-none"
            />
            <div className="mt-2 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingStory(false)}
                className="rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-400 hover:bg-white/[0.06]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void saveStory()}
                disabled={storyDraft.trim().length === 0}
                className="rounded-md border border-accent/40 px-2.5 py-1 text-xs text-accent hover:bg-accent/10 disabled:opacity-40"
              >
                Save story
              </button>
            </div>
          </>
        ) : (
          <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed text-neutral-300">
            {session.story}
          </p>
        )}

        {!substantial && (
          <div className="mt-3 border-t border-white/[0.06] pt-3">
            <button
              type="button"
              onClick={() => setDrafting((v) => !v)}
              className="flex items-center gap-1.5 text-xs text-accent hover:text-accent/80"
            >
              <MessageSquareText size={12} aria-hidden />
              {drafting ? 'Hide drafting' : 'Draft the story with me'}
            </button>
            {drafting && (
              <div className="mt-2 flex h-96 flex-col">
                <ChatThread
                  messages={session.transcript}
                  busy={turnBusy}
                  onSend={(text) => void sendMessage(text)}
                  placeholder="Tell me more, or ask for a treatment of the idea…"
                  inputLabel="Story drafting reply"
                  busyLabel="writing…"
                  assistantExtra={(msg) => (
                    <div className="mt-1.5">
                      <button
                        type="button"
                        onClick={() => setUseAsStory(msg.text)}
                        className="rounded-full border border-accent/40 px-2 py-0.5 text-[10px] text-accent hover:bg-accent/10"
                      >
                        Use this as the story
                      </button>
                    </div>
                  )}
                />
              </div>
            )}
          </div>
        )}
      </section>

      {/* Handoff */}
      <section className="flex flex-wrap items-end justify-between gap-3 rounded-lg border border-accent/20 bg-accent/[0.04] p-4">
        <Field
          label="Acts will default to"
          hint="The bible's suggestion is preselected — change any level later from the model chips."
        >
          <Select
            value={familyPick ?? ''}
            onChange={(e) => setFamilyPick(e.target.value || null)}
            aria-label="Video model the acts will default to"
          >
            <option value="">Project default</option>
            {videoFamilies.map((f) => (
              <option key={f.id} value={f.id}>
                {f.displayName}
              </option>
            ))}
          </Select>
        </Field>
        <button
          type="button"
          onClick={() => void breakItDown()}
          disabled={completeBusy || !bible || session.story.trim().length === 0}
          title={!bible ? 'Wrap up the interview first — the bible rides into the breakdown' : undefined}
          className="flex items-center gap-2 rounded-md bg-accent/90 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
        >
          {completeBusy ? (
            <>
              <Loader2 size={14} className="animate-spin" aria-hidden /> Handing off…
            </>
          ) : (
            <>Break it down →</>
          )}
        </button>
      </section>

      {useAsStory !== null && (
        <ConfirmDialog
          title="Use this as the story?"
          body={
            <div className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md border border-white/[0.06] bg-black/25 p-3 text-xs leading-relaxed text-neutral-300">
              {useAsStory}
            </div>
          }
          confirmLabel="Use as story"
          onConfirm={() => {
            const text = useAsStory
            setUseAsStory(null)
            void updateStory(text).then((ok) => {
              if (ok) setDrafting(false)
            })
          }}
          onCancel={() => setUseAsStory(null)}
        />
      )}
    </div>
  )
}

function BibleFact({ label, value }: { label: string; value: string }) {
  if (!value) return null
  return (
    <div className="min-w-0">
      <dt className="font-meta text-[9px] uppercase tracking-wide text-neutral-600">{label}</dt>
      <dd className="truncate text-neutral-200" title={value}>
        {value}
      </dd>
    </div>
  )
}

function SheetStrip({
  title,
  proposals,
  projectId,
  anchorId,
  coverage = false
}: {
  title: string
  proposals: OnboardingProposal[]
  projectId: string
  anchorId: string | null
  coverage?: boolean
}) {
  return (
    <div className="rounded-lg border border-white/[0.06] bg-white/[0.03] p-3">
      <p className="mb-2 font-meta text-[10px] uppercase tracking-wide text-neutral-500">{title}</p>
      {proposals.length === 0 ? (
        <p className="text-xs text-neutral-600">None approved — the breakdown proposes its own.</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {proposals.map((p) => {
            const revisionId =
              p.sheet.approvedRevisionId ??
              [...p.sheet.attempts].reverse().find((a) => a.revisionId)?.revisionId ??
              null
            const approvedCoverage = p.coverageViews.filter(
              (v) => v.imageStatus === 'approved'
            ).length
            return (
              <div key={p.key} className="w-20">
                <div className="relative aspect-square overflow-hidden rounded-md border border-white/[0.06] bg-black/40">
                  {revisionId ? (
                    <img
                      src={thumbUrl(projectId, revisionId)}
                      alt={p.name}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span className="flex h-full items-center justify-center text-[9px] text-neutral-600">
                      no image
                    </span>
                  )}
                  {revisionId && revisionId === anchorId && (
                    <Star
                      size={10}
                      className="absolute right-1 top-1 fill-accent text-accent"
                      aria-label="Style anchor"
                    />
                  )}
                </div>
                <p className="mt-0.5 truncate text-center text-[10px] text-neutral-400" title={p.name}>
                  {p.name}
                </p>
                {coverage && p.coverageViews.length > 0 && (
                  <p className="text-center font-meta text-[9px] text-neutral-600">
                    {approvedCoverage}/{p.coverageViews.length} views
                  </p>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
