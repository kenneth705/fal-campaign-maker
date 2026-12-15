/*
 * Copied from LTX-Desktop (https://github.com/Lightricks/LTX-Desktop) @ 24a8440
 * Licensed under the Apache License, Version 2.0 — see resources/licenses/ltx-desktop/LICENSE.txt
 * Modifications for fal Movie Maker: extracted pure rate/XML/file-URL helpers and added the
 * deterministic FCP 7 xmeml v4 writer.
 */
import {
  CUT_ADJACENCY_EPSILON_SECONDS,
  isMediaClip,
  type EditorClip,
  type EditorDocument,
  type MediaClip,
  type TransitionType
} from '../editor/document'
import { clipDuration, clipEnd, sortedTrackClips } from '../editor/query'

export type Fcp7MediaInfo = {
  revisionId: string
  displayName: string
  kind: 'video' | 'image' | 'audio'
  durationSeconds?: number
  fps?: number
  hasAudio?: boolean
  width?: number
  height?: number
}

export type Fcp7ExportSupport = {
  supported: boolean
  issues: Array<{ reason: string; clipIds: string[] }>
  warnings: string[]
}

type Rate = { timebase: number; ntsc: boolean; effectiveFps: number }
type QuantizedClip = { start: number; end: number }

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function fileUrl(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return `file://localhost${encodeURI(normalized.startsWith('/') ? normalized : `/${normalized}`).replace(/#/g, '%23')}`
}

function rateFor(fps: number): { rate: Rate; nonStandard: boolean } {
  const ntscTimebase =
    Math.abs(fps - 23.976) <= 0.01
      ? 24
      : Math.abs(fps - 29.97) <= 0.01
        ? 30
        : Math.abs(fps - 59.94) <= 0.01
          ? 60
          : null
  if (ntscTimebase !== null) {
    return {
      rate: {
        timebase: ntscTimebase,
        ntsc: true,
        effectiveFps: (ntscTimebase * 1000) / 1001
      },
      nonStandard: false
    }
  }
  if (Number.isInteger(fps)) {
    return { rate: { timebase: fps, ntsc: false, effectiveFps: fps }, nonStandard: false }
  }
  const timebase = Math.max(1, Math.round(fps))
  return {
    rate: { timebase, ntsc: false, effectiveFps: timebase },
    nonStandard: true
  }
}

function rateXml(rate: Rate, indent: string): string[] {
  return [
    `${indent}<rate>`,
    `${indent}  <timebase>${rate.timebase}</timebase>`,
    `${indent}  <ntsc>${rate.ntsc ? 'TRUE' : 'FALSE'}</ntsc>`,
    `${indent}</rate>`
  ]
}

function speedWarning(clip: MediaClip): string {
  return `Clip ${clip.id} exported at 100% speed — re-apply ${Math.round(clip.speed * 10000) / 100}% in Premiere`
}

function nonStandardFpsWarning(fps: number, context: string, timebase: number): string {
  return `Non-standard ${context} fps ${fps} exported at integer timebase ${timebase}`
}

export function analyzeFcp7ExportSupport(doc: EditorDocument): Fcp7ExportSupport {
  const issues: Fcp7ExportSupport['issues'] = []
  const warnings: string[] = []
  const placeholders = doc.timeline.clips.filter((clip) => clip.kind === 'placeholder')
  const unsupported = doc.timeline.clips.filter((clip) => clip.kind === 'text' || clip.kind === 'image')
  if (unsupported.length > 0) {
    issues.push({
      reason: 'FCP 7 export does not support text or image clips yet',
      clipIds: unsupported.map((clip) => clip.id)
    })
  }
  if (placeholders.length > 0) {
    issues.push({
      reason: 'Placeholder clips (no media generated yet)',
      clipIds: placeholders.map((clip) => clip.id)
    })
  }
  if (!doc.timeline.clips.some(isMediaClip)) issues.push({ reason: 'Empty timeline', clipIds: [] })
  const sequenceRate = rateFor(doc.settings.fps)
  if (sequenceRate.nonStandard) {
    warnings.push(
      nonStandardFpsWarning(doc.settings.fps, 'sequence', sequenceRate.rate.timebase)
    )
  }
  const quantized = quantizeClips(doc, sequenceRate.rate)
  for (const clip of doc.timeline.clips) {
    const frames = quantized.get(clip.id)
    if (frames && frames.start === frames.end) {
      const name = clip.kind === 'placeholder' && clip.label ? clip.label : clip.id
      warnings.push(
        `Clip ${name} is shorter than one frame at ${doc.settings.fps} fps and will be omitted from the export`
      )
    }
    if (isMediaClip(clip) && clip.speed !== 1) warnings.push(speedWarning(clip))
    if (clip.kind === 'video' && (clip.masks?.length ?? 0) > 0) {
      warnings.push(`Clip ${clip.id} exported without masks`)
    }
    if (clip.kind === 'video' && (clip.colorCorrection ?? null) !== null) {
      warnings.push(`Clip ${clip.id} exported without color correction`)
    }
  }
  return { supported: issues.length === 0, issues, warnings }
}

