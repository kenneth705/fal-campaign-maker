import { createContext, useContext, type ReactNode } from 'react'
import { useStore } from 'zustand'
import type { StoreApi } from 'zustand/vanilla'
import type { EditorStoreState } from './types'

const EditorStoreContext = createContext<StoreApi<EditorStoreState> | null>(null)

export interface EditorStoreProviderProps {
  store: StoreApi<EditorStoreState>
  children: ReactNode
}

export function EditorStoreProvider({ store, children }: EditorStoreProviderProps) {
  return <EditorStoreContext.Provider value={store}>{children}</EditorStoreContext.Provider>
}

export function useEditorStore(): StoreApi<EditorStoreState> {
  const store = useContext(EditorStoreContext)
  if (!store) throw new Error('EditorStoreProvider is missing')
  return store
}

export function useEditor<T>(selector: (state: EditorStoreState) => T): T {
  return useStore(useEditorStore(), selector)
}
