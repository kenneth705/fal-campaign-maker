import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { bootstrapApp, type AppServices } from '@main/services/bootstrap'
import { DEFAULT_PROMPT_GUIDES } from '@shared/catalog/prompt-guides'
import { seedEndpointIds, seedFamilies } from '@shared/catalog/seed-list'
import { AppError } from '@shared/ipc/envelope'

const tempDirs: string[] = []
const servicesToClose: AppServices[] = []
let previousFalKey: string | undefined

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

function makeTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'falmm-catalog-'))
  tempDirs.push(directory)
  return directory
}

function requestSchema(properties: Record<string, unknown>, required: string[] = []): unknown {
  return {
    openapi: '3.0.0',
    components: {
      schemas: {
        RequestInput: { type: 'object', properties, required },
        RequestOutput: {
          type: 'object',
          properties: { video: { $ref: '#/components/schemas/File' } }
        },
        File: { type: 'object', properties: { url: { type: 'string' } } }
      }
    },
    paths: {
      '/run': {
        post: {
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RequestInput' }
              }
            }
          }
        }
      }
    }
  }
}

function writeFixture(
  directory: string,
  endpointId: string,
  fixture: Record<string, unknown>
): void {
  writeFileSync(
    join(directory, `${endpointId.replaceAll('/', '__')}.json`),
    JSON.stringify({ endpointId, fetchedAt: '2026-08-02T12:00:00.000Z', ...fixture })
  )
}

beforeEach(() => {
  previousFalKey = process.env['FAL_KEY']
  process.env['FAL_KEY'] = 'test-key-never-sent'
})

afterEach(() => {
  for (const services of servicesToClose.splice(0)) services.db.close()
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true })
  if (previousFalKey === undefined) delete process.env['FAL_KEY']
  else process.env['FAL_KEY'] = previousFalKey
})

