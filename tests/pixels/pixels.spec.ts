import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, chromium, type Page } from '@playwright/test'

// ESM context (package.json "type": "module") — no __dirname/require.
const HERE = dirname(fileURLToPath(import.meta.url))
const requireCjs = createRequire(import.meta.url)

type EngineHook = {
  stats: () => { ready: boolean }
  seek: (time: number) => void
  capturePng: () => Promise<string>
}
declare global {
  interface Window {
    __compositorEngine?: EngineHook
  }
}

/**
 * Compositor pixel regressions (RF-EDIT W12b). See playwright.config.ts for
 * the run contract. The fixture is self-provisioning and idempotent: a small
 * project + one 'Pixel Fixture' timeline covering the compositor's visual
 * vocabulary (plain frame, dissolve, color correction, mask, text title).
 */

const CDP_URL = process.env.FALMM_CDP_URL ?? 'http://127.0.0.1:9222'
const PROJECT_NAME = 'W12B Pixel Fixture'
const TIMELINE_NAME = 'Pixel Fixture'
const MEDIA_DIR = join(HERE, '.media')

const CASES: Array<{ name: string; time: number }> = [
  { name: 'plain-red-with-title', time: 1.0 },
  { name: 'dissolve-midpoint', time: 3.5 },
  { name: 'color-corrected-blue', time: 5.0 },
  { name: 'masked-red', time: 7.0 }
]

function generateMedia(): { red: string; blue: string } {
  mkdirSync(MEDIA_DIR, { recursive: true })
  const red = join(MEDIA_DIR, 'pixel-red.mp4')
  const blue = join(MEDIA_DIR, 'pixel-blue.mp4')
  const ffmpeg = requireCjs('ffmpeg-static') as string
  for (const [path, color] of [
    [red, 'red'],
    [blue, 'blue']
  ] as const) {
    if (existsSync(path)) continue
    execFileSync(ffmpeg, [
      '-y',
      '-f', 'lavfi', '-i', `color=c=${color}:s=640x360:r=30:d=8`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      path
    ])
  }
  return { red, blue }
}

/** The fixture document, built against the two imported revision ids. */
function fixtureBody(redRev: string, blueRev: string): string {
  const doc = {
    schemaVersion: 2,
    projectId: '00000000-0000-4000-8000-000000000000', // restamped on save
    settings: { width: 640, height: 360, fps: 30 },
    timeline: {
      id: 'timeline-1',
      tracks: [
        { id: 'track-t1', type: 'text', name: 'T1', assemblyManaged: false },
        { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: false },
        { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: false }
      ],
      clips: [
        {
          id: 'clip-red',
          trackId: 'track-v1',
          timelineStart: 0,
          linkId: null,
          slotId: null,
          kind: 'video',
          source: { revisionId: redRev },
          sourceIn: 0,
          sourceOut: 3,
          speed: 1,
          videoFadeIn: 0,
          videoFadeOut: 0
        },
        {
          id: 'clip-blue',
          trackId: 'track-v1',
          timelineStart: 3,
          linkId: null,
          slotId: null,
          kind: 'video',
          source: { revisionId: blueRev },
          sourceIn: 0,
          sourceOut: 3,
          speed: 1,
          videoFadeIn: 0,
          videoFadeOut: 0,
          colorCorrection: { brightness: 30, saturation: 45, temperature: 25 }
        },
        {
          id: 'clip-red-masked',
          trackId: 'track-v1',
          timelineStart: 6,
          linkId: null,
          slotId: null,
          kind: 'video',
          source: { revisionId: redRev },
          sourceIn: 3,
          sourceOut: 5,
          speed: 1,
          videoFadeIn: 0,
          videoFadeOut: 0,
          masks: [
            {
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              type: 'ellipse',
              centerX: 0.5,
              centerY: 0.5,
              width: 0.6,
              height: 0.6,
              rotation: 0,
              feather: 0.08,
              inverted: false
            }
          ]
        },
        {
          id: 'clip-title',
          trackId: 'track-t1',
          timelineStart: 0,
          linkId: null,
          slotId: null,
          kind: 'text',
          role: 'title',
          content: 'PIXEL FIXTURE',
          duration: 8,
          position: { x: 0.5, y: 0.18 },
          style: { fontSize: 48 }
        }
      ],
      transitions: [
        {
          id: 'transition-1',
          trackId: 'track-v1',
          leftClipId: 'clip-red',
          rightClipId: 'clip-blue',
          type: 'dissolve',
          duration: 1
        }
      ],
      markers: []
    }
  }
  return JSON.stringify(doc)
}

