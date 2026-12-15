import { expect, it } from 'vitest'
import { acquireCompositorLease } from './compositor-lease'

it('rejects competing engines and ignores stale releases after another engine acquires', () => {
  const releaseEditor = acquireCompositorLease({})
  expect(() => acquireCompositorLease({})).toThrow(/Another preview or export/)
  releaseEditor()
  const releaseFilm = acquireCompositorLease({})
  releaseEditor()
  expect(() => acquireCompositorLease({})).toThrow(/Another preview or export/)
  releaseFilm()
  acquireCompositorLease({})()
})
