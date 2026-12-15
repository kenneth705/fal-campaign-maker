import { useState } from 'react'
import { ArrowRight, Loader2, Package, Plus, Sparkles, Users, MapPin } from 'lucide-react'
import type { OnboardingStage, ProposalKind } from '@shared/domain/onboarding'
import { Dialog, Button } from '../../ui/kit'
import { SheetProposalCard } from './SheetProposalCard'
import { cardMode, unfrozenMasters, visibleProposals } from './proposalMath'
import { useOnboardingStore } from './onboardingStore'
import { BuildMissingSheetsButton } from '../character-sheets/BuildMissingSheetsButton'

// The Cast, Locations, and Props stages share one grid: proposal cards through
// the propose → edit → approve → image-gate lifecycle. "Generate all remaining"
// batches the gesture; Continue advances the rail (locations block only on
// approved-but-unfrozen masters — the doctrine's one hard gate).

const COPY: Record<
  ProposalKind,
  {
    title: string
    intro: string
    proposeLabel: string
    addLabel: string
    /** Plural noun for the "real Library rows" line. */
    noun: string
    /** Noun for the empty state ("No X yet"). */
    emptyNoun: string
    /** What proposing reads out of the story, for the empty state. */
    emptyLead: string
    next: OnboardingStage
    nextLabel: string
  }
> = {
  characters: {
    title: 'Cast',
    intro:
      'Here’s the cast I read out of your story. Sharpen each description — it becomes the character sheet prompt — then generate and approve a sheet image per character.',
    proposeLabel: 'Propose cast from story',
    addLabel: 'New character',
    noun: 'characters',
    emptyNoun: 'cast',
    emptyLead: 'the main characters',
    next: 'voices',
    nextLabel: 'Continue to Voices'
  },
  locations: {
    title: 'Locations',
    intro:
      'The places your story lives. Approve a master still per location first — every coverage view derives from it, and every clip shot there starts from one of these frames.',
    proposeLabel: 'Propose locations from story',
    addLabel: 'New location',
    noun: 'locations',
    emptyNoun: 'locations',
    emptyLead: 'the places it needs',
    next: 'props',
    nextLabel: 'Continue to Props'
  },
  props: {
    title: 'Props',
    intro:
      'The things your story turns on — a locket, a ledger, a key. Pin down what each one looks like and who owns it, then generate and approve a reference image so every shot renders the same object.',
    proposeLabel: 'Propose objects from story',
    addLabel: 'New object',
    noun: 'objects',
    emptyNoun: 'objects',
    emptyLead: 'the objects it turns on',
    next: 'breakdown',
    nextLabel: 'Continue to Script'
  }
}

