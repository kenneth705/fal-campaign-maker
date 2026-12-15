import type { FalmmBridge } from '../shared/ipc/schema'

declare global {
  interface Window {
    falmm: FalmmBridge
  }
}

export {}
