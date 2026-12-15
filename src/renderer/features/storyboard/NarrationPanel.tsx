import { loadSpeechPreferences } from './speechPreferences'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Send } from 'lucide-react'
import { parseEditorDocument } from '@shared/editor/document'
import { ipc } from '../../lib/ipc'
import { Button, Field, Select, Sheet } from '../../ui/kit'
import { Markdown } from '../../ui/Markdown'
import { narrationRunKey, observeNarrationRun, useNarrationStore } from './narrationStore'
import { useSpeechOptions } from './useSpeechOptions'

interface Message {
  role: 'user' | 'assistant'
  content: string
}

interface NarrationPanelProps {
  projectId: string
  /** The LIVE project act id (not the draft act's own id). */
  actId: string
  actName: string
  onClose: () => void
}

const SAVE_DEBOUNCE_MS = 800

function saveFailureMessage(err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err)
  return `Narration session could not be saved: ${detail}`
}

/**
 * The act's Narration panel: talk through the narration with a writer that has
 * read the act, edit the draft, then speak it in a chosen voice and drop it on
 * the Film timeline's VO track at this act's marker.
 *
 * The transcript and draft are PERSISTED per act (narration_sessions) — closing
 * is safe, and reopening resumes the conversation.
 */
export function NarrationPanel({ projectId, actId, actName, onClose }: NarrationPanelProps) {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [narration, setNarration] = useState('')
  const [loaded, setLoaded] = useState(false)
  const { voices, options, error: optionsError } = useSpeechOptions(projectId)
  const [voiceId, setVoiceId] = useState('')
  const [presetVoice, setPresetVoice] = useState('')
  const [familyId, setFamilyId] = useState('')
  useEffect(() => {
    let active = true
    void loadSpeechPreferences(projectId)
      .then((preferences) => {
        if (!active) return
        setFamilyId(preferences.narrationFamilyId ?? '')
        setVoiceId(preferences.narrator?.startsWith('voice:') ? preferences.narrator.slice(6) : '')
        setPresetVoice(
          preferences.narrator?.startsWith('preset:') ? preferences.narrator.slice(7) : ''
        )
      })
      .catch((error: Error) => {
        if (active) setError(error.message)
      })
    return () => {
      active = false
    }
  }, [projectId])
  const [thinking, setThinking] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** A close is waiting on the final session save. */
  const [flushing, setFlushing] = useState(false)
  /** null = still checking; false = the Film timeline has no marker for this
   *  act yet, so there is nowhere to place the narration. */
  const [actOnTimeline, setActOnTimeline] = useState<boolean | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const runKey = narrationRunKey(projectId, actId)
  const run = useNarrationStore((s) => s.runs[runKey])
  const startNarration = useNarrationStore((s) => s.start)
  const generating =
    run?.phase === 'submitting' || run?.phase === 'generating' || run?.phase === 'placing'

  useEffect(() => observeNarrationRun(projectId, actId), [projectId, actId])

  // Resume the persisted session for this act, if there is one.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { session } = await ipc.getNarrationSession({ projectId, actId })
        if (cancelled) return
        if (session) {
          setMessages(session.transcript)
          setNarration(session.narration)
        }
      } catch {
        // A missing/unreadable session just starts fresh.
      } finally {
        if (!cancelled) setLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId, actId])

  // Persist the conversation as it evolves. Debounced; the close handler
  // flushes. Never write an empty session that was never started.
  const dirtyRef = useRef(false)
  /** Set once a close flush has failed: the next Close discards and leaves. */
  const discardOnCloseRef = useRef(false)
  useEffect(() => {
    if (!loaded || thinking) return
    if (messages.length === 0 && !narration.trim()) return
    dirtyRef.current = true
    // New content deserves a fresh attempt, even after a refused save.
    discardOnCloseRef.current = false
    const timer = window.setTimeout(() => {
      dirtyRef.current = false
      void ipc
        .saveNarrationSession({ projectId, actId, transcript: messages, narration })
        .catch((err: unknown) => {
          // A rejected save (write-side caps, a closed session) used to vanish
          // and take the transcript with it on close. Say so, and keep the
          // session dirty so the close flush retries.
          dirtyRef.current = true
          setError(saveFailureMessage(err))
        })
    }, SAVE_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [projectId, actId, messages, narration, loaded, thinking])

  const close = () => {
    if (flushing) return
    if (!dirtyRef.current) {
      onClose()
      return
    }
    // Flush before leaving, and DON'T leave if the write is refused — the
    // transcript only lives in this component until it lands.
    setFlushing(true)
    void (async () => {
      try {
        await ipc.saveNarrationSession({ projectId, actId, transcript: messages, narration })
        dirtyRef.current = false
        onClose()
      } catch (err) {
        discardOnCloseRef.current = true
        setFlushing(false)
        setError(
          `${saveFailureMessage(err)} Your draft is still here. Retry saving before closing.`
        )
      }
    })()
  }

  // Is this act actually on the Film timeline? Placement targets its act
  // marker, so without one Generate can only fail — disable it up front.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { documents } = await ipc.listEditorDocuments({ projectId })
        const film = documents.find((d) => d.scopeType === 'film')
        if (!film) {
          if (!cancelled) setActOnTimeline(false)
          return
        }
        const stored = await ipc.getEditorDocumentById({ projectId, documentId: film.id })
        const doc = parseEditorDocument(stored.body)
        const present = doc.timeline.markers.some((m) => m.kind === 'act' && m.refId === actId)
        if (!cancelled) setActOnTimeline(present)
      } catch {
        // Unknown — leave the button enabled; insertVoiceoverIntoEditor still
        // fails loudly with the same instruction if the marker is missing.
        if (!cancelled) setActOnTimeline(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId, actId])

  useEffect(() => {
    if (optionsError) setError(optionsError)
  }, [optionsError])
  useEffect(() => {
    setFamilyId((current) => current || (options[0]?.family.id ?? ''))
  }, [voices, options])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight })
  }, [messages, thinking])

  const send = async () => {
    const content = input.trim()
    if (!content || thinking) return
    const next = [...messages, { role: 'user' as const, content }]
    setMessages(next)
    setInput('')
    setThinking(true)
    setError(null)
    try {
      // Flush the visible editing baseline before the writer reads the session.
      // Autosave pauses while this turn is in flight.
      await ipc.saveNarrationSession({ projectId, actId, transcript: next, narration })
      const { reply, narration: drafted } = await ipc.voiceoverChat({
        projectId,
        actId,
        messages: next
      })
      setMessages([...next, { role: 'assistant', content: reply }])
      if (drafted) setNarration(drafted)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setThinking(false)
    }
  }

  const generate = async () => {
    const text = narration.trim()
    const option = options.find((o) => o.family.id === familyId)
    if (!text || !option) return
    const usingLibrary = Boolean(voiceId) && option.sample
    if (usingLibrary ? !voiceId : !presetVoice) return
    setError(null)
    try {
      await ipc.setSpeechPreferences({
        projectId,
        patch: {
          narrationFamilyId: familyId,
          narrator: usingLibrary ? `voice:${voiceId}` : `preset:${presetVoice}`
        }
      })
      await startNarration({
        projectId,
        actId,
        actName,
        text,
        familyId,
        ...(usingLibrary ? { voiceId } : { presetVoice })
      })
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    }
  }

  const selected = options.find((o) => o.family.id === familyId)
  // Reset the stock-voice pick when switching models: voice names are not
  // shared between providers ("Hank" is an Inworld voice, not an ElevenLabs one).
  useEffect(() => {
    setPresetVoice((current) => (selected?.presets.includes(current) ? current : ''))
  }, [familyId, selected])

  const wordCount = useMemo(() => narration.trim().split(/\s+/).filter(Boolean).length, [narration])
  const generateBlocked = actOnTimeline === false

  return (
    <Sheet
      title={`Narration — ${actName}`}
      onClose={close}
      width="lg"
      dismissable
      showClose
      footer={
        <>
          {generating ? (
            <span className="mr-auto self-center text-xs text-amber-300/90">
              Generating narration — it will be placed on the timeline when done.
            </span>
          ) : (
            generateBlocked && (
              <span className="mr-auto self-center text-xs text-amber-300/90">
                Sync this act to the Film timeline first (the Sync chip on the Storyboard toolbar).
              </span>
            )
          )}
          <Button size="sm" onClick={close} disabled={flushing}>
            Close
          </Button>
          <Button
            size="sm"
            variant="primary"
            busy={generating}
            disabled={
              generateBlocked || !narration.trim() || !selected || (!voiceId && !presetVoice)
            }
            onClick={() => void generate()}
          >
            {generating ? 'Working…' : 'Generate & place on timeline'}
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        <div ref={scrollRef} className="-mx-1 min-h-32 flex-1 overflow-y-auto px-1">
          {loaded && messages.length === 0 && (
            <p className="py-8 text-center text-sm text-neutral-500">
              Say what you want the narration to do — whose head we’re in, what it should carry. The
              writer has read this act’s scenes, clips and dialogue.
            </p>
          )}
          {messages.map((message, index) => (
            <div
              key={index}
              className={
                message.role === 'user'
                  ? 'mb-3 ml-auto max-w-[80%] rounded-lg bg-white/[0.08] px-3 py-2 text-sm'
                  : 'mb-3 max-w-[90%] text-sm text-neutral-300'
              }
            >
              {message.role === 'user' ? message.content : <Markdown text={message.content} />}
            </div>
          ))}
          {thinking && <p className="text-sm text-neutral-500">Writing…</p>}
        </div>

        <div className="mt-2 flex gap-2">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
            placeholder="Talk to the writer…"
            aria-label="Message the narration writer"
            className="hairline flex-1 rounded-md bg-black/30 px-3 py-2 text-sm placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
          />
          <Button
            size="sm"
            onClick={() => void send()}
            disabled={thinking || !input.trim()}
            icon={<Send size={14} aria-hidden />}
            aria-label="Send"
          />
        </div>

        <div className="mt-4 border-t border-white/[0.06] pt-3">
          <label className="text-xs text-neutral-400" htmlFor="narration-text">
            Narration to speak{' '}
            {wordCount > 0 && `· ${wordCount} words, ~${Math.round((wordCount / 150) * 60)}s`}
          </label>
          <textarea
            id="narration-text"
            value={narration}
            onChange={(e) => setNarration(e.target.value)}
            rows={3}
            placeholder="The writer’s draft lands here — edit it freely before generating."
            className="hairline mt-1 w-full rounded-md bg-black/30 px-3 py-2 text-sm placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
          />
          <div className="mt-3 flex gap-3">
            {/* Which voice picker you get depends on the model: a sample-capable
                model can clone a Library voice, the others only offer their own. */}
            <Field label="Narrator voice" className="flex-1">
              <Select
                value={voiceId ? `voice:${voiceId}` : presetVoice ? `preset:${presetVoice}` : ''}
                onChange={(event) => {
                  const value = event.target.value
                  setVoiceId(value.startsWith('voice:') ? value.slice(6) : '')
                  setPresetVoice(value.startsWith('preset:') ? value.slice(7) : '')
                }}
              >
                <option value="">Choose a narrator</option>
                {selected?.sample &&
                  voices.map(({ voice }) => (
                    <option key={voice.id} value={`voice:${voice.id}`}>
                      {voice.name}
                    </option>
                  ))}
                {selected?.presets.map((preset) => (
                  <option key={preset} value={`preset:${preset}`}>
                    {preset} (stock)
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Speech model" className="flex-1">
              <Select value={familyId} onChange={(e) => setFamilyId(e.target.value)}>
                {options.length === 0 && <option value="">No speech model available</option>}
                {options.map(({ family, sample }) => (
                  <option key={family.id} value={family.id}>
                    {family.displayName}
                    {sample ? '' : ' (own voices)'}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Button
            size="sm"
            disabled={recovering || generating}
            onClick={() => {
              setRecovering(true)
              void useNarrationStore
                .getState()
                .placePending(projectId)
                .catch((error: Error) => setError(error.message))
                .finally(() => setRecovering(false))
            }}
          >
            {recovering ? 'Recovering…' : 'Place pending narration'}
          </Button>
          {run?.status && <p className="mt-2 text-xs text-neutral-400">{run.status}</p>}
          {(error || run?.error) && (
            <p className="mt-2 text-xs text-red-400" role="alert">
              {error || run?.error}
            </p>
          )}
        </div>
      </div>
    </Sheet>
  )
}
