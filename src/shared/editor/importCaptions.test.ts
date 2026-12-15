import { describe, expect, it } from 'vitest'
import type { SubtitleCue } from '../subtitles'
import { editorDocumentSchema, type EditorDocument, type TextClip } from './document'
import { buildCaptionImportOps } from './importCaptions'
import { applyOp } from './ops'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'

function makeDoc(withTextTrack = false): EditorDocument {
  return editorDocumentSchema.parse({
    schemaVersion: 2,
    projectId: PROJECT_ID,
    settings: { width: 1920, height: 1080, fps: 30 },
    timeline: {
      id: 'timeline-1',
      tracks: [
        ...(withTextTrack
          ? [{ id: 'track-t1', type: 'text', name: 'Captions', assemblyManaged: false }]
          : []),
        { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
        { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: true }
      ],
      clips: [],
      transitions: [],
      markers: []
    }
  })
}

function mintIds(): () => string {
  let n = 0
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
}

const cue = (startTime: number, duration: number, text = 'Line', style?: SubtitleCue['style']): SubtitleCue =>
  style ? { text, startTime, duration, style } : { text, startTime, duration }

describe('buildCaptionImportOps', () => {
  it('imports cues as hand-made captions (segmentId null) and the ops apply cleanly', () => {
    const doc = makeDoc()
    const result = buildCaptionImportOps({
      document: doc,
      cues: [cue(1, 2, 'Hello'), cue(4, 1.5, 'World')],
      playHeight: 1080,
      knownFontFamilies: ['Inter'],
      mintId: mintIds()
    })
    expect(result.created).toBe(2)
    expect(result.warnings).toEqual([])
    const next = result.ops.reduce((acc, op) => applyOp(acc, op), doc)
    const captions = next.timeline.clips.filter((c): c is TextClip => c.kind === 'text')
    expect(captions).toHaveLength(2)
    expect(captions.every((c) => c.role === 'caption' && c.segmentId === null)).toBe(true)
    // One minted lane, named Captions, at index 0.
    const textTracks = next.timeline.tracks.filter((t) => t.type === 'text')
    expect(textTracks).toHaveLength(1)
    expect(textTracks[0]!.name).toBe('Captions')
    expect(next.timeline.tracks[0]!.id).toBe(textTracks[0]!.id)
  })

  it('stacks overlapping cues onto extra minted lanes instead of throwing', () => {
    const doc = makeDoc()
    const result = buildCaptionImportOps({
      document: doc,
      cues: [cue(0, 3, 'A'), cue(1, 3, 'B (crosstalk)')],
      playHeight: 1080,
      knownFontFamilies: [],
      mintId: mintIds()
    })
    const next = result.ops.reduce((acc, op) => applyOp(acc, op), doc)
    const captions = next.timeline.clips.filter((c): c is TextClip => c.kind === 'text')
    expect(new Set(captions.map((c) => c.trackId)).size).toBe(2)
    expect(next.timeline.tracks.filter((t) => t.type === 'text')).toHaveLength(2)
  })

  it('reuses an existing free text lane before minting', () => {
    const doc = makeDoc(true)
    const result = buildCaptionImportOps({
      document: doc,
      cues: [cue(0, 2)],
      playHeight: 1080,
      knownFontFamilies: [],
      mintId: mintIds()
    })
    expect(result.ops.find((op) => op.type === 'addTrack')).toBeUndefined()
    const insert = result.ops.find((op) => op.type === 'insertClips')
    expect(insert && insert.type === 'insertClips' ? insert.clips[0]!.trackId : null).toBe('track-t1')
  })

  it('maps style overrides: ratio font size wins, unknown family falls back with a warning', () => {
    const doc = makeDoc()
    const result = buildCaptionImportOps({
      document: doc,
      cues: [
        cue(0, 2, 'Styled', {
          fontFamily: 'Comic Sans MS',
          fontSize: 30,
          fontSizeRatioOfPlayHeight: 0.05,
          bold: false,
          italic: true,
          color: '#ffcc00',
          align: 'left',
          background: { enabled: true, color: '#101010' },
          placement: { verticalAlign: 'top', marginVerticalRatio: 0.08 }
        })
      ],
      playHeight: 1080,
      knownFontFamilies: ['Inter', 'Oswald'],
      mintId: mintIds()
    })
    expect(result.warnings).toEqual(['Font "Comic Sans MS" is not bundled — using Inter.'])
    const insert = result.ops.find((op) => op.type === 'insertClips')
    const clip = insert && insert.type === 'insertClips' ? (insert.clips[0] as TextClip) : null
    expect(clip!.style.fontFamily).toBe('Inter')
    expect(clip!.style.fontSize).toBeCloseTo(54, 9) // 0.05 * 1080 beats fontSize 30
    expect(clip!.style.fontWeight).toBe('normal')
    expect(clip!.style.italic).toBe(true)
    expect(clip!.style.color).toBe('#ffcc00')
    expect(clip!.style.align).toBe('left')
    expect(clip!.style.background.enabled).toBe(true)
    expect(clip!.style.background.color).toBe('#101010')
    expect(clip!.position).toEqual({ x: 0.5, y: 0.08 })
  })

  it('skips empty and zero-duration cues', () => {
    const result = buildCaptionImportOps({
      document: makeDoc(),
      cues: [cue(0, 0, 'zero'), cue(1, 2, '')],
      playHeight: 1080,
      knownFontFamilies: [],
      mintId: mintIds()
    })
    expect(result.created).toBe(0)
    expect(result.ops).toEqual([])
  })
})
