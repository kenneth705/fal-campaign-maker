import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { editorDocumentSchema, type EditorDocument } from '@shared/editor/document'
import { buildFrame, type FrameSourceReader } from '../../src/renderer/features/editor/preview-engine/frame-builder'

/**
 * RF-EDIT W12b regression goldens: the FrameDescriptor lowering (buildFrame)
 * snapshotted as JSON for one representative document per feature. This is
 * the always-on gate that replaced the deleted legacy render goldens — any
 * change to what the compositor is ASKED to draw (texture ids/hashes,
 * transforms, effect passes, masks, opacity, blend, ordering) fails here.
 *
 * Regenerate deliberately with `npm run gen:frame-goldens` and review the
 * diff like a golden: an unexplained change is a regression, not noise.
 *
 * Text measurement/raster and font readiness are mocked (jsdom has no canvas
 * text metrics) — the text case pins the descriptor math, not glyph pixels;
 * pixels are the Playwright harness's job (npm run test:pixels).
 */

vi.mock('../../src/renderer/features/editor/preview-engine/font-loader', () => ({ ensureEditorFont: () => Promise.resolve() }))
vi.mock('../../src/renderer/features/editor/preview-engine/text-render', () => ({
  measureText: ({ content, fontScale }: { content: string; fontScale: number }) => ({
    visualWidth: content.length * 12 * fontScale,
    visualHeight: 40 * fontScale,
    lines: content.split('\n')
  }),
  drawText: () => undefined
}))

const GOLDEN_PATH = join(__dirname, '__goldens__', 'frame-descriptors.json')
const UPDATE = process.env.UPDATE_FRAME_GOLDENS === '1'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const REV_A = '22222222-2222-4222-8222-222222222222'
const REV_B = '33333333-3333-4333-8333-333333333333'
const REV_IMG = '55555555-5555-4555-8555-555555555555'

type ClipJson = Record<string, unknown>

function makeDoc(options: {
  clipA?: Partial<ClipJson>
  clipB?: ClipJson | null
  transition?: { type: string; duration: number }
  textClip?: boolean
}): EditorDocument {
  const clips: ClipJson[] = [
    {
      id: 'clip-a',
      trackId: 'track-v1',
      timelineStart: 0,
      linkId: null,
      slotId: null,
      kind: 'video',
      source: { revisionId: REV_A },
      sourceIn: 0,
      sourceOut: 4,
      speed: 1,
      videoFadeIn: 0,
      videoFadeOut: 0,
      ...options.clipA
    }
  ]
  if (options.clipB !== null) {
    clips.push(
      options.clipB ?? {
        id: 'clip-b',
        trackId: 'track-v1',
        timelineStart: 4,
        linkId: null,
        slotId: null,
        kind: 'video',
        source: { revisionId: REV_B },
        sourceIn: 1,
        sourceOut: 5,
        speed: 1,
        videoFadeIn: 0,
        videoFadeOut: 0
      }
    )
  }
  const tracks: Record<string, unknown>[] = [
    { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
    { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: true }
  ]
  if (options.textClip) {
    tracks.unshift({ id: 'track-t1', type: 'text', name: 'T1', assemblyManaged: false })
    clips.push({
      id: 'clip-text',
      trackId: 'track-t1',
      timelineStart: 0,
      linkId: null,
      slotId: null,
      kind: 'text',
      role: 'title',
      content: 'GOLDEN TITLE',
      duration: 8,
      position: { x: 0.5, y: 0.2 },
      style: { fontSize: 96 }
    })
  }
  return editorDocumentSchema.parse({
    schemaVersion: 2,
    projectId: PROJECT_ID,
    settings: { width: 1920, height: 1080, fps: 30 },
    timeline: {
      id: 'timeline-1',
      tracks,
      clips,
      transitions: options.transition
        ? [
            {
              id: 'transition-1',
              trackId: 'track-v1',
              leftClipId: 'clip-a',
              rightClipId: 'clip-b',
              type: options.transition.type,
              duration: options.transition.duration
            }
          ]
        : [],
      markers: []
    }
  }) as EditorDocument
}

/** Deterministic stub sources: canvases carry only dimensions; contentKeys
 *  come from the requested time so descriptor identity stays exact. */
function stubSources(): FrameSourceReader {
  const canvas = (width: number, height: number): OffscreenCanvas =>
    ({ width, height }) as unknown as OffscreenCanvas
  return {
    getVideoFrame: (_revisionId, time) =>
      Promise.resolve({
        canvas: canvas(960, 540) as unknown as HTMLCanvasElement,
        timestamp: time
      }),
    getStill: () => Promise.resolve(canvas(800, 800)),
    getFrozen: () => Promise.resolve(canvas(960, 540))
  }
}

/** JSON-safe view of a BuiltFrame: draw callbacks and canvas sources are not
 *  data — replace them with stable markers; everything else passes through. */
function normalize(value: unknown): unknown {
  if (typeof value === 'function') return '<draw-fn>'
  if (typeof value === 'number') return Number.isFinite(value) ? Number(value.toFixed(9)) : String(value)
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    if ('width' in value && 'height' in value && !('kind' in value) && !('type' in value) && !('centerX' in value)) {
      const v = value as { width: number; height: number }
      if (Object.keys(value).length === 2) return `<canvas ${v.width}x${v.height}>`
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, normalize(v)])
    )
  }
  return value
}

