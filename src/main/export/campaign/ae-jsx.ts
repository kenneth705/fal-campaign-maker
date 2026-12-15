import { aeBundleSchema, type AeBundle } from '@shared/campaign/export-types'

// Only this literal varies. Keeping the program fixed prevents copy becoming code.
export function buildAeJsx(bundle: AeBundle): string {
  const data = aeBundleSchema.parse(bundle)
  const ids = new Set<string>()
  for (const footage of data.footage) {
    if (
      !footage.relPath ||
      /[\\:%]/.test(footage.relPath) ||
      footage.relPath.includes('\0') ||
      footage.relPath.startsWith('/') ||
      footage.relPath.split('/').some((part) => part === '..' || part === '.' || !part)
    ) {
      throw new Error(`Footage must use a portable bundle-relative path: ${footage.relPath}`)
    }
    if (ids.has(footage.id)) throw new Error(`Duplicate footage ID: ${footage.id}`)
    ids.add(footage.id)
  }
  for (const comp of data.comps) {
    for (const layer of [...comp.layers, ...comp.audio]) {
      if ('role' in layer || layer.kind === 'footage' || layer.kind === 'still') {
        if (!layer.footageId || !ids.has(layer.footageId)) {
          throw new Error(`Missing footage reference for ${comp.name} / ${layer.name}`)
        }
      }
      if ('kind' in layer && ['text', 'shape', 'dust'].includes(layer.kind)) {
        if (!layer[layer.kind as 'text' | 'shape' | 'dust']) {
          throw new Error(`Missing ${layer.kind} payload for ${comp.name} / ${layer.name}`)
        }
      }
    }
    if (comp.captions && !comp.captions.layer.text) {
      throw new Error(`Missing caption text template for ${comp.name}`)
    }
  }
  const literal = JSON.stringify(data)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/\*\//g, '*\\/')
  return `var CM_DATA = ${literal};\n${AE_TEMPLATE}`
}

export function buildAeReadme(bundle: AeBundle): string {
  const data = aeBundleSchema.parse(bundle)
  return `AFTER EFFECTS HANDOFF — ${data.campaignName}

Install the required fonts listed in fonts/required-fonts.json before opening the handoff.
In After Effects, choose File → Scripts → Run Script File… and select
after-effects/build-campaign.jsx. The script adds a folder named "${data.bundleName}"
to your current project (or creates a project if none is open). It does not close,
save, or overwrite your project. Then choose File → Save As to save an .aep.

Editable elements include headline/body/CTA text, separate replaceable logo and
footage layers, position/scale/rotation/opacity keys, native shapes, grouped vector
dust, separate VO/music/SFX audio stems with gain/fades, and timed native captions.
Generated footage content remains pixels: objects inside a generated video are not
separate editable objects. Rasterized dust would also be pixels only; this exporter
builds dust as native shapes and does not rasterize it. Original video sound is muted;
the exported audio stems carry the campaign mix.

Keep the complete bundle together. You can move its folder before running the script;
all media paths are relative to the bundle. After saving an .aep, use After Effects'
normal relink or Collect Files workflow if you move its media. Fonts are not bundled
and must be installed separately. Missing files stop assembly; missing fonts are
reported and may cause substitution. Check text wrapping, anchor placement, animation
easing and audio fades in After Effects before delivery. Fade keys interpolate in dB.

This is a portable assembly script and source-media bundle, NOT a prebuilt .aep.
Structural/mock tests do not establish native After Effects compatibility.
`
}

