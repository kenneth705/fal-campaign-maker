import type { CampaignStage } from '@shared/campaign/domain'

export const STAGES: CampaignStage[] = ['brief', 'concepts', 'masters', 'deliverables', 'export']

export const STAGE_LABELS: Record<CampaignStage, string> = {
  brief: 'Brief',
  concepts: 'Concepts',
  masters: 'Masters',
  deliverables: 'Deliverables',
  export: 'Export'
}
