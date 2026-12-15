import type { CampaignDesign } from '@shared/campaign/design'
import { useCampaignStore } from '../campaignStore'
import { useDocument } from './useDocument'

export type DesignLookup =
  | { kind: 'loading' }
  | { kind: 'design'; design: CampaignDesign }
  | { kind: 'legacy' }
  | { kind: 'error'; message: string }

/**
 * Whether one exact document revision is a HyperFrames design document
 * (`doc.design`, campaign-design-v1) or a legacy WebGPU composition. Uses the
 * cached revision fetch, so many callers cost one IPC per revision.
 */
export function useDesign(documentId: string, revision: number, projectIdOverride?: string): DesignLookup {
  const storeProject = useCampaignStore((s) => s.projectId)
  const projectId = projectIdOverride ?? storeProject ?? ''
  const doc = useDocument(projectId, documentId, revision)
  if (doc.kind === 'loading') return { kind: 'loading' }
  if (doc.kind === 'error') return { kind: 'error', message: doc.message }
  return doc.fetched.doc.design ? { kind: 'design', design: doc.fetched.doc.design } : { kind: 'legacy' }
}
