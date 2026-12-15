import { describe, expect, it } from 'vitest'
import { campaignDesignSchema, designStyleSchema, familyFor, resolveVariant, type CampaignDesign } from './design'
import { applyDesignOps, DesignOpError } from './design-ops'
import { CLIP_SOUND_DEFAULT, CLIP_SOUND_DUCK, clipSoundSegments, compileDesign, compiledAssetsFor, escapeHtml, type CompileDesignOptions } from './design-compile'
import { compositionSchema } from './composition'
import { DESIGN_FIXTURE, DESIGN_FIXTURE_INPUT } from './fixtures/design-fixture'

const style = (s: Record<string, unknown>) => designStyleSchema.safeParse(s).success
const clone = (d: CampaignDesign): CampaignDesign => JSON.parse(JSON.stringify(d)) as CampaignDesign

describe('campaign-design-v1 schema', () => {
  it('parses the fixture and embeds in a composition document', () => {
    expect(DESIGN_FIXTURE.layers).toHaveLength(7)
    const doc = compositionSchema.parse({
      schema: 'campaign-composition-v1',
      id: 'm',
      deliverableId: 'm',
      layoutFamily: 'square',
      output: { kind: 'video', width: 1080, height: 1080, fps: 30, duration: 8, safeArea: [0.05, 0.05, 0.05, 0.05] },
      layers: [],
      design: DESIGN_FIXTURE_INPUT
    })
    expect(doc.design?.mechanism).toBe('product-as-hero split proof')
  })

  it('accepts whitelisted style values', () => {
    expect(style({ color: '#fff' })).toBe(true)
    expect(style({ color: 'rgba(0, 0, 0, 0.5)' })).toBe(true)
    expect(style({ color: 'hsl(260 80% 60% / 0.5)' })).toBe(true)
    expect(style({ background: 'linear-gradient(180deg, #000 0%, rgba(0,0,0,0) 100%)' })).toBe(true)
    expect(style({ textShadow: '0 0.3cqmin 1.2cqmin rgba(0,0,0,0.45)' })).toBe(true)
    expect(style({ boxShadow: 'inset 0 2px 4px #000, 0 0 8px white' })).toBe(true)
    expect(style({ objectPosition: '50% 40%' })).toBe(true)
  })

  it('rejects url(), @import, script-ish strings and unknown keys', () => {
    expect(style({ background: 'url(https://x/y.png)' })).toBe(false)
    expect(style({ background: 'linear-gradient(0deg, #000 0%, url(x) 100%)' })).toBe(false)
    expect(style({ color: '@import "x"' })).toBe(false)
    expect(style({ color: 'red;background:url(x)' })).toBe(false)
    expect(style({ color: 'expression(alert(1))' })).toBe(false)
    expect(style({ color: 'javascript:alert(1)' })).toBe(false)
    expect(style({ color: '</style><script>' })).toBe(false)
    expect(style({ color: 'red' })).toBe(false) // only listed named colors
    expect(style({ textShadow: '0 0 4px #000; color: red' })).toBe(false)
    expect(style({ position: 'fixed' })).toBe(false)
    expect(style({ filter: 'blur(4px)' })).toBe(false)
    expect(style({ fontSize: 'calc(100vw)' })).toBe(false)
  })

  it('rejects media URLs, undeclared fonts and bad ids', () => {
    const bad = (patch: (d: Record<string, unknown>) => void) => {
      const d = JSON.parse(JSON.stringify(DESIGN_FIXTURE_INPUT)) as Record<string, unknown>
      patch(d)
      return campaignDesignSchema.safeParse(d).success
    }
    expect(bad(() => {})).toBe(true)
    expect(bad((d) => ((d.layers as { src?: unknown }[])[0]!.src = { revisionId: 'https://evil/x.png' }))).toBe(false)
    expect(bad((d) => ((d.layers as { src?: unknown }[])[0]!.src = { url: 'x' }))).toBe(false)
    expect(bad((d) => ((d.layers as { style: Record<string, unknown> }[])[3]!.style.fontFamily = 'Comic'))).toBe(false)
    expect(bad((d) => ((d.layers as { id: string }[])[3]!.id = 'Head Line'))).toBe(false)
    expect(bad((d) => ((d.layers as { id: string }[])[3]!.id = 'plate'))).toBe(false) // duplicate
    expect(bad((d) => ((d as { html?: string }).html = '<b>'))).toBe(false)
    expect(bad((d) => ((d.layers as { motion?: unknown }[])[3]!.motion = { start: 3, end: 2 }))).toBe(false)
    expect(bad((d) => ((d.layers as { motion?: unknown }[])[3]!.motion = { start: 0, end: 2, enter: { preset: 'explode', at: 0, dur: 1 } }))).toBe(false)
  })

  it('allows a pending src placeholder without a revision', () => {
    const d = clone(DESIGN_FIXTURE)
    d.layers[0]!.src = { pending: true, slot: 'plate-square' }
    expect(campaignDesignSchema.safeParse(d).success).toBe(true)
  })
})

