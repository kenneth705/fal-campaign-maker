import * as vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import type { AeBundle, AeLayer } from '@shared/campaign/export-types'
import { buildAeJsx, buildAeReadme } from './ae-jsx'

function layer(id: string, kind: AeLayer['kind']): AeLayer {
  return {
    id,
    name: id,
    kind,
    startTime: 0,
    inPoint: 0,
    outPoint: 5,
    anchorPoint: [50, 25],
    position: [200, 300],
    scale: [100, 100],
    rotation: 0,
    opacity: 100,
    keys: {}
  }
}

function fixture(): AeBundle {
  const logo: AeLayer = {
    ...layer('Logo', 'still'),
    footageId: '__proto__',
    mask: { left: 20, top: 10, width: 100, height: 50 },
    keys: {
      position: [
        { t: 0, value: [-200, 300], easing: 'easeOut' },
        { t: 1, value: [200, 300], easing: 'linear' }
      ],
      scale: [
        { t: 0, value: [50, 50], easing: 'easeInOut' },
        { t: 1, value: [100, 100], easing: 'linear' }
      ]
    }
  }
  const text: AeLayer = {
    ...layer('CTA', 'text'),
    text: {
      lines: ['Try it', 'today'],
      postscriptName: 'TestSans-Regular',
      stroke: null,
      shadow: null,
      fontSizePx: 36,
      leadingPx: 42,
      tracking: 15,
      color: '#ff8040',
      justification: 'center',
      boxWidth: 300,
      boxHeight: 100,
      background: { color: '#101010', width: 120, height: 100, radius: 20 }
    }
  }
  const visual: AeLayer[] = [
    { ...layer('Video', 'footage'), footageId: 'video', startTime: -2, inPoint: 1 },
    logo,
    text,
    {
      ...layer('Triangle', 'shape'),
      shape: { type: 'triangle', width: 100, height: 80, fill: '#ff0000', stroke: '#ffffff', strokeWidth: 2, cornerRadius: 0 }
    },
    {
      ...layer('Dust', 'dust'),
      dust: { width: 100, height: 100, nodePx: 4, colors: ['#ff0000', '#00ff00'], nodes: [[10, 20, 0], [30, 40, 1], [50, 60, 0]] }
    }
  ]
  const comp: AeBundle['comps'][number] = {
    name: 'Square',
    deliverableId: 'square',
    width: 1080,
    height: 1080,
    fps: 30,
    duration: 5,
    bgColor: [0.1, 0.2, 0.3],
    layers: visual,
    audio: (['vo', 'music', 'sfx'] as const).map((role) => ({
      id: role,
      name: role,
      role,
      footageId: 'audio',
      startTime: -1,
      inPoint: 1,
      outPoint: 5,
      gainDb: -6,
      fadeIn: 0.5,
      fadeOut: 1,
      muted: role === 'sfx'
    })),
    captions: {
      layer: { ...text, id: 'captions', name: 'Caption template', keys: {} },
      segments: [
        { start: 1, end: 2, lines: ['First'] },
        { start: 2, end: 3, lines: ['Second'] },
        { start: 4, end: 4.5, lines: ['Third', 'line'] }
      ]
    }
  }
  return {
    campaignName: 'Test campaign',
    bundleName: 'test-r0001',
    footage: [
      { id: '__proto__', relPath: 'media/logo.png', kind: 'image' },
      { id: 'logo-alias', relPath: 'media/logo.png', kind: 'image' },
      { id: 'video', relPath: 'media/video.mp4', kind: 'video' },
      { id: 'audio', relPath: 'media/audio.wav', kind: 'audio' }
    ],
    fonts: [{ postscriptName: 'TestSans-Regular', family: 'Test Sans' }],
    comps: [comp, { ...comp, name: 'Portrait', deliverableId: 'portrait', width: 1080, height: 1920, captions: null }]
  }
}

class MockProperty {
  value: unknown
  children = new Map<string, MockProperty>()
  added: MockProperty[] = []
  keys = new Map<number, unknown>()
  easing = new Map<number, { incoming: { influence: number }[]; outgoing: { influence: number }[] }>()
  interpolation = new Map<number, [string, string]>()

