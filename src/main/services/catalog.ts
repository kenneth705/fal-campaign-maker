import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { AppError } from '@shared/ipc/envelope'
import { catalogFamilyId } from '@shared/catalog/ids'
import {
  customLoraConfigSchema,
  LORA_GUIDE_NOTE,
  type CustomLoraConfig
} from '@shared/catalog/custom-lora'
import { minDurationFromControls } from '@shared/catalog/duration'
import { DEFAULT_PROMPT_GUIDES, MAX_PROMPT_GUIDE_CHARS } from '@shared/catalog/prompt-guides'
import { seedFamilies, type Capability } from '@shared/catalog/seed-list'
import {
  MAPPING_ENGINE_VERSION,
  analyzeEndpointSchema,
  capabilityMappingSchema,
  manualOverridesSchema,
  mergeManualOverrides,
  verdictFor,
  type CapabilityMapping
} from '@shared/catalog/mapping'
import type { FamilyWithEndpoints, SchemaDiff } from '@shared/catalog/types'
import type { Database } from '../db/driver'
import type { SettingsRepository } from '../repositories/settings'
import type { SecureCredentialService } from './credentials'
import type { Logger } from './logger'

interface CatalogFixture {
  endpointId: string
  fetchedAt?: string
  status?: string
  schemaFingerprint?: string
  openapi?: unknown
}

export interface DiscoveredEndpoint {
  endpointId: string
  fetchedAt?: string
  status?: string
  displayName?: string
  category?: string
  openapi?: unknown
}

export type CatalogFetchFn = (
  endpointId: string,
  falKey: string
) => Promise<DiscoveredEndpoint | undefined>

interface FamilyRow {
  id: string
  key: string
  display_name: string
  media_type: 'video' | 'image' | 'audio'
  enabled: number
  favorite: number
  default_concurrency: number | null
  /** User override only; NULL = shipped default, '' = deliberately cleared. */
  prompt_guide: string | null
  /** Non-null = user-added LoRA family (customLoraConfigSchema JSON). */
  lora_config: string | null
}

interface EndpointRow {
  endpoint_id: string
  family_id: string
  capability: Capability
  status: 'active' | 'deprecated' | 'unavailable' | 'invalid-mapping'
  schema_json: string
  schema_fingerprint: string
  fetched_at: string
  input_mapping: string
  output_mapping: string
  manual_overrides: string
}

const seedFingerprintSetting = 'catalog_seed_fingerprint'

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function fixturePath(fixturesDir: string, endpointId: string): string {
  return resolve(fixturesDir, `${endpointId.replaceAll('/', '__')}.json`)
}

function readFixture(fixturesDir: string, endpointId: string): CatalogFixture | undefined {
  const path = fixturePath(fixturesDir, endpointId)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as CatalogFixture
  } catch {
    return undefined
  }
}

function normalizedStatus(status: string | undefined): EndpointRow['status'] {
  if (status === 'active' || status === 'deprecated' || status === 'invalid-mapping') return status
  return 'unavailable'
}

function seededStatus(status: string | undefined): EndpointRow['status'] {
  return status === 'active' ? 'active' : 'unavailable'
}

function mappedStatus(
  status: EndpointRow['status'],
  mapping: CapabilityMapping,
  capability: Capability
): EndpointRow['status'] {
  return status === 'active' && verdictFor(mapping, capability) === 'invalid-mapping'
    ? 'invalid-mapping'
    : status
}

function parseOverrides(value: string | undefined): ReturnType<typeof manualOverridesSchema.parse> {
  if (!value) return {}
  try {
    return manualOverridesSchema.parse(JSON.parse(value))
  } catch {
    return {}
  }
}

function storedInputMapping(mapping: CapabilityMapping): string {
  return JSON.stringify({
    controls: mapping.controls,
    unmappedRequired: mapping.unmappedRequired
  })
}

function storedOutputMapping(mapping: CapabilityMapping): string {
  return JSON.stringify({ outputs: mapping.outputs })
}

function parseStoredMapping(row: EndpointRow): CapabilityMapping {
  const analyzed = analyzeEndpointSchema(JSON.parse(row.schema_json), row.capability)
  try {
    const input = JSON.parse(row.input_mapping) as Record<string, unknown>
    const output = JSON.parse(row.output_mapping) as Record<string, unknown>
    const stored = capabilityMappingSchema.parse({
      controls: input['controls'] ?? [],
      unmappedRequired: input['unmappedRequired'] ?? [],
      outputs: output['outputs'] ?? []
    })
    const controlsByKey = Object.fromEntries(
      stored.controls.map((control) => [control.control, control])
    )
    const restored = mergeManualOverrides(analyzed, manualOverridesSchema.parse(controlsByKey))
    restored.unmappedRequired = stored.unmappedRequired
    restored.outputs = stored.outputs
    return restored
  } catch {
    return analyzed
  }
}

