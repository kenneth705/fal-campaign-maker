/**
 * DEV / QA ONLY. Seeds a scratch campaign with HyperFrames design masters
 * built from `DESIGN_FIXTURE`, using files imported through the normal asset
 * ingest so the protocol serves them exactly like real campaign media.
 * Exposed on `globalThis.__cmQa` only when CAMPAIGN_MAKER_QA_HOOKS=1 (see
 * src/main/index.ts) for the Playwright harness (`scripts/qa-html-player.mjs`);
 * never reachable from the renderer.
 */
import { basename } from 'node:path'
import { compositionSchema, COMPOSITION_SCHEMA, type CampaignComposition } from '@shared/campaign/composition'
import { campaignDesignSchema, type CampaignDesign } from '@shared/campaign/design'
import { DESIGN_FIXTURE_INPUT } from '@shared/campaign/fixtures/design-fixture'
import { customPreset } from '@shared/campaign/placements'
import { ratioClassOf, type Deliverable } from '@shared/campaign/deliverables'
import type { CampaignService } from './service'
import type { LibraryService } from './library'

export interface DesignSeedFiles {
  plate: string
  character: string
  logo: string
  music: string
  vo: string
  fontDisplay: string
  fontBody: string
}

export interface DesignSeedResult {
  projectId: string
  still: { documentId: string; width: number; height: number }
  motion: { documentId: string; width: number; height: number; duration: number }
  revisions: Record<string, string>
}

export async function seedDesignFixture(
  deps: { campaigns: CampaignService; library: LibraryService },
  files: DesignSeedFiles,
  name = 'HyperFrames QA'
): Promise<DesignSeedResult> {
  const { projectId } = await deps.campaigns.create({ name, brand: 'QA Brand' })
  const c = deps.campaigns
  await c.importAssets(projectId, 'background', 'campaign', [files.plate])
  await c.importAssets(projectId, 'character', 'campaign', [files.character])
  await c.importAssets(projectId, 'logo', 'campaign', [files.logo])
  await c.importAssets(projectId, 'audio', 'campaign', [files.music, files.vo])
  await c.importAssets(projectId, 'font', 'brand', [files.fontDisplay, files.fontBody])

  const state = c.state(projectId)
  const revOf = (path: string): string => {
    const stem = basename(path).replace(/\.[^.]+$/, '')
    const hit = state.assets.find((a) => a.name === basename(path) || a.name === stem || a.name.startsWith(stem))
    if (!hit) throw new Error(`Seed: imported asset for ${basename(path)} not found (have: ${state.assets.map((a) => a.name).join(', ')})`)
    return hit.revisionId
  }
  const { campaign, store } = c.context(projectId)
  const fontRevs = deps.library
    .listAssets({ brandId: campaign.brandId ?? undefined })
    .filter((a) => a.role === 'font')
    .map((a) => ({ name: a.name, rev: a.revisions.at(-1)?.id }))
  const fontRev = (path: string): string => {
    const stem = basename(path).replace(/\.[^.]+$/, '')
    const hit = fontRevs.find((f) => f.name === basename(path) || f.name.startsWith(stem)) ?? null
    if (!hit?.rev) throw new Error(`Seed: brand font ${basename(path)} not found (have: ${fontRevs.map((f) => f.name).join(', ')})`)
    return hit.rev
  }

  const revisions: Record<string, string> = {
    'rev-plate-square': revOf(files.plate),
    'rev-character': revOf(files.character),
    'rev-logo': revOf(files.logo),
    'rev-music': revOf(files.music),
    'rev-vo': revOf(files.vo),
    'rev-font-focal': fontRev(files.fontDisplay),
    'rev-font-hal': fontRev(files.fontBody)
  }
  const design: CampaignDesign = campaignDesignSchema.parse(
    JSON.parse(JSON.stringify(DESIGN_FIXTURE_INPUT), (_key, value: unknown) =>
      typeof value === 'string' && value in revisions ? revisions[value] : value
    )
  )

  const run = `qa${Date.now().toString(36)}`
  const make = (kind: 'static' | 'video'): { deliverable: Deliverable; doc: CampaignComposition } => {
    const { width, height } = design.base
    const documentId = kind === 'static' ? `master-still-${run}` : `master-motion-${run}`
    const rules = customPreset({ platform: 'Master', placement: kind === 'static' ? 'Still master' : 'Motion master', kind, width, height })
    const deliverable: Deliverable = {
      id: `${documentId}-d`,
      campaignId: campaign.id,
      label: kind === 'static' ? `Master still ${width}×${height}` : `Motion master ${width}×${height}`,
      platform: 'Master',
      placement: kind === 'static' ? 'Still master' : 'Motion master',
      presetId: null,
      rules: { ...rules, safeArea: [0.06, 0.06, 0.06, 0.06] },
      kind,
      width,
      height,
      ratioClass: ratioClassOf(width, height),
      duration: kind === 'video' ? design.duration : 0,
      creativeVersion: 'A',
      isMaster: true,
      documentId,
      sort: kind === 'static' ? -2 : -1
    }
    const doc = compositionSchema.parse({
      schema: COMPOSITION_SCHEMA,
      id: documentId,
      deliverableId: deliverable.id,
      layoutFamily: 'design',
      output: { kind, width, height, fps: design.fps, duration: deliverable.duration },
      background: design.background.color,
      layers: [],
      design
    })
    return { deliverable, doc }
  }
  const still = make('static')
  const motion = make('video')
  store.addDeliverable(still.deliverable, still.doc)
  store.addDeliverable(motion.deliverable, motion.doc)
  store.setStage(campaign.id, 'masters')
  return {
    projectId,
    still: { documentId: still.deliverable.documentId, width: still.deliverable.width, height: still.deliverable.height },
    motion: {
      documentId: motion.deliverable.documentId,
      width: motion.deliverable.width,
      height: motion.deliverable.height,
      duration: motion.deliverable.duration
    },
    revisions
  }
}
