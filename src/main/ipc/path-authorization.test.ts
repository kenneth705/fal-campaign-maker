import { describe, expect, it } from 'vitest'
import { AppError } from '@shared/ipc/envelope'
import { PathAuthorizer } from './path-authorization'

describe('PathAuthorizer', () => {
  it('authorizes paths inside a registered root', () => {
    const auth = new PathAuthorizer()
    auth.addRoot('/workspace/projects')
    expect(auth.isAuthorized('/workspace/projects/my-film/media/a.mp4')).toBe(true)
    expect(auth.isAuthorized('/workspace/projects')).toBe(true)
  })

  it('rejects paths outside every root', () => {
    const auth = new PathAuthorizer()
    auth.addRoot('/workspace/projects')
    expect(auth.isAuthorized('/etc/passwd')).toBe(false)
    expect(auth.isAuthorized('/workspace/other')).toBe(false)
  })

  it('rejects prefix-sibling directories (no startsWith footgun)', () => {
    const auth = new PathAuthorizer()
    auth.addRoot('/workspace/projects')
    expect(auth.isAuthorized('/workspace/projects-evil/file')).toBe(false)
  })

  it('rejects traversal escaping a root', () => {
    const auth = new PathAuthorizer()
    auth.addRoot('/workspace/projects')
    expect(auth.isAuthorized('/workspace/projects/../secrets')).toBe(false)
    expect(auth.isAuthorized('/workspace/projects/p1/../../other')).toBe(false)
  })

  it('assertAuthorized throws AppError UNAUTHORIZED_PATH', () => {
    const auth = new PathAuthorizer()
    auth.addRoot('/workspace/projects')
    expect(() => auth.assertAuthorized('/tmp/x')).toThrowError(AppError)
    try {
      auth.assertAuthorized('/tmp/x')
    } catch (err) {
      expect((err as AppError).code).toBe('UNAUTHORIZED_PATH')
    }
  })

  it('removeRoot revokes authorization', () => {
    const auth = new PathAuthorizer()
    auth.addRoot('/workspace/projects')
    auth.removeRoot('/workspace/projects')
    expect(auth.isAuthorized('/workspace/projects/a')).toBe(false)
  })
})
