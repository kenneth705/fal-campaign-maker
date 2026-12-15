import { describe, expect, it } from 'vitest'
import { editorDocumentSchema, type EditorDocument } from '@shared/editor/document'
import { analyzeCompositorExportSupport, exportFrameCount } from './scene-exporter'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const REV_A = '22222222-2222-4222-8222-222222222222'

function makeDoc(options: { placeholder?: boolean; empty?: boolean } = {}): EditorDocument {
  const clips = options.empty
    ? []
    : [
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
          videoFadeOut: 0
        },
        ...(options.placeholder
          ? [
              {
                id: 'clip-b',
                trackId: 'track-v1',
                timelineStart: 4,
                linkId: null,
                slotId: PROJECT_ID,
                kind: 'placeholder',
                duration: 4,
                label: 'Shot 2'
              }
            ]
          : [])
      ]
  return editorDocumentSchema.parse({
    schemaVersion: 2,
    projectId: PROJECT_ID,
    settings: { width: 1920, height: 1080, fps: 30 },
    timeline: {
      id: 'timeline-1',
      tracks: [
        { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
        { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: true }
      ],
      clips,
      transitions: [],
      markers: []
    }
  })
}

describe('exportFrameCount', () => {
  it('keeps exactly N frames as N', () => {
    expect(exportFrameCount(4, 30)).toBe(120)
  })

  it('does not drop the last frame of an ε-longer timeline (upstream floor bug)', () => {
    // 120.6 frames of content: floor() would export 120 and truncate the tail.
    expect(exportFrameCount(4.02, 30)).toBe(121)
  })

  it('never returns zero frames', () => {
    expect(exportFrameCount(0.001, 30)).toBe(1)
  })
})

describe('analyzeCompositorExportSupport', () => {
  it('accepts a plain video timeline (v2 features are NOT blockers on this path)', () => {
    expect(analyzeCompositorExportSupport(makeDoc())).toEqual({ supported: true, issues: [] })
  })

  it('flags placeholders with the label (id) format the dialog matches on', () => {
    const analysis = analyzeCompositorExportSupport(makeDoc({ placeholder: true }))
    expect(analysis.supported).toBe(false)
    expect(analysis.issues).toEqual([
      { reason: 'Placeholder clips (no video generated yet)', clipIds: ['Shot 2 (clip-b)'] }
    ])
  })

  it('flags an empty timeline', () => {
    const analysis = analyzeCompositorExportSupport(makeDoc({ empty: true }))
    expect(analysis.supported).toBe(false)
    expect(analysis.issues).toEqual([{ reason: 'Empty timeline', clipIds: [] }])
  })
})
