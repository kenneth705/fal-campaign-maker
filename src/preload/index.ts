import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { ipcChannels, ipcEvents, type FalmmBridge } from '@shared/ipc/schema'

// Bridge auto-generated from the shared schema (pattern from LTX-Desktop's
// preload.ts, Apache-2.0). Invokes pass the error envelope through as plain
// data — contextBridge strips custom properties from thrown errors, so
// unwrapping happens in the renderer client (src/renderer/lib/ipc.ts).

const api: Record<string, unknown> = {}

for (const name of Object.keys(ipcChannels)) {
  api[name] = (input?: unknown) => ipcRenderer.invoke(name, input)
}

for (const name of Object.keys(ipcEvents)) {
  const methodName = `on${name.charAt(0).toUpperCase()}${name.slice(1)}`
  api[methodName] = (listener: (payload: unknown) => void) => {
    const wrapped = (_event: unknown, payload: unknown) => listener(payload)
    ipcRenderer.on(name, wrapped)
    return () => ipcRenderer.removeListener(name, wrapped)
  }
}

api['platform'] = process.platform

// OS file drops: sandboxed renderers can't read File.path — webUtils is the
// supported way to recover the absolute path for importMediaPaths.
api['pathForFile'] = (file: File): string => {
  try {
    return webUtils.getPathForFile(file)
  } catch {
    return ''
  }
}

contextBridge.exposeInMainWorld('falmm', api as FalmmBridge)