describe('variants', () => {
  it('familyFor classifies by aspect', () => {
    expect(familyFor(1080, 1080)).toBe('square')
    expect(familyFor(1080, 1350)).toBe('square')
    expect(familyFor(1080, 1920)).toBe('tall')
    expect(familyFor(1920, 1080)).toBe('landscape')
    expect(familyFor(1200, 628)).toBe('landscape')
  })

  it('resolveVariant flattens size, box, fontSize and hidden placements', () => {
    const d = clone(DESIGN_FIXTURE)
    d.layers.find((l) => l.id === 'subhead')!.hiddenPlacements = ['landscape']
    const tall = resolveVariant(d, 'tall')
    expect(tall.base).toEqual({ width: 1080, height: 1920 })
    expect(tall.variants).toEqual({})
    const headline = tall.layers.find((l) => l.id === 'headline')!
    expect(headline.box).toEqual({ x: 7, y: 58, w: 86, h: 14 })
    expect(headline.style.fontSize).toBe(7.6)
    expect(headline.style.fontFamily).toBe('Focal')
    // partial box override merges with base
    expect(tall.layers.find((l) => l.id === 'scrim')!.box).toEqual({ x: 0, y: 50, w: 100, h: 50 })
    expect(resolveVariant(d, 'landscape').layers.find((l) => l.id === 'subhead')!.visible).toBe(false)
    expect(resolveVariant(d, 'square', 'ig-feed').layers.find((l) => l.id === 'subhead')!.visible).toBe(true)
    // input untouched
    expect(d.layers.find((l) => l.id === 'headline')!.box.x).toBe(6)
  })
})

