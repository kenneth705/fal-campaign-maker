import { create } from 'zustand'

// A landed take that is LONGER than what's placed must not silently rewrite
// the timeline: the landing handler parks here and awaits the user's call.
// Module store (not editor-store state) so the promise survives the store's
// applyExternal churn; EditorV2View renders the dialog and settles it.

export type TakeDecisionChoice = 'update' | 'manual'

export interface PendingTakeDecision {
  slotId: string
  clipName: string | null
  deltaSeconds: number
  resolve: (choice: TakeDecisionChoice) => void
}

interface TakeDecisionState {
  pending: PendingTakeDecision | null
  ask: (input: Omit<PendingTakeDecision, 'resolve'>) => Promise<TakeDecisionChoice>
  settle: (choice: TakeDecisionChoice) => void
}

export const useTakeDecisionStore = create<TakeDecisionState>((set, get) => ({
  pending: null,

  ask: (input) =>
    new Promise((resolve) => {
      set({ pending: { ...input, resolve } })
    }),

  settle: (choice) => {
    const { pending } = get()
    set({ pending: null })
    pending?.resolve(choice)
  }
}))
