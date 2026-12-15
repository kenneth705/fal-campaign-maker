import { useEffect, useRef, useState } from 'react'
import { clsx } from 'clsx'
import { Loader2, Send } from 'lucide-react'
import { Markdown } from '../../ui/Markdown'

// Shared chat surface: bubble transcript (Markdown for assistant turns),
// auto-scroll, and an Enter-to-send composer. The store owns the transcript
// and the optimistic append; this component only renders and collects input.
// Used by PlanningPanel and the onboarding interview stage.

export interface ChatThreadMessage {
  role: 'user' | 'assistant'
  text: string
  at: string
}

export interface ChatThreadProps {
  messages: readonly ChatThreadMessage[]
  /** A turn is in flight: shows the thinking row and disables send. */
  busy: boolean
  onSend: (text: string) => void
  placeholder: string
  /** aria-label for the composer textarea. */
  inputLabel: string
  busyLabel?: string
  /** Optional action row rendered under an assistant bubble (e.g. the
   *  onboarding Script stage's "Use this as the story" chip). */
  assistantExtra?: (message: ChatThreadMessage, index: number) => React.ReactNode
}

export function ChatThread({
  messages,
  busy,
  onSend,
  placeholder,
  inputLabel,
  busyLabel = 'thinking…',
  assistantExtra
}: ChatThreadProps) {
  const [message, setMessage] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages.length, busy])

  const send = () => {
    const text = message.trim()
    if (!text || busy) return
    setMessage('')
    onSend(text)
  }

  return (
    <>
      <div
        ref={scrollRef}
        className="glass-panel min-h-0 flex-1 space-y-3 overflow-y-auto p-4"
        aria-live="polite"
      >
        {messages.map((msg, i) => (
          <div
            key={`${msg.at}-${i}`}
            className={clsx('flex', msg.role === 'user' ? 'justify-end' : 'justify-start')}
          >
            <div
              className={clsx(
                'max-w-[85%] rounded-lg px-3 py-2 text-sm leading-relaxed',
                msg.role === 'user'
                  ? 'whitespace-pre-wrap bg-accent/20 text-neutral-100'
                  : 'bg-white/[0.06] text-neutral-200'
              )}
            >
              {msg.role === 'assistant' ? <Markdown text={msg.text} /> : msg.text}
              {msg.role === 'assistant' && assistantExtra?.(msg, i)}
            </div>
          </div>
        ))}
        {busy && (
          <div className="flex items-center gap-2 text-xs text-neutral-500">
            <Loader2 size={13} className="animate-spin text-accent" aria-hidden /> {busyLabel}
          </div>
        )}
      </div>

      <div className="mt-3 flex items-end gap-2">
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
          rows={2}
          placeholder={placeholder}
          aria-label={inputLabel}
          className="min-h-10 flex-1 resize-y rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm leading-relaxed placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
        />
        <button
          type="button"
          disabled={busy || !message.trim()}
          onClick={send}
          aria-label="Send"
          className="rounded-md bg-accent/90 p-2.5 text-white transition-colors hover:bg-accent disabled:opacity-40"
        >
          <Send size={15} aria-hidden />
        </button>
      </div>
    </>
  )
}