function resolveSchemaRef(openapi: unknown, schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== 'object') return undefined
  const record = schema as Record<string, unknown>
  if (typeof record['$ref'] !== 'string') return record
  const parts = record['$ref'].replace(/^#\//, '').split('/')
  let current: unknown = openapi
  for (const part of parts) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part.replaceAll('~1', '/').replaceAll('~0', '~')]
  }
  return current && typeof current === 'object' ? (current as Record<string, unknown>) : undefined
}

function inputKeys(openapi: unknown): string[] {
  if (!openapi || typeof openapi !== 'object') return []
  const root = openapi as Record<string, unknown>
  const keys = new Set<string>()
  const paths = root['paths']
  if (paths && typeof paths === 'object') {
    for (const pathItem of Object.values(paths as Record<string, unknown>)) {
      if (!pathItem || typeof pathItem !== 'object') continue
      for (const operation of Object.values(pathItem as Record<string, unknown>)) {
        if (!operation || typeof operation !== 'object') continue
        const body = (operation as Record<string, unknown>)['requestBody']
        const resolvedBody = resolveSchemaRef(openapi, body)
        const content = resolvedBody?.['content']
        if (!content || typeof content !== 'object') continue
        for (const media of Object.values(content as Record<string, unknown>)) {
          if (!media || typeof media !== 'object') continue
          const schema = resolveSchemaRef(openapi, (media as Record<string, unknown>)['schema'])
          const properties = schema?.['properties']
          if (properties && typeof properties === 'object') {
            for (const key of Object.keys(properties)) keys.add(key)
          }
        }
      }
    }
  }
  // Some discovery snapshots expose the request model only as an OpenAPI
  // component. Fal's conventional names include Input and Request.
  const components = root['components']
  const schemas =
    components && typeof components === 'object'
      ? (components as Record<string, unknown>)['schemas']
      : undefined
  if (schemas && typeof schemas === 'object') {
    for (const [name, candidate] of Object.entries(schemas as Record<string, unknown>)) {
      if (!/(input|request)/i.test(name)) continue
      const schema = resolveSchemaRef(openapi, candidate)
      const properties = schema?.['properties']
      if (properties && typeof properties === 'object') {
        for (const key of Object.keys(properties)) keys.add(key)
      }
    }
  }
  return [...keys].sort()
}

const delay = (milliseconds: number): Promise<void> =>
  new Promise((accept) => setTimeout(accept, milliseconds))

export class CatalogService {
  constructor(
    private readonly deps: {
      db: Database
      settings: SettingsRepository
      logger: Logger
      credentials: SecureCredentialService
    }
  ) {}

  seedFromFixtures(fixturesDir: string): void {
    const fixtures = new Map<string, CatalogFixture | undefined>()
    const fixtureFingerprints: string[] = []
    for (const seedFamily of seedFamilies) {
      for (const endpointId of Object.values(seedFamily.endpoints)) {
        if (!endpointId) continue
        const fixture = readFixture(fixturesDir, endpointId)
        fixtures.set(endpointId, fixture)
        if (fixture) {
          fixtureFingerprints.push(fixture.schemaFingerprint ?? fingerprint(fixture.openapi ?? {}))
        }
      }
    }
    const seedFingerprint = createHash('sha256')
      .update(`engine-v${MAPPING_ENGINE_VERSION}\n`)
      .update(fixtureFingerprints.sort().join('\n'))
      .digest('hex')
    if (this.deps.settings.get<string>(seedFingerprintSetting) === seedFingerprint) return

    this.deps.db.transaction(() => {
      // `enabled` applies on INSERT only (utility families seed disabled);
      // the user's enable choice survives re-seeds like the other user columns.
      const upsertFamily = this.deps.db.prepare(`
        INSERT INTO model_families (id, key, display_name, media_type, enabled)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          key = excluded.key,
          display_name = excluded.display_name,
          media_type = excluded.media_type
      `)
      const upsertEndpoint = this.deps.db.prepare(`
        INSERT INTO model_endpoints (
          endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
          fetched_at, input_mapping, output_mapping, manual_overrides
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
        ON CONFLICT(endpoint_id) DO UPDATE SET
          family_id = excluded.family_id,
          capability = excluded.capability,
          status = excluded.status,
          schema_json = excluded.schema_json,
          schema_fingerprint = excluded.schema_fingerprint,
          fetched_at = excluded.fetched_at,
          input_mapping = excluded.input_mapping,
          output_mapping = excluded.output_mapping
      `)

      for (const seedFamily of seedFamilies) {
        const familyId = catalogFamilyId(seedFamily.key)
        upsertFamily.run(
          familyId,
          seedFamily.key,
          seedFamily.displayName,
          seedFamily.mediaType,
          seedFamily.defaultEnabled === false ? 0 : 1
        )
        for (const [capability, endpointId] of Object.entries(seedFamily.endpoints)) {
          if (!endpointId) continue
          const fixture = fixtures.get(endpointId)
          const schema = fixture?.openapi ?? {}
          const mapping = analyzeEndpointSchema(schema, capability as Capability)
          const existing = this.deps.db
            .prepare('SELECT manual_overrides FROM model_endpoints WHERE endpoint_id = ?')
            .get<{ manual_overrides: string }>(endpointId)
          const effectiveMapping = mergeManualOverrides(
            mapping,
            parseOverrides(existing?.manual_overrides)
          )
          const status = mappedStatus(
            seededStatus(fixture?.status),
            effectiveMapping,
            capability as Capability
          )
          upsertEndpoint.run(
            endpointId,
            familyId,
            capability,
            status,
            JSON.stringify(schema),
            fixture?.schemaFingerprint ??
              (fixture?.openapi === undefined ? '' : fingerprint(schema)),
            fixture?.fetchedAt ?? new Date(0).toISOString(),
            storedInputMapping(mapping),
            storedOutputMapping(mapping)
          )
        }
      }
      this.deps.settings.set(seedFingerprintSetting, seedFingerprint)
    })
    this.deps.logger.info('Catalog fixtures seeded', {
      familyCount: seedFamilies.length,
      endpointCount: fixtures.size
    })
  }

