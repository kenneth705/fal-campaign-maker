import { describe, expect, it } from 'vitest'
import { ProjectWorkService } from './project-work'

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('project work lifecycle', () => {
  it('rejects new admissions while draining and waits for detached child work', async () => {
    const work = new ProjectWorkService()
    const parent = deferred()
    const child = deferred()
    const run = work.run('p', async () => {
      await parent.promise
      work.track('p', child.promise)
    })
    let drained = false
    const drain = work.suspendAndDrain('p').then(() => {
      drained = true
    })
    await expect(work.run('p', async () => undefined)).rejects.toThrow('Project is closing')
    parent.resolve()
    await run
    await Promise.resolve()
    expect(drained).toBe(false)
    child.resolve()
    await drain
    work.resume('p')
    await expect(work.run('p', async () => 42)).resolves.toBe(42)
  })
})
