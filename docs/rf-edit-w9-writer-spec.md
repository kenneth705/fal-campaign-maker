# RF-EDIT W9 spec — Export-file stream writer (StreamTarget → IPC → disk)

Codex implementation spec. Part of W9 (export mp4/webm via the WebGPU compositor,
`docs/redesign-editor.md` row W9). The renderer will drive mediabunny's `StreamTarget`,
whose `WritableStream` sink forwards `{ position, data }` chunks over IPC; this spec
builds the main-process side: a positioned-write file service plus four new IPC
channels. The renderer-side exporter is a separate lane — do NOT touch
`src/renderer/` in this task.

## Constraints (read first)

- Follow the repo's `CLAUDE.md`. TypeScript strict, Zod 4, npm.
- **Append-only tests**: never edit an existing test case; add new files/cases only.
- The IPC layer is derived: adding a schema module + spreading it into
  `src/shared/ipc/schema.ts` + adding handlers in `src/main/ipc/handlers.ts` is ALL
  the plumbing (preload/renderer client are generic loops). The `IpcHandlers` mapped
  type makes a missing handler a compile error.
- `exactOptionalPropertyTypes` is on — never assign `undefined` to optional props.
- No new tables/migrations. No renderer changes. No changes to existing channels.
- Errors cross the boundary as `AppError(code, message)` from
  `src/shared/ipc/envelope.ts` (`NOT_FOUND`, `IO_ERROR`, `UNAUTHORIZED_PATH`, ...).
- Verification: `npm run lint && npm run typecheck && npm run test` and
  `npm run test:integration` must be green.

## 1. Schema module — `src/shared/ipc/schema/export-file.ts`

New module, house style (`as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>`),
then import + spread `exportFileChannels` into `ipcChannels` in
`src/shared/ipc/schema.ts` (channels only; no events).

```ts
export const exportFileChannels = {
  /** Save dialog + open a positioned-write session. Null exportId = user cancelled. */
  exportFileOpen: {
    input: z.object({
      defaultName: z.string().min(1).max(255),
      format: z.enum(['mp4', 'webm'])
    }),
    output: z.object({
      exportId: z.string().nullable(),
      outputPath: z.string().nullable()
    })
  },
  /** One positioned write. Chunks may rewrite earlier positions (muxer patches headers). */
  exportFileWrite: {
    input: z.object({
      exportId: z.string(),
      position: z.number().int().nonnegative(),
      bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength <= 64 * 1024 * 1024, {
        message: 'chunk exceeds 64MiB'
      })
    }),
    output: z.object({})
  },
  /** Close + atomically install the finished file at the chosen path. */
  exportFileCommit: {
    input: z.object({ exportId: z.string() }),
    output: z.object({ outputPath: z.string() })
  },
  /** Close + delete the temp file. Idempotent: unknown/already-closed id is a no-op. */
  exportFileAbort: {
    input: z.object({ exportId: z.string() }),
    output: z.object({})
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
```

Notes:
- `z.instanceof(Uint8Array)` is fine in `src/shared` (no node imports). Electron IPC
  delivers the renderer's `Uint8Array` as a `Buffer`, which IS a `Uint8Array`
  subclass — instanceof passes. Do not base64 (33% inflation on 16MiB chunks).
- Keep the module free of `node:*` imports (`src/shared` is renderer-bundled).

## 2. Main service — `src/main/export/file-writer.ts`

```ts
import type { FileHandle } from 'node:fs/promises'

export class ExportFileWriter {
  /** Creates `.<basename>.<exportId>.exporting<ext>` beside outputPath, opens it 'w'. */
  async open(outputPath: string): Promise<{ exportId: string }>
  /** Positioned write; throws AppError('NOT_FOUND') on unknown id. */
  async write(exportId: string, position: number, bytes: Uint8Array): Promise<void>
  /** Close + rename temp onto outputPath (atomic, same dir); forgets the session. */
  async commit(exportId: string): Promise<{ outputPath: string }>
  /** Close + unlink temp; forgets the session. No-op on unknown id. */
  async abort(exportId: string): Promise<void>
  /** Abort every open session (app-quit hook). */
  async disposeAll(): Promise<void>
}
```

Requirements:
- `exportId = randomUUID()`. Session state: `Map<exportId, { fh: FileHandle; tempPath: string; outputPath: string; chain: Promise<void> }>`.
- Temp naming mirrors `RenderService` (`src/main/render/service.ts:87-93`):
  dot-prefixed, same directory as the target so the final `rename` is atomic.
- **Serialize all fd operations per session through a promise chain** (`chain = chain.then(...)`)
  so overlapping IPC invokes can never interleave positioned writes with close.
- `write`: `fh.write(bytes, 0, bytes.byteLength, position)` — positions are NOT
  monotonic (the mp4 muxer patches `mdat` sizes / writes `moov` after the fact).
- `commit`: flush (`fh.sync()` is not required; `close()` suffices) → `rename(tempPath, outputPath)`.
- `abort`/failed `commit`: always attempt `unlink(tempPath)`; swallow ENOENT.
- Errors: unknown id → `AppError('NOT_FOUND', ...)` for write/commit; abort is silent.
  fs failures → `AppError('IO_ERROR', message)`.

## 3. Handler wiring — `src/main/ipc/handlers.ts`

Construct one `ExportFileWriter` inside `createIpcHandlers` (beside the
`RenderService` construction, ~line 44).

- `exportFileOpen`: mirror `startRender`'s save-dialog block (`handlers.ts:344-369`):
  `dialog.showSaveDialog({ title: 'Export video', defaultPath: defaultName + ext, filters })`
  with `mp4 → { name: 'MP4 Video', extensions: ['mp4'] }`, `webm → { name: 'WebM Video', extensions: ['webm'] }`.
  Cancelled → `{ exportId: null, outputPath: null }`. Chosen →
  `services.pathAuthorizer.addRoot(dirname(path))`, `assertAuthorized(path)`, then
  `writer.open(path)` and return `{ exportId, outputPath: path }`.
  If the chosen filename lacks the extension, append it (see `exportRevisionDialog`,
  `handlers.ts:447`, for the suggested-name sanitizer pattern — reuse its approach).
- `exportFileWrite` / `exportFileCommit` / `exportFileAbort`: thin passthroughs to the
  service.

## 4. Tests

New file `tests/integration/export-file-writer.test.ts` (service only — no dialog;
follow the existing integration-test bootstrap style used by `render.test.ts` for temp
dirs). Cover at least:
1. open → sequential writes → commit: bytes land at the final path, temp file gone.
2. **Positioned rewrite**: write `AAAA` at 0, `BB` at 1, commit → file is `ABBA`
   (proves positioned writes, not append).
3. Out-of-order positions (write at 100 then at 0) produce the right sparse-backed file
   (length 104, correct bytes).
4. abort removes the temp file and leaves no final file.
5. write after commit/abort → `NOT_FOUND` AppError; double abort is a silent no-op.
6. commit renames atomically: final path did not exist before commit.
7. Two concurrent sessions to the same directory don't collide (distinct temp names).

Also add a small schema unit test beside the other schema tests (if a convention
exists — otherwise inside the integration file): `exportFileWrite` accepts a
`Uint8Array` and a `Buffer`, rejects a plain array, rejects >64MiB.

## Out of scope

Renderer exporter, ExportDialog changes, mediabunny usage, progress events (the
renderer computes progress itself — no new IPC events), app-quit `disposeAll` wiring
(leave the method; main wiring is the reviewer's follow-up if needed).
