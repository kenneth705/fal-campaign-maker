import { useCampaignStore } from '../campaignStore'
import { BriefPane } from '../brief/BriefPane'
import { ConceptsPane } from '../concepts/ConceptsPane'
import { MastersPane } from '../masters/MastersPane'
import { DeliverablesPane } from '../deliverables/DeliverablesPane'
import { ExportPane } from '../exporting/ExportPane'

export function StagePane({ projectId }: { projectId: string }) {
  const active = useCampaignStore((s) => s.activeStage)
  switch (active) {
    case 'brief':
      return <BriefPane />
    case 'concepts':
      return <ConceptsPane />
    case 'masters':
      return <MastersPane projectId={projectId} />
    case 'deliverables':
      return <DeliverablesPane projectId={projectId} />
    case 'export':
      return <ExportPane projectId={projectId} />
  }
}
