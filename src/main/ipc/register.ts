import { ipcMain, BrowserWindow } from 'electron'
import type { z } from 'zod'
import { ipcChannels, ipcEvents, type IpcChannelName, type IpcEventName } from '@shared/ipc/schema'
import type { ProjectWorkService } from '../services/project-work'
import { createInvokeHandler } from '@shared/ipc/envelope'

export type IpcHandlers = {
  [K in IpcChannelName]: (
    input: z.infer<(typeof ipcChannels)[K]['input']>
  ) =>
    Promise<z.infer<(typeof ipcChannels)[K]['output']>> | z.infer<(typeof ipcChannels)[K]['output']>
}

/**
 * Registers every channel in the shared schema. The handlers object must be
 * complete — a missing handler is a type error, so the schema and main process
 * can never drift apart.
 */
export function registerIpcHandlers(
  handlers: IpcHandlers,
  onFailure?: (
    channel: IpcChannelName,
    error: { code: string; message: string; details?: unknown }
  ) => void,
  work?: ProjectWorkService
): void {
  for (const name of Object.keys(ipcChannels) as IpcChannelName[]) {
    // Correctness is enforced by the IpcHandlers mapped type; the loop itself
    // cannot correlate schema and handler unions, so it erases types.
    const schema = ipcChannels[name] as { input: z.ZodType; output: z.ZodType }
    const handler = handlers[name] as (input: unknown) => Promise<unknown> | unknown
    const wrapped = createInvokeHandler(schema, (input: unknown) => {
      const projectId =
        input && typeof input === 'object' && 'projectId' in input
          ? (input as { projectId: unknown }).projectId
          : undefined
      // Switching itself waits for all work, so it must never join the drained set.
      return work &&
        typeof projectId === 'string' &&
        name !== 'openProject' &&
        name !== 'campaignOpen' &&
        name !== 'moveProjectToTrash'
        ? work.run(projectId, () => handler(input))
        : handler(input)
    })
    ipcMain.handle(name, async (_event, input) => {
      const envelope = await wrapped(input)
      if (!envelope.ok && onFailure) onFailure(name, envelope.error)
      return envelope
    })
  }
}

/** Emits a validated event to all windows (or one specific window). */
export function emitIpcEvent<K extends IpcEventName>(
  name: K,
  payload: z.infer<(typeof ipcEvents)[K]['payload']>,
  window?: BrowserWindow
): void {
  const parsed = ipcEvents[name].payload.parse(payload)
  const targets = window ? [window] : BrowserWindow.getAllWindows()
  for (const target of targets) {
    if (!target.isDestroyed()) target.webContents.send(name, parsed)
  }
}