  listFamilies(): FamilyWithEndpoints[] {
    const families = this.deps.db
      .prepare('SELECT * FROM model_families ORDER BY display_name, id')
      .all<FamilyRow>()
    const endpointRows = this.deps.db
      .prepare('SELECT * FROM model_endpoints ORDER BY endpoint_id')
      .all<EndpointRow>()
    const byFamily = new Map<string, EndpointRow[]>()
    for (const endpoint of endpointRows) {
      const rows = byFamily.get(endpoint.family_id) ?? []
      rows.push(endpoint)
      byFamily.set(endpoint.family_id, rows)
    }
    return families.map((row) => ({
      id: row.id,
      key: row.key,
      displayName: row.display_name,
      mediaType: row.media_type,
      enabled: Boolean(row.enabled),
      favorite: Boolean(row.favorite),
      defaultConcurrency: row.default_concurrency,
      promptGuide: this.effectiveGuide(row),
      promptGuideCustom: row.prompt_guide !== null,
      loraConfig: this.parseLoraConfig(row),
      endpoints: (byFamily.get(row.id) ?? []).map((endpoint) => {
        const mapping = this.getEndpointMapping(endpoint.endpoint_id)
        return {
          endpointId: endpoint.endpoint_id,
          familyId: endpoint.family_id,
          capability: endpoint.capability,
          status: endpoint.status,
          schemaFingerprint: endpoint.schema_fingerprint,
          fetchedAt: endpoint.fetched_at,
          hasSchema: endpoint.schema_json !== '{}',
          hasMapping: mapping.controls.length > 0 || mapping.outputs.length > 0,
          unmappedRequired: mapping.unmappedRequired
        }
      })
    }))
  }

  getEndpointSchema(endpointId: string): unknown {
    const row = this.deps.db
      .prepare('SELECT schema_json FROM model_endpoints WHERE endpoint_id = ?')
      .get<{ schema_json: string }>(endpointId)
    if (!row) throw new AppError('NOT_FOUND', 'Catalog endpoint not found')
    return JSON.parse(row.schema_json)
  }

  getEndpointMapping(endpointId: string): CapabilityMapping {
    const row = this.deps.db
      .prepare('SELECT * FROM model_endpoints WHERE endpoint_id = ?')
      .get<EndpointRow>(endpointId)
    if (!row) throw new AppError('NOT_FOUND', 'Catalog endpoint not found')
    const mapping = parseStoredMapping(row)
    return mergeManualOverrides(mapping, parseOverrides(row.manual_overrides))
  }

