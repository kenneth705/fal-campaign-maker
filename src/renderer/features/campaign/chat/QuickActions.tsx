import { Sparkles } from 'lucide-react'
import { Button, toast } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { versionsForCount } from '../lib/ratio-groups'
import { mastersApproved } from '../lib/masters'

/** Contextual next step, so nobody has to know what to type. */
export function QuickActions({ disabled }: { disabled: boolean }) {
  const state = useCampaignStore((s) => s.state)
  const proposeConcepts = useCampaignStore((s) => s.proposeConcepts)
  const produceMasters = useCampaignStore((s) => s.produceMasters)
  const buildDeliverables = useCampaignStore((s) => s.buildDeliverables)
  const setActiveStage = useCampaignStore((s) => s.setActiveStage)
  const picked = useCampaignStore((s) => s.pickedPresetIds)
  if (!state) return null

  const { campaign, concepts, deliverables } = state
  const selected = concepts.find((c) => c.status === 'selected')
  const masters = deliverables.filter((d) => d.isMaster)
  const derived = deliverables.filter((d) => !d.isMaster)

  const actions: Array<{ label: string; run: () => void }> = []
  if (campaign.stage === 'brief' && campaign.brief.readyForConcepts) {
    actions.push({ label: 'Propose concepts', run: () => void proposeConcepts(3) })
  }
  const producing = state.jobs.some((j) => !['succeeded', 'failed', 'cancelled'].includes(j.state))
  if (selected && masters.length === 0 && !producing) {
    actions.push({ label: 'Make the master', run: () => void produceMasters(selected.id) })
  }
  if (mastersApproved(masters) && derived.length === 0) {
    actions.push({
      label: 'Build deliverables',
      run: () => {
        const presetIds = picked ?? [...new Set(campaign.brief.channels.flatMap((c) => c.presetIds))]
        if (presetIds.length === 0) {
          setActiveStage('deliverables')
          toast({
            title: 'Pick where the ads will run',
            detail: 'Choose sizes in the list, then build.',
            tone: 'info'
          })
          return
        }
        void buildDeliverables({
          presetIds,
          custom: [],
          versions: versionsForCount(campaign.brief.variants.count)
        })
      }
    })
  }
  if (actions.length === 0) return null

  return (
    <div className="flex flex-wrap gap-1.5">
      {actions.map((a) => (
        <Button
          key={a.label}
          size="sm"
          variant="outline"
          disabled={disabled}
          icon={<Sparkles size={12} aria-hidden />}
          onClick={a.run}
          className="rounded-full"
        >
          {a.label}
        </Button>
      ))}
    </div>
  )
}