/** IPC through the preload bridge; unwraps the app's {ok,value} envelope. */
async function ipc<T>(page: Page, channel: string, input: unknown): Promise<T> {
  const result = (await page.evaluate(
    async ([ch, inp]) => {
      const bridge = (window as never as Record<string, Record<string, (i: unknown) => Promise<unknown>>>)
        .falmm
      return bridge[ch as string]!(inp)
    },
    [channel, input] as const
  )) as { ok: boolean; value?: T; error?: { message?: string } } | T
  if (result && typeof result === 'object' && 'ok' in (result as object)) {
    const envelope = result as { ok: boolean; value?: T; error?: { message?: string } }
    if (!envelope.ok) throw new Error(`${channel} failed: ${envelope.error?.message}`)
    return envelope.value as T
  }
  return result as T
}

test('compositor pixel references', async () => {
  const media = generateMedia()
  const browser = await chromium.connectOverCDP(CDP_URL)
  const page = browser
    .contexts()[0]!
    .pages()
    .find((p) => /index\.html|localhost:\d+/.test(p.url()))
  expect(page, 'no app page found on the CDP endpoint').toBeTruthy()
  await page!.bringToFront()

  // --- provision (idempotent) ------------------------------------------------
  const projects = await ipc<{ projects: Array<{ id: string; name: string }> }>(
    page!,
    'listProjects',
    {}
  )
  let projectId = projects.projects.find((p) => p.name === PROJECT_NAME)?.id
  if (!projectId) {
    const created = await ipc<{ project: { id: string } }>(page!, 'createProject', {
      name: PROJECT_NAME
    })
    projectId = created.project.id
  }
  await ipc(page!, 'openProject', { projectId })

  type AssetList = { assets: Array<{ asset: { displayName: string; activeRevisionId: string } }> }
  const findRev = (list: AssetList, needle: string): string | null =>
    list.assets.find((a) => a.asset.displayName.includes(needle))?.asset.activeRevisionId ?? null
  let assets = await ipc<AssetList>(page!, 'listAssets', { projectId })
  if (!findRev(assets, 'pixel-red') || !findRev(assets, 'pixel-blue')) {
    await ipc(page!, 'importMediaPaths', { projectId, paths: [media.red, media.blue] })
    assets = await ipc<AssetList>(page!, 'listAssets', { projectId })
  }
  const redRev = findRev(assets, 'pixel-red')
  const blueRev = findRev(assets, 'pixel-blue')
  expect(redRev && blueRev, 'fixture media revisions missing after import').toBeTruthy()

  // Refresh the document body EVERY run — a stale fixture from an older
  // harness version must never masquerade as this commit's coverage.
  const docs = await ipc<{ documents: Array<{ id: string; name: string }> }>(
    page!,
    'listEditorDocuments',
    { projectId }
  )
  let documentId = docs.documents.find((d) => d.name === TIMELINE_NAME)?.id
  if (!documentId) {
    const created = await ipc<{ documentId: string }>(page!, 'createEditorDocument', {
      projectId,
      name: TIMELINE_NAME,
      body: fixtureBody(redRev!, blueRev!),
      scopeType: 'custom'
    })
    documentId = created.documentId
  } else {
    const current = await ipc<{ body: string; revision: number }>(page!, 'getEditorDocumentById', {
      projectId,
      documentId
    })
    await ipc(page!, 'saveEditorDocumentById', {
      projectId,
      documentId,
      body: fixtureBody(redRev!, blueRev!),
      expectedRevision: current.revision
    })
  }

  // --- open through the real UI ---------------------------------------------
  const backToProjects = page!.getByTitle('Back to Projects')
  if (await backToProjects.isVisible().catch(() => false)) await backToProjects.click()
  await page!.getByText(PROJECT_NAME, { exact: true }).first().click()
  await page!.getByText('Video Editor', { exact: true }).click()
  const switcher = page!.getByTitle('Switch timeline (edits are saved first)')
  await switcher.waitFor({ state: 'visible', timeout: 30_000 })
  await switcher.selectOption({ label: TIMELINE_NAME })

  // Engine + decoders warm up; the hook appears when the editor mounts.
  await page!.waitForFunction(() => Boolean(window.__compositorEngine?.stats().ready), null, {
    timeout: 60_000
  })

  // --- capture & compare ------------------------------------------------------
  for (const c of CASES) {
    await page!.evaluate((t) => window.__compositorEngine!.seek(t), c.time)
    // Let the seek's decode settle: capture until two consecutive reads agree.
    let dataUrl = ''
    let stable = false
    for (let attempt = 0; attempt < 10 && !stable; attempt++) {
      dataUrl = await page!.evaluate(() => window.__compositorEngine!.capturePng())
      const again = await page!.evaluate(() => window.__compositorEngine!.capturePng())
      stable = dataUrl === again
      if (!stable) await page!.waitForTimeout(300)
    }
    expect(stable, `capture never stabilized at t=${c.time} (${c.name})`).toBe(true)
    const png = Buffer.from(dataUrl.split(',')[1]!, 'base64')
    expect(png).toMatchSnapshot(`${c.name}.png`)
  }

  await browser.close()
})
