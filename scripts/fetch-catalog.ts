import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { seedEndpointIds } from '../src/shared/catalog/seed-list'

interface FalModel {
  endpoint_id: string
  metadata?: { display_name?: string; category?: string; status?: string }
  openapi?: unknown
}

interface FalModelsResponse {
  models?: FalModel[]
}

interface CatalogFixture {
  endpointId: string
  fetchedAt: string
  status: string
  displayName?: string
  category?: string
  schemaFingerprint?: string
  openapi?: unknown
}

const key = process.env['FAL_KEY']?.trim()
if (!key) {
  console.error('FAL_KEY is required to fetch catalog fixtures')
  process.exitCode = 1
} else {
  await main(key)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${canonicalJson(entryValue)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((accept) => setTimeout(accept, milliseconds))
}

async function fetchEndpoint(endpointId: string, falKey: string): Promise<FalModel | undefined> {
  const url = new URL('https://api.fal.ai/v1/models')
  url.searchParams.set('endpoint_id', endpointId)
  url.searchParams.set('expand', 'openapi-3.0')

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(url, { headers: { Authorization: `Key ${falKey}` } })
    if (response.ok) {
      const payload = (await response.json()) as FalModelsResponse
      return payload.models?.find((model) => model.endpoint_id === endpointId)
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
      await delay(500 * 2 ** attempt)
      continue
    }
    return undefined
  }
  return undefined
}

async function main(falKey: string): Promise<void> {
  const outputDir = resolve('resources/catalog-seed')
  await mkdir(outputDir, { recursive: true })
  const counts: Record<string, number> = {}
  const unavailable: string[] = []

  for (let index = 0; index < seedEndpointIds.length; index += 1) {
    const endpointId = seedEndpointIds[index]!
    let model: FalModel | undefined
    try {
      model = await fetchEndpoint(endpointId, falKey)
    } catch {
      model = undefined
    }

    const fetchedAt = new Date().toISOString()
    const status = model?.metadata?.status ?? 'unavailable'
    const fixture: CatalogFixture = model
      ? {
          endpointId,
          fetchedAt,
          status,
          ...(model.metadata?.display_name ? { displayName: model.metadata.display_name } : {}),
          ...(model.metadata?.category ? { category: model.metadata.category } : {}),
          ...(model.openapi === undefined
            ? {}
            : {
                schemaFingerprint: createHash('sha256')
                  .update(canonicalJson(model.openapi))
                  .digest('hex'),
                openapi: model.openapi
              })
        }
      : { endpointId, fetchedAt, status: 'unavailable' }

    counts[status] = (counts[status] ?? 0) + 1
    if (!model) {
      unavailable.push(endpointId)
      console.warn(`${endpointId} unavailable`)
    } else {
      console.log(`${endpointId} ${status}`)
    }
    await writeFile(
      resolve(outputDir, `${endpointId.replaceAll('/', '__')}.json`),
      `${JSON.stringify(fixture, null, 2)}\n`,
      'utf8'
    )
    if (index < seedEndpointIds.length - 1) await delay(150)
  }

  await writeFile(
    resolve(outputDir, '_summary.json'),
    `${JSON.stringify({ total: seedEndpointIds.length, countsByStatus: counts, unavailable }, null, 2)}\n`,
    'utf8'
  )
}