function quantizeClips(doc: EditorDocument, rate: Rate): Map<string, QuantizedClip> {
  const result = new Map<string, QuantizedClip>()
  for (const track of doc.timeline.tracks) {
    let previous: { clip: EditorClip; frames: QuantizedClip } | undefined
    for (const clip of sortedTrackClips(doc, track.id)) {
      let start = Math.round(clip.timelineStart * rate.effectiveFps)
      const floatGap = previous ? clip.timelineStart - clipEnd(previous.clip) : undefined
      if (previous && floatGap !== undefined && Math.abs(floatGap) < CUT_ADJACENCY_EPSILON_SECONDS) {
        start = previous.frames.end
      }
      const end = Math.round((clip.timelineStart + clipDuration(clip)) * rate.effectiveFps)
      const frames = { start, end: Math.max(start, end) }
      result.set(clip.id, frames)
      previous = { clip, frames }
    }
  }
  return result
}

function overlaps(left: MediaClip, right: MediaClip): boolean {
  return left.timelineStart < clipEnd(right) && right.timelineStart < clipEnd(left)
}

function opacityFilter(
  clip: Extract<MediaClip, { kind: 'video' }>,
  frames: QuantizedClip,
  rate: Rate
): string[] {
  if (clip.videoFadeIn <= 0 && clip.videoFadeOut <= 0) return []
  const sourceIn = Math.round(clip.sourceIn * rate.effectiveFps)
  const sourceOut = sourceIn + (frames.end - frames.start)
  const keyframes: Array<{ when: number; value: number }> = []
  if (clip.videoFadeIn > 0) {
    keyframes.push({ when: sourceIn, value: 0 })
    keyframes.push({
      when: Math.min(sourceOut, sourceIn + Math.round(clip.videoFadeIn * rate.effectiveFps)),
      value: 100
    })
  }
  if (clip.videoFadeOut > 0) {
    keyframes.push({
      when: Math.max(sourceIn, sourceOut - Math.round(clip.videoFadeOut * rate.effectiveFps)),
      value: 100
    })
    keyframes.push({ when: sourceOut, value: 0 })
  }
  return parameterFilter({
    name: 'Opacity',
    effectId: 'opacity',
    effectCategory: 'motion',
    effectType: 'motion',
    mediaType: 'video',
    parameterId: 'opacity',
    min: 0,
    max: 100,
    keyframes
  })
}

function audioLevelFilter(
  clip: Extract<MediaClip, { kind: 'audio' }>,
  frames: QuantizedClip,
  rate: Rate
): string[] {
  if (clip.volume === 1 && clip.fadeIn <= 0 && clip.fadeOut <= 0) return []
  const sourceIn = Math.round(clip.sourceIn * rate.effectiveFps)
  const sourceOut = sourceIn + (frames.end - frames.start)
  const keyframes: Array<{ when: number; value: number }> = []
  if (clip.fadeIn > 0) {
    keyframes.push({ when: sourceIn, value: 0 })
    keyframes.push({
      when: Math.min(sourceOut, sourceIn + Math.round(clip.fadeIn * rate.effectiveFps)),
      value: clip.volume
    })
  }
  if (clip.fadeOut > 0) {
    keyframes.push({
      when: Math.max(sourceIn, sourceOut - Math.round(clip.fadeOut * rate.effectiveFps)),
      value: clip.volume
    })
    keyframes.push({ when: sourceOut, value: 0 })
  }
  return parameterFilter({
    name: 'Audio Levels',
    effectId: 'audiolevels',
    effectCategory: 'audio',
    effectType: 'audiolevels',
    mediaType: 'audio',
    parameterId: 'level',
    min: 0,
    max: 3.98,
    value: clip.volume,
    ...(keyframes.length === 0 ? {} : { keyframes })
  })
}

