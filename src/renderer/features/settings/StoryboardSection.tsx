import { useCallback, useEffect, useRef, useState } from 'react'
import { MAX_SCREENWRITING_GUIDANCE_CHARS } from '@shared/domain/storyboard'
import { ipc } from '../../lib/ipc'

// Global screenwriting guidance: craft knowledge (how to divide a story into
// acts/scenes/clips) injected into every storyboard planning conversation and
// breakdown. One knowledge base for all projects — paste in whatever helps
// (notes from screenwriting references, house rules, shot conventions).

export function StoryboardSection() {
  const [value, setValue] = useState<string | null>(null)
  const [saved, setSaved] = useState('')
  const [isCustom, setIsCustom] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Every edit and every save starts a new "generation"; an in-flight read only
  // applies while it is still the newest one. Without it a load resolving after
  // the user retyped overwrote the newer text — and `setSaved` made that loss
  // permanent (the next blur saw no change to save).
  const requestRef = useRef(0)

  const load = useCallback(async () => {
    const request = ++requestRef.current
    const { guidance, isCustom } = await ipc.getScreenwritingGuidance()
    if (requestRef.current !== request) return
    setValue(guidance)
    setSaved(guidance)
    setIsCustom(isCustom)
  }, [])

  useEffect(() => {
    load().catch((err: Error) => setError(err.message))
  }, [load])

  const save = async (guidance: string | null) => {
    setError(null)
    setStatus(null)
    const request = ++requestRef.current
    try {
      await ipc.setScreenwritingGuidance({ guidance })
      // Typed again while the write was in flight: the text on screen is newer
      // than anything we could read back, so leave it alone — and don't claim
      // it was saved.
      if (requestRef.current !== request) return
      await load()
      setStatus(guidance === null ? 'Reset to the shipped default.' : 'Saved.')
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <section aria-labelledby="storyboard-settings-heading" className="space-y-4">
      <div className="flex items-center gap-3">
        <h2 id="storyboard-settings-heading" className="text-lg font-medium">
          Storyboard
        </h2>
        {isCustom ? (
          <>
            <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-accent">
              customized
            </span>
            <button
              type="button"
              onClick={() => void save(null)}
              className="text-xs text-neutral-500 transition-colors hover:text-white"
            >
              Reset to default
            </button>
          </>
        ) : (
          <span className="text-xs text-neutral-600">shipped default — edit to customize</span>
        )}
      </div>

      <div>
        <h3 className="mb-1 text-sm text-neutral-200">Screenwriting guidance</h3>
        <p className="mb-2 text-xs leading-relaxed text-neutral-500">
          Craft knowledge for dividing a story into acts, scenes, and clips. It is injected into
          every storyboard planning conversation and breakdown, across all projects — paste in
          notes from screenwriting references, house style rules, or shot conventions. Per-model
          prompting guides live under Models.
        </p>
        {value === null ? (
          <p className="text-sm text-neutral-500">Loading…</p>
        ) : (
          <textarea
            value={value}
            rows={18}
            maxLength={MAX_SCREENWRITING_GUIDANCE_CHARS}
            onChange={(e) => {
              // Invalidates any read still in flight — what is on screen wins.
              requestRef.current += 1
              setValue(e.target.value)
            }}
            onBlur={() => {
              if (value !== saved) void save(value)
            }}
            aria-label="Screenwriting guidance"
            className="w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-sm leading-relaxed text-neutral-200 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
          />
        )}
        <p className="mt-1 font-meta text-[10px] text-neutral-600">
          {value !== null &&
            `${value.length.toLocaleString()} / ${MAX_SCREENWRITING_GUIDANCE_CHARS.toLocaleString()} characters · saves when you click away`}
        </p>
      </div>

      {status && (
        <p className="text-xs text-emerald-400" role="status">
          {status}
        </p>
      )}
      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
