import { describe, expect, it } from 'vitest'
import { audio, doc, image, placeholder, REVISION_A, REVISION_B, textClip, video } from '../editor/test-fixtures'
import { analyzeFcp7ExportSupport, buildFcp7Xml, type Fcp7MediaInfo } from './fcp7'

const media = new Map<string, Fcp7MediaInfo>([
  [
    REVISION_A,
    {
      revisionId: REVISION_A,
      displayName: 'Camera A.mp4',
      kind: 'video',
      durationSeconds: 12,
      fps: 24,
      hasAudio: true,
      width: 1280,
      height: 720
    }
  ],
  [
    REVISION_B,
    {
      revisionId: REVISION_B,
      displayName: 'Camera B.mp4',
      kind: 'video',
      durationSeconds: 12,
      fps: 24,
      hasAudio: true,
      width: 1280,
      height: 720
    }
  ]
])

const paths = new Map([
  [REVISION_A, '/Exports/Test/media/Camera A.mp4'],
  [REVISION_B, '/Exports/Test/media/Camera #B.mp4']
])

function build(document: ReturnType<typeof doc>, placeholders: 'block' | 'skip' = 'block') {
  return buildFcp7Xml(document, {
    sequenceName: 'Sequence & One',
    mediaByRevision: media,
    filePathByRevision: paths,
    options: { placeholders }
  })
}

describe('buildFcp7Xml', () => {
  it('writes deterministic linked clips, define-once files, and an inline start-aligned dissolve', () => {
    const document = doc({
      clips: [
        video({ id: 'video-a', linkId: 'link-a', sourceOut: 2 }),
        audio({
          id: 'audio-a',
          linkId: 'link-a',
          source: { revisionId: REVISION_A },
          sourceOut: 2
        }),
        video({
          id: 'video-b',
          timelineStart: 2,
          source: { revisionId: REVISION_B },
          sourceOut: 4
        })
      ],
      transitions: [
        {
          id: 'dissolve-a',
          trackId: 'track-v1',
          leftClipId: 'video-a',
          rightClipId: 'video-b',
          type: 'dissolve',
          duration: 0.5
        }
      ]
    })
    const { xml } = build(document)

    expect(xml).toContain('<xmeml version="4">')
    expect(xml).toContain('<clipitem id="clipitem-video-a">')
    expect(xml).toContain(`<masterclipid>masterclip-${REVISION_A}</masterclipid>`)
    expect(xml).toContain(`<file id="file-${REVISION_A}">`)
    expect(xml).toContain(`<file id="file-${REVISION_A}"/>`)
    expect(xml.match(new RegExp(`<pathurl>[^<]*Camera%20A\\.mp4</pathurl>`, 'g'))).toHaveLength(1)
    expect(xml).toContain('Camera%20%23B.mp4')
    expect(xml.match(/<link>/g)).toHaveLength(4)
    expect(xml).toContain('<linkclipref>clipitem-video-a</linkclipref>')
    expect(xml).toContain('<linkclipref>clipitem-audio-a</linkclipref>')
    expect(xml).toContain('<groupindex>1</groupindex>')
    expect(xml.indexOf('</clipitem>')).toBeLessThan(
      xml.indexOf('<transitionitem id="transitionitem-dissolve-a">')
    )
    expect(xml.indexOf('<transitionitem id="transitionitem-dissolve-a">')).toBeLessThan(
      xml.indexOf('<clipitem id="clipitem-video-b">')
    )
    expect(xml).toContain('<start>48</start>')
    expect(xml).toContain('<end>60</end>')
    expect(xml).toContain('<alignment>start</alignment>')
    expect(xml).toContain('<effectid>Cross Dissolve</effectid>')
    expect(build(document).xml).toBe(xml)
  })

  it('writes sequence markers after media', () => {
    const { xml } = build(
      doc({
        clips: [video({ id: 'clip', sourceOut: 2 })],
        markers: [{ id: 'marker', kind: 'scene', refId: 'scene-1', name: 'Scene <1>', time: 1.25 }]
      })
    )
    expect(xml).toContain(
      '<marker>\n      <name>Scene &lt;1&gt;</name>\n      <comment>scene</comment>\n      <in>30</in>\n      <out>-1</out>\n    </marker>'
    )
    expect(xml.indexOf('</media>')).toBeLessThan(xml.indexOf('<marker>'))
  })

  it('uses canonical NTSC rates and effective-rate frame math at 23.976', () => {
    const document = doc({ clips: [video({ id: 'ntsc', timelineStart: 1, sourceIn: 1, sourceOut: 2 })] })
    document.settings.fps = 23.976
    const { xml, warnings } = build(document)
    expect(xml).toContain('<timebase>24</timebase>\n      <ntsc>TRUE</ntsc>')
    expect(xml).toContain('<start>24</start>')
    expect(xml).toContain('<end>48</end>')
    expect(xml).toContain('<in>24</in>')
    expect(xml).toContain('<out>48</out>')
    expect(warnings).toEqual([])
  })

  it('quantizes adjacent cut points instead of independently leaving frame seams', () => {
    const oneThird = 1 / 3
    const { xml } = build(
      doc({
        clips: [
          video({ id: 'third-1', sourceOut: oneThird }),
          video({ id: 'third-2', timelineStart: oneThird, sourceIn: 1, sourceOut: 1 + oneThird }),
          video({ id: 'third-3', timelineStart: 2 * oneThird, sourceIn: 2, sourceOut: 2 + oneThird })
        ]
      })
    )
    const ranges = [...xml.matchAll(/<clipitem id="clipitem-third-\d">[\s\S]*?<start>(\d+)<\/start>[\s\S]*?<end>(\d+)<\/end>/g)]
      .map((match) => ({ start: Number(match[1]), end: Number(match[2]) }))
    expect(ranges).toEqual([
      { start: 0, end: 8 },
      { start: 8, end: 16 },
      { start: 16, end: 24 }
    ])
  })

  it('omits clips that quantize to zero frames and warns during support analysis', () => {
    const document = doc({
      clips: [
        video({ id: 'before', sourceOut: 0.49 }),
        video({ id: 'sub-frame', timelineStart: 0.49, sourceOut: 0.03 }),
        video({ id: 'after', timelineStart: 0.52, sourceOut: 0.48 })
      ]
    })

    const support = analyzeFcp7ExportSupport(document)
    const { xml } = build(document)
    expect(support.warnings).toContain(
      'Clip sub-frame is shorter than one frame at 24 fps and will be omitted from the export'
    )
    expect(xml).not.toContain('clipitem-sub-frame')
    const ranges = [...xml.matchAll(/<clipitem id="clipitem-(before|after)">[\s\S]*?<start>(\d+)<\/start>[\s\S]*?<end>(\d+)<\/end>/g)]
      .map((match) => ({ id: match[1], start: Number(match[2]), end: Number(match[3]) }))
    expect(ranges).toEqual([
      { id: 'before', start: 0, end: 12 },
      { id: 'after', start: 12, end: 24 }
    ])
  })

  it('writes linear audio gain and source-domain fade keyframes', () => {
    const { xml } = build(
      doc({
        clips: [audio({ id: 'levels', sourceIn: 2, sourceOut: 6, volume: 0.5, fadeIn: 1, fadeOut: 0.5 })]
      })
    )
    expect(xml).toContain('<effectid>audiolevels</effectid>')
    expect(xml).toContain('<parameterid>level</parameterid>')
    expect(xml).toContain('<value>0.5</value>')
    expect(xml).toContain('<when>48</when>\n                    <value>0</value>')
    expect(xml).toContain('<when>72</when>\n                    <value>0.5</value>')
    expect(xml).toContain('<when>132</when>\n                    <value>0.5</value>')
    expect(xml).toContain('<when>144</when>\n                    <value>0</value>')
  })

  it('warns about speed changes while preserving timeline duration in the source out point', () => {
    const { xml, warnings } = build(
      doc({ clips: [video({ id: 'fast', sourceIn: 2, sourceOut: 6, speed: 2 })] })
    )
    expect(xml).toContain('<start>0</start>')
    expect(xml).toContain('<end>48</end>')
    expect(xml).toContain('<in>48</in>')
    expect(xml).toContain('<out>96</out>')
    expect(warnings).toContain('Clip fast exported at 100% speed — re-apply 200% in Premiere')
  })

  it('blocks placeholders or skips them as a warned natural gap', () => {
    const document = doc({
      clips: [placeholder({ id: 'missing', label: 'Missing shot', duration: 2 }), video({ id: 'after', timelineStart: 2 })]
    })
    expect(analyzeFcp7ExportSupport(document)).toMatchObject({
      supported: false,
      issues: [{ reason: 'Placeholder clips (no media generated yet)', clipIds: ['missing'] }]
    })
    expect(() => build(document)).toThrow('Missing shot (missing)')
    const skipped = build(document, 'skip')
    expect(skipped.xml).not.toContain('clipitem-missing')
    expect(skipped.xml).toContain('<start>48</start>')
    expect(skipped.warnings).toContain('Skipped placeholder clips: Missing shot')
  })
})