function parameterFilter(input: {
  name: string
  effectId: string
  effectCategory: string
  effectType: string
  mediaType: 'video' | 'audio'
  parameterId: string
  min: number
  max: number
  value?: number
  keyframes?: Array<{ when: number; value: number }>
}): string[] {
  const lines = [
    '            <filter>',
    '              <effect>',
    `                <name>${input.name}</name>`,
    `                <effectid>${input.effectId}</effectid>`,
    `                <effectcategory>${input.effectCategory}</effectcategory>`,
    `                <effecttype>${input.effectType}</effecttype>`,
    `                <mediatype>${input.mediaType}</mediatype>`,
    '                <parameter>',
    `                  <parameterid>${input.parameterId}</parameterid>`,
    `                  <valuemin>${input.min}</valuemin>`,
    `                  <valuemax>${input.max}</valuemax>`
  ]
  if (input.value !== undefined) lines.push(`                  <value>${input.value}</value>`)
  for (const keyframe of input.keyframes ?? []) {
    lines.push(
      '                  <keyframe>',
      `                    <when>${keyframe.when}</when>`,
      `                    <value>${keyframe.value}</value>`,
      '                  </keyframe>'
    )
  }
  lines.push('                </parameter>', '              </effect>', '            </filter>')
  return lines
}

const WIPE_MAPPING: Record<
  Extract<TransitionType, `wipe-${string}`>,
  { wipeCode: number; reverse: boolean }
> = {
  // Premiere's legacy FCP 7 mapping: code 1 is horizontal, code 2 vertical.
  'wipe-left': { wipeCode: 1, reverse: false },
  'wipe-right': { wipeCode: 1, reverse: true },
  'wipe-up': { wipeCode: 2, reverse: true },
  'wipe-down': { wipeCode: 2, reverse: false }
}

function transitionXml(
  transition: EditorDocument['timeline']['transitions'][number],
  cutFrame: number,
  rate: Rate
): string[] {
  const durationFrames = Math.round(transition.duration * rate.effectiveFps)
  const isDip = transition.type === 'dip-to-black' || transition.type === 'dip-to-white'
  const isWipe = transition.type.startsWith('wipe-')
  const name = isDip ? 'Dip to Color Dissolve' : isWipe ? 'Wipe' : 'Cross Dissolve'
  const wipe = isWipe
    ? WIPE_MAPPING[transition.type as keyof typeof WIPE_MAPPING]
    : { wipeCode: 0, reverse: false }
  const lines = [
    `          <transitionitem id="transitionitem-${escapeXml(transition.id)}">`,
    ...rateXml(rate, '            '),
    `            <start>${cutFrame}</start>`,
    `            <end>${cutFrame + durationFrames}</end>`,
    '            <alignment>start</alignment>',
    '            <effect>',
    `              <name>${name}</name>`,
    `              <effectid>${name}</effectid>`,
    `              <effectcategory>${isWipe ? 'Wipe' : 'Dissolve'}</effectcategory>`,
    '              <effecttype>transition</effecttype>',
    '              <mediatype>video</mediatype>',
    `              <wipecode>${wipe.wipeCode}</wipecode>`,
    '              <wipeaccuracy>100</wipeaccuracy>',
    '              <startratio>0</startratio>',
    '              <endratio>1</endratio>',
    `              <reverse>${wipe.reverse ? 'TRUE' : 'FALSE'}</reverse>`
  ]
  if (isDip) {
    const color = transition.type === 'dip-to-white' ? 255 : 0
    lines.push(
      '              <parameter>',
      '                <parameterid>color</parameterid>',
      '                <value>',
      `                  <red>${color}</red>`,
      `                  <green>${color}</green>`,
      `                  <blue>${color}</blue>`,
      '                </value>',
      '              </parameter>'
    )
  }
  lines.push('            </effect>', '          </transitionitem>')
  return lines
}

