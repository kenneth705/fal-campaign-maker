import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { basename, join, sep } from 'node:path'

export interface ImportFile {
  absPath: string
  relPath: string
  name: string
}

export interface SkippedImportPath {
  path: string
  reason: string
}

export interface ImportWalkResult {
  files: ImportFile[]
  skipped: SkippedImportPath[]
}

export interface ImportWalkOptions {
  maxDepth?: number
  maxFiles?: number
}

const ignoredDirectories = new Set(['node_modules', '.git', '__MACOSX'])

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep)
}

/** Enumerate selected files and folders without following symlinks. */
export function walkImportPaths(paths: string[], opts: ImportWalkOptions = {}): ImportWalkResult {
  const files: ImportFile[] = []
  const skipped: SkippedImportPath[] = []
  const seen = new Set<string>()
  const maxDepth = opts.maxDepth ?? 6
  const maxFiles = opts.maxFiles ?? 500

  function visit(path: string, root: string, relPath: string, depth: number): void {
    const name = basename(path)
    if (name.startsWith('.') || name === 'Thumbs.db') {
      skipped.push({ path, reason: 'hidden/system file' })
      return
    }

    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(path)
    } catch {
      skipped.push({ path, reason: 'unavailable' })
      return
    }

    if (stat.isSymbolicLink()) {
      skipped.push({ path, reason: 'symlink' })
      return
    }

    let actual: string
    try {
      actual = realpathSync(path)
    } catch {
      skipped.push({ path, reason: 'unavailable' })
      return
    }
    if (!isWithin(actual, root)) {
      skipped.push({ path, reason: 'outside selected folder' })
      return
    }

    if (stat.isDirectory()) {
      if (ignoredDirectories.has(name)) {
        skipped.push({ path, reason: 'hidden/system folder' })
        return
      }
      if (depth > maxDepth) {
        skipped.push({ path, reason: 'depth' })
        return
      }
      let children: string[]
      try {
        children = readdirSync(path).sort((a, b) => a.localeCompare(b))
      } catch {
        skipped.push({ path, reason: 'unavailable' })
        return
      }
      for (const child of children) {
        visit(join(path, child), root, join(relPath, child), depth + 1)
      }
      return
    }

    if (!stat.isFile()) {
      skipped.push({ path, reason: 'unsupported file type' })
      return
    }
    if (seen.has(actual)) {
      skipped.push({ path, reason: 'duplicate' })
      return
    }
    seen.add(actual)
    if (files.length >= maxFiles) {
      skipped.push({ path, reason: 'limit' })
      return
    }
    files.push({ absPath: actual, relPath, name })
  }

  for (const path of paths) {
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(path)
    } catch {
      skipped.push({ path, reason: 'unavailable' })
      continue
    }
    if (stat.isSymbolicLink()) {
      skipped.push({ path, reason: 'symlink' })
      continue
    }
    let root: string
    try {
      root = realpathSync(path)
    } catch {
      skipped.push({ path, reason: 'unavailable' })
      continue
    }
    const inputName = basename(path)
    if (stat.isDirectory()) {
      visit(path, root, inputName, 0)
    } else {
      // Direct file selections have their own authorized root.
      visit(path, root, inputName, 0)
    }
  }

  return { files, skipped }
}
