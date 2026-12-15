import { useState } from 'react'
import { Lightbulb, RefreshCw, Sparkles } from 'lucide-react'
import type { Concept } from '@shared/campaign/domain'
import { headsOf, historyOf } from '@shared/campaign/concept-versions'
import { Button, EmptyState } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { ConceptCard } from './ConceptCard'

const EMPTY: Concept[] = []

export function ConceptsPane() {
  const concepts = useCampaignStore((s) => s.state?.concepts ?? EMPTY)
  const readyForConcepts = useCampaignStore(
    (s) => s.state?.campaign.brief.readyForConcepts ?? false
  )
  const proposeConcepts = useCampaignStore((s) => s.proposeConcepts)
  const selectConcept = useCampaignStore((s) => s.selectConcept)
  const editConcept = useCampaignStore((s) => s.editConcept)
  const mainBusy = useCampaignStore((s) => s.state?.busy ?? null)
  const hasDeliverables = useCampaignStore((s) => (s.state?.deliverables.length ?? 0) > 0)
  const produceMasters = useCampaignStore((s) => s.produceMasters)
  const hasMasters = useCampaignStore((s) => (s.state?.deliverables ?? []).some((d) => d.isMaster))
  // Production already running: never offer a second (paid) run.
  const producing = useCampaignStore((s) =>
    (s.state?.jobs ?? []).some((j) => !['succeeded', 'failed', 'cancelled'].includes(j.state))
  )
  const [pending, setPending] = useState<string | null>(null)
  const [proposing, setProposing] = useState(false)

  const heads = headsOf(concepts)
  const current = heads.filter((c) => c.status !== 'rejected')
  const rejected = heads.filter((c) => c.status === 'rejected')
  const selected = current.find((c) => c.status === 'selected')

  const propose = async () => {
    setProposing(true)
    await proposeConcepts(3)
    setProposing(false)
  }
  const choose = async (id: string) => {
    setPending(id)
    await selectConcept(id)
    setPending(null)
  }

  return (
    <div className="flex flex-col gap-4 p-5">
      <div className="flex items-center gap-2">
        <div className="flex-1">
          <h2 className="text-sm font-medium text-white">Concepts</h2>
          <p className="text-xs text-neutral-500">
            Drafts of the idea. Pick one to turn into a polished master.
          </p>
        </div>
        {selected && !hasMasters && !producing && (
          <Button
            variant="primary"
            icon={<Sparkles size={14} aria-hidden />}
            onClick={() => void produceMasters(selected.id)}
          >
            Make the master
          </Button>
        )}
        {concepts.length > 0 && (
          <Button
            icon={<RefreshCw size={13} aria-hidden />}
            busy={proposing}
            onClick={() => void propose()}
          >
            Propose again
          </Button>
        )}
      </div>

      {current.length === 0 ? (
        <div className="glass-panel">
          <EmptyState
            icon={<Lightbulb size={28} aria-hidden />}
            title="No concepts yet"
            description={
              readyForConcepts
                ? 'The brief has enough to go on. Ask for a few concepts.'
                : 'Finish the brief in the chat first — or ask for concepts now and we’ll note any assumptions.'
            }
            action={{ label: 'Propose concepts', onClick: () => void propose(), busy: proposing }}
          />
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4">
          {current.map((c) => (
            <ConceptCard
              key={c.id}
              concept={c}
              history={historyOf(c, concepts)}
              onSelect={() => void choose(c.id)}
              selecting={pending === c.id}
              disabled={pending !== null}
              // Copy is fixed once masters exist (changes then go through chat).
              onEdit={hasDeliverables ? undefined : (patch) => editConcept(c.id, patch)}
              editDisabled={pending !== null || proposing || mainBusy !== null || producing}
            />
          ))}
        </div>
      )}

      {rejected.length > 0 && (
        <details className="glass-panel p-3">
          <summary className="cursor-pointer text-xs text-neutral-400">
            Earlier concepts ({rejected.length})
          </summary>
          <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3 opacity-70">
            {rejected.map((c) => (
              <ConceptCard key={c.id} concept={c} history={historyOf(c, concepts)} />
            ))}
          </div>
        </details>
      )}
    </div>
  )
}
