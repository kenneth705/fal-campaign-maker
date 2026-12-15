import { resolve, sep } from 'node:path'
import { AppError } from '@shared/ipc/envelope'

/**
 * Authorizes filesystem paths against explicit roots (spec §11: "Authorize
 * filesystem paths against the active workspace/project or explicit
 * user-selected paths"). Roots are registered by the workspace service
 * (WP1.3) and by user-driven dialog selections.
 */
export class PathAuthorizer {
  private readonly roots = new Set<string>()

  addRoot(root: string): void {
    this.roots.add(resolve(root))
  }

  removeRoot(root: string): void {
    this.roots.delete(resolve(root))
  }

  isAuthorized(path: string): boolean {
    const target = resolve(path)
    for (const root of this.roots) {
      if (target === root || target.startsWith(root + sep)) return true
    }
    return false
  }

  /** Returns the resolved path, or throws UNAUTHORIZED_PATH. */
  assertAuthorized(path: string): string {
    const target = resolve(path)
    if (!this.isAuthorized(target)) {
      throw new AppError('UNAUTHORIZED_PATH', 'Path is outside the allowed workspace')
    }
    return target
  }
}