describe('schema v2 FCP 7 guards', () => {
  it('blocks text/image clips and warns when visual attributes are omitted', () => {
    const base = doc()
    const document = doc({
      tracks: [
        ...base.timeline.tracks,
        { id: 'track-t1', type: 'text', name: 'Text', muted: false, locked: false, assemblyManaged: false }
      ],
      clips: [
        video({ id: 'styled-video', masks: [{
          type: 'rectangle', id: 'mask-1', centerX: 0.5, centerY: 0.5, width: 1, height: 1,
          feather: 0, inverted: false, rotation: 0
        }], colorCorrection: {
          brightness: 0, contrast: 1, saturation: 0, temperature: 0, tint: 0,
          exposure: 0, highlights: 0, shadows: 0
        } }),
        image({ id: 'still-image', trackId: 'track-v2' }),
        textClip({ id: 'title-text' })
      ]
    })
    expect(analyzeFcp7ExportSupport(document)).toMatchObject({
      supported: false,
      issues: [expect.objectContaining({ clipIds: ['still-image', 'title-text'] })],
      warnings: ['Clip styled-video exported without masks', 'Clip styled-video exported without color correction']
    })
  })

  it('keeps legacy XML byte-identical across repeated exports', () => {
    const legacy = doc({ clips: [video({ id: 'legacy' })] })
    expect(build(legacy).xml).toBe(build(legacy).xml)
  })
})
