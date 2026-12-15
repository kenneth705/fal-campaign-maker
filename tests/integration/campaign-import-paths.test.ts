import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIpcHandlers } from '@main/ipc/handlers'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import type { AppServices } from '@main/services/bootstrap'

vi.mock('electron', () => ({ app: { once: vi.fn() }, dialog: {}, shell: {} }))

describe('campaign folder import IPC authorization', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it('rejects an unauthorized folder and imports it after drop registration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'campaign-import-ipc-'))
    roots.push(root)
    const folder = join(root, 'Brand')
    mkdirSync(folder)
    writeFileSync(join(folder, 'logo.svg'), '<svg/>')
    const pathAuthorizer = new PathAuthorizer()
    const importPaths = vi.fn().mockResolvedValue(undefined)
    const state = vi.fn().mockReturnValue({ projectId: 'project' })
    const handlers = createIpcHandlers({
      pathAuthorizer,
      campaigns: { importPaths, state, setProjectOpener: vi.fn() }
    } as unknown as AppServices)

    await expect(handlers.campaignImportPaths({ projectId: 'project', paths: [folder] }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED_PATH' })
    expect(importPaths).not.toHaveBeenCalled()

    handlers.registerDroppedPaths({ paths: [folder] })
    await handlers.campaignImportPaths({ projectId: 'project', paths: [folder] })
    expect(importPaths).toHaveBeenCalledWith('project', [realpathSync(folder)])
    expect(state).toHaveBeenCalledWith('project')
  })
})