const AE_TEMPLATE = String.raw`// Trusted Campaign Maker assembly program (ExtendScript / ES3).
(function () {
  var ROOT = File($.fileName).parent.parent
  var imported = []
  var missingFonts = []
  var warnings = []
  var currentComp = '(preflight)'
  var currentLayer = '(none)'
  var layerCount = 0
  var compCount = 0
  var undoOpen = false

  function warn(message) {
    var i
    for (i = 0; i < warnings.length; i++) {
      if (warnings[i] === message) return
    }
    warnings.push(message)
  }

  function color(value) {
    var hex = value.charAt(0) === '#' ? value.substring(1) : value
    if (hex.length === 3 || hex.length === 4) {
      hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2)
    }
    return [parseInt(hex.substring(0, 2), 16) / 255, parseInt(hex.substring(2, 4), 16) / 255, parseInt(hex.substring(4, 6), 16) / 255]
  }

  function colorOpacity(value) {
    var hex = value.charAt(0) === '#' ? value.substring(1) : value
    if (value === 'transparent') return 0
    if (hex.length === 8) return parseInt(hex.substring(6, 8), 16) / 255 * 100
    if (hex.length === 4) return parseInt(hex.charAt(3) + hex.charAt(3), 16) / 255 * 100
    return 100
  }

  function preflight() {
    var missing = []
    var i, file, matches
    for (i = 0; i < CM_DATA.footage.length; i++) {
      file = File(ROOT.fsName + '/' + CM_DATA.footage[i].relPath)
      if (!file.exists) missing.push(CM_DATA.footage[i].relPath)
    }
    if (missing.length) {
      alert('Campaign Maker: missing media. Keep the complete bundle together.\n\n' + missing.join('\n'))
      return false
    }
    try {
      if (app.fonts && app.fonts.getFontsByPostScriptName) {
        for (i = 0; i < CM_DATA.fonts.length; i++) {
          matches = app.fonts.getFontsByPostScriptName(CM_DATA.fonts[i].postscriptName)
          if (!matches || matches.length === 0) missingFonts.push(CM_DATA.fonts[i].postscriptName)
        }
      } else {
        warn('Font checks are unavailable in this version. Verify required fonts manually.')
      }
    } catch (fontError) {
      warn('Font checks could not finish: ' + fontError.toString())
    }
    return true
  }

  function footageFor(id) {
    var i
    for (i = 0; i < CM_DATA.footage.length; i++) {
      if (CM_DATA.footage[i].id === id) return imported[i]
    }
    throw new Error('Unknown footage ID: ' + id)
  }

  function easeArray(dimensions, influence) {
    var result = []
    var i
    for (i = 0; i < dimensions; i++) result.push(new KeyframeEase(0, influence))
    return result
  }

  function applyKeys(property, keys, isScale, spatial) {
    if (!keys || !keys.length) return
    var i, value, previous, outgoing, easeIn, easeOut
    var dimensions = spatial ? 1 : (isScale ? 3 : 1)
    for (i = 0; i < keys.length; i++) {
      value = keys[i].value
      if (isScale) value = [value[0], value[1], 100]
      property.setValueAtTime(keys[i].t, value)
    }
    // EASING_BEZIER uses .42 for easeIn and .58 for easeOut. A key owns
    // the segment leaving it, so its easeIn applies to the next key's arrival.
    // AE temporal influences approximate those handles; spatial ease needs one value.
    try {
      for (i = 0; i < keys.length; i++) {
        previous = i > 0 ? keys[i - 1].easing : 'linear'
        outgoing = keys[i].easing
        easeIn = previous === 'easeIn' || previous === 'easeInOut'
        easeOut = outgoing === 'easeOut' || outgoing === 'easeInOut'
        property.setTemporalEaseAtKey(i + 1, easeArray(dimensions, easeIn ? 42 : 33.333), easeArray(dimensions, easeOut ? 58 : 33.333))
        property.setInterpolationTypeAtKey(i + 1, easeIn ? KeyframeInterpolationType.BEZIER : KeyframeInterpolationType.LINEAR, easeOut ? KeyframeInterpolationType.BEZIER : KeyframeInterpolationType.LINEAR)
        if (spatial) {
          property.setSpatialAutoBezierAtKey(i + 1, false)
          property.setSpatialContinuousAtKey(i + 1, false)
          property.setSpatialTangentsAtKey(i + 1, [0, 0], [0, 0])
        }
      }
    } catch (easeError) {
      warn('Some easing needs review: ' + easeError.toString())
    }
  }

  function transform(layer, data, boxOrigin) {
    var group = layer.property('ADBE Transform Group')
    var anchor = data.anchorPoint
    if (boxOrigin) anchor = [anchor[0] + boxOrigin[0], anchor[1] + boxOrigin[1]]
    group.property('ADBE Anchor Point').setValue(anchor)
    group.property('ADBE Position').setValue(data.position)
    group.property('ADBE Scale').setValue([data.scale[0], data.scale[1], 100])
    group.property('ADBE Rotate Z').setValue(data.rotation)
    group.property('ADBE Opacity').setValue(data.opacity)
    applyKeys(group.property('ADBE Position'), data.keys.position, false, true)
    applyKeys(group.property('ADBE Scale'), data.keys.scale, true, false)
    applyKeys(group.property('ADBE Rotate Z'), data.keys.rotation, false, false)
    applyKeys(group.property('ADBE Opacity'), data.keys.opacity, false, false)
  }

  function timing(layer, data) {
    layer.startTime = data.startTime
    layer.inPoint = data.inPoint
    layer.outPoint = data.outPoint
  }

  function path(vertices) {
    var result = new Shape()
    var incoming = []
    var outgoing = []
    var i
    for (i = 0; i < vertices.length; i++) {
      incoming.push([0, 0])
      outgoing.push([0, 0])
    }
    result.vertices = vertices
    result.inTangents = incoming
    result.outTangents = outgoing
    result.closed = true
    return result
  }

  function addMask(layer, rect) {
    var mask = layer.property('ADBE Mask Parade').addProperty('ADBE Mask Atom')
    mask.property('ADBE Mask Shape').setValue(path([
      [rect.left, rect.top],
      [rect.left + rect.width, rect.top],
      [rect.left + rect.width, rect.top + rect.height],
      [rect.left, rect.top + rect.height]
    ]))
  }

  function vectorGroup(layer, name) {
    var group = layer.property('ADBE Root Vectors Group').addProperty('ADBE Vector Group')
    group.name = name
    return group.property('ADBE Vectors Group')
  }

  function fill(contents, value) {
    if (!value || value === 'transparent') return
    var item = contents.addProperty('ADBE Vector Graphic - Fill')
    item.property('ADBE Vector Fill Color').setValue(color(value))
    item.property('ADBE Vector Fill Opacity').setValue(colorOpacity(value))
  }

  function rect(contents, width, height, x, y, radius) {
    var item = contents.addProperty('ADBE Vector Shape - Rect')
    item.property('ADBE Vector Rect Size').setValue([width, height])
    item.property('ADBE Vector Rect Position').setValue([x, y])
    item.property('ADBE Vector Rect Roundness').setValue(radius)
  }

  function addShape(comp, data) {
    var layer = comp.layers.addShape()
    var spec = data.shape
    var contents = vectorGroup(layer, data.name)
    var primitive, stroke
    if (spec.type === 'rect') {
      rect(contents, spec.width, spec.height, spec.width / 2, spec.height / 2, spec.cornerRadius)
    } else if (spec.type === 'ellipse') {
      primitive = contents.addProperty('ADBE Vector Shape - Ellipse')
      primitive.property('ADBE Vector Ellipse Size').setValue([spec.width, spec.height])
      primitive.property('ADBE Vector Ellipse Position').setValue([spec.width / 2, spec.height / 2])
    } else {
      primitive = contents.addProperty('ADBE Vector Shape - Group')
      primitive.property('ADBE Vector Shape').setValue(path([[spec.width / 2, 0], [spec.width, spec.height], [0, spec.height]]))
    }
    fill(contents, spec.fill)
    if (spec.stroke && spec.stroke !== 'transparent' && spec.strokeWidth > 0) {
      stroke = contents.addProperty('ADBE Vector Graphic - Stroke')
      stroke.property('ADBE Vector Stroke Color').setValue(color(spec.stroke))
      stroke.property('ADBE Vector Stroke Opacity').setValue(colorOpacity(spec.stroke))
      stroke.property('ADBE Vector Stroke Width').setValue(spec.strokeWidth)
    }
    return layer
  }

  function addDust(comp, data) {
    var layer = comp.layers.addShape()
    var spec = data.dust
    var i, j, contents, node
    for (i = 0; i < spec.colors.length; i++) {
      contents = vectorGroup(layer, 'Dust ' + (i + 1))
      for (j = 0; j < spec.nodes.length; j++) {
        node = spec.nodes[j]
        if (node[2] === i) rect(contents, spec.nodePx, spec.nodePx, node[0] + spec.nodePx / 2, node[1] + spec.nodePx / 2, 0)
      }
      fill(contents, spec.colors[i])
    }
    return layer
  }

  function textDocument(spec, lines) {
    var document = new TextDocument(lines.join('\r'))
    document.font = spec.postscriptName
    document.fontSize = spec.fontSizePx
    document.fillColor = color(spec.color)
    document.applyFill = true
    if (spec.stroke) {
      // AE strokes are centred on the glyph edge: 2x width behind the fill = outside stroke.
      document.applyStroke = true
      document.strokeColor = color(spec.stroke.color)
      document.strokeWidth = spec.stroke.widthPx * 2
      document.strokeOverFill = false
    } else {
      document.applyStroke = false
    }
    document.tracking = spec.tracking
    document.autoLeading = false
    document.leading = spec.leadingPx
    document.justification = spec.justification === 'left' ? ParagraphJustification.LEFT_JUSTIFY : (spec.justification === 'right' ? ParagraphJustification.RIGHT_JUSTIFY : ParagraphJustification.CENTER_JUSTIFY)
    return document
  }

  function addText(comp, data, backgrounds) {
    var spec = data.text
    var background, contents, x, origin, bounds
    if (spec.background) {
      background = comp.layers.addShape()
      background.name = data.name + ' background'
      contents = vectorGroup(background, 'Background')
      x = spec.justification === 'left' ? spec.background.width / 2 : (spec.justification === 'right' ? spec.boxWidth - spec.background.width / 2 : spec.boxWidth / 2)
      rect(contents, spec.background.width, spec.background.height, x, spec.background.height / 2, spec.background.radius)
      fill(contents, spec.background.color)
      timing(background, data)
      transform(background, data, null)
      if (backgrounds) backgrounds.push(background)
      layerCount++
    }
    // Adding text after the pill places it immediately above its own background.
    var layer = comp.layers.addBoxText([spec.boxWidth, spec.boxHeight])
    var source = layer.property('ADBE Text Properties').property('ADBE Text Document')
    source.setValue(textDocument(spec, spec.lines))
    try {
      origin = source.value.boxTextPos
      if (!origin || origin.length < 2) throw new Error('boxTextPos unavailable')
    } catch (boxError) {
      bounds = layer.sourceRectAtTime(data.inPoint, false)
      origin = [bounds.left, bounds.top]
      warn('Box-text origin used sourceRectAtTime fallback; inspect text alignment.')
    }
    if (spec.shadow) addDropShadow(layer, spec.shadow)
    timing(layer, data)
    transform(layer, data, origin)
    return layer
  }

  // Native Drop Shadow effect. Photoshop light angle a -> AE direction 270 - a.
  function addDropShadow(layer, shadow) {
    try {
      var effect = layer.property('ADBE Effect Parade').addProperty('ADBE Drop Shadow')
      effect.property('ADBE Drop Shadow-0001').setValue(color(shadow.color))
      effect.property('ADBE Drop Shadow-0002').setValue(shadow.opacity * 255)
      effect.property('ADBE Drop Shadow-0003').setValue(270 - shadow.angle)
      effect.property('ADBE Drop Shadow-0004').setValue(shadow.distancePx)
      effect.property('ADBE Drop Shadow-0005').setValue(shadow.sizePx)
    } catch (shadowError) {
      warn('Drop shadow could not be added to ' + layer.name + ': ' + shadowError)
    }
  }

  function addVisual(comp, data, backgrounds) {
    var layer
    currentLayer = data.name
    if (data.kind === 'footage' || data.kind === 'still') {
      layer = comp.layers.add(footageFor(data.footageId))
      // The payload carries separate campaign stems, not embedded-source audio intent.
      layer.audioEnabled = false
      if (data.mask) addMask(layer, data.mask)
    } else if (data.kind === 'text') {
      layer = addText(comp, data, backgrounds)
    } else if (data.kind === 'shape') {
      layer = addShape(comp, data)
    } else if (data.kind === 'dust') {
      layer = addDust(comp, data)
    } else {
      throw new Error('Unsupported layer kind: ' + data.kind)
    }
    layer.name = data.name
    if (data.fidelityNote) layer.comment = data.fidelityNote
    timing(layer, data)
    if (data.kind !== 'text') transform(layer, data, null)
    layerCount++
    return layer
  }

  function audioLevel(data, time) {
    var amplitude = 1
    if (data.fadeIn > 0) amplitude *= Math.min(1, Math.max(0, (time - data.inPoint) / data.fadeIn))
    if (data.fadeOut > 0) amplitude *= Math.min(1, Math.max(0, (data.outPoint - time) / data.fadeOut))
    return amplitude <= 0 ? -192 : Math.max(-192, data.gainDb + 20 * Math.log(amplitude) / Math.LN10)
  }

  function addAudio(comp, data) {
    currentLayer = data.name
    var layer = comp.layers.add(footageFor(data.footageId))
    var prefix = data.role === 'vo' ? 'VO' : (data.role === 'music' ? 'Music' : 'SFX')
    layer.name = prefix + ' – ' + data.name
    timing(layer, data)
    layer.audioEnabled = !data.muted
    var levels = layer.property('ADBE Audio Group').property('ADBE Audio Levels')
    levels.setValue([data.gainDb, data.gainDb])
    var times = [data.inPoint, data.outPoint]
    var i, value, overlapStart, overlapEnd
    if (data.fadeIn > 0 || data.fadeOut > 0) {
      if (data.fadeIn > 0) times.push(Math.min(data.outPoint, data.inPoint + data.fadeIn))
      if (data.fadeOut > 0) times.push(Math.max(data.inPoint, data.outPoint - data.fadeOut))
      // Long overlapping fades need an interior key: endpoints alone are both silent.
      if (data.fadeIn > 0 && data.fadeOut > 0) {
        overlapStart = Math.max(data.inPoint, data.outPoint - data.fadeOut)
        overlapEnd = Math.min(data.outPoint, data.inPoint + data.fadeIn)
        if (overlapStart < overlapEnd) times.push((overlapStart + overlapEnd) / 2)
      }
      times.sort(function (a, b) { return a - b })
      for (i = 0; i < times.length; i++) {
        if (i > 0 && times[i] === times[i - 1]) continue
        value = audioLevel(data, times[i])
        levels.setValueAtTime(times[i], [value, value])
      }
      for (i = 1; i <= levels.numKeys; i++) levels.setInterpolationTypeAtKey(i, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR)
    }
    layerCount++
  }

  function addCaptions(comp, captions) {
    var data = captions.layer
    var backgrounds = []
    var layer = addVisual(comp, data, backgrounds)
    layer.name = 'Captions'
    var source = layer.property('ADBE Text Properties').property('ADBE Text Document')
    var events = [{ time: 0, lines: [], priority: 0 }]
    var i, j, segment, opacity
    for (i = 0; i < captions.segments.length; i++) {
      segment = captions.segments[i]
      events.push({ time: segment.start, lines: segment.lines, priority: 1 })
      events.push({ time: segment.end, lines: [], priority: 0 })
    }
    // At a shared boundary the next segment wins over the preceding empty key.
    events.sort(function (a, b) { return a.time - b.time || a.priority - b.priority })
    for (i = 0; i < events.length; i++) source.setValueAtTime(events[i].time, textDocument(data.text, events[i].lines))
    for (i = 1; i <= source.numKeys; i++) source.setInterpolationTypeAtKey(i, KeyframeInterpolationType.HOLD, KeyframeInterpolationType.HOLD)
    for (j = 0; j < backgrounds.length; j++) {
      opacity = backgrounds[j].property('ADBE Transform Group').property('ADBE Opacity')
      for (i = 0; i < events.length; i++) opacity.setValueAtTime(events[i].time, events[i].lines.length ? data.opacity : 0)
      for (i = 1; i <= opacity.numKeys; i++) opacity.setInterpolationTypeAtKey(i, KeyframeInterpolationType.HOLD, KeyframeInterpolationType.HOLD)
    }
  }

  try {
    if (!preflight()) return
    if (!app.project) app.newProject()
    app.beginUndoGroup('Build ' + CM_DATA.campaignName)
    undoOpen = true
    var root = app.project.items.addFolder(CM_DATA.bundleName)
    var mediaFolder = app.project.items.addFolder('Footage')
    var compsFolder = app.project.items.addFolder('Comps')
    mediaFolder.parentFolder = root
    compsFolder.parentFolder = root
    var i, j, item, data, comp, existing
    for (i = 0; i < CM_DATA.footage.length; i++) {
      data = CM_DATA.footage[i]
      currentLayer = data.relPath
      existing = null
      for (j = 0; j < i; j++) {
        if (CM_DATA.footage[j].relPath === data.relPath) existing = imported[j]
      }
      item = existing || app.project.importFile(new ImportOptions(File(ROOT.fsName + '/' + data.relPath)))
      item.parentFolder = mediaFolder
      imported.push(item)
    }
    for (i = 0; i < CM_DATA.comps.length; i++) {
      data = CM_DATA.comps[i]
      currentComp = data.name
      currentLayer = '(composition)'
      comp = app.project.items.addComp(data.name, data.width, data.height, 1, data.duration, data.fps)
      comp.parentFolder = compsFolder
      comp.bgColor = data.bgColor
      compCount++
      // AE inserts each new layer on top, matching the payload's bottom-to-top order.
      for (j = 0; j < data.layers.length; j++) addVisual(comp, data.layers[j])
      for (j = 0; j < data.audio.length; j++) addAudio(comp, data.audio[j])
      if (data.captions) addCaptions(comp, data.captions)
    }
    app.endUndoGroup()
    undoOpen = false
    var report = 'Campaign Maker built ' + compCount + ' comps and ' + layerCount + ' layers.'
    if (missingFonts.length) report += '\n\nMissing fonts (install and review substitution):\n' + missingFonts.join('\n')
    if (warnings.length) report += '\n\nReview notes:\n' + warnings.join('\n')
    report += '\n\nChoose File → Save As to save an .aep.'
    alert(report)
  } catch (error) {
    if (undoOpen) {
      try { app.endUndoGroup() } catch (undoError) { /* Preserve the build error. */ }
    }
    alert('Campaign Maker could not finish.\nComp: ' + currentComp + '\nLayer: ' + currentLayer + '\n\n' + error.toString() + '\n\nAny partial build remains in the current project; use Undo if needed.')
  }
}())
`