describe('applyDesignOps', () => {
  const before = JSON.stringify(DESIGN_FIXTURE)
  const layer = (d: CampaignDesign, id: string) => d.layers.find((l) => l.id === id)!

  it('applies each op immutably', () => {
    let d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setText', layerId: 'headline', text: 'New line' }])
    expect(layer(d, 'headline').text).toBe('New line')
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setStyle', layerId: 'headline', style: { color: '#FF00FF', textShadow: null } }])
    expect(layer(d, 'headline').style.color).toBe('#FF00FF')
    expect(layer(d, 'headline').style.textShadow).toBeUndefined()
    expect(layer(d, 'headline').style.fontFamily).toBe('Focal')
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setBox', layerId: 'cta', box: { y: 80 } }])
    expect(layer(d, 'cta').box).toEqual({ x: 6, y: 80, w: 24, h: 6.5 })
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setBox', layerId: 'cta', box: { w: 50 }, family: 'tall' }])
    expect(d.variants.tall!.layers.cta).toEqual({ box: { x: 7, y: 82, w: 50, h: 5 }, fontSize: 3 })
    expect(layer(d, 'cta').box.w).toBe(24)
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setRotation', layerId: 'cta', rotation: -4 }])
    expect(layer(d, 'cta').rotation).toBe(-4)
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setVisible', layerId: 'scrim', visible: false }])
    expect(layer(d, 'scrim').visible).toBe(false)
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'removeLayer', layerId: 'cta' }])
    expect(d.layers.some((l) => l.id === 'cta')).toBe(false)
    expect(d.variants.tall!.layers.cta).toBeUndefined()
    d = applyDesignOps(DESIGN_FIXTURE, [
      { op: 'addLayer', layer: { id: 'badge', role: 'badge', kind: 'text', z: 9, box: { x: 70, y: 6, w: 24, h: 6 }, text: 'NEW' } }
    ])
    expect(layer(d, 'badge').opacity).toBe(1)
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'replaceSrc', layerId: 'plate', revisionId: 'rev-plate-2' }])
    expect(layer(d, 'plate').src).toEqual({ revisionId: 'rev-plate-2', slot: 'plate-square' })
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setTiming', layerId: 'cta', start: 2, end: 7 }])
    expect(layer(d, 'cta').motion).toMatchObject({ start: 2, end: 7, loop: 'pulse' })
    d = applyDesignOps(DESIGN_FIXTURE, [
      { op: 'setEnterExit', layerId: 'cta', enter: null, exit: { preset: 'fade', at: 7, dur: 0.5 } }
    ])
    expect(layer(d, 'cta').motion!.enter).toBeUndefined()
    expect(layer(d, 'cta').motion!.exit).toEqual({ preset: 'fade', at: 7, dur: 0.5, ease: 'in' })
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setAudio', id: 'music', audio: { volume: 0.2 } }])
    expect(d.audio.find((a) => a.id === 'music')).toMatchObject({ volume: 0.2, fadeIn: 0.5, fadeOut: 1.2 })
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'addAudio', track: { id: 'whoosh', role: 'sfx', revisionId: 'rev-sfx', start: 1.8 } }])
    expect(d.audio).toHaveLength(3)
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'removeAudio', id: 'vo' }])
    expect(d.audio.map((a) => a.id)).toEqual(['music'])
    d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setZ', layerId: 'logo', z: -1 }])
    expect(layer(d, 'logo').z).toBe(-1)
    expect(JSON.stringify(DESIGN_FIXTURE)).toBe(before)
  })

  it('is idempotent for set ops', () => {
    const ops = [
      { op: 'setText', layerId: 'headline', text: 'Same' },
      { op: 'setBox', layerId: 'cta', box: { y: 80 } }
    ] as const
    const once = applyDesignOps(DESIGN_FIXTURE, ops)
    expect(applyDesignOps(once, ops)).toEqual(once)
  })

  it('throws typed errors and leaves input untouched', () => {
    const code = (fn: () => unknown) => {
      try {
        fn()
      } catch (e) {
        return e instanceof DesignOpError ? e.code : 'other'
      }
      return 'none'
    }
    expect(code(() => applyDesignOps(DESIGN_FIXTURE, [{ op: 'setText', layerId: 'nope', text: 'x' }]))).toBe('unknown-layer')
    expect(code(() => applyDesignOps(DESIGN_FIXTURE, [{ op: 'removeAudio', id: 'nope' }]))).toBe('unknown-audio')
    expect(code(() => applyDesignOps(DESIGN_FIXTURE, [{ op: 'addAudio', track: { id: 'plate', role: 'sfx', revisionId: 'r' } }]))).toBe('duplicate-id')
    expect(code(() => applyDesignOps(DESIGN_FIXTURE, [{ op: 'setStyle', layerId: 'cta', style: { background: 'url(x)' } }]))).toBe('invalid-result')
    expect(code(() => applyDesignOps(DESIGN_FIXTURE, [{ op: 'setTiming', layerId: 'cta', start: 5, end: 1 }]))).toBe('invalid-result')
    expect(code(() => applyDesignOps(DESIGN_FIXTURE, [{ op: 'replaceSrc', layerId: 'headline', revisionId: 'r' }]))).toBe('invalid-result')
    expect(() => applyDesignOps(DESIGN_FIXTURE, [{ op: 'runScript', code: 'x' } as never])).toThrow()
    expect(JSON.stringify(DESIGN_FIXTURE)).toBe(before)
  })
})

