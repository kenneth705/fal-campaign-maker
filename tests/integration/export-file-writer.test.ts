import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { open, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ExportFileWriter } from '@main/export/file-writer'
import { exportFileChannels } from '@shared/ipc/schema/export-file'

describe('export file writer', () => {
  let root: string
  let writer: ExportFileWriter

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-export-file-'))
    writer = new ExportFileWriter()
  })

  afterEach(async () => {
    await writer.disposeAll()
    rmSync(root, { recursive: true, force: true })
  })

  it('writes sequential chunks and commits them to the final path', async () => {
    const outputPath = join(root, 'movie.mp4')
    const { exportId } = await writer.open(outputPath)

    await writer.write(exportId, 0, new Uint8Array([1, 2]))
    await writer.write(exportId, 2, new Uint8Array([3, 4]))
    await expect(writer.commit(exportId)).resolves.toEqual({ outputPath })

    expect(await readFile(outputPath)).toEqual(Buffer.from([1, 2, 3, 4]))
    expect((await readdir(root)).some((name) => name.includes('.exporting.'))).toBe(false)
  })

  it('rewrites bytes at an earlier position', async () => {
    const outputPath = join(root, 'rewrite.mp4')
    const { exportId } = await writer.open(outputPath)

    await writer.write(exportId, 0, Buffer.from('AAAA'))
    await writer.write(exportId, 1, Buffer.from('BB'))
    await writer.commit(exportId)

    expect(await readFile(outputPath, 'utf8')).toBe('ABBA')
  })

  it('supports out-of-order positions and sparse-backed output', async () => {
    const outputPath = join(root, 'sparse.webm')
    const { exportId } = await writer.open(outputPath)

    await writer.write(exportId, 100, Buffer.from('tail'))
    await writer.write(exportId, 0, Buffer.from('head'))
    await writer.commit(exportId)

    const bytes = await readFile(outputPath)
    expect(bytes.byteLength).toBe(104)
    expect(bytes.subarray(0, 4).toString()).toBe('head')
    expect(bytes.subarray(4, 100).every((byte) => byte === 0)).toBe(true)
    expect(bytes.subarray(100).toString()).toBe('tail')
  })

  it('aborts by removing the temp file without creating the final file', async () => {
    const outputPath = join(root, 'aborted.mp4')
    const { exportId } = await writer.open(outputPath)
    await writer.write(exportId, 0, Buffer.from('discard me'))

    await writer.abort(exportId)

    expect(existsSync(outputPath)).toBe(false)
    expect(await readdir(root)).toEqual([])
  })

  it('rejects writes after commit or abort and allows repeated aborts', async () => {
    const committed = await writer.open(join(root, 'committed.mp4'))
    await writer.commit(committed.exportId)
    await expect(writer.write(committed.exportId, 0, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    await expect(writer.commit(committed.exportId)).rejects.toMatchObject({ code: 'NOT_FOUND' })

    const aborted = await writer.open(join(root, 'aborted.webm'))
    await writer.abort(aborted.exportId)
    await expect(writer.abort(aborted.exportId)).resolves.toEqual({ outcome: 'not-found' })
    await expect(writer.write(aborted.exportId, 0, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    await expect(writer.commit(aborted.exportId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('reports committed when abort arrives after finalization starts', async () => {
    const outputPath = join(root, 'commit-wins.mp4')
    const { exportId } = await writer.open(outputPath)
    const writing = writer.write(exportId, 0, Buffer.from('complete'))
    const committing = writer.commit(exportId)
    await expect(writer.abort(exportId)).resolves.toEqual({ outcome: 'committed', outputPath })
    await Promise.all([writing, committing])
    expect(await readFile(outputPath, 'utf8')).toBe('complete')
    await expect(writer.abort(exportId)).resolves.toEqual({ outcome: 'committed', outputPath })
  })

  it('rejects commit when cancellation claimed the session first', async () => {
    const { exportId } = await writer.open(join(root, 'abort-wins.mp4'))
    const aborting = writer.abort(exportId)
    await expect(writer.commit(exportId)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(aborting).resolves.toEqual({ outcome: 'aborted' })
    expect(await readdir(root)).toEqual([])
  })

  it('does not commit a partial file after an earlier write failed', async () => {
    writer = new ExportFileWriter(async (...args) => {
      const handle = await open(...args)
      handle.write = async () => {
        throw new Error('disk full')
      }
      return handle
    })
    const outputPath = join(root, 'failed.mp4')
    const { exportId } = await writer.open(outputPath)
    await expect(writer.write(exportId, 0, Buffer.from('broken'))).rejects.toThrow('disk full')
    await expect(writer.commit(exportId)).rejects.toThrow('disk full')
    expect(existsSync(outputPath)).toBe(false)
  })

  it('finishes partial filesystem writes before committing', async () => {
    writer = new ExportFileWriter(async (...args) => {
      const handle = await open(...args)
      const actualWrite = handle.write.bind(handle)
      handle.write = ((bytes: Uint8Array, offset: number, length: number, position: number) =>
        actualWrite(bytes, offset, Math.min(length, 2), position)) as typeof handle.write
      return handle
    })
    const outputPath = join(root, 'short-write.mp4')
    const { exportId } = await writer.open(outputPath)
    await writer.write(exportId, 0, Buffer.from('abcdef'))
    await writer.commit(exportId)
    expect(await readFile(outputPath, 'utf8')).toBe('abcdef')
  })

  it('reports filesystem failures as IO_ERROR', async () => {
    await expect(writer.open(join(root, 'missing', 'movie.mp4'))).rejects.toMatchObject({
      code: 'IO_ERROR'
    })
  })

  it('does not install the final path until commit atomically renames it', async () => {
    const outputPath = join(root, 'atomic.mp4')
    const { exportId } = await writer.open(outputPath)
    await writer.write(exportId, 0, Buffer.from('complete'))

    expect(existsSync(outputPath)).toBe(false)
    expect((await readdir(root)).some((name) => name.startsWith('.atomic.'))).toBe(true)

    await writer.commit(exportId)
    expect(await readFile(outputPath, 'utf8')).toBe('complete')
  })

  it('uses distinct temp files for concurrent sessions in the same directory', async () => {
    const firstPath = join(root, 'first.mp4')
    const secondPath = join(root, 'second.mp4')
    const [first, second] = await Promise.all([writer.open(firstPath), writer.open(secondPath)])

    expect(first.exportId).not.toBe(second.exportId)
    const tempNames = (await readdir(root)).filter((name) => name.includes('.exporting.'))
    expect(tempNames).toHaveLength(2)
    expect(new Set(tempNames).size).toBe(2)

    await Promise.all([
      writer.write(first.exportId, 0, Buffer.from('first')),
      writer.write(second.exportId, 0, Buffer.from('second'))
    ])
    await Promise.all([writer.commit(first.exportId), writer.commit(second.exportId)])
    await expect(
      Promise.all([readFile(firstPath, 'utf8'), readFile(secondPath, 'utf8')])
    ).resolves.toEqual(['first', 'second'])
  })

  it('serializes in-flight writes ahead of commit', async () => {
    const outputPath = join(root, 'serialized.mp4')
    const { exportId } = await writer.open(outputPath)

    const firstWrite = writer.write(exportId, 0, Buffer.from('AAAA'))
    const secondWrite = writer.write(exportId, 1, Buffer.from('BB'))
    const commit = writer.commit(exportId)
    await Promise.all([firstWrite, secondWrite, commit])

    expect(await readFile(outputPath, 'utf8')).toBe('ABBA')
  })
})

describe('export file IPC schema', () => {
  const schema = exportFileChannels.exportFileWrite.input
  const base = { exportId: 'export-id', position: 0 }

  it('accepts Uint8Array and Buffer chunks but rejects arrays and chunks over 64MiB', () => {
    expect(schema.safeParse({ ...base, bytes: new Uint8Array([1, 2]) }).success).toBe(true)
    expect(schema.safeParse({ ...base, bytes: Buffer.from([1, 2]) }).success).toBe(true)
    expect(schema.safeParse({ ...base, bytes: [1, 2] }).success).toBe(false)
    expect(schema.safeParse({ ...base, bytes: new Uint8Array(64 * 1024 * 1024 + 1) }).success).toBe(
      false
    )
  })
})
