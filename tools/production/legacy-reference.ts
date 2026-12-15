import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'

export const legacySourceManifestSchema = z
  .object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i)
  })
  .strict()

export function isWithin(root: string, file: string): boolean {
  const path = relative(root, file)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

/** Resolve only by lexical source path. Original source files are never opened. */
export function resolveLegacyReference(input: {
  projectId: string
  projectPath: string
  localPath: string
  manifest: z.infer<typeof legacySourceManifestSchema>
}) {
  const bytes = readFileSync(input.manifest.path)
  const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex')
  if (digest(bytes) !== input.manifest.sha256.toLowerCase())
    throw new Error('Verified source manifest SHA-256 changed')
  const data = z
    .object({
      projects: z.array(
        z.object({
          projectId: z.string(),
          source: z.string(),
          work: z.string(),
          files: z.array(
            z.object({
              path: z.string(),
              bytes: z.number().int().nonnegative(),
              sha256: z.string().regex(/^[a-f0-9]{64}$/i)
            })
          )
        })
      )
    })
    .parse(JSON.parse(bytes.toString('utf8')))
  const projects = data.projects.filter((entry) => entry.projectId === input.projectId)
  if (projects.length !== 1) throw new Error('Verified source manifest has no unique project')
  const project = projects[0]!
  if (
    !isAbsolute(project.source) ||
    !isAbsolute(project.work) ||
    !isAbsolute(input.localPath) ||
    realpathSync(project.work) !== realpathSync(input.projectPath)
  )
    throw new Error('Verified source manifest does not name this working copy')
  if (!isWithin(project.source, input.localPath))
    throw new Error('Legacy upload path is outside the verified original source root')
  const path = relative(project.source, input.localPath)
  const files = project.files.filter((file) => file.path === path)
  if (files.length !== 1) throw new Error('Legacy reference is not uniquely inventoried')
  const expected = files[0]!
  const copy = resolve(input.projectPath, path)
  if (
    !isWithin(input.projectPath, copy) ||
    !isWithin(realpathSync(input.projectPath), realpathSync(copy))
  )
    throw new Error('Legacy reference escapes the working copy')
  const actualBytes = statSync(copy).size
  const sha256 = digest(readFileSync(copy))
  if (actualBytes !== expected.bytes || sha256 !== expected.sha256.toLowerCase())
    throw new Error('Working-copy reference differs from verified source inventory')
  return {
    relativePath: path,
    sha256,
    bytes: actualBytes,
    sourceManifestSha256: input.manifest.sha256.toLowerCase()
  }
}
