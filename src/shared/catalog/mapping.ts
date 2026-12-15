import { z } from 'zod'
import type { Capability } from './seed-list'

/**
 * Bump when extraction logic changes: it forces a catalog reseed so stored
 * mappings recompute (manual overrides are preserved).
 * v2: const / anyOf-const values feed enumValues (e.g. Minimax h3 resolution).
 * v3: referenceAudio (Minimax h3's reference_audio_urls — voice references for
 *     video) and previewText (Minimax voice-design's REQUIRED preview_text,
 *     which was never mapped, so every design submit was missing a required
 *     field).
 * v4: referenceAudio also matches Seedance 2.0's `audio_urls` (reference-to-video
 *     only). Same concept under a different name — without it every voice sample
 *     was dropped as "this video model takes no reference audio".
 * v5: voiceSample means an uploadable audio sample ONLY (audio_url,
 *     ref_audio_url, …). It used to match `voice`/`voice_id`, which are enums of
 *     the provider's stock voice NAMES, so TTS uploaded a WAV into a name field.
 *     Preset selection moved to the new voicePreset control.
 * v6: text also matches f5-tts's `gen_text`.
 */
export const MAPPING_ENGINE_VERSION = 6

export const normalizedControlSchema = z.enum([
  'prompt',
  'negativePrompt',
  'durationSeconds',
  'resolution',
  'aspectRatio',
  'fps',
  'seed',
  'firstFrameImage',
  'lastFrameImage',
  'referenceImages',
  'referenceVideo',
  'referenceAudio',
  'sourceAudio',
  'voiceSample',
  'voicePreset',
  'dialogueScript',
  'text',
  'previewText'
])

export type NormalizedControl = z.infer<typeof normalizedControlSchema>

const schemaTypeSchema = z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object'])

export const controlMappingSchema = z.object({
  control: normalizedControlSchema,
  path: z.string().min(1),
  schemaType: schemaTypeSchema,
  required: z.boolean(),
  enumValues: z.array(z.union([z.string(), z.number()])).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  maxItems: z.number().int().nonnegative().optional(),
  default: z.unknown().optional(),
  format: z.string().optional()
})

export const capabilityMappingSchema = z.object({
  controls: z.array(controlMappingSchema),
  unmappedRequired: z.array(z.string()),
  outputs: z.array(z.object({ kind: z.enum(['image', 'video', 'audio']), path: z.string().min(1) }))
})

const overrideValueSchema = z.union([
  controlMappingSchema,
  controlMappingSchema.omit({ control: true })
])

export const manualOverridesSchema = z.partialRecord(normalizedControlSchema, overrideValueSchema)

export type ControlMapping = z.infer<typeof controlMappingSchema>
export type CapabilityMapping = z.infer<typeof capabilityMappingSchema>
export type ManualOverrides = z.infer<typeof manualOverridesSchema>

type JsonObject = Record<string, unknown>
type Requirement = NormalizedControl | readonly NormalizedControl[]

const knownInputPaths = new WeakMap<CapabilityMapping, ReadonlySet<string>>()

const aliases: Readonly<Record<NormalizedControl, readonly string[]>> = {
  prompt: ['prompt'],
  negativePrompt: ['negative_prompt', 'negativePrompt'],
  durationSeconds: ['duration_seconds', 'duration', 'total_seconds', 'length_seconds'],
  resolution: ['resolution', 'image_size', 'size'],
  aspectRatio: ['aspect_ratio', 'aspectRatio'],
  fps: ['fps', 'frames_per_second'],
  seed: ['seed'],
  firstFrameImage: ['first_frame_image', 'start_image_url', 'image_url', 'image'],
  lastFrameImage: ['last_frame_image', 'end_image_url', 'tail_image_url'],
  referenceImages: ['reference_image_urls', 'image_urls', 'elements', 'reference_images'],
  referenceVideo: ['reference_video_url', 'video_url', 'video_urls'],
  referenceAudio: ['reference_audio_urls', 'audio_urls'],
  sourceAudio: ['source_audio_url', 'audio_url', 'reference_audio_url'],
  // An UPLOADABLE audio sample for zero-shot cloning — never a preset name.
  // `voice` / `voice_id` are string enums of the provider's stock voices
  // ("Cherry", "Aurora"); mapping them here made every caller upload a WAV into
  // a name field, which fal rejects. Preset selection is voicePreset.
  voiceSample: [
    'voice_sample_url',
    'reference_audio_url',
    'ref_audio_url',
    'audio_url',
    'prompt_audio_url',
    'speaker_audio_url'
  ],
  voicePreset: ['voice', 'voice_id'],
  dialogueScript: ['dialogue', 'inputs', 'script'],
  // f5-tts calls the spoken text `gen_text`; without it that endpoint maps no
  // text control at all and reports unmappedRequired ["text|prompt"].
  text: ['text', 'gen_text'],
  previewText: ['preview_text']
}

