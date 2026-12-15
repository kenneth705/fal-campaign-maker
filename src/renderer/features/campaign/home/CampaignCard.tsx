import type { z } from 'zod'
import type { campaignSummarySchema } from '@shared/ipc/schema/campaign'
import { STAGE_LABELS } from '../lib/stages'

export type CampaignSummary = z.infer<typeof campaignSummarySchema>

function formatDate(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function CampaignCard({
  campaign,
  onOpen
}: {
  campaign: CampaignSummary
  onOpen: () => void
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="glass-panel flex h-full w-full flex-col gap-3 p-4 text-left transition-colors hover:bg-white/[0.06]"
    >
      <div className="min-w-0">
        <p className="truncate text-base font-medium text-white">{campaign.name}</p>
        <p className="truncate text-sm text-neutral-400">{campaign.brand ?? 'No brand yet'}</p>
      </div>
      <div className="mt-auto flex items-center gap-2 text-xs text-neutral-400">
        <span className="rounded-full border border-white/[0.1] px-2 py-0.5 text-neutral-200">
          {STAGE_LABELS[campaign.stage]}
        </span>
        <span>
          {campaign.deliverableCount}{' '}
          {campaign.deliverableCount === 1 ? 'deliverable' : 'deliverables'}
        </span>
        <span className="ml-auto text-neutral-500">{formatDate(campaign.updatedAt)}</span>
      </div>
    </button>
  )
}
