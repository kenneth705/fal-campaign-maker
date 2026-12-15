import { ChatThread } from '../storyboard/ChatThread'
import { FilmBiblePanel } from './FilmBiblePanel'
import { useOnboardingStore } from './onboardingStore'

// Interview stage: the conversation (2/3) beside the live Film Bible (1/3).
// The transcript renders whole — earlier-stage messages keep the context
// visible when the user jumps back to the interview from a later stage.

export function InterviewStage({ projectId }: { projectId: string }) {
  const session = useOnboardingStore((s) => s.session)
  const turnBusy = useOnboardingStore((s) => s.turnBusy)
  const sendMessage = useOnboardingStore((s) => s.sendMessage)

  if (!session) return null

  return (
    <div className="flex min-h-0 flex-1 gap-4 p-6">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ChatThread
          messages={session.transcript}
          busy={turnBusy}
          onSend={(text) => void sendMessage(text)}
          placeholder="Answer, ask, or steer — this conversation shapes the whole film…"
          inputLabel="Interview reply"
          busyLabel="thinking about your film…"
        />
      </div>
      <FilmBiblePanel projectId={projectId} />
    </div>
  )
}