const CASES: Array<{ name: string; doc: () => EditorDocument; time: number }> = [
  { name: 'plain-cut', doc: () => makeDoc({}), time: 1.0 },
  {
    name: 'dissolve-midpoint',
    doc: () => makeDoc({ transition: { type: 'dissolve', duration: 1 } }),
    time: 4.5
  },
  {
    name: 'wipe-left-midpoint',
    doc: () => makeDoc({ transition: { type: 'wipe-left', duration: 1 } }),
    time: 4.5
  },
  {
    name: 'dip-to-black-rising',
    doc: () => makeDoc({ transition: { type: 'dip-to-black', duration: 1 } }),
    time: 3.75
  },
  {
    name: 'retimed-clip',
    doc: () => makeDoc({ clipA: { sourceOut: 8, speed: 2 } }),
    time: 1.0
  },
  {
    name: 'masked-clip',
    doc: () =>
      makeDoc({
        clipA: {
          masks: [
            {
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              type: 'rectangle',
              centerX: 0.5,
              centerY: 0.5,
              width: 0.5,
              height: 0.5,
              rotation: 15,
              feather: 0.05,
              inverted: false
            }
          ]
        }
      }),
    time: 1.0
  },
  {
    name: 'color-corrected-clip',
    doc: () =>
      makeDoc({
        clipA: {
          colorCorrection: { brightness: 40, contrast: -20, saturation: 25, temperature: 30 }
        }
      }),
    time: 1.0
  },
  {
    name: 'opacity-flip-clip',
    doc: () => makeDoc({ clipA: { opacity: 0.6, flipH: true } }),
    time: 1.0
  },
  {
    name: 'text-layer',
    doc: () => makeDoc({ textClip: true }),
    time: 1.0
  },
  {
    name: 'image-still',
    doc: () =>
      makeDoc({
        clipB: {
          id: 'clip-b',
          trackId: 'track-v1',
          timelineStart: 4,
          linkId: null,
          slotId: null,
          kind: 'image',
          source: { revisionId: REV_IMG },
          duration: 4,
          opacity: 0.8
        }
      }),
    time: 5.0
  }
]

async function buildAll(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const c of CASES) {
    const built = await buildFrame({
      document: c.doc(),
      time: c.time,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    out[c.name] = normalize({ textures: built.textures, items: built.items })
  }
  return out
}

describe('frame-descriptor goldens (W12b)', () => {
  it('matches the checked-in golden JSON exactly', async () => {
    const actual = await buildAll()
    if (UPDATE) {
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(actual, null, 2)}\n`)
      return
    }
    expect(existsSync(GOLDEN_PATH), 'golden missing — run npm run gen:frame-goldens').toBe(true)
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, unknown>
    for (const c of CASES) {
      expect(actual[c.name], `case ${c.name} drifted from the golden`).toEqual(golden[c.name])
    }
    expect(Object.keys(golden).sort()).toEqual(CASES.map((c) => c.name).sort())
  })
})