describe('CatalogService', () => {
  it('seeds keylessly, remains idempotent, and recomputes automatic mappings', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    const activeEndpoint = 'fal-ai/veo3.1'
    const unavailableEndpoint = 'fal-ai/veo3.1/image-to-video'
    writeFixture(fixturesDir, activeEndpoint, {
      status: 'active',
      schemaFingerprint: 'fixture-v1',
      openapi: requestSchema({ prompt: { type: 'string' }, removeMe: { type: 'string' } })
    })
    writeFixture(fixturesDir, unavailableEndpoint, { status: 'unavailable' })

    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)

    expect(services.catalog.listFamilies()).toHaveLength(seedFamilies.length)
    expect(
      services.db.prepare('SELECT COUNT(*) AS count FROM model_endpoints').get<{ count: number }>()
    ).toEqual({ count: seedEndpointIds.length })
    expect(
      services.db
        .prepare('SELECT status FROM model_endpoints WHERE endpoint_id = ?')
        .get(activeEndpoint)
    ).toEqual({ status: 'active' })
    expect(
      services.db
        .prepare('SELECT status FROM model_endpoints WHERE endpoint_id = ?')
        .get(unavailableEndpoint)
    ).toEqual({ status: 'unavailable' })

    const before = services.catalog.listFamilies()
    services.catalog.seedFromFixtures(fixturesDir)
    expect(services.catalog.listFamilies()).toEqual(before)

    services.catalog.saveEndpointMapping(
      activeEndpoint,
      JSON.stringify({ prompt: { path: 'prompt', schemaType: 'string', required: true } })
    )
    writeFixture(fixturesDir, activeEndpoint, {
      status: 'active',
      schemaFingerprint: 'fixture-v2',
      openapi: requestSchema({ prompt: { type: 'string' }, duration: { type: 'number' } })
    })
    services.catalog.seedFromFixtures(fixturesDir)

    const updated = services.db
      .prepare(
        'SELECT input_mapping, manual_overrides, schema_fingerprint, schema_json FROM model_endpoints WHERE endpoint_id = ?'
      )
      .get<{
        input_mapping: string
        manual_overrides: string
        schema_fingerprint: string
        schema_json: string
      }>(activeEndpoint)
    expect(updated?.input_mapping).toContain('durationSeconds')
    expect(updated?.manual_overrides).toContain('prompt')
    expect(updated?.schema_fingerprint).toBe('fixture-v2')
    expect(updated?.schema_json).toContain('duration')
  })

  it('quarantines active fixtures with garbage schemas', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    const endpointId = 'fal-ai/veo3.1'
    writeFixture(fixturesDir, endpointId, {
      status: 'active',
      openapi: { openapi: '3.0.0', paths: {} }
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)

    const endpoint = services.catalog
      .listFamilies()
      .flatMap((family) => family.endpoints)
      .find((item) => item.endpointId === endpointId)
    expect(endpoint).toMatchObject({
      status: 'invalid-mapping',
      unmappedRequired: ['prompt']
    })
  })

  it('selects the exact endpoint implied by inputs and rejects an incompatible fallback', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    const endpointProperties: Record<string, Record<string, unknown>> = {
      'bytedance/seedance-2.0/text-to-video': { prompt: { type: 'string' } },
      'bytedance/seedance-2.0/image-to-video': {
        prompt: { type: 'string' },
        image_url: { type: 'string' }
      },
      'bytedance/seedance-2.0/reference-to-video': {
        prompt: { type: 'string' },
        image_urls: { type: 'array', items: { type: 'string' } }
      }
    }
    for (const [endpointId, properties] of Object.entries(endpointProperties)) {
      writeFixture(fixturesDir, endpointId, {
        status: 'active',
        openapi: requestSchema(properties)
      })
    }
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'seedance-2-0')!
    const baseInputs = {
      hasFirstFrame: false,
      hasLastFrame: false,
      referenceImageCount: 0,
      hasReferenceVideo: false,
      hasSourceAudio: false
    }
    expect(services.catalog.resolveEndpointForRequest(family.id, 'video', baseInputs)).toEqual({
      endpointId: 'bytedance/seedance-2.0/text-to-video',
      capability: 'text-to-video'
    })
    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        ...baseInputs,
        hasFirstFrame: true
      })
    ).toMatchObject({ capability: 'image-to-video' })
    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        ...baseInputs,
        referenceImageCount: 2
      })
    ).toMatchObject({ capability: 'reference-to-video' })
    expect(() =>
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        ...baseInputs,
        hasReferenceVideo: true
      })
    ).toThrow(
      /no reference-video-to-video endpoint and no active reference-to-video endpoint with a referenceVideo control/
    )
  })

  it('prefers reference-to-video for references plus a first frame', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'bytedance/seedance-2.0/image-to-video', {
      status: 'active',
      openapi: requestSchema(
        { prompt: { type: 'string' }, image_url: { type: 'string' } },
        ['prompt']
      )
    })
    writeFixture(fixturesDir, 'bytedance/seedance-2.0/reference-to-video', {
      status: 'active',
      openapi: requestSchema(
        {
          prompt: { type: 'string' },
          image_urls: { type: 'array', items: { type: 'string' } }
        },
        ['prompt']
      )
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'seedance-2-0')!

    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: true,
        hasLastFrame: false,
        referenceImageCount: 1,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'bytedance/seedance-2.0/reference-to-video',
      capability: 'reference-to-video'
    })
  })

  it('routes h3 Max reference images natively with or without a first frame', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3-max/image-to-video', {
      status: 'active',
      openapi: requestSchema(
        { prompt: { type: 'string' }, image_url: { type: 'string' } },
        ['prompt']
      )
    })
    writeFixture(fixturesDir, 'minimax/h3-max/reference-to-video', {
      status: 'active',
      openapi: requestSchema(
        {
          prompt: { type: 'string' },
          prompt_expansion_mode: { type: 'string', default: 'balanced' },
          reference_image_urls: { type: 'array', items: { type: 'string' } }
        },
        ['prompt', 'prompt_expansion_mode']
      )
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'minimax-h3-max')!

    for (const hasFirstFrame of [false, true]) {
      expect(
        services.catalog.resolveEndpointForRequest(family.id, 'video', {
          hasFirstFrame,
          hasLastFrame: false,
          referenceImageCount: 1,
          hasReferenceVideo: false,
          hasSourceAudio: false
        })
      ).toEqual({
        endpointId: 'minimax/h3-max/reference-to-video',
        capability: 'reference-to-video'
      })
    }

    expect(
      family.endpoints.find(
        ({ endpointId }) => endpointId === 'minimax/h3-max/reference-to-video'
      )
    ).toMatchObject({
      status: 'active',
      hasMapping: true,
      unmappedRequired: []
    })
  })

  it('falls back to image-to-video for references plus a first frame on an i2v-only family', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3-max/image-to-video', {
      status: 'active',
      openapi: requestSchema(
        { prompt: { type: 'string' }, image_url: { type: 'string' } },
        ['prompt']
      )
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'minimax-h3-max')!

    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: true,
        hasLastFrame: false,
        referenceImageCount: 1,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'minimax/h3-max/image-to-video',
      capability: 'image-to-video'
    })
  })

  it('uses an optional-first-frame i2v endpoint for references without a frame', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3-max/image-to-video', {
      status: 'active',
      openapi: requestSchema(
        { prompt: { type: 'string' }, image_url: { type: 'string' } },
        ['prompt']
      )
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'minimax-h3-max')!

    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: 1,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'minimax/h3-max/image-to-video',
      capability: 'image-to-video'
    })
  })

  it('explains the first-frame remedy when a reference request reaches required-frame i2v only', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3-max/image-to-video', {
      status: 'active',
      openapi: requestSchema(
        { prompt: { type: 'string' }, image_url: { type: 'string' } },
        ['prompt', 'image_url']
      )
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'minimax-h3-max')!

    expect(() =>
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: 1,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toThrow(
      /requires a first-frame image — give the clip a first-frame image.*or switch the clip to a family with reference-to-video.*Available catalog entries:/
    )
  })

  it('does not drop a last frame when references fall back to i2v', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3-max/image-to-video', {
      status: 'active',
      openapi: requestSchema(
        { prompt: { type: 'string' }, image_url: { type: 'string' } },
        ['prompt']
      )
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'minimax-h3-max')!

    expect(() =>
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: false,
        hasLastFrame: true,
        referenceImageCount: 1,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toThrow(/Cannot resolve video generation:.*Available catalog entries:/)
  })

  it('uses an optional-first-frame i2v endpoint when text-to-video is unavailable', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3-max/image-to-video', {
      status: 'active',
      openapi: requestSchema(
        { prompt: { type: 'string' }, image_url: { type: 'string' } },
        ['prompt']
      )
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'minimax-h3-max')!

    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: 0,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'minimax/h3-max/image-to-video',
      capability: 'image-to-video'
    })
  })

  it('uses a compatible reference-to-video endpoint for reference-video intent', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'bytedance/seedance-2.0/reference-to-video', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        image_urls: { type: 'array', items: { type: 'string' } },
        video_urls: { type: 'array', items: { type: 'string' } }
      })
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'seedance-2-0')!

    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: 0,
        hasReferenceVideo: true,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'bytedance/seedance-2.0/reference-to-video',
      // Queue validates capability against the catalog row — fallback returns the real one.
      capability: 'reference-to-video'
    })
  })

  it('carries a first-frame-only request on a reference-to-video-only family', () => {
    // minimax-h3-lora (the hidden LoRA-base family) has ONLY reference-to-video.
    // A clip with a storyboard still and no mentions asks for image-to-video —
    // the resolver must ride the r2v endpoint (the request builder demotes the
    // still to Image 1 with the opening-frame instruction).
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3/reference-to-video/lora', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        reference_image_urls: { type: 'array', items: { type: 'string' } }
      })
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog
      .listFamilies()
      .find((item) => item.key === 'minimax-h3-lora')!

    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: true,
        hasLastFrame: false,
        referenceImageCount: 0,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'minimax/h3/reference-to-video/lora',
      // Queue validates capability against the catalog row — fallback returns the real one.
      capability: 'reference-to-video'
    })
  })

  it('intersects duration limits across a family\'s endpoints for the breakdown prompt', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    // Two endpoints with different duration shapes: integer 5-15 (the Minimax
    // h3 form) and a string enum 5|10 (the Kling form). The breakdown must get
    // the range valid on BOTH: 5-10, integers.
    writeFixture(fixturesDir, 'bytedance/seedance-2.0/text-to-video', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        duration: { type: 'integer', minimum: 5, maximum: 15, default: 5 }
      })
    })
    writeFixture(fixturesDir, 'bytedance/seedance-2.0/image-to-video', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        image_url: { type: 'string' },
        duration: { type: 'string', enum: ['5', '10'] }
      })
    })
    // A family whose endpoint has no duration control at all.
    writeFixture(fixturesDir, 'minimax/h3/reference-to-video/lora', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        reference_image_urls: { type: 'array', items: { type: 'string' } }
      })
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)

    const seedance = services.catalog.listFamilies().find((item) => item.key === 'seedance-2-0')!
    expect(services.catalog.durationLimitsFor(seedance.id)).toEqual({
      min: 5,
      max: 10,
      integer: true
    })

    const loraBase = services.catalog
      .listFamilies()
      .find((item) => item.key === 'minimax-h3-lora')!
    expect(services.catalog.durationLimitsFor(loraBase.id)).toBeUndefined()
    expect(services.catalog.durationLimitsFor('no-such-family')).toBeUndefined()
  })

  it('keeps h3 Max duration limits at 5-15 across i2v and reference-to-video', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    const duration = { type: 'integer', minimum: 5, maximum: 15, default: 5 }
    writeFixture(fixturesDir, 'minimax/h3-max/image-to-video', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        image_url: { type: 'string' },
        duration
      })
    })
    writeFixture(fixturesDir, 'minimax/h3-max/reference-to-video', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        prompt_expansion_mode: { type: 'string', default: 'balanced' },
        reference_image_urls: { type: 'array', items: { type: 'string' } },
        duration
      })
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'minimax-h3-max')!

    expect(services.catalog.durationLimitsFor(family.id)).toEqual({
      min: 5,
      max: 15,
      integer: true
    })
  })

  it('mints, resolves, and removes a bring-your-own-LoRA family', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'minimax/h3/reference-to-video/lora', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        loras: { type: 'array', items: { type: 'object' } },
        reference_image_urls: { type: 'array', items: { type: 'string' } }
      })
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)

    // The hidden LoRA-base family seeds DISABLED (never in pickers) but its
    // endpoint is a listed LoRA target.
    const loraBase = services.catalog.listFamilies().find((f) => f.key === 'minimax-h3-lora')!
    expect(loraBase.enabled).toBe(false)
    expect(
      services.catalog
        .listLoraTargets()
        .some((t) => t.endpointId === 'minimax/h3/reference-to-video/lora')
    ).toBe(true)

    const { familyId } = services.catalog.addCustomLora({
      name: 'My Noir Look',
      weightsUrl: 'https://example.com/weights/noir.safetensors',
      scale: 0.8,
      triggerPhrase: 'noir look.',
      endpointId: 'minimax/h3/reference-to-video/lora'
    })
    const minted = services.catalog.listFamilies().find((f) => f.id === familyId)!
    expect(minted).toMatchObject({
      displayName: 'My Noir Look',
      mediaType: 'video',
      enabled: true,
      loraConfig: {
        path: 'https://example.com/weights/noir.safetensors',
        scale: 0.8,
        triggerPhrase: 'noir look.',
        labelKey: 'minimax-h3-lora'
      }
    })
    // The base's shipped guide flows through with the trained-in-style note.
    expect(minted.promptGuide).toContain('TRAINED INTO the model')

    // Resolution DELEGATES to the target endpoint (the custom family owns no rows).
    expect(
      services.catalog.resolveEndpointForRequest(familyId, 'video', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: 2,
        hasReferenceVideo: false,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'minimax/h3/reference-to-video/lora',
      capability: 'reference-to-video'
    })

    // A target without a `loras` input refuses loudly.
    try {
      services.catalog.addCustomLora({
        name: 'Bad Target',
        weightsUrl: 'https://example.com/w.safetensors',
        endpointId: 'minimax/h3/reference-to-video'
      })
      expect.fail('expected INVALID_INPUT')
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).code).toBe('INVALID_INPUT')
    }

    // Removal: custom only — seeded families refuse.
    services.catalog.removeCustomLora(familyId)
    expect(services.catalog.listFamilies().some((f) => f.id === familyId)).toBe(false)
    try {
      services.catalog.removeCustomLora(loraBase.id)
      expect.fail('expected INVALID_INPUT')
    } catch (error) {
      expect((error as AppError).code).toBe('INVALID_INPUT')
    }
  })

  it('prefers a direct reference-video-to-video endpoint over fallback resolution', () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    writeFixture(fixturesDir, 'fal-ai/ltx-2.3-quality/reference-video-to-video', {
      status: 'active',
      openapi: requestSchema({
        prompt: { type: 'string' },
        video_url: { type: 'string' }
      })
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)
    const family = services.catalog.listFamilies().find((item) => item.key === 'ltx-2-3-quality')!

    expect(
      services.catalog.resolveEndpointForRequest(family.id, 'video', {
        hasFirstFrame: false,
        hasLastFrame: false,
        referenceImageCount: 0,
        hasReferenceVideo: true,
        hasSourceAudio: false
      })
    ).toEqual({
      endpointId: 'fal-ai/ltx-2.3-quality/reference-video-to-video',
      capability: 'reference-video-to-video'
    })
  })

  it('diffs an injected refresh, records validation, and round-trips family preferences', async () => {
    const repoRoot = makeTempDir()
    const fixturesDir = join(makeTempDir(), 'fixtures')
    mkdirSync(fixturesDir)
    const endpointId = 'fal-ai/veo3.1'
    writeFixture(fixturesDir, endpointId, {
      status: 'active',
      schemaFingerprint: 'fixture-old',
      openapi: requestSchema({ prompt: { type: 'string' }, oldKey: { type: 'string' } })
    })
    const services = bootstrapApp({ isPackaged: false, repoRoot, fixturesDir, safeStorage })
    servicesToClose.push(services)

    const diff = await services.catalog.refreshEndpoint(endpointId, async (requestedId, key) => {
      expect(requestedId).toBe(endpointId)
      expect(key).toBe('test-key-never-sent')
      return {
        endpointId,
        fetchedAt: '2026-08-02T13:00:00.000Z',
        status: 'active',
        openapi: requestSchema({ prompt: { type: 'string' }, newKey: { type: 'number' } })
      }
    })
    expect(diff).toMatchObject({
      fingerprintChanged: true,
      statusBefore: 'active',
      statusAfter: 'active',
      addedInputKeys: ['newKey'],
      removedInputKeys: ['oldKey']
    })
    expect(
      services.db
        .prepare('SELECT COUNT(*) AS count FROM endpoint_validations WHERE endpoint_id = ?')
        .get<{ count: number }>(endpointId)
    ).toEqual({ count: 1 })

    const family = services.catalog
      .listFamilies()
      .find((item) => item.endpoints.some((endpoint) => endpoint.endpointId === endpointId))!
    services.catalog.setFamilyEnabled(family.id, false)
    services.catalog.setFamilyFavorite(family.id, true)
    services.catalog.setFamilyConcurrency(family.id, 6)
    let reloaded = services.catalog.listFamilies().find((item) => item.id === family.id)!
    expect(reloaded).toMatchObject({ enabled: false, favorite: true, defaultConcurrency: 6 })
    services.catalog.setFamilyConcurrency(family.id, null)
    reloaded = services.catalog.listFamilies().find((item) => item.id === family.id)!
    expect(reloaded.defaultConcurrency).toBeNull()
    expect(JSON.stringify(services.catalog.getEndpointSchema(endpointId))).toContain('newKey')

    // Prompting guide: shipped default (veo-3-1 key) resolves at read time…
    expect(reloaded.promptGuideCustom).toBe(false)
    expect(reloaded.promptGuide).toBe(DEFAULT_PROMPT_GUIDES['veo-3-1'])
    // …an override wins and reports custom, in both read paths…
    services.catalog.setFamilyPromptGuide(family.id, 'Custom guide.')
    reloaded = services.catalog.listFamilies().find((item) => item.id === family.id)!
    expect(reloaded).toMatchObject({ promptGuide: 'Custom guide.', promptGuideCustom: true })
    expect(services.catalog.getFamilyLite(family.id)?.promptGuide).toBe('Custom guide.')
    // …empty string is a deliberate clear (beats the shipped default)…
    services.catalog.setFamilyPromptGuide(family.id, '')
    reloaded = services.catalog.listFamilies().find((item) => item.id === family.id)!
    expect(reloaded).toMatchObject({ promptGuide: '', promptGuideCustom: true })
    // …a reseed (fixture change forces it) never touches the override…
    writeFixture(fixturesDir, endpointId, {
      status: 'active',
      schemaFingerprint: 'fixture-newer',
      openapi: requestSchema({ prompt: { type: 'string' } })
    })
    services.catalog.seedFromFixtures(fixturesDir)
    reloaded = services.catalog.listFamilies().find((item) => item.id === family.id)!
    expect(reloaded).toMatchObject({ promptGuide: '', promptGuideCustom: true })
    // …and null resets to the shipped default.
    services.catalog.setFamilyPromptGuide(family.id, null)
    reloaded = services.catalog.listFamilies().find((item) => item.id === family.id)!
    expect(reloaded.promptGuide).toBe(DEFAULT_PROMPT_GUIDES['veo-3-1'])
    expect(reloaded.promptGuideCustom).toBe(false)
    expect(() => services.catalog.setFamilyPromptGuide(family.id, 'x'.repeat(8001))).toThrowError(
      AppError
    )
    expect(() => services.catalog.setFamilyPromptGuide(randomUUID(), 'x')).toThrowError(AppError)
  })
})
