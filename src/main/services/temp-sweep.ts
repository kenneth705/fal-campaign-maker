import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export function sweepTempDirs(
  dirs: string[],
  opts: { olderThanMs?: number; now?: number } = {}
): { removed: string[] } {
  const olderThanMs = opts.olderThanMs ?? 24 * 60 * 60 * 1000
  const now = opts.now ?? Date.now()
  const removed: string[] = []

  for (const dir of dirs) {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }

    for (const entry of entries) {
      const entryPath = join(dir, entry)
      let stats
      try {
        stats = lstatSync(entryPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }

      if (stats.mtimeMs < now - olderThanMs) {
        rmSync(entryPath, { recursive: stats.isDirectory(), force: true })
        removed.push(entryPath)
      }
    }
  }

  return { removed }
}