const controlOrder = normalizedControlSchema.options

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveRef(root: unknown, value: unknown): JsonObject | undefined {
  if (!isObject(value)) return undefined
  const ref = value['$ref']
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return value
  let current: unknown = root
  for (const encodedPart of ref.slice(2).split('/')) {
    if (!isObject(current)) return undefined
    const part = encodedPart.replaceAll('~1', '/').replaceAll('~0', '~')
    current = current[part]
  }
  return isObject(current) ? current : undefined
}

function variants(root: unknown, schema: unknown): JsonObject[] {
  const resolved = resolveRef(root, schema)
  if (!resolved) return []
  const nested = [...(['anyOf', 'oneOf', 'allOf'] as const)].flatMap((key) => {
    const value = resolved[key]
    return Array.isArray(value) ? value.flatMap((item) => variants(root, item)) : []
  })
  return [resolved, ...nested]
}

function schemaType(root: unknown, schema: unknown): ControlMapping['schemaType'] | undefined {
  for (const candidate of variants(root, schema)) {
    const type = candidate['type']
    if (schemaTypeSchema.safeParse(type).success) return type as ControlMapping['schemaType']
    if (isObject(candidate['properties'])) return 'object'
  }
  return undefined
}

function schemaValue<T>(root: unknown, schema: unknown, key: string): T | undefined {
  for (const candidate of variants(root, schema)) {
    if (candidate[key] !== undefined) return candidate[key] as T
  }
  return undefined
}

function requestSchema(openapi: unknown): JsonObject | undefined {
  if (!isObject(openapi)) return undefined
  const paths = openapi['paths']
  if (isObject(paths)) {
    for (const pathItem of Object.values(paths)) {
      if (!isObject(pathItem)) continue
      const operations = pathItem['post'] ? [pathItem['post']] : Object.values(pathItem)
      for (const operation of operations) {
        if (!isObject(operation)) continue
        const body = resolveRef(openapi, operation['requestBody'])
        const content = body?.['content']
        if (!isObject(content)) continue
        const media = content['application/json'] ?? Object.values(content)[0]
        if (!isObject(media)) continue
        const schema = resolveRef(openapi, media['schema'])
        if (schema) return schema
      }
    }
  }
  const schemas = isObject(openapi['components'])
    ? (openapi['components'] as JsonObject)['schemas']
    : undefined
  if (isObject(schemas)) {
    for (const [name, candidate] of Object.entries(schemas)) {
      if (/(input|request)$/i.test(name)) {
        const schema = resolveRef(openapi, candidate)
        if (schema) return schema
      }
    }
  }
  return undefined
}

function mappingFor(
  root: unknown,
  control: NormalizedControl,
  path: string,
  property: unknown,
  required: Set<string>,
  capability: Capability
): ControlMapping | undefined {
  const type = schemaType(root, property)
  let maxItems = schemaValue<number>(root, property, 'maxItems')
  if (capability === 'image-edit' && control === 'referenceImages' && type === 'string') {
    maxItems = 1
  }
  if (!type) return undefined
  // Allowed values come as `enum`, a single `const` (e.g. Minimax h3's
  // resolution is const "2K"), or an anyOf of const members.
  const isScalar = (item: unknown): item is string | number =>
    typeof item === 'string' || typeof item === 'number'
  let enumValues = schemaValue<unknown[]>(root, property, 'enum')?.filter(isScalar)
  if (!enumValues?.length) {
    const constValue = schemaValue<unknown>(root, property, 'const')
    if (isScalar(constValue)) enumValues = [constValue]
  }
  if (!enumValues?.length) {
    const anyOf = schemaValue<unknown[]>(root, property, 'anyOf')
    if (Array.isArray(anyOf)) {
      const consts = anyOf
        .map((member) =>
          member && typeof member === 'object' ? (member as Record<string, unknown>)['const'] : undefined
        )
        .filter(isScalar)
      if (consts.length > 0 && consts.length === anyOf.length) enumValues = consts
    }
  }
  const result: ControlMapping = {
    control,
    path,
    schemaType: type,
    required: required.has(path)
  }
  if (enumValues?.length) result.enumValues = enumValues
  const minimum = schemaValue<number>(root, property, 'minimum')
  const maximum = schemaValue<number>(root, property, 'maximum')
  const defaultValue = schemaValue<unknown>(root, property, 'default')
  const format = schemaValue<string>(root, property, 'format')
  if (typeof minimum === 'number') result.minimum = minimum
  if (typeof maximum === 'number') result.maximum = maximum
  if (typeof maxItems === 'number') result.maxItems = maxItems
  if (defaultValue !== undefined) result.default = defaultValue
  if (typeof format === 'string') result.format = format
  return result
}