  constructor(public name: string) {}
  get numKeys(): number { return this.keys.size }
  property(name: string): MockProperty {
    let child = this.children.get(name)
    if (!child) {
      child = new MockProperty(name)
      this.children.set(name, child)
    }
    return child
  }
  addProperty(name: string): MockProperty {
    const child = new MockProperty(name)
    this.added.push(child)
    return child
  }
  setValue(value: unknown): void { this.value = value }
  setValueAtTime(time: number, value: unknown): void { this.keys.set(time, value) }
  setTemporalEaseAtKey(index: number, incoming: { influence: number }[], outgoing: { influence: number }[]): void {
    this.easing.set(index, { incoming, outgoing })
  }
  setInterpolationTypeAtKey(index: number, incoming: string, outgoing: string): void {
    this.interpolation.set(index, [incoming, outgoing])
  }
  setSpatialAutoBezierAtKey(): void {}
  setSpatialContinuousAtKey(): void {}
  setSpatialTangentsAtKey(): void {}
}

class MockLayer extends MockProperty {
  startTime = 0
  inPoint = 0
  outPoint = 0
  audioEnabled = true
  sourceRectAtTime(): { left: number; top: number } { return { left: -11, top: -22 } }
}

interface MockComp {
  name: string
  width: number
  height: number
  pixelAspect: number
  duration: number
  fps: number
  bgColor?: number[]
  stack: MockLayer[]
}

function execute(bundle: AeBundle, options: {
  missing?: string[]
  missingFonts?: boolean
  fontError?: boolean
  noProject?: boolean
  boxFallback?: boolean
  failLayer?: string
} = {}) {
  const comps: MockComp[] = []
  const imports: string[] = []
  const folders: { name: string }[] = []
  const alerts: string[] = []
  const undo: string[] = []
  const textBoxes: number[][] = []
  let newProjects = 0
  const project = {
    items: {
      addFolder(name: string) {
        const folder = { name }
        folders.push(folder)
        return folder
      },
      addComp(name: string, width: number, height: number, pixelAspect: number, duration: number, fps: number) {
        const stack: MockLayer[] = []
        const add = (kind: string) => {
          if (kind === options.failLayer) throw new Error('Mock build failure')
          const item = new MockLayer(kind)
          stack.unshift(item)
          return item
        }
        const comp = {
          name, width, height, pixelAspect, duration, fps, stack,
          layers: {
            add: (item: { path: string }) => add(item.path),
            addShape: () => add('shape'),
            addBoxText: (size: number[]) => { textBoxes.push(size); return add('text') }
          }
        }
        comps.push(comp)
        return comp
      }
    },
    importFile(options: { file: { fsName: string } }) {
      imports.push(options.file.fsName)
      return { path: options.file.fsName }
    }
  }
  const app = {
    project: options.noProject ? null : project,
    newProject() { newProjects++; app.project = project },
    beginUndoGroup(name: string) { undo.push(name) },
    endUndoGroup() { undo.push('end') },
    fonts: {
      getFontsByPostScriptName() {
        if (options.fontError) throw new Error('Mock fonts unavailable')
        return options.missingFonts ? [] : [{}]
      }
    }
  }
  function file(path: string): { fsName: string; exists: boolean; parent: { fsName: string; parent: { fsName: string } } } {
    const parent = path.substring(0, path.lastIndexOf('/'))
    return {
      fsName: path,
      exists: !options.missing?.some((missing) => path.endsWith(missing)),
      parent: { fsName: parent, parent: { fsName: parent.substring(0, parent.lastIndexOf('/')) } }
    }
  }
  class MockTextDocument {
    boxTextPos?: number[]
    constructor(public text: string) {
      if (!options.boxFallback) this.boxTextPos = [-80, -20]
    }
  }
  new vm.Script(buildAeJsx(bundle)).runInNewContext({
    app,
    File: file,
    Folder: file,
    ImportOptions: class { constructor(public file: { fsName: string }) {} },
    KeyframeEase: class { constructor(public speed: number, public influence: number) {} },
    KeyframeInterpolationType: { LINEAR: 'linear', BEZIER: 'bezier', HOLD: 'hold' },
    ParagraphJustification: { LEFT_JUSTIFY: 'left', CENTER_JUSTIFY: 'center', RIGHT_JUSTIFY: 'right' },
    Shape: class {},
    TextDocument: MockTextDocument,
    alert: (message: string) => alerts.push(message),
    $: { fileName: '/Moved Bundle/test-r0001/after-effects/build-campaign.jsx' }
  })
  return { comps, imports, folders, alerts, undo, textBoxes, app, project, newProjects }
}