describe('compileDesign', () => {
  const opts = (over: Partial<CompileDesignOptions> = {}): CompileDesignOptions => ({
    target: 'render',
    mode: 'video',
    mediaUrl: (id) => `assets/${id}.png`,
    fontUrl: (id) => `assets/${id}.woff2`,
    ...over
  })

  it('emits a HyperFrames root, clips with layer ids, audio and one timeline', () => {
    const html = compileDesign(DESIGN_FIXTURE, opts())
    expect(html).toContain('data-composition-id="main"')
    expect(html).toMatch(/data-width="1080" data-height="1080" data-fps="30" data-duration="8"/)
    for (const l of DESIGN_FIXTURE.layers) expect(html).toContain(`data-layer-id="${l.id}"`)
    expect(html).toContain('id="L-headline" class="clip L" data-start="0.8" data-duration="7.2"')
    expect(html).toContain('<audio id="A-music" data-audio-id="music"')
    expect(html).toContain('data-volume="0.35"')
    expect(html).toContain('window.__timelines["main"] = tl;')
    expect(html.match(/gsap\.timeline\(/g)).toHaveLength(1)
    expect(html).toContain('tl.fromTo("#M-headline"')
    expect(html).toContain('tl.to("#P-cta"')
    expect(html).toContain('@font-face{font-family:"Focal";src:url("assets/rev-font-focal.woff2")')
    expect(html).toContain('font-size:6.4cqmin')
    expect(html).toContain('container-type:size')
    expect(html).not.toContain('<br')
    expect(html).not.toContain('crossorigin')
  })

  it('render target references gsap relatively and has no runtime', () => {
    const html = compileDesign(DESIGN_FIXTURE, opts({ runtimeJs: 'RUNTIME_MARKER', gsapJs: 'GSAP_MARKER' }))
    expect(html).toContain('<script src="gsap.min.js"></script>')
    expect(html).not.toContain('RUNTIME_MARKER')
    expect(html).not.toContain('GSAP_MARKER')
    expect(html).toContain('src="assets/rev-plate-square.png"')
  })

  it('preview target inlines runtime, gsap and bridge safely', () => {
    const html = compileDesign(
      DESIGN_FIXTURE,
      opts({ target: 'preview', runtimeJs: 'var r="</script><b>"', gsapJs: 'GSAP_MARKER', bridgeJs: 'BRIDGE_MARKER' })
    )
    expect(html).not.toContain('gsap.min.js"')
    expect(html.indexOf('GSAP_MARKER')).toBeLessThan(html.indexOf('BRIDGE_MARKER'))
    expect(html).toContain('var r="<\\/script><b>"')
  })

  it('static mode has no motion and no audio', () => {
    const html = compileDesign(DESIGN_FIXTURE, opts({ mode: 'static' }))
    expect(html).toContain('data-duration="1" data-design-mode="static"')
    expect(html).not.toMatch(/tl\.(to|fromTo|set)\(/)
    expect(html).not.toContain('<audio')
    expect(html).toContain('id="L-headline" class="clip L" data-start="0" data-duration="1"')
  })

  it('escapes text strictly', () => {
    const d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setText', layerId: 'headline', text: '<script>alert("x")</script> & \'q\'' }])
    const html = compileDesign(d, opts())
    expect(html).not.toContain('<script>alert')
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;')
    expect(escapeHtml('<>&"\'')).toBe('&lt;&gt;&amp;&quot;&#39;')
  })

  it('applies the variant family and omits invisible layers', () => {
    const d = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setVisible', layerId: 'scrim', visible: false }])
    const html = compileDesign(d, opts({ family: 'tall' }))
    expect(html).toContain('data-width="1080" data-height="1920"')
    expect(html).toContain('#L-headline{left:7%;top:58%;width:86%;height:14%')
    expect(html).not.toContain('data-layer-id="scrim"')
  })

  it('renders a pending src as a placeholder and lists needed assets', () => {
    const d = clone(DESIGN_FIXTURE)
    d.layers[0]!.src = { pending: true, slot: 'plate-square' }
    const html = compileDesign(d, opts())
    expect(html).toContain('id="C-plate" class="C" data-pending="true"')
    const assets = compiledAssetsFor(d)
    expect(assets.media).toEqual(['rev-character', 'rev-logo'])
    expect(assets.fonts).toEqual(['rev-font-focal', 'rev-font-hal'])
    expect(assets.audio).toEqual(['rev-vo', 'rev-music'])
    expect(assets.all).toHaveLength(6)
  })

  it('times video on the <video> element, not its wrapper', () => {
    const d = applyDesignOps(DESIGN_FIXTURE, [
      { op: 'addLayer', layer: { id: 'clip-a', role: 'footage', kind: 'video', z: 1, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: 'rev-vid' }, motion: { start: 1, end: 5 } } }
    ])
    const html = compileDesign(d, opts())
    expect(html).toContain('<div id="L-clip-a" class="L" data-layer-id="clip-a"')
    expect(html).toMatch(/<video id="C-clip-a" class="C" src="assets\/rev-vid.png" data-start="1" data-duration="4" data-track-index="\d+" muted playsinline>/)
  })

  it('rejects an invalid design at compile time', () => {
    const d = clone(DESIGN_FIXTURE)
    ;(d.layers[3]!.style as Record<string, unknown>).color = 'url(x)'
    expect(() => compileDesign(d, opts())).toThrow()
  })
})

