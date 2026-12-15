import { ipcChannels, type IpcChannelName, type IpcClient } from '@shared/ipc/schema'
import { unwrapEnvelope } from '@shared/ipc/envelope'

// The typed IPC client for renderer code. Unwraps the envelope delivered by
// the preload bridge: resolves to the value, or throws IpcError with the
// normalized code/message/details intact (which a throw across contextBridge
// would strip).

function buildClient(): IpcClient {
  const client: Record<string, unknown> = {}
  for (const name of Object.keys(ipcChannels) as IpcChannelName[]) {
    client[name] = async (input?: unknown) => {
      const bridgeFn = window.falmm[name] as (input?: unknown) => Promise<unknown>
      const envelope = await bridgeFn(input)
      return unwrapEnvelope(envelope as Parameters<typeof unwrapEnvelope>[0])
    }
  }
  return client as IpcClient
}

export const ipc: IpcClient = buildClient()