export function SheetStage({ projectId, kind }: { projectId: string; kind: ProposalKind }) {
  const session = useOnboardingStore((s) => s.session)
  const proposeBusy = useOnboardingStore((s) => s.proposeBusy)
  const sheetBusy = useOnboardingStore((s) => s.sheetBusy)
  const propose = useOnboardingStore((s) => s.propose)
  const addProposal = useOnboardingStore((s) => s.addProposal)
  const approveProposal = useOnboardingStore((s) => s.approveProposal)
  const generateSheet = useOnboardingStore((s) => s.generateSheet)
  const advanceStage = useOnboardingStore((s) => s.advanceStage)
  const skipStage = useOnboardingStore((s) => s.skipStage)
  const buildCharacterSheet = useOnboardingStore((s) => s.buildCharacterSheet)
  const error = useOnboardingStore((s) => s.error)

  const [addOpen, setAddOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const [adding, setAdding] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)

  if (!session) return null
  const copy = COPY[kind]
  const proposals = visibleProposals(session.state[kind])
  const anyApproved = proposals.some((p) => p.status === 'approved')
  const blockers = kind === 'locations' ? unfrozenMasters(session.state.locations) : []
  const busyHere = proposeBusy === kind

  // Everything not yet in (or past) the image pipeline, in one gesture:
  // approve+generate the proposed, generate the approved-but-imageless.
  const remaining = proposals.filter((p) => p.status === 'proposed' || cardMode(p) === 'no-image')
  const generateAllRemaining = async () => {
    setBatchBusy(true)
    try {
      for (const p of remaining) {
        if (p.status === 'proposed') await approveProposal(kind, p.key)
        else await generateSheet(kind, p.key)
      }
    } finally {
      setBatchBusy(false)
    }
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl p-6">
        <div className="mb-1 flex items-center gap-2.5">
          {kind === 'characters' ? (
            <Users size={18} className="text-accent" aria-hidden />
          ) : kind === 'locations' ? (
            <MapPin size={18} className="text-accent" aria-hidden />
          ) : (
            <Package size={18} className="text-accent" aria-hidden />
          )}
          <h1 className="text-lg font-medium text-neutral-100">{copy.title}</h1>
        </div>
        <p className="mb-4 max-w-2xl text-xs leading-relaxed text-neutral-500">{copy.intro}</p>

        {anyApproved && (
          <p className="mb-3 rounded-md border border-white/[0.06] bg-white/[0.03] px-3 py-1.5 font-meta text-[11px] text-neutral-500">
            Approved {copy.noun} are real Library rows — edits here are edits there.
          </p>
        )}

        {error && (
          <p className="mb-3 text-sm text-red-400" role="alert">
            {error}
          </p>
        )}

        <div className="mb-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void propose(kind)}
            disabled={busyHere}
            className="flex items-center gap-1.5 rounded-md bg-accent/90 px-3.5 py-1.5 text-sm font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busyHere ? (
              <Loader2 size={13} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={13} aria-hidden />
            )}
            {busyHere ? 'Reading your story…' : copy.proposeLabel}
          </button>
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06]"
          >
            <Plus size={13} aria-hidden /> {copy.addLabel}
          </button>
          {kind === 'characters' && (
            <BuildMissingSheetsButton
              projectId={projectId}
              refreshToken={session.updatedAt}
              buildCharacterSheet={(entityId) =>
                buildCharacterSheet(entityId, { sheetType: 'production' })
              }
            />
          )}
          {remaining.length > 1 && (
            <button
              type="button"
              onClick={() => void generateAllRemaining()}
              disabled={batchBusy || sheetBusy.length > 0}
              className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-3 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
            >
              {batchBusy && <Loader2 size={13} className="animate-spin" aria-hidden />}
              Generate all remaining ({remaining.length})
            </button>
          )}
        </div>

        {proposals.length === 0 && !busyHere ? (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-white/[0.1] py-16 text-center">
            <p className="text-sm text-neutral-400">No {copy.emptyNoun} yet.</p>
            <p className="max-w-sm text-xs text-neutral-600">
              Let me read the story and propose {copy.emptyLead} — or add one by hand.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(290px,1fr))] items-start gap-3">
            {proposals.map((p) => (
              <SheetProposalCard key={p.key} projectId={projectId} kind={kind} proposal={p} />
            ))}
          </div>
        )}

        <div className="mt-6 flex items-center gap-3 border-t border-white/[0.06] pt-4">
          <button
            type="button"
            onClick={() => void skipStage(session.stage, copy.next)}
            className="text-xs text-neutral-500 underline decoration-neutral-700 underline-offset-2 transition-colors hover:text-neutral-300"
          >
            Skip for now
          </button>
          <div className="ml-auto flex items-center gap-3">
            {blockers.length > 0 && (
              <p className="max-w-md text-right font-meta text-[10px] text-amber-400/90">
                Masters block: approve a still for {blockers.join(', ')} first (coverage never
                blocks).
              </p>
            )}
            <button
              type="button"
              onClick={() => void advanceStage(copy.next)}
              disabled={blockers.length > 0}
              className="flex items-center gap-1.5 rounded-md bg-accent/90 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copy.nextLabel} <ArrowRight size={14} aria-hidden />
            </button>
          </div>
        </div>
      </div>

      {addOpen && (
        <Dialog
          title={copy.addLabel}
          onClose={() => setAddOpen(false)}
          dismissable={!adding}
          footer={
            <Button
              disabled={!newName.trim() || !newDescription.trim()}
              busy={adding}
              onClick={() => {
                void (async () => {
                  setAdding(true)
                  const ok = await addProposal(kind, newName.trim(), newDescription.trim())
                  setAdding(false)
                  if (ok) {
                    setAddOpen(false)
                    setNewName('')
                    setNewDescription('')
                  }
                })()
              }}
            >
              Add
            </Button>
          }
        >
          <label className="mt-4 block text-sm">
            Name
            <input
              aria-label="Name"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              className="mt-1 w-full rounded border border-white/10 bg-black/30 p-2"
            />
          </label>
          <label className="mt-3 block text-sm">
            Visual description
            <textarea
              aria-label="Visual description"
              value={newDescription}
              onChange={(event) => setNewDescription(event.target.value)}
              rows={4}
              className="mt-1 w-full rounded border border-white/10 bg-black/30 p-2"
            />
          </label>
        </Dialog>
      )}
    </div>
  )
}
