import { describe, expect, it } from 'vitest'
import { parseAss } from './ass'
import { parseSubtitleFile } from './parse'
import { parseSrt } from './srt'

describe('parseSrt', () => {
  it('parses indexed and index-less cues, timestamps, and multiline text', () => {
    const result = parseSrt({
      input:
        '1\r\n00:00:01,5 --> 00:00:02,750\r\nFirst line\r\nSecond line\r\n\r\n' +
        '00:00:03.125 --> 00:00:04.250\r\nIndex-less'
    })

    expect(result).toEqual({
      cues: [
        { text: 'First line\nSecond line', startTime: 1.5, duration: 1.25 },
        { text: 'Index-less', startTime: 3.125, duration: 1.125 }
      ],
      skippedCueCount: 0,
      warnings: []
    })
  })

  it('skips malformed, empty, and non-positive cues', () => {
    const result = parseSrt({
      input: `1
not a timestamp
Broken

2
00:00:01,000 --> 00:00:02,000

3
00:00:03,000 --> 00:00:03,000
No duration`
    })

    expect(result.cues).toEqual([])
    expect(result.skippedCueCount).toBe(3)
  })

  it('returns an empty result for empty input', () => {
    expect(parseSrt({ input: ' \r\n ' })).toEqual({
      cues: [],
      skippedCueCount: 0,
      warnings: []
    })
  })
})

describe('parseAss', () => {
  it('parses cue timing, text, play resolution, style flags, colors, and inline text', () => {
    const result = parseAss({
      input: `[Script Info]
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Inter,54,&H000000FF,&H00000000,&H00000000,&H8000FF00,-1,1,0,0,100,100,2,0,1,0,0,2,192,96,108,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.25,0:00:03.50,Default,,0,0,0,,{\\i1}Hello{\\i0}\\Nworld`
    })

    expect(result.cues).toHaveLength(1)
    expect(result.cues[0]).toMatchObject({
      text: 'Hello\nworld',
      startTime: 1.25,
      duration: 2.25,
      style: {
        fontFamily: 'Inter',
        fontSizeRatioOfPlayHeight: 0.05,
        color: '#ff0000',
        bold: true,
        italic: true,
        letterSpacing: 2,
        align: 'center',
        placement: {
          verticalAlign: 'bottom',
          marginLeftRatio: 0.1,
          marginRightRatio: 0.05,
          marginVerticalRatio: 0.1
        }
      }
    })
    expect(result.warnings.join(' ')).toMatch(/inline override tags/)
  })

  it('maps top alignment and opaque-box backgrounds and warns for unsupported styles', () => {
    const result = parseAss({
      input: `[Script Info]
PlayResX: 400
PlayResY: 200
[V4 Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV
Style: Default,Arial,20,&H0000FF00,&H000000FF,0,0,1,0,100,100,0,0,3,0,0,7,40,20,10
[Events]
Format: Start, End, Style, Effect, Text
Dialogue: 0:00:00.00,0:00:01.00,Default,,Top`
    })

    expect(result.cues[0]?.style).toMatchObject({
      color: '#00ff00',
      align: 'left',
      placement: {
        verticalAlign: 'top',
        marginLeftRatio: 0.1,
        marginRightRatio: 0.05,
        marginVerticalRatio: 0.05
      },
      background: { enabled: true, color: '#ff0000' }
    })
    expect(result.warnings.join(' ')).toMatch(/unsupported ASS style features/)
  })

  it('counts non-dialogue events, skips invalid durations, and reports effects and styles', () => {
    const result = parseAss({
      input: `[V4+ Styles]
Format: Name, Fontname, Fontsize, Alignment
Style: Default,Arial,20,2
[Events]
Format: Start, End, Style, Effect, Text
Comment: 0:00:00.00,0:00:01.00,Default,,Note
Picture: 0:00:00.00,0:00:01.00,Default,,Image
Dialogue: 0:00:02.00,0:00:01.00,Default,,Backwards
Dialogue: 0:00:01.00,0:00:02.00,Missing,scroll up,Visible`
    })

    expect(result.cues).toHaveLength(1)
    expect(result.skippedCueCount).toBe(3)
    expect(result.warnings.join(' ')).toMatch(/2 non-dialogue ASS event/)
    expect(result.warnings.join(' ')).toMatch(/missing ASS styles/)
    expect(result.warnings.join(' ')).toMatch(/event effects/)
  })
})

describe('parseSubtitleFile', () => {
  it('dispatches case-insensitively by extension', () => {
    expect(parseSubtitleFile({ fileName: 'captions.SRT', input: '' }).cues).toEqual([])
    expect(parseSubtitleFile({ fileName: 'captions.AsS', input: '' }).cues).toEqual([])
  })

  it('includes the unsupported extension in its error', () => {
    expect(() => parseSubtitleFile({ fileName: 'captions.vtt', input: '' })).toThrow(
      'Unsupported subtitle format: vtt'
    )
  })
})