function byName(comp: MockComp, name: string): MockLayer {
  const found = comp.stack.find((layer) => layer.name === name)
  if (!found) throw new Error(`Missing mock layer ${name}`)
  return found
}

function property(layer: MockLayer, name: string): MockProperty {
  return layer.property('ADBE Transform Group').property(name)
}

describe('AE JSX structural and mock tests — NOT native AE validation', () => {
  it('compiles and keeps the trusted template within the requested ES3 syntax subset', () => {
    const jsx = buildAeJsx(fixture())
    expect(() => new vm.Script(jsx)).not.toThrow()
    const template = jsx.slice(jsx.indexOf('\n') + 1)
    expect(template).not.toMatch(/=>|\blet\s|\bconst\s|`|\.(?:forEach|map|indexOf)\s*\(|JSON\.|Object\.keys\s*\(|,\s*[}\]]/)
    expect(template).toContain('var ROOT = File($.fileName).parent.parent')
  })

  it('round-trips hostile copy only through the escaped data literal', () => {
    const bundle = fixture()
    const hostile = '"; alert(\'x\'); // */\u2028\u2029'
    bundle.comps[0]!.layers[2]!.text!.lines = [hostile]
    bundle.campaignName = hostile
    const jsx = buildAeJsx(bundle)
    expect(() => new vm.Script(jsx)).not.toThrow()
    const literal = jsx.substring('var CM_DATA = '.length, jsx.indexOf(';\n'))
    expect(literal).not.toContain('*/')
    expect(literal).not.toMatch(/[\u2028\u2029]/)
    expect(JSON.parse(literal).comps[0].layers[2].text.lines).toEqual([hostile])
    expect(execute(bundle).alerts).toHaveLength(1)
  })

  it('uses the current project, imports each path once and rebuilds both comp sizes after moving the bundle', () => {
    const result = execute(fixture())
    expect(result.newProjects).toBe(0)
    expect(result.app.project).toBe(result.project)
    expect(result.imports).toEqual([
      '/Moved Bundle/test-r0001/media/logo.png',
      '/Moved Bundle/test-r0001/media/video.mp4',
      '/Moved Bundle/test-r0001/media/audio.wav'
    ])
    expect(result.folders.map((folder) => folder.name)).toEqual(['test-r0001', 'Footage', 'Comps'])
    expect(result.comps.map(({ width, height, fps, duration, pixelAspect }) => ({ width, height, fps, duration, pixelAspect }))).toEqual([
      { width: 1080, height: 1080, fps: 30, duration: 5, pixelAspect: 1 },
      { width: 1080, height: 1920, fps: 30, duration: 5, pixelAspect: 1 }
    ])
    expect(result.comps[0]!.bgColor).toEqual([0.1, 0.2, 0.3])
    expect(result.undo).toEqual(['Build Test campaign', 'end'])
    expect(result.alerts[0]).toContain('2 comps and 20 layers')
    expect(result.alerts[0]).toContain('Save As')
  })

  it('rebuilds editable position and scale keys with outgoing easing and correct dimensionality', () => {
    const logo = byName(execute(fixture()).comps[0]!, 'Logo')
    const position = property(logo, 'ADBE Position')
    expect([...position.keys]).toEqual([[0, [-200, 300]], [1, [200, 300]]])
    expect(position.easing.get(1)!.outgoing).toMatchObject([{ influence: 58 }])
    expect(position.interpolation.get(1)).toEqual(['linear', 'bezier'])
    const scale = property(logo, 'ADBE Scale')
    expect(scale.keys.get(0)).toEqual([50, 50, 100])
    expect(scale.easing.get(1)!.outgoing).toHaveLength(3)
    expect(scale.easing.get(2)!.incoming).toMatchObject([{ influence: 42 }, { influence: 42 }, { influence: 42 }])
    const mask = logo.property('ADBE Mask Parade').added[0]!.property('ADBE Mask Shape').value
    expect(mask).toMatchObject({ vertices: [[20, 10], [120, 10], [120, 60], [20, 60]], closed: true })
  })

  it('preserves stack order, converts the text box origin and creates native triangle and grouped dust', () => {
    const result = execute(fixture())
    const comp = result.comps[1]!
    expect(comp.stack.map((layer) => layer.name)).toEqual(['SFX – sfx', 'Music – music', 'VO – vo', 'Dust', 'Triangle', 'CTA', 'CTA background', 'Logo', 'Video'])
    expect(property(byName(comp, 'CTA'), 'ADBE Anchor Point').value).toEqual([-30, 5])
    expect(property(byName(comp, 'CTA background'), 'ADBE Anchor Point').value).toEqual([50, 25])
    const text = byName(comp, 'CTA').property('ADBE Text Properties').property('ADBE Text Document').value
    expect(text).toMatchObject({ text: 'Try it\rtoday', font: 'TestSans-Regular', fontSize: 36, tracking: 15, leading: 42, justification: 'center', applyFill: true })
    const pill = byName(comp, 'CTA background').property('ADBE Root Vectors Group').added[0]!.property('ADBE Vectors Group').added[0]!
    expect(pill.property('ADBE Vector Rect Position').value).toEqual([150, 50])
    const triangle = byName(comp, 'Triangle').property('ADBE Root Vectors Group').added[0]!.property('ADBE Vectors Group')
    expect(triangle.added[0]!.property('ADBE Vector Shape').value).toMatchObject({ vertices: [[50, 0], [100, 80], [0, 80]] })
    expect(triangle.added.map((item) => item.name)).toEqual(['ADBE Vector Shape - Group', 'ADBE Vector Graphic - Fill', 'ADBE Vector Graphic - Stroke'])
    const dust = byName(comp, 'Dust').property('ADBE Root Vectors Group').added
    expect(dust).toHaveLength(2)
    expect(dust[0]!.property('ADBE Vectors Group').added.map((item) => item.name)).toEqual(['ADBE Vector Shape - Rect', 'ADBE Vector Shape - Rect', 'ADBE Vector Graphic - Fill'])
    expect(byName(comp, 'Video')).toMatchObject({ startTime: -2, inPoint: 1, outPoint: 5, audioEnabled: false })
  })

  it('creates one caption text layer with HOLD keys, gaps, contiguous boundaries and a synchronized pill', () => {
    const comp = execute(fixture()).comps[0]!
    expect(comp.stack.filter((layer) => layer.name === 'Captions')).toHaveLength(1)
    const source = byName(comp, 'Captions').property('ADBE Text Properties').property('ADBE Text Document')
    expect([...source.keys].map(([time, value]) => [time, (value as { text: string }).text])).toEqual([
      [0, ''], [1, 'First'], [2, 'Second'], [3, ''], [4, 'Third\rline'], [4.5, '']
    ])
    expect([...source.interpolation.values()]).toEqual(Array.from({ length: 6 }, () => ['hold', 'hold']))
    const pill = property(byName(comp, 'Caption template background'), 'ADBE Opacity')
    expect([...pill.keys]).toEqual([[0, 0], [1, 100], [2, 100], [3, 0], [4, 100], [4.5, 0]])
  })

  it('creates separate VO/music/SFX stems with source trim, gain, fade keys and mute', () => {
    const comp = execute(fixture()).comps[0]!
    for (const name of ['VO – vo', 'Music – music', 'SFX – sfx']) {
      const audio = byName(comp, name)
      expect(audio).toMatchObject({ startTime: -1, inPoint: 1, outPoint: 5 })
      const levels = audio.property('ADBE Audio Group').property('ADBE Audio Levels')
      expect(levels.value).toEqual([-6, -6])
      expect([...levels.keys]).toEqual([[1, [-192, -192]], [1.5, [-6, -6]], [4, [-6, -6]], [5, [-192, -192]]])
    }
    expect(byName(comp, 'SFX – sfx').audioEnabled).toBe(false)
    expect(byName(comp, 'VO – vo').audioEnabled).toBe(true)
  })

  it('aborts missing footage preflight before any project mutation', () => {
    const result = execute(fixture(), { missing: ['media/logo.png', 'media/audio.wav'], noProject: true })
    expect(result.comps).toHaveLength(0)
    expect(result.folders).toHaveLength(0)
    expect(result.imports).toHaveLength(0)
    expect(result.undo).toHaveLength(0)
    expect(result.newProjects).toBe(0)
    expect(result.alerts[0]).toContain('media/logo.png')
    expect(result.alerts[0]).toContain('media/audio.wav')
  })

  it('retains audible interior keys when both fades exceed the clip duration', () => {
    const bundle = fixture()
    bundle.comps[0]!.audio[0]!.fadeIn = 10
    bundle.comps[0]!.audio[0]!.fadeOut = 10
    const audio = byName(execute(bundle).comps[0]!, 'VO – vo')
    const keys = audio.property('ADBE Audio Group').property('ADBE Audio Levels').keys
    expect([...keys.keys()]).toEqual([1, 3, 5])
    const middle = keys.get(3) as number[]
    expect(middle[0]).toBeCloseTo(-6 + 20 * Math.log10(0.2 * 0.2))
    expect(middle[1]).toEqual(middle[0])
    expect(keys.get(1)).toEqual([-192, -192])
    expect(keys.get(5)).toEqual([-192, -192])
  })

  it('reports missing fonts or failed font APIs without stopping assembly and supports no open project', () => {
    const result = execute(fixture(), { missingFonts: true, noProject: true })
    expect(result.comps).toHaveLength(2)
    expect(result.newProjects).toBe(1)
    expect(result.alerts[0]).toContain('Missing fonts')
    expect(result.alerts[0]).toContain('TestSans-Regular')
    const unavailable = execute(fixture(), { fontError: true })
    expect(unavailable.comps).toHaveLength(2)
    expect(unavailable.alerts[0]).toContain('Font checks could not finish')
  })

  it('falls back to sourceRectAtTime and reports build errors with comp/layer context while ending undo', () => {
    const fallback = execute(fixture(), { boxFallback: true })
    expect(property(byName(fallback.comps[0]!, 'CTA'), 'ADBE Anchor Point').value).toEqual([39, 3])
    expect(fallback.alerts[0]).toContain('sourceRectAtTime fallback')
    const failed = execute(fixture(), { failLayer: 'text' })
    expect(failed.undo.at(-1)).toBe('end')
    expect(failed.alerts[0]).toContain('Comp: Square\nLayer: CTA')
    expect(failed.alerts[0]).toContain('Mock build failure')
  })

  it('validates schema, references and portable paths before emitting code', () => {
    const invalid = fixture()
    invalid.comps[0]!.width = 0
    expect(() => buildAeJsx(invalid)).toThrow()
    for (const relPath of ['/Users/private/logo.png', '../logo.png', 'media/../logo.png', 'C:\\logo.png', 'https://host/logo.png', 'media/%2e%2e/logo.png']) {
      const bundle = fixture()
      bundle.footage[0]!.relPath = relPath
      expect(() => buildAeJsx(bundle)).toThrow('portable bundle-relative path')
    }
    const missing = fixture()
    missing.comps[0]!.layers[0]!.footageId = 'missing'
    expect(() => buildAeJsx(missing)).toThrow('Missing footage reference')
  })

  it('explains the portable editable handoff and its native validation limitation', () => {
    const readme = buildAeReadme(fixture())
    for (const text of ['File → Scripts → Run Script File…', 'position/scale/rotation/opacity', 'VO/music/SFX', 'captions', 'native shapes', 'Fonts are not bundled', 'move its folder', 'NOT a prebuilt .aep', 'do not establish native After Effects compatibility']) {
      expect(readme).toContain(text)
    }
  })
})
