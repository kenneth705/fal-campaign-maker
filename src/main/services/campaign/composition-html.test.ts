import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AppError } from '@shared/ipc/envelope'
import { compositionSchema, COMPOSITION_SCHEMA } from '@shared/campaign/composition'
import { compositionPreviewUrl, parseCompositionUrl } from '@shared/campaign/comp-url'
import { DESIGN_FIXTURE } from '@shared/campaign/fixtures/design-fixture'
import { createMediaProtocolHandler } from '../../media/protocol'
import { COMPOSITION_CSP, CompositionHtmlService } from './composition-html'

const dir = mkdtempSync(join(tmpdir(), 'hf-vendor-'))
writeFileSync(join(dir, 'hyperframe.runtime.iife.js'), 'window.__RUNTIME_MARK=1;')
writeFileSync(join(dir, 'gsap.min.js'), 'window.__GSAP_MARK=1;')

const designDoc = compositionSchema.parse({
  schema: COMPOSITION_SCHEMA,
  id: 'master-still-r1',
  deliverableId: 'master-still-r1-d',
  layoutFamily: 'design',
  output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0 },
  layers: [],
  design: DESIGN_FIXTURE
})
const legacyDoc = compositionSchema.parse({ ...designDoc, design: undefined })

function service() {
  return new CompositionHtmlService({
    documentRevision: (projectId, documentId, revision) => {
      if (projectId !== 'p1') throw new AppError('NOT_FOUND', 'project not open')
      if (documentId === 'legacy') return legacyDoc
      if (documentId !== 'master-still-r1' || revision !== 2) throw new AppError('NOT_FOUND', 'no revision')
      return designDoc
    },
    isBrandFont: (rev) => rev === 'rev-font-focal',
    hyperframesDir: dir
  })
}

describe('comp URLs', () => {
  it('round-trips and rejects malformed requests', () => {
    const url = compositionPreviewUrl({ projectId: 'p1', documentId: 'master-still-r1', revision: 2, mode: 'static', family: 'tall' })
    expect(url).toBe('falmm-media://comp/p1/master-still-r1/2?mode=static&family=tall')
    expect(parseCompositionUrl(url)).toEqual({ projectId: 'p1', documentId: 'master-still-r1', revision: 2, mode: 'static', family: 'tall' })
    expect(parseCompositionUrl('falmm-media://comp/p1/doc/0?mode=video')).toBeNull()
    expect(parseCompositionUrl('falmm-media://comp/p1/doc/2?mode=gif')).toBeNull()
    expect(parseCompositionUrl('falmm-media://comp/p1/doc/2?family=round')).toBeNull()
    expect(parseCompositionUrl('falmm-media://comp/p1/%2E%2E%2Fx/2')).toBeNull()
    expect(parseCompositionUrl('falmm-media://comp/p1/doc')).toBeNull()
    expect(parseCompositionUrl('falmm-media://media/p1/doc/2')).toBeNull()
  })
})

describe('CompositionHtmlService', () => {
  it('maps media to the project media route and brand fonts to brandfont, inlining runtime + gsap + bridge', () => {
    const html = service().html({ projectId: 'p1', documentId: 'master-still-r1', revision: 2, mode: 'video' })
    expect(html).toContain('src="falmm-media://media/p1/rev-plate-square"')
    expect(html).toContain('src="falmm-media://media/p1/rev-vo"')
    expect(html).toContain('url("falmm-media://brandfont/rev-font-focal")')
    // Not a brand-library font → project media route.
    expect(html).toContain('url("falmm-media://media/p1/rev-font-hal")')
    expect(html).toContain('window.__RUNTIME_MARK=1;')
    expect(html).toContain('window.__GSAP_MARK=1;')
    expect(html).toContain('window.__cmBridge')
    expect(html).not.toContain('<script src=')
    expect(html.indexOf('__GSAP_MARK')).toBeLessThan(html.indexOf('__RUNTIME_MARK'))
  })

  it('static mode has no audio; a family flattens the variant size', () => {
    const html = service().html({ projectId: 'p1', documentId: 'master-still-r1', revision: 2, mode: 'static', family: 'tall' })
    expect(html).not.toContain('<audio')
    expect(html).toContain('data-width="1080" data-height="1920"')
  })

  it('serves with its own strict CSP and 404s unknown or legacy documents', async () => {
    const handler = createMediaProtocolHandler({
      media: {} as never,
      projects: {} as never,
      fonts: {} as never,
      compositions: service()
    })
    const ok = await handler(new Request('falmm-media://comp/p1/master-still-r1/2?mode=static'))
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(ok.headers.get('content-security-policy')).toBe(COMPOSITION_CSP)
    expect(COMPOSITION_CSP).toContain("default-src 'none'")
    expect(COMPOSITION_CSP).not.toMatch(/https?:|\*/)
    expect(await ok.text()).toContain('data-composition-id="main"')
    expect((await handler(new Request('falmm-media://comp/p2/master-still-r1/2'))).status).toBe(404)
    expect((await handler(new Request('falmm-media://comp/p1/master-still-r1/3'))).status).toBe(404)
    expect((await handler(new Request('falmm-media://comp/p1/legacy/2'))).status).toBe(404)
    expect((await handler(new Request('falmm-media://comp/p1/x'))).status).toBe(404)
    const noService = createMediaProtocolHandler({ media: {} as never, projects: {} as never, fonts: {} as never })
    expect((await noService(new Request('falmm-media://comp/p1/master-still-r1/2'))).status).toBe(404)
  })
})
