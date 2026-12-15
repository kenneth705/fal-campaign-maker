import { useEffect } from 'react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import type { EntityWithViews } from '@shared/domain/entities'
import type { AssetWithRevisions } from '@shared/domain/media'
import { ipc } from '../lib/ipc'
import {
  createSharedResource,
  type ResourceHandle,
  type SharedResource
} from './createSharedResource'

// Shared reads of the three lists the renderer refetches everywhere. New code
// uses these; the ~40 existing hand-rolled fetch sites migrate in later batches.

const CATALOG_KEY = 'catalog'

const modelFamiliesResource = createSharedResource<FamilyWithEndpoints[]>(
  async () => (await ipc.listModelFamilies()).families
)

const entitiesResource = createSharedResource<EntityWithViews[]>(async (projectId) => {
  const [characters, locations, props] = await Promise.all([
    ipc.listEntities({ projectId, type: 'character' }),
    ipc.listEntities({ projectId, type: 'location' }),
    ipc.listEntities({ projectId, type: 'prop' })
  ])
  return [...characters.entities, ...locations.entities, ...props.entities]
})

const assetsResource = createSharedResource<AssetWithRevisions[]>(
  async (projectId) => (await ipc.listAssets({ projectId })).assets
)

// A succeeded job has ingested media into the project, so the asset list is
// stale; an entity-view job also lands a new revision on that view. Everything
// else (renames, manual uploads, deletes) still needs an explicit refresh().
let generationUnsubscribe: (() => void) | null = null

function ensureGenerationInvalidation(): void {
  if (generationUnsubscribe || typeof window === 'undefined' || !window.falmm?.onGenerationEvent) {
    return
  }
  generationUnsubscribe = window.falmm.onGenerationEvent(({ job }) => {
    if (job.state !== 'succeeded') return
    assetsResource.invalidate(job.projectId)
    if (job.ownerType === 'entity-view') entitiesResource.invalidate(job.projectId)
  })
}

/** Evict other projects' entries so a project switch cannot serve stale data. */
function useProjectScoped<T>(
  resource: SharedResource<T>,
  projectId: string | null
): ResourceHandle<T> {
  useEffect(() => {
    ensureGenerationInvalidation()
    if (!projectId) return
    resource.invalidateWhere((key) => key !== projectId)
  }, [resource, projectId])
  return resource.useResource(projectId)
}

export function useModelFamilies(): ResourceHandle<FamilyWithEndpoints[]> {
  return modelFamiliesResource.useResource(CATALOG_KEY)
}

export function refreshModelFamilies(): Promise<void> {
  return modelFamiliesResource.refresh(CATALOG_KEY)
}

export function useEntities(projectId: string | null): ResourceHandle<EntityWithViews[]> {
  return useProjectScoped(entitiesResource, projectId)
}

export function useAssets(projectId: string | null): ResourceHandle<AssetWithRevisions[]> {
  return useProjectScoped(assetsResource, projectId)
}

/** After a mutation that the generation feed cannot see (rename, upload, delete). */
export function invalidateProjectData(projectId: string): void {
  entitiesResource.invalidate(projectId)
  assetsResource.invalidate(projectId)
}