export function buildFcp7Xml(
  doc: EditorDocument,
  input: {
    sequenceName: string
    mediaByRevision: Map<string, Fcp7MediaInfo>
    filePathByRevision: Map<string, string>
    options: { placeholders: 'block' | 'skip' }
  }
): { xml: string; warnings: string[] } {
  const placeholders = doc.timeline.clips.filter((clip) => clip.kind === 'placeholder')
  if (input.options.placeholders === 'block' && placeholders.length > 0) {
    throw new Error(
      `Cannot export FCP 7 XML with placeholder clips: ${placeholders.map((clip) => `${clip.label} (${clip.id})`).join(', ')}`
    )
  }

  const warnings: string[] = []
  const warningSet = new Set<string>()
  const warn = (message: string): void => {
    if (!warningSet.has(message)) {
      warningSet.add(message)
      warnings.push(message)
    }
  }
  const sequenceRateResult = rateFor(doc.settings.fps)
  const sequenceRate = sequenceRateResult.rate
  if (sequenceRateResult.nonStandard) {
    warn(nonStandardFpsWarning(doc.settings.fps, 'sequence', sequenceRate.timebase))
  }
  if (input.options.placeholders === 'skip' && placeholders.length > 0) {
    warn(`Skipped placeholder clips: ${placeholders.map((clip) => clip.label || clip.id).join(', ')}`)
  }

  const quantized = quantizeClips(doc, sequenceRate)
  const mediaClips = doc.timeline.clips.filter(isMediaClip)
  const emittedMediaClips = mediaClips.filter((clip) => {
    const frames = quantized.get(clip.id)
    return frames !== undefined && frames.end > frames.start
  })
  const emittedMediaClipIds = new Set(emittedMediaClips.map((clip) => clip.id))
  for (const clip of emittedMediaClips) {
    if (!input.mediaByRevision.has(clip.source.revisionId)) {
      throw new Error(`Missing FCP 7 media metadata for revision ${clip.source.revisionId}`)
    }
    if (!input.filePathByRevision.has(clip.source.revisionId)) {
      throw new Error(`Missing FCP 7 target path for revision ${clip.source.revisionId}`)
    }
    if (clip.speed !== 1) warn(speedWarning(clip))
    const info = input.mediaByRevision.get(clip.source.revisionId)!
    if (clip.kind === 'audio' && info.hasAudio === false) {
      warn(`Audio clip ${clip.id} references revision ${info.revisionId}, which has no audio stream`)
    }
  }

  const videoTracks = doc.timeline.tracks.filter((track) => track.type === 'video')
  const audioTracks = doc.timeline.tracks.filter((track) => track.type === 'audio')
  const trackIndexById = new Map<string, number>()
  for (const [index, track] of videoTracks.entries()) trackIndexById.set(track.id, index + 1)
  for (const [index, track] of audioTracks.entries()) trackIndexById.set(track.id, index + 1)
  const clipIndexById = new Map<string, number>()
  for (const track of doc.timeline.tracks) {
    const clips = sortedTrackClips(doc, track.id)
      .filter(isMediaClip)
      .filter((clip) => emittedMediaClipIds.has(clip.id))
    for (const [index, clip] of clips.entries()) clipIndexById.set(clip.id, index + 1)
  }
  const linkGroups = new Map<string, MediaClip[]>()
  for (const clip of emittedMediaClips) {
    if (clip.linkId === null) continue
    const group = linkGroups.get(clip.linkId) ?? []
    group.push(clip)
    linkGroups.set(clip.linkId, group)
  }
  for (const group of linkGroups.values()) {
    group.sort((left, right) => {
      const typeOrder = Number(left.kind === 'audio') - Number(right.kind === 'audio')
      return (
        typeOrder ||
        (trackIndexById.get(left.trackId) ?? 0) - (trackIndexById.get(right.trackId) ?? 0) ||
        (clipIndexById.get(left.id) ?? 0) - (clipIndexById.get(right.id) ?? 0) ||
        left.id.localeCompare(right.id)
      )
    })
  }
  const revisionsUsedAsAudio = new Set(
    emittedMediaClips
      .filter((clip) => clip.kind === 'audio')
      .map((clip) => clip.source.revisionId)
  )

  for (const clip of emittedMediaClips.filter((candidate) => candidate.kind === 'video')) {
    if (clip.videoFadeIn <= 0 && clip.videoFadeOut <= 0) continue
    const clipTrackIndex = videoTracks.findIndex((track) => track.id === clip.trackId)
    const lowerOverlap = emittedMediaClips.some(
      (candidate) =>
        candidate.kind === 'video' &&
        videoTracks.findIndex((track) => track.id === candidate.trackId) < clipTrackIndex &&
        overlaps(clip, candidate)
    )
    if (lowerOverlap) {
      warn(`Fades on video clip ${clip.id} reveal a lower video track instead of black in Premiere`)
    }
  }

  const transitionByRightClip = new Map(
    doc.timeline.transitions.map((transition) => [transition.rightClipId, transition])
  )
  for (const transition of doc.timeline.transitions) {
    const left = emittedMediaClips.find((clip) => clip.id === transition.leftClipId)
    if (!left) continue
    const info = input.mediaByRevision.get(left.source.revisionId)
    if (
      info?.durationSeconds !== undefined &&
      left.sourceOut + transition.duration > info.durationSeconds
    ) {
      warn(
        `Transition ${transition.id} lacks outgoing media handles; Premiere may repeat frames instead of matching the app freeze-frame`
      )
    }
  }

  const emittedFiles = new Set<string>()
  const clipItemXml = (clip: MediaClip): string[] => {
    const info = input.mediaByRevision.get(clip.source.revisionId)!
    const frames = quantized.get(clip.id)!
    const sourceIn = Math.round(clip.sourceIn * sequenceRate.effectiveFps)
    const sourceOut = sourceIn + (frames.end - frames.start)
    const fileRateResult = info.fps === undefined ? { rate: sequenceRate, nonStandard: false } : rateFor(info.fps)
    if (info.fps !== undefined && fileRateResult.nonStandard) {
      warn(nonStandardFpsWarning(info.fps, `media ${info.revisionId}`, fileRateResult.rate.timebase))
    }
    const lines = [
      `          <clipitem id="clipitem-${escapeXml(clip.id)}">`,
      `            <masterclipid>masterclip-${escapeXml(info.revisionId)}</masterclipid>`,
      `            <name>${escapeXml(info.displayName)}</name>`,
      `            <enabled>${clip.kind === 'audio' && clip.muted ? 'FALSE' : 'TRUE'}</enabled>`
    ]
    if (info.kind !== 'image' && info.durationSeconds !== undefined) {
      // The clipitem declares the SEQUENCE rate below, so its duration must be
      // in sequence frames too — file-rate frames here would make Premiere
      // misread source bounds for mixed-rate media (300 @24 ≠ 10s of 30fps).
      lines.push(
        `            <duration>${Math.round(info.durationSeconds * sequenceRate.effectiveFps)}</duration>`
      )
    }
    lines.push(
      ...rateXml(sequenceRate, '            '),
      `            <start>${frames.start}</start>`,
      `            <end>${frames.end}</end>`,
      `            <in>${sourceIn}</in>`,
      `            <out>${sourceOut}</out>`
    )

    const fileId = `file-${escapeXml(info.revisionId)}`
    if (emittedFiles.has(info.revisionId)) {
      lines.push(`            <file id="${fileId}"/>`)
    } else {
      emittedFiles.add(info.revisionId)
      const path = input.filePathByRevision.get(info.revisionId)!
      lines.push(
        `            <file id="${fileId}">`,
        `              <name>${escapeXml(info.displayName)}</name>`,
        `              <pathurl>${escapeXml(fileUrl(path))}</pathurl>`,
        ...rateXml(fileRateResult.rate, '              ')
      )
      if (info.kind !== 'image' && info.durationSeconds !== undefined) {
        lines.push(
          `              <duration>${Math.round(info.durationSeconds * fileRateResult.rate.effectiveFps)}</duration>`
        )
      }
      lines.push('              <media>')
      if (info.kind !== 'audio') {
        lines.push(
          '                <video>',
          '                  <samplecharacteristics>',
          ...rateXml(fileRateResult.rate, '                    '),
          `                    <width>${info.width ?? doc.settings.width}</width>`,
          `                    <height>${info.height ?? doc.settings.height}</height>`,
          '                    <pixelaspectratio>square</pixelaspectratio>',
          '                    <anamorphic>FALSE</anamorphic>',
          '                    <fielddominance>none</fielddominance>',
          '                  </samplecharacteristics>',
          '                </video>'
        )
      }
      if (
        info.kind === 'audio' ||
        info.hasAudio === true ||
        (info.hasAudio === undefined && revisionsUsedAsAudio.has(info.revisionId))
      ) {
        lines.push(
          '                <audio>',
          '                  <channelcount>2</channelcount>',
          '                </audio>'
        )
      }
      lines.push('              </media>', '            </file>')
    }

    if (clip.kind === 'audio') {
      lines.push(
        '            <sourcetrack>',
        '              <mediatype>audio</mediatype>',
        '              <trackindex>1</trackindex>',
        '            </sourcetrack>'
      )
    }
    const group = clip.linkId === null ? undefined : linkGroups.get(clip.linkId)
    if (group && group.length >= 2) {
      for (const member of group) {
        lines.push(
          '            <link>',
          `              <linkclipref>clipitem-${escapeXml(member.id)}</linkclipref>`,
          `              <mediatype>${member.kind}</mediatype>`,
          `              <trackindex>${trackIndexById.get(member.trackId)}</trackindex>`,
          `              <clipindex>${clipIndexById.get(member.id)}</clipindex>`
        )
        if (member.kind === 'audio') lines.push('              <groupindex>1</groupindex>')
        lines.push('            </link>')
      }
    }
    lines.push(
      ...(clip.kind === 'video'
        ? opacityFilter(clip, frames, sequenceRate)
        : audioLevelFilter(clip, frames, sequenceRate)),
      '          </clipitem>'
    )
    return lines
  }

  const sequenceDuration = Math.max(
    0,
    ...emittedMediaClips.map((clip) => quantized.get(clip.id)?.end ?? 0)
  )
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE xmeml>',
    '<xmeml version="4">',
    '  <sequence id="sequence-1">',
    `    <name>${escapeXml(input.sequenceName)}</name>`,
    `    <duration>${sequenceDuration}</duration>`,
    ...rateXml(sequenceRate, '    '),
    '    <timecode>',
    ...rateXml(sequenceRate, '      '),
    '      <string>00:00:00:00</string>',
    '      <frame>0</frame>',
    '      <displayformat>NDF</displayformat>',
    '    </timecode>',
    '    <media>',
    '      <video>',
    '        <format>',
    '          <samplecharacteristics>',
    ...rateXml(sequenceRate, '            '),
    `            <width>${doc.settings.width}</width>`,
    `            <height>${doc.settings.height}</height>`,
    '            <pixelaspectratio>square</pixelaspectratio>',
    '            <anamorphic>FALSE</anamorphic>',
    '            <fielddominance>none</fielddominance>',
    '          </samplecharacteristics>',
    '        </format>'
  ]

  const outputVideoTracks = videoTracks.length > 0 ? videoTracks : [null]
  for (const track of outputVideoTracks) {
    lines.push('        <track>')
    if (track) {
      if (track.muted) lines.push('          <enabled>FALSE</enabled>')
      if (track.locked) lines.push('          <locked>TRUE</locked>')
      for (const clip of sortedTrackClips(doc, track.id)) {
        if (clip.kind !== 'video' || !emittedMediaClipIds.has(clip.id)) continue
        const transition = transitionByRightClip.get(clip.id)
        if (transition && emittedMediaClipIds.has(transition.leftClipId)) {
          const leftFrames = quantized.get(transition.leftClipId)
          if (leftFrames) lines.push(...transitionXml(transition, leftFrames.end, sequenceRate))
        }
        lines.push(...clipItemXml(clip))
      }
    }
    lines.push('        </track>')
  }
  lines.push(
    '      </video>',
    '      <audio>',
    '        <numOutputChannels>2</numOutputChannels>',
    '        <format>',
    '          <samplecharacteristics>',
    '            <depth>16</depth>',
    '            <samplerate>48000</samplerate>',
    '          </samplecharacteristics>',
    '        </format>'
  )
  for (const track of audioTracks) {
    lines.push('        <track>')
    if (track.muted) lines.push('          <enabled>FALSE</enabled>')
    if (track.locked) lines.push('          <locked>TRUE</locked>')
    for (const clip of sortedTrackClips(doc, track.id)) {
      if (clip.kind === 'audio' && emittedMediaClipIds.has(clip.id)) {
        lines.push(...clipItemXml(clip))
      }
    }
    lines.push('        </track>')
  }
  lines.push('      </audio>', '    </media>')
  for (const marker of doc.timeline.markers) {
    lines.push(
      '    <marker>',
      `      <name>${escapeXml(marker.name)}</name>`,
      `      <comment>${marker.kind}</comment>`,
      `      <in>${Math.round(marker.time * sequenceRate.effectiveFps)}</in>`,
      '      <out>-1</out>',
      '    </marker>'
    )
  }
  lines.push('  </sequence>', '</xmeml>', '')
  return { xml: lines.join('\n'), warnings }
}