  /** Duration bounds the family's endpoints agree on, for the breakdown LLM's
   *  per-clip estimates: intersection across every endpoint with a duration
   *  control, so an estimate is valid whichever capability the request
   *  resolves to. Enum durations contribute their numeric extremes. Undefined
   *  when the family is unknown or no endpoint has a duration control — the
   *  prompt then simply carries no constraint line. Never throws. */
  durationLimitsFor(
    familyId: string
  ): { min?: number; max?: number; integer: boolean } | undefined {
    const rows = this.deps.db
      .prepare('SELECT * FROM model_endpoints WHERE family_id = ? ORDER BY endpoint_id')
      .all<EndpointRow>(familyId)
    let min: number | undefined
    let max: number | undefined
    let integer = false
    let found = false
    for (const row of rows) {
      let mapping: CapabilityMapping
      try {
        mapping = mergeManualOverrides(parseStoredMapping(row), parseOverrides(row.manual_overrides))
      } catch {
        continue
      }
      const duration = mapping.controls.find(({ control }) => control === 'durationSeconds')
      if (!duration) continue
      const enumNumbers = duration.enumValues?.map(Number).filter(Number.isFinite) ?? []
      const lo = enumNumbers.length ? Math.min(...enumNumbers) : duration.minimum
      const hi = enumNumbers.length ? Math.max(...enumNumbers) : duration.maximum
      if (lo === undefined && hi === undefined) continue
      found = true
      if (lo !== undefined) min = min === undefined ? lo : Math.max(min, lo)
      if (hi !== undefined) max = max === undefined ? hi : Math.min(max, hi)
      if (
        duration.schemaType === 'integer' ||
        (enumNumbers.length > 0 && enumNumbers.every(Number.isInteger))
      ) {
        integer = true
      }
    }
    return found ? { min, max, integer } : undefined
  }

  transitionEndpointFor(
    familyId: string
  ): { endpointId: string; minDurationSeconds: number } {
    const family = this.getFamilyLite(familyId)
    if (!family) throw new AppError('NOT_FOUND', 'Catalog family not found')
    const { endpointId } = this.resolveEndpointForRequest(familyId, 'video', {
      hasFirstFrame: true,
      hasLastFrame: true,
      referenceImageCount: 0,
      hasReferenceVideo: false,
      hasSourceAudio: false
    })
    const controls = this.getEndpointMapping(endpointId).controls
    if (
      !controls.some(({ control }) => control === 'firstFrameImage') ||
      !controls.some(({ control }) => control === 'lastFrameImage')
    ) {
      throw new AppError(
        'INVALID_INPUT',
        `${family.displayName} cannot take both a first and a last frame (endpoint ${endpointId} has no last-frame input)`
      )
    }
    return { endpointId, minDurationSeconds: minDurationFromControls(controls) }
  }

  listTransitionVideoFamilies(): Array<{
    familyId: string
    familyKey: string
    displayName: string
    endpointId: string
    minDurationSeconds: number
  }> {
    const families = []
    for (const family of this.listFamilies()) {
      if (!family.enabled || family.mediaType !== 'video') continue
      try {
        const endpoint = this.transitionEndpointFor(family.id)
        families.push({
          familyId: family.id,
          familyKey: family.key,
          displayName: family.displayName,
          ...endpoint
        })
      } catch {
        // An unsupported family is omitted from the picker. Insert-time calls
        // transitionEndpointFor directly and retain the precise loud error.
      }
    }
    return families
  }