function findPropertyForControl(
  control: NormalizedControl,
  properties: JsonObject,
  capability: Capability,
  used: Set<string>
): string | undefined {
  let candidates = aliases[control]
  if (control === 'referenceImages' && capability === 'image-edit') {
    candidates = [...candidates, 'image_url', 'image']
  }
  if (control === 'firstFrameImage' && capability === 'image-edit') return undefined
  // Sound-effect generators (ElevenLabs sound-effects) name their prompt `text`.
  if (control === 'prompt' && capability === 'text-to-music') candidates = [...candidates, 'text']
  // referenceAudio is the VIDEO-side voice/sound reference array (Minimax h3's
  // reference_audio_urls). On audio capabilities an audio input is the thing
  // being transformed — that stays sourceAudio.
  if (control === 'referenceAudio' && !capability.endsWith('-to-video')) return undefined
  if (control === 'sourceAudio' && capability === 'voice-clone') {
    candidates = ['audio_url', 'source_audio_url', 'reference_audio_url']
  }
  if (
    control === 'sourceAudio' &&
    !['audio-to-audio', 'voice-clone', 'speech-to-speech'].includes(capability)
  ) {
    return undefined
  }
  return candidates.find((name) => properties[name] !== undefined && !used.has(name))
}

export function requiredControlsFor(capability: Capability): readonly Requirement[] {
  switch (capability) {
    case 'text-to-video':
    case 'text-to-image':
    case 'text-to-music':
    case 'voice-design':
      return ['prompt']
    case 'image-to-video':
      return ['prompt', 'firstFrameImage']
    case 'reference-to-video':
      return ['prompt', 'referenceImages']
    case 'reference-video-to-video':
      return ['prompt', 'referenceVideo']
    case 'image-edit':
      return ['prompt', 'referenceImages']
    case 'audio-to-audio':
    case 'voice-clone':
    case 'speech-to-speech':
      return ['sourceAudio']
    case 'video-to-music':
      return ['referenceVideo']
    case 'text-to-speech':
      return [['text', 'prompt']]
    case 'multi-speaker-dialogue':
      return ['dialogueScript']
  }
}

function missingRequirements(controls: ControlMapping[], capability: Capability): string[] {
  const mapped = new Set(controls.map((item) => item.control))
  return requiredControlsFor(capability).flatMap((requirement) => {
    const alternatives = Array.isArray(requirement) ? requirement : [requirement]
    return alternatives.some((control) => mapped.has(control)) ? [] : [alternatives.join('|')]
  })
}

function hasUrlShape(root: unknown, schema: unknown, seen = new Set<unknown>()): boolean {
  if (seen.has(schema)) return false
  seen.add(schema)
  for (const candidate of variants(root, schema)) {
    if (candidate['format'] === 'uri' || candidate['format'] === 'url') return true
    const properties = candidate['properties']
    if (isObject(properties) && properties['url'] !== undefined) return true
    const items = candidate['items']
    if (items && hasUrlShape(root, items, seen)) return true
    if (candidate !== schema && hasUrlShape(root, candidate, seen)) return true
  }
  return false
}

function outputKind(name: string, capability: Capability): 'image' | 'video' | 'audio' | undefined {
  const normalized = name.toLowerCase()
  if (normalized.includes('image')) return 'image'
  if (normalized.includes('video')) return 'video'
  if (normalized.includes('audio') || normalized.includes('music')) return 'audio'
  if (normalized === 'output' || normalized === 'file') {
    if (capability === 'text-to-image' || capability === 'image-edit') return 'image'
    if (capability.endsWith('to-video')) return 'video'
    return 'audio'
  }
  return undefined
}

