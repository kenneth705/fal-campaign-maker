import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CampaignService } from './service'

describe('campaign asset imports', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it('skips identical content for the same role before media import, including within one batch', async () => {
    const root = mkdtempSync('/private/tmp/campaign-import-assets-')
    roots.push(root)
    const first = join(root, 'logo.png')
    const second = join(root, 'same-logo.png')
    writeFileSync(first, 'same image bytes')
    writeFileSync(second, 'same image bytes')
    const checksum = createHash('sha256').update('same image bytes').digest('hex')
    const rows: Array<{ assetId: string; role: string }> = []
    const mediaRows: Array<{ asset: { id: string }; activeRevision: { checksum: string } }> = []
    const importFiles = vi.fn(async () => {
      const id = `asset-${mediaRows.length + 1}`
      mediaRows.push({ asset: { id }, activeRevision: { checksum } })
      return [{ ok: true, asset: { id } }]
    })
    const notify = vi.fn()
    const service = Object.create(CampaignService.prototype) as CampaignService
    Reflect.set(service, 'deps', { media: { importFiles, listAssets: () => mediaRows } })
    Reflect.set(service, 'context', () => ({
      store: { listSourceAttachments: () => [] },
      campaign: { id: 'campaign', brandId: null },
      assets: { list: () => rows, listAll: () => rows, removalState: () => new Set(), upsert: (row: { assetId: string; role: string }) => rows.push(row) },
      projectPath: root
    }))
    Reflect.set(service, 'notify', notify)
    Reflect.set(service, 'changed', vi.fn())

    await service.importAssets('project', 'logo', 'campaign', [first, second])
    expect(importFiles).toHaveBeenCalledTimes(1)
    expect(rows).toHaveLength(1)
    expect(notify).toHaveBeenLastCalledWith('project', expect.stringContaining('Skipped 1 (already imported)'))

    await service.importAssets('project', 'logo', 'campaign', [first])
    expect(importFiles).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenLastCalledWith('project', 'Imported 0 files. Skipped 1 (already imported).')

    await service.importPaths('project', [first])
    expect(importFiles).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenLastCalledWith('project', 'Imported 0 files. Skipped 1 (already imported).')

    await service.importAssets('project', 'product', 'campaign', [first])
    expect(importFiles).toHaveBeenCalledTimes(2)
    expect(rows.map((row) => row.role)).toEqual(['logo', 'product'])
  })
})