  saveEndpointMapping(endpointId: string, manualOverridesJson: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(manualOverridesJson)
    } catch {
      throw new AppError('INVALID_INPUT', 'Manual endpoint overrides must be valid JSON')
    }
    const validated = manualOverridesSchema.safeParse(parsed)
    if (!validated.success) {
      throw new AppError(
        'INVALID_INPUT',
        'Manual endpoint overrides do not match the mapping schema'
      )
    }
    const row = this.deps.db
      .prepare('SELECT * FROM model_endpoints WHERE endpoint_id = ?')
      .get<EndpointRow>(endpointId)
    if (!row) throw new AppError('NOT_FOUND', 'Catalog endpoint not found')
    const merged = mergeManualOverrides(parseStoredMapping(row), validated.data)
    const providerStatus = row.status === 'invalid-mapping' ? 'active' : row.status
    const status = mappedStatus(providerStatus, merged, row.capability)
    this.deps.db
      .prepare('UPDATE model_endpoints SET manual_overrides = ?, status = ? WHERE endpoint_id = ?')
      .run(JSON.stringify(validated.data), status, endpointId)
  }

  resolveEndpointForRequest(
    familyId: string,
    mediaMode: 'video' | 'image' | 'audio',
    inputs: {
      hasFirstFrame: boolean
      hasLastFrame: boolean
      referenceImageCount: number
      hasReferenceVideo: boolean
      hasSourceAudio: boolean
    }
  ): { endpointId: string; capability: Capability } {
    // Custom LoRA families own no endpoint rows (endpoint_id is a PK) — they
    // DELEGATE to the endpoints named in their config, wherever those rows
    // live. Everything below (capability choice, fallbacks, status checks)
    // then runs on the real rows unchanged.
    const familyRow = this.deps.db
      .prepare('SELECT key, lora_config FROM model_families WHERE id = ?')
      .get<Pick<FamilyRow, 'key' | 'lora_config'>>(familyId)
    const loraConfig = familyRow ? this.parseLoraConfig(familyRow) : null
    const rows = loraConfig
      ? [...new Set(Object.values(loraConfig.endpoints))].flatMap((endpointId) => {
          const row = this.deps.db
            .prepare('SELECT * FROM model_endpoints WHERE endpoint_id = ?')
            .get<EndpointRow>(endpointId)
          return row ? [row] : []
        })
      : this.deps.db
          .prepare('SELECT * FROM model_endpoints WHERE family_id = ? ORDER BY endpoint_id')
          .all<EndpointRow>(familyId)
    if (rows.length === 0) throw new AppError('NOT_FOUND', 'Model family has no catalog endpoints')

    let capability: Capability
    if (mediaMode === 'video') {
      if (inputs.hasReferenceVideo) capability = 'reference-video-to-video'
      else if (inputs.referenceImageCount > 0) capability = 'reference-to-video'
      else if (inputs.hasFirstFrame || inputs.hasLastFrame) capability = 'image-to-video'
      else capability = 'text-to-video'
    } else if (mediaMode === 'image') {
      capability = inputs.referenceImageCount > 0 ? 'image-edit' : 'text-to-image'
    } else {
      const priority: Capability[] = inputs.hasSourceAudio
        ? ['audio-to-audio', 'speech-to-speech']
        : inputs.hasReferenceVideo
          ? ['video-to-music']
          : ['text-to-music', 'text-to-speech', 'voice-design']
      capability = priority.find((candidate) =>
        rows.some((row) => row.capability === candidate && row.status === 'active')
      ) as Capability
      if (!capability) {
        const availability = rows.map((row) => `${row.capability} (${row.status})`).join(', ')
        throw new AppError(
          'NOT_FOUND',
          `Cannot resolve audio generation: the family has no compatible audio endpoint. Available catalog entries: ${availability}`
        )
      }
    }

    const controlsFor = (row: EndpointRow) =>
      mergeManualOverrides(
        parseStoredMapping(row),
        parseOverrides(row.manual_overrides)
      ).controls
    const hasFrames = inputs.hasFirstFrame || inputs.hasLastFrame
    const selected = rows.find((row) => row.capability === capability)
    const selectedCanCarryReferencesAndFrames =
      mediaMode !== 'video' ||
      capability !== 'reference-to-video' ||
      !hasFrames ||
      (selected !== undefined &&
        controlsFor(selected).some((control) => control.control === 'referenceImages'))
    if (selected?.status === 'active' && selectedCanCarryReferencesAndFrames) {
      return { endpointId: selected.endpoint_id, capability: selected.capability }
    }
    if (capability === 'reference-video-to-video') {
      const fallback = rows.find(
        (row) =>
          row.capability === 'reference-to-video' &&
          row.status === 'active' &&
          controlsFor(row).some((control) => control.control === 'referenceVideo')
      )
      if (fallback) {
        // Return the endpoint's REAL capability: the generation queue validates
        // request.capability against the catalog row at submit, so the intent
        // capability must not leak out of resolution (field bug 2026-08-09).
        return { endpointId: fallback.endpoint_id, capability: fallback.capability }
      }
    }
    if (
      mediaMode === 'video' &&
      capability === 'reference-to-video' &&
      hasFrames
    ) {
      // References plus a frame prefer a real reference array so today's
      // first-frame demotion behavior remains intact. i2v-only families can
      // still use their dedicated frame input; a last frame is never silently
      // routed onto an endpoint that cannot carry it.
      const fallback = rows.find(
        (row) =>
          row.capability === 'image-to-video' &&
          row.status === 'active' &&
          (!inputs.hasLastFrame ||
            controlsFor(row).some((control) => control.control === 'lastFrameImage'))
      )
      if (fallback) {
        return { endpointId: fallback.endpoint_id, capability: fallback.capability }
      }
    }
    if (capability === 'image-to-video') {
      // A first-frame-only request can ride a reference-to-video endpoint: the
      // request builder demotes the still to the FIRST reference image and
      // appends the opening-frame instruction whenever the chosen endpoint has
      // no firstFrameImage control (r2v-only families, e.g. h3 LoRA variants).
      const fallback = rows.find(
        (row) =>
          row.capability === 'reference-to-video' &&
          row.status === 'active' &&
          controlsFor(row).some((control) => control.control === 'referenceImages')
      )
      if (fallback) {
        return { endpointId: fallback.endpoint_id, capability: fallback.capability }
      }
    }
    if (
      mediaMode === 'video' &&
      ((capability === 'reference-to-video' && !hasFrames) || capability === 'text-to-video')
    ) {
      // Some i2v routes accept no image and internally behave as text-to-video
      // (minimax-h3-max). A required first-frame control is not a valid fallback.
      const fallback = rows.find((row) => {
        if (row.capability !== 'image-to-video' || row.status !== 'active') return false
        return controlsFor(row).find((control) => control.control === 'firstFrameImage')?.required !== true
      })
      if (fallback) {
        return { endpointId: fallback.endpoint_id, capability: fallback.capability }
      }
      if (capability === 'reference-to-video') {
        const textFallback = rows.find(
          (row) => row.capability === 'text-to-video' && row.status === 'active'
        )
        if (textFallback) {
          return { endpointId: textFallback.endpoint_id, capability: textFallback.capability }
        }
      }
    }
    const availability = rows.map((row) => `${row.capability} (${row.status})`).join(', ')
    const reason =
      capability === 'reference-video-to-video'
        ? selected
          ? `${selected.endpoint_id} is ${selected.status}, and the family has no active reference-to-video endpoint with a referenceVideo control`
          : 'the family has no reference-video-to-video endpoint and no active reference-to-video endpoint with a referenceVideo control'
        : mediaMode === 'video' &&
            capability === 'reference-to-video' &&
            !hasFrames
          ? 'the family has only image-to-video and requires a first-frame image — give the clip a first-frame image (generate its storyboard still or stamp scene coverage), or switch the clip to a family with reference-to-video'
        : capability === 'image-to-video' && !selected
          ? 'the family has no image-to-video endpoint and no active reference-to-video endpoint to carry the first frame'
          : selected
            ? `${selected.endpoint_id} is ${selected.status}`
            : `the family has no ${capability} endpoint`
    throw new AppError(
      'NOT_FOUND',
      `Cannot resolve ${mediaMode} generation: ${reason}. Available catalog entries: ${availability}`
    )
  }

  setFamilyEnabled(familyId: string, enabled: boolean): void {
    this.updateFamily(familyId, 'enabled', enabled ? 1 : 0)
  }

  setFamilyFavorite(familyId: string, favorite: boolean): void {
    this.updateFamily(familyId, 'favorite', favorite ? 1 : 0)
  }

  setFamilyConcurrency(familyId: string, concurrency: number | null): void {
    if (
      concurrency !== null &&
      (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
    ) {
      throw new AppError('INVALID_INPUT', 'Family concurrency must be between 1 and 8')
    }
    this.updateFamily(familyId, 'default_concurrency', concurrency)
  }

  /** null resets to the shipped default; '' deliberately clears the guide. */
  setFamilyPromptGuide(familyId: string, guide: string | null): void {
    if (guide !== null && guide.length > MAX_PROMPT_GUIDE_CHARS) {
      throw new AppError(
        'INVALID_INPUT',
        `Prompting guide must be at most ${MAX_PROMPT_GUIDE_CHARS} characters`
      )
    }
    this.updateFamily(familyId, 'prompt_guide', guide)
  }

  /** Light single-row read for the breakdown hot path — listFamilies() eagerly
   *  parses every endpoint mapping, which this deliberately avoids. */
  getFamilyLite(familyId: string):
    | {
        id: string
        key: string
        displayName: string
        mediaType: 'video' | 'image' | 'audio'
        enabled: boolean
        promptGuide: string | null
        loraConfig: CustomLoraConfig | null
      }
    | undefined {
    const row = this.deps.db
      .prepare(
        'SELECT id, key, display_name, media_type, enabled, prompt_guide, lora_config FROM model_families WHERE id = ?'
      )
      .get<
        Pick<
          FamilyRow,
          'id' | 'key' | 'display_name' | 'media_type' | 'enabled' | 'prompt_guide' | 'lora_config'
        >
      >(familyId)
    if (!row) return undefined
    return {
      id: row.id,
      key: row.key,
      displayName: row.display_name,
      mediaType: row.media_type,
      enabled: Boolean(row.enabled),
      promptGuide: this.effectiveGuide(row),
      loraConfig: this.parseLoraConfig(row)
    }
  }

  /** User override ?? shipped default by key ?? (LoRA families) the BASE
   *  model's shipped guide plus the trained-in-style note. */
  private effectiveGuide(
    row: Pick<FamilyRow, 'key' | 'prompt_guide' | 'lora_config'>
  ): string | null {
    if (row.prompt_guide !== null) return row.prompt_guide
    const shipped = DEFAULT_PROMPT_GUIDES[row.key]
    if (shipped !== undefined) return shipped
    const lora = this.parseLoraConfig(row)
    const baseGuide = lora?.labelKey ? DEFAULT_PROMPT_GUIDES[lora.labelKey] : undefined
    if (baseGuide !== undefined) return `${baseGuide}\n${LORA_GUIDE_NOTE}`
    return null
  }

  private parseLoraConfig(
    row: Pick<FamilyRow, 'key' | 'lora_config'>
  ): CustomLoraConfig | null {
    if (!row.lora_config) return null
    try {
      return customLoraConfigSchema.parse(JSON.parse(row.lora_config))
    } catch (error) {
      // A corrupt config must not vanish silently — the family would generate
      // WITHOUT its style. Loud in the log; generation will then fail at
      // resolution (no endpoints) rather than restyle-drop.
      this.deps.logger.error('Corrupt lora_config on model family', {
        familyKey: row.key,
        error: error instanceof Error ? error.message : String(error)
      })
      return null
    }
  }

  /** Serving endpoints a user LoRA can ride: any catalog endpoint whose schema
   *  declares a `loras` input. Status is shown, not filtered — a deprecated
   *  target is the user's informed choice. */
  listLoraTargets(): Array<{
    endpointId: string
    capability: Capability
    status: EndpointRow['status']
    baseFamilyKey: string
    baseFamilyName: string
  }> {
    const rows = this.deps.db
      .prepare(
        `SELECT e.endpoint_id, e.capability, e.status, e.schema_json, f.key AS family_key,
                f.display_name AS family_name
         FROM model_endpoints e JOIN model_families f ON f.id = e.family_id
         ORDER BY e.endpoint_id`
      )
      .all<{
        endpoint_id: string
        capability: Capability
        status: EndpointRow['status']
        schema_json: string
        family_key: string
        family_name: string
      }>()
    return rows.flatMap((row) => {
      try {
        if (!inputKeys(JSON.parse(row.schema_json)).includes('loras')) return []
      } catch {
        return []
      }
      return [
        {
          endpointId: row.endpoint_id,
          capability: row.capability,
          status: row.status,
          baseFamilyKey: row.family_key,
          baseFamilyName: row.family_name
        }
      ]
    })
  }

  /** Mint a user LoRA family: an enabled model family whose generation
   *  delegates to `endpointId` with `loras: [{path, scale}]` riding along.
   *  Fails loudly when the endpoint is unknown or cannot take a LoRA. */
  addCustomLora(input: {
    name: string
    weightsUrl: string
    scale?: number
    triggerPhrase?: string | null
    endpointId: string
  }): { familyId: string } {
    const endpoint = this.deps.db
      .prepare(
        `SELECT e.*, f.key AS family_key FROM model_endpoints e
         JOIN model_families f ON f.id = e.family_id WHERE e.endpoint_id = ?`
      )
      .get<EndpointRow & { family_key: string }>(input.endpointId)
    if (!endpoint) {
      throw new AppError(
        'NOT_FOUND',
        `Endpoint ${input.endpointId} is not in the catalog — pick one of the LoRA-capable endpoints`
      )
    }
    let keys: string[]
    try {
      keys = inputKeys(JSON.parse(endpoint.schema_json))
    } catch {
      keys = []
    }
    if (!keys.includes('loras')) {
      throw new AppError(
        'INVALID_INPUT',
        `${input.endpointId} has no "loras" input — a LoRA cannot ride this endpoint`
      )
    }
    const name = input.name.trim()
    if (!name) throw new AppError('INVALID_INPUT', 'Give the LoRA style a name')

    const videoCaps = new Set<Capability>([
      'text-to-video',
      'image-to-video',
      'reference-to-video',
      'reference-video-to-video'
    ])
    const imageCaps = new Set<Capability>(['text-to-image', 'image-edit'])
    const mediaType = videoCaps.has(endpoint.capability)
      ? 'video'
      : imageCaps.has(endpoint.capability)
        ? 'image'
        : 'audio'

    const slug = name
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
    let key = `custom-lora-${slug || 'style'}`
    for (let suffix = 2; ; suffix += 1) {
      const taken = this.deps.db
        .prepare('SELECT 1 FROM model_families WHERE key = ?')
        .get(key)
      if (!taken) break
      key = `custom-lora-${slug || 'style'}-${suffix}`
    }

    const config: CustomLoraConfig = customLoraConfigSchema.parse({
      path: input.weightsUrl.trim(),
      scale: input.scale ?? 1,
      triggerPhrase: input.triggerPhrase?.trim() || null,
      endpoints: { [endpoint.capability]: endpoint.endpoint_id },
      // Prompt conventions (reference labels, guides) follow the BASE model.
      labelKey: endpoint.family_key
    })
    const familyId = catalogFamilyId(key)
    this.deps.db
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled, lora_config)
         VALUES (?, ?, ?, ?, 1, ?)`
      )
      .run(familyId, key, name, mediaType, JSON.stringify(config))
    this.deps.logger.info('Custom LoRA family added', { key, endpointId: endpoint.endpoint_id })
    return { familyId }
  }

  /** Delete a user LoRA family. Refuses non-custom families — seeded catalog
   *  rows are never deletable. Projects still pointing at it will report
   *  "model not found or disabled" on their next generation (loud, not silent). */
  removeCustomLora(familyId: string): void {
    const row = this.deps.db
      .prepare('SELECT lora_config FROM model_families WHERE id = ?')
      .get<Pick<FamilyRow, 'lora_config'>>(familyId)
    if (!row) throw new AppError('NOT_FOUND', 'Catalog family not found')
    if (!row.lora_config) {
      throw new AppError('INVALID_INPUT', 'Only user-added LoRA families can be removed')
    }
    this.deps.db.prepare('DELETE FROM model_families WHERE id = ?').run(familyId)
  }

  private updateFamily(
    familyId: string,
    column: 'enabled' | 'favorite' | 'default_concurrency' | 'prompt_guide',
    value: number | string | null
  ): void {
    const result = this.deps.db
      .prepare(`UPDATE model_families SET ${column} = ? WHERE id = ?`)
      .run(value, familyId)
    if (result.changes === 0) throw new AppError('NOT_FOUND', 'Catalog family not found')
  }

  async refreshEndpoint(endpointId: string, fetchFn?: CatalogFetchFn): Promise<SchemaDiff> {
    const before = this.deps.db
      .prepare('SELECT * FROM model_endpoints WHERE endpoint_id = ?')
      .get<EndpointRow>(endpointId)
    if (!before) throw new AppError('NOT_FOUND', 'Catalog endpoint not found')
    const credential = this.deps.credentials.getFalKey()
    if (!credential.value) throw new AppError('INVALID_INPUT', 'No fal key configured')

    const discovered = await (fetchFn ?? this.fetchEndpoint.bind(this))(
      endpointId,
      credential.value
    )
    const newSchema = discovered?.openapi ?? {}
    const mapping = analyzeEndpointSchema(newSchema, before.capability)
    const effectiveMapping = mergeManualOverrides(mapping, parseOverrides(before.manual_overrides))
    const statusAfter = mappedStatus(
      normalizedStatus(discovered?.status),
      effectiveMapping,
      before.capability
    )
    const newFingerprint = discovered?.openapi === undefined ? '' : fingerprint(newSchema)
    const beforeSchema = JSON.parse(before.schema_json) as unknown
    const beforeKeys = new Set(inputKeys(beforeSchema))
    const afterKeys = new Set(inputKeys(newSchema))
    const diff: SchemaDiff = {
      fingerprintChanged: before.schema_fingerprint !== newFingerprint,
      statusBefore: before.status,
      statusAfter,
      addedInputKeys: [...afterKeys].filter((key) => !beforeKeys.has(key)).sort(),
      removedInputKeys: [...beforeKeys].filter((key) => !afterKeys.has(key)).sort()
    }
    const fetchedAt = discovered?.fetchedAt ?? new Date().toISOString()

    this.deps.db.transaction(() => {
      this.deps.db
        .prepare(
          `
          UPDATE model_endpoints
          SET status = ?, schema_json = ?, schema_fingerprint = ?, fetched_at = ?,
              input_mapping = ?, output_mapping = ?
          WHERE endpoint_id = ?
        `
        )
        .run(
          statusAfter,
          JSON.stringify(newSchema),
          newFingerprint,
          fetchedAt,
          storedInputMapping(mapping),
          storedOutputMapping(mapping),
          endpointId
        )
      this.deps.db
        .prepare(
          `
          INSERT INTO endpoint_validations (endpoint_id, validated_at, result_json)
          VALUES (?, ?, ?)
        `
        )
        .run(endpointId, fetchedAt, JSON.stringify(diff))
    })
    return diff
  }

  private async fetchEndpoint(
    endpointId: string,
    falKey: string
  ): Promise<DiscoveredEndpoint | undefined> {
    const url = new URL('https://api.fal.ai/v1/models')
    url.searchParams.set('endpoint_id', endpointId)
    url.searchParams.set('expand', 'openapi-3.0')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetch(url, {
        headers: { Authorization: `Key ${falKey}` },
        signal: AbortSignal.timeout(15_000)
      })
      if (response.ok) {
        const payload = (await response.json()) as {
          models?: Array<{
            endpoint_id: string
            metadata?: { status?: string; display_name?: string; category?: string }
            openapi?: unknown
          }>
        }
        const model = payload.models?.find((item) => item.endpoint_id === endpointId)
        if (!model) return undefined
        return {
          endpointId,
          status: model.metadata?.status,
          displayName: model.metadata?.display_name,
          category: model.metadata?.category,
          openapi: model.openapi
        }
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        await delay(500 * 2 ** attempt)
        continue
      }
      throw new AppError('IO_ERROR', `fal catalog refresh returned status ${response.status}`)
    }
    return undefined
  }
}
