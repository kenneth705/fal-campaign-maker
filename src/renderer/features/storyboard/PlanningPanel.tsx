import { useEffect, useState } from 'react'
import { ArrowRight, X } from 'lucide-react'
import { ipc } from '../../lib/ipc'
import { ChatThread } from './ChatThread'
import { useStoryboardStore } from './storyboardStore'

// Pre-breakdown planning conversation: the model confirms the target video
// model, diagnoses the story like a script editor, shows an example prompt,
// asks questions, and the user steers before anything generates.

export function PlanningPanel() {
  const planning = useStoryboardStore((s) => s.planning)
  const busy = useStoryboardStore((s) => s.planningBusy)
  const sendPlanningMessage = useStoryboardStore((s) => s.sendPlanningMessage)
  const discardPlanning = useStoryboardStore((s) => s.discardPlanning)
  const breakdownFromPlanning = useStoryboardStore((s) => s.breakdownFromPlanning)
  const [videoFamilyName, setVideoFamilyName] = useState<string | null>(null)

  const videoFamilyId = planning?.videoFamilyId ?? null
  useEffect(() => {
    if (!videoFamilyId) {
      setVideoFamilyName(null)
      return
    }
    let cancelled = false
    void ipc.listModelFamilies().then(({ families }) => {
      if (cancelled) return
      setVideoFamilyName(families.find((f) => f.id === videoFamilyId)?.displayName ?? null)
    })
    return () => {
      cancelled = true
    }
  }, [videoFamilyId])

  if (!planning) return null

  return (
    <div className="mx-auto flex h-full w-full max-w-3xl flex-col p-6">
      <div className="mb-3 flex items-center gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-medium text-neutral-100">Planning the breakdown</h1>
          <p className="truncate text-xs text-neutral-500">
            {planning.modelId}
            {videoFamilyName ? ` · rendering on ${videoFamilyName}` : ''} · answer its questions or
            give directions, then break it down
          </p>
        </div>
        <button
          type="button"
          onClick={() => void discardPlanning()}
          className="ml-auto flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-xs text-neutral-500 transition-colors hover:text-red-400"
        >
          <X size={12} aria-hidden /> Cancel planning
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void breakdownFromPlanning()}
          className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent/90 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-accent disabled:opacity-50"
        >
          Break it down <ArrowRight size={14} aria-hidden />
        </button>
      </div>

      <ChatThread
        messages={planning.transcript}
        busy={busy}
        onSend={(text) => void sendPlanningMessage(text)}
        placeholder="Answer its questions or give directions — e.g. “The stranger in Act 1 is Rabbit, not a new character.”"
        inputLabel="Planning reply"
      />
    </div>
  )
}