function outputSchemas(openapi: unknown): JsonObject[] {
  if (!isObject(openapi)) return []
  const found: JsonObject[] = []
  const schemas = isObject(openapi['components'])
    ? (openapi['components'] as JsonObject)['schemas']
    : undefined
  if (isObject(schemas)) {
    for (const [name, candidate] of Object.entries(schemas)) {
      if (!/(output|response)$/i.test(name)) continue
      const schema = resolveRef(openapi, candidate)
      if (schema) found.push(schema)
    }
  }
  const paths = openapi['paths']
  if (isObject(paths)) {
    for (const pathItem of Object.values(paths)) {
      if (!isObject(pathItem)) continue
      for (const operation of Object.values(pathItem)) {
        if (!isObject(operation) || !isObject(operation['responses'])) continue
        for (const response of Object.values(operation['responses'] as JsonObject)) {
          const resolved = resolveRef(openapi, response)
          const content = resolved?.['content']
          if (!isObject(content)) continue
          for (const media of Object.values(content)) {
            if (!isObject(media)) continue
            const schema = resolveRef(openapi, media['schema'])
            if (schema) found.push(schema)
          }
        }
      }
    }
  }
  return found
}

function findOutputs(openapi: unknown, capability: Capability): CapabilityMapping['outputs'] {
  const outputs: CapabilityMapping['outputs'] = []
  const seen = new Set<string>()
  for (const schema of outputSchemas(openapi)) {
    const properties = schema['properties']
    if (!isObject(properties)) continue
    for (const [path, property] of Object.entries(properties)) {
      const kind = outputKind(path, capability)
      if (!kind || seen.has(`${kind}:${path}`)) continue
      if (
        !hasUrlShape(openapi, property) &&
        !['video', 'image', 'images', 'audio', 'audios', 'audio_file', 'output'].includes(
          path.toLowerCase()
        )
      )
        continue
      seen.add(`${kind}:${path}`)
      outputs.push({ kind, path })
    }
  }
  return outputs
}

export function analyzeEndpointSchema(openapi: unknown, capability: Capability): CapabilityMapping {
  const schema = requestSchema(openapi)
  const properties = schema?.['properties']
  const required = new Set(
    Array.isArray(schema?.['required'])
      ? (schema?.['required'] as unknown[]).filter(
          (item): item is string => typeof item === 'string'
        )
      : []
  )
  const controls: ControlMapping[] = []
  if (isObject(properties)) {
    const used = new Set<string>()
    for (const control of controlOrder) {
      const path = findPropertyForControl(control, properties, capability, used)
      if (!path) continue
      const mapped = mappingFor(openapi, control, path, properties[path], required, capability)
      if (!mapped) continue
      used.add(path)
      controls.push(mapped)
    }
  }
  const mapping: CapabilityMapping = {
    controls,
    unmappedRequired: missingRequirements(controls, capability),
    outputs: findOutputs(openapi, capability)
  }
  knownInputPaths.set(mapping, new Set(isObject(properties) ? Object.keys(properties) : []))
  return mapping
}

export function verdictFor(
  mapping: CapabilityMapping,
  capability: Capability
): 'active' | 'invalid-mapping' {
  return missingRequirements(mapping.controls, capability).length === 0 &&
    mapping.outputs.length > 0
    ? 'active'
    : 'invalid-mapping'
}

export function applyMapping(
  mapping: CapabilityMapping,
  values: Partial<Record<NormalizedControl, unknown>>,
  advanced: Record<string, unknown> = {}
): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  for (const item of mapping.controls) {
    let value = values[item.control]
    if (
      item.control === 'referenceImages' &&
      item.schemaType === 'string' &&
      Array.isArray(value)
    ) {
      value = value[0]
    }
    if (value !== undefined) payload[item.path] = value
  }
  const knownPaths =
    knownInputPaths.get(mapping) ?? new Set(mapping.controls.map((item) => item.path))
  for (const [key, value] of Object.entries(advanced)) {
    if (!knownPaths.has(key)) throw new Error(`Unknown advanced input: ${key}`)
    payload[key] = value
  }
  return payload
}

export function mergeManualOverrides(
  mapping: CapabilityMapping,
  overrides: ManualOverrides
): CapabilityMapping {
  const parsed = manualOverridesSchema.parse(overrides)
  const byControl = new Map(mapping.controls.map((item) => [item.control, item]))
  for (const [control, override] of Object.entries(parsed) as Array<
    [NormalizedControl, z.infer<typeof overrideValueSchema>]
  >) {
    byControl.set(control, { ...override, control })
  }
  const controls = controlOrder.flatMap((control) => {
    const item = byControl.get(control)
    return item ? [item] : []
  })
  const mapped = new Set(controls.map((item) => item.control))
  const unmappedRequired = mapping.unmappedRequired.filter((requirement) =>
    requirement.split('|').every((control) => !mapped.has(control as NormalizedControl))
  )
  const merged = { ...mapping, controls, unmappedRequired }
  const paths = knownInputPaths.get(mapping)
  if (paths) knownInputPaths.set(merged, paths)
  return merged
}