describe('clip sound (footage / gameplay audio)', () => {
  const withClips = (over: Partial<CampaignDesign> = {}): CampaignDesign =>
    campaignDesignSchema.parse({
      ...DESIGN_FIXTURE,
      layers: [
        ...DESIGN_FIXTURE.layers.filter((l) => l.role !== 'plate'),
        { id: 'game1', role: 'plate', kind: 'video', z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: 'rev-game1' }, motion: { start: 0, end: 4 } },
        { id: 'game2', role: 'footage', kind: 'video', z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: 'rev-game2' }, motion: { start: 4, end: 8 }, sound: { volume: 0.8 } },
        { id: 'talker', role: 'character', kind: 'video', z: 5, box: { x: 50, y: 20, w: 40, h: 60 }, src: { revisionId: 'rev-talk' }, motion: { start: 0, end: 8 } }
      ],
      audio: [{ id: 'vo', role: 'vo', revisionId: 'rev-vo', start: 1, volume: 1, duration: 5 }],
      variants: {},
      ...over
    })

  it('plays each footage clip at 0.5, ducked to 0.25 under the VO; characters stay silent', () => {
    const segs = clipSoundSegments(withClips(), 8)
    expect(segs.map((s) => [s.layerId, s.start, s.duration, s.mediaStart, s.volume])).toEqual([
      ['game1', 0, 1, 0, CLIP_SOUND_DEFAULT],
      ['game1', 1, 3, 1, CLIP_SOUND_DEFAULT * CLIP_SOUND_DUCK],
      ['game2', 4, 2, 0, 0.8 * CLIP_SOUND_DUCK],
      ['game2', 6, 2, 2, 0.8]
    ])
    expect(segs.some((s) => s.layerId === 'talker')).toBe(false)
  })

  it('a muted clip, a clip without an audio stream and a static compile emit no clip audio', () => {
    const d = withClips()
    d.layers = d.layers.map((l) => (l.id === 'game2' ? { ...l, sound: { muted: true } } : l))
    expect(clipSoundSegments(d, 8, (rev) => rev !== 'rev-game1')).toEqual([])
    const opts: CompileDesignOptions = { target: 'preview', mode: 'static', mediaUrl: (id) => `m/${id}`, fontUrl: (id) => `f/${id}`, hasAudio: () => true }
    expect(compileDesign(withClips(), opts)).not.toContain('data-clip-sound')
  })

  it('emits muted <video> + timed <audio data-media-start> pieces; preview audio is CORS-enabled (WebAudio would play silence)', () => {
    const preview = compileDesign(withClips(), { target: 'preview', mode: 'video', mediaUrl: (id) => `m/${id}`, fontUrl: (id) => `f/${id}`, hasAudio: () => true })
    expect(preview).toContain('<audio id="S-game1-1" data-clip-sound="game1" data-audio-role="clip" src="m/rev-game1" data-start="1" data-duration="3" data-media-start="1" data-track-index="201" data-volume="0.25" crossorigin="anonymous">')
    expect(preview).toMatch(/<audio id="A-vo"[^>]*crossorigin="anonymous"/)
    expect(preview).toMatch(/<video id="C-game1"[^>]* muted playsinline>/)
    const render = compileDesign(withClips(), { target: 'render', mode: 'video', mediaUrl: (id) => `assets/${id}`, fontUrl: (id) => `assets/${id}`, hasAudio: () => true })
    expect(render).toContain('data-clip-sound="game2"')
    expect(render).not.toContain('crossorigin')
    // Without an audio lookup nothing is assumed.
    expect(compileDesign(withClips(), { target: 'render', mode: 'video', mediaUrl: (id) => id, fontUrl: (id) => id })).not.toContain('data-clip-sound')
  })

  it('setLayerSound merges volume / mute and clears back to the default mix', () => {
    let d = applyDesignOps(withClips(), [{ op: 'setLayerSound', layerId: 'game1', sound: { muted: true } }])
    expect(d.layers.find((l) => l.id === 'game1')!.sound).toEqual({ muted: true })
    d = applyDesignOps(d, [{ op: 'setLayerSound', layerId: 'game1', sound: { muted: null, volume: 0.3 } }])
    expect(d.layers.find((l) => l.id === 'game1')!.sound).toEqual({ volume: 0.3 })
    d = applyDesignOps(d, [{ op: 'setLayerSound', layerId: 'game1', sound: { volume: null } }])
    expect(d.layers.find((l) => l.id === 'game1')!.sound).toBeUndefined()
    expect(() => applyDesignOps(d, [{ op: 'setLayerSound', layerId: 'headline', sound: { muted: true } }])).toThrow(DesignOpError)
  })
})
