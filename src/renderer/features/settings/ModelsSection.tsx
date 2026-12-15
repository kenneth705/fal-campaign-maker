import { useCallback, useEffect, useMemo, useState } from 'react'
import { Star, RefreshCw, ChevronDown, ChevronRight, Plus, Trash2, Loader2 } from 'lucide-react'
import { clsx } from 'clsx'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { MAX_PROMPT_GUIDE_CHARS } from '@shared/catalog/prompt-guides'
import { ipc } from '../../lib/ipc'
import { ConfirmDialog } from '../../ui/Dialog'
import { Button, Dialog } from '../../ui/kit'

// Universal model catalog management (spec §4.5, §7): families with
// enable/favorite/concurrency, per-endpoint status + validation, refresh,
// and a raw schema/mapping inspector for unusual endpoints.

const STATUS_STYLE: Record<string, string> = {
  active: 'bg-emerald-500/15 text-emerald-300',
  deprecated: 'bg-amber-500/15 text-amber-300',
  unavailable: 'bg-neutral-500/15 text-neutral-400',
  'invalid-mapping': 'bg-red-500/15 text-red-300'
}

export function ModelsSection() {
  const [families, setFamilies] = useState<FamilyWithEndpoints[] | null>(null)
  const [mediaFilter, setMediaFilter] = useState<'all' | 'video' | 'image' | 'audio'>('all')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState<string | null>(null)
  const [schemaView, setSchemaView] = useState<{ endpointId: string; json: string } | null>(null)
  const [addLoraOpen, setAddLoraOpen] = useState(false)
  const [removeLora, setRemoveLora] = useState<FamilyWithEndpoints | null>(null)

  const refresh = useCallback(async () => {
    const { families } = await ipc.listModelFamilies()
    setFamilies(families)
  }, [])

  useEffect(() => {
    refresh().catch((err: Error) => setError(err.message))
  }, [refresh])

  const visible = useMemo(() => {
    if (!families) return []
    const filtered =
      mediaFilter === 'all' ? families : families.filter((f) => f.mediaType === mediaFilter)
    return [...filtered].sort(
      (a, b) =>
        Number(b.favorite) - Number(a.favorite) || a.displayName.localeCompare(b.displayName)
    )
  }, [families, mediaFilter])

  const act = async (fn: () => Promise<unknown>) => {
    setError(null)
    try {
      await fn()
      await refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <section aria-labelledby="models-heading" className="space-y-4">
      <div className="flex items-center gap-3">
        <h2 id="models-heading" className="text-lg font-medium">
          Models
        </h2>
        <button
          type="button"
          onClick={() => setAddLoraOpen(true)}
          title="Add your own trained LoRA as a selectable model — weights URL + trigger phrase riding an existing endpoint"
          className="flex items-center gap-1 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06]"
        >
          <Plus size={12} aria-hidden /> Add LoRA style…
        </button>
        <div className="ml-auto flex gap-1">
          {(['all', 'video', 'image', 'audio'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMediaFilter(m)}
              className={clsx(
                'rounded-md px-3 py-1 text-sm capitalize transition-colors',
                mediaFilter === m
                  ? 'glass-panel-raised text-white'
                  : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white'
              )}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}

      {families === null ? (
        <p className="text-sm text-neutral-500">Loading catalog…</p>
      ) : (
        <ul className="space-y-1.5">
          {visible.map((family) => {
            const endpoints = family.endpoints
            const isOpen = expanded === family.id
            const worstStatus = endpoints.some((e) => e.status === 'invalid-mapping')
              ? 'invalid-mapping'
              : endpoints.every((e) => e.status !== 'active')
                ? 'unavailable'
                : 'active'
            return (
              <li key={family.id} className="glass-panel">
                <div className="flex items-center gap-2 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => setExpanded(isOpen ? null : family.id)}
                    aria-expanded={isOpen}
                    aria-label={`Toggle ${family.displayName}`}
                    className="text-neutral-500 hover:text-white"
                  >
                    {isOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                  </button>
                  <button
                    type="button"
                    onClick={() => void act(() => ipc.setFamilyFavorite({ familyId: family.id, favorite: !family.favorite }))}
                    aria-label={family.favorite ? 'Unfavorite' : 'Favorite'}
                    className={family.favorite ? 'text-amber-300' : 'text-neutral-600 hover:text-neutral-300'}
                  >
                    <Star size={14} fill={family.favorite ? 'currentColor' : 'none'} aria-hidden />
                  </button>
                  <span className={clsx('text-sm', !family.enabled && 'text-neutral-500 line-through')}>
                    {family.displayName}
                  </span>
                  {family.loraConfig ? (
                    <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-purple-300">
                      LoRA
                    </span>
                  ) : (
                    <span className={clsx('rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide', STATUS_STYLE[worstStatus])}>
                      {worstStatus}
                    </span>
                  )}
                  <span className="text-[11px] uppercase tracking-wide text-neutral-600">{family.mediaType}</span>
                  <div className="ml-auto flex items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs text-neutral-500">
                      concurrency
                      <select
                        value={family.defaultConcurrency ?? ''}
                        onChange={(e) =>
                          void act(() =>
                            ipc.setFamilyConcurrency({
                              familyId: family.id,
                              concurrency: e.target.value === '' ? null : Number(e.target.value)
                            })
                          )
                        }
                        aria-label={`${family.displayName} concurrency`}
                        className="rounded border border-white/[0.08] bg-white/[0.06] px-1 py-0.5 text-xs [&>option]:bg-neutral-900"
                      >
                        <option value="">default</option>
                        {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-neutral-500">
                      <input
                        type="checkbox"
                        checked={family.enabled}
                        onChange={(e) => void act(() => ipc.setFamilyEnabled({ familyId: family.id, enabled: e.target.checked }))}
                        aria-label={`${family.displayName} enabled`}
                      />
                      enabled
                    </label>
                    {family.loraConfig && (
                      <button
                        type="button"
                        onClick={() => setRemoveLora(family)}
                        aria-label={`Remove ${family.displayName}`}
                        title="Remove this LoRA style"
                        className="text-neutral-600 transition-colors hover:text-red-400"
                      >
                        <Trash2 size={13} aria-hidden />
                      </button>
                    )}
                  </div>
                </div>
                {isOpen && family.loraConfig && (
                  <div className="space-y-1 border-t border-white/[0.06] px-3 py-2 font-meta text-xs text-neutral-500">
                    <p>
                      rides <span className="text-neutral-300">{Object.values(family.loraConfig.endpoints)[0]}</span>
                      {' · '}scale {family.loraConfig.scale}
                    </p>
                    {family.loraConfig.triggerPhrase && (
                      <p>
                        trigger <span className="text-neutral-300">“{family.loraConfig.triggerPhrase}”</span>{' '}
                        replaces the project style layer
                      </p>
                    )}
                    <p className="truncate" title={family.loraConfig.path}>
                      weights <span className="text-neutral-400">{family.loraConfig.path}</span>
                    </p>
                  </div>
                )}
                {isOpen && family.mediaType !== 'audio' && (
                  <PromptGuideEditor
                    key={`${family.id}:${String(family.promptGuideCustom)}`}
                    family={family}
                    onSave={(guide) =>
                      void act(() => ipc.setFamilyPromptGuide({ familyId: family.id, guide }))
                    }
                  />
                )}
                {isOpen && (
                  <ul className="border-t border-white/[0.06] px-3 py-2">
                    {endpoints.map((ep) => (
                      <li key={ep.endpointId} className="flex items-center gap-2 py-1 font-meta text-xs">
                        <span className={clsx('rounded px-1.5 py-0.5 text-[10px] uppercase', STATUS_STYLE[ep.status] ?? STATUS_STYLE['unavailable'])}>
                          {ep.status}
                        </span>
                        <span className="text-neutral-300">{ep.endpointId}</span>
                        <span className="text-neutral-600">{ep.capability}</span>
                        {ep.unmappedRequired?.length > 0 && (
                          <span className="text-red-400">missing: {ep.unmappedRequired.join(', ')}</span>
                        )}
                        <div className="ml-auto flex gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              void ipc
                                .getEndpointSchema({ endpointId: ep.endpointId })
                                .then(({ schemaJson }) =>
                                  setSchemaView({ endpointId: ep.endpointId, json: schemaJson })
                                )
                                .catch((err: Error) => setError(err.message))
                            }
                            className="text-neutral-500 hover:text-white"
                          >
                            schema
                          </button>
                          <button
                            type="button"
                            disabled={refreshing === ep.endpointId}
                            onClick={() => {
                              setRefreshing(ep.endpointId)
                              void act(() => ipc.refreshEndpoint({ endpointId: ep.endpointId })).finally(() =>
                                setRefreshing(null)
                              )
                            }}
                            className="flex items-center gap-1 text-neutral-500 hover:text-white disabled:opacity-50"
                          >
                            <RefreshCw size={11} className={refreshing === ep.endpointId ? 'animate-spin' : ''} aria-hidden />
                            refresh
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {addLoraOpen && (
        <AddLoraDialog
          onClose={() => setAddLoraOpen(false)}
          onAdded={() => {
            setAddLoraOpen(false)
            void refresh().catch((err: Error) => setError(err.message))
          }}
        />
      )}

      {removeLora && (
        <ConfirmDialog
          title="Remove this LoRA style?"
          body={`"${removeLora.displayName}" disappears from every model picker. Anything already set to it will say "model not found" until you pick another model — generated media is untouched.`}
          confirmLabel="Remove"
          danger
          onConfirm={() => {
            const familyId = removeLora.id
            setRemoveLora(null)
            void act(() => ipc.removeCustomLora({ familyId }))
          }}
          onCancel={() => setRemoveLora(null)}
        />
      )}

      {schemaView && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-8"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setSchemaView(null)
          }}
        >
          <div className="glass-panel-raised flex max-h-full w-full max-w-3xl flex-col p-4">
            <p className="mb-2 font-meta text-xs text-neutral-400">{schemaView.endpointId}</p>
            <pre className="min-h-0 flex-1 overflow-auto rounded bg-black/50 p-3 font-meta text-[11px] leading-relaxed text-neutral-300">
              {JSON.stringify(JSON.parse(schemaView.json), null, 2)}
            </pre>
          </div>
        </div>
      )}
    </section>
  )
}

// Bring-your-own-LoRA: name + weights URL + trigger phrase riding one of the
// catalog's LoRA-capable endpoints. Mints an enabled family that shows up in
// every model picker; the trigger replaces the project style layer at
// generation time (prose style on top of a style LoRA double-applies the look).
function AddLoraDialog({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [targets, setTargets] = useState<
    Array<{ endpointId: string; capability: string; status: string; baseFamilyName: string }> | null
  >(null)
  const [name, setName] = useState('')
  const [weightsUrl, setWeightsUrl] = useState('')
  const [triggerPhrase, setTriggerPhrase] = useState('')
  const [scale, setScale] = useState('1')
  const [endpointId, setEndpointId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ipc
      .listLoraTargets()
      .then(({ targets }) => {
        if (cancelled) return
        setTargets(targets)
        const first = targets.find((t) => t.status === 'active') ?? targets[0]
        if (first) setEndpointId(first.endpointId)
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const numericScale = Number(scale)
  const canSubmit =
    name.trim() !== '' &&
    weightsUrl.trim().startsWith('http') &&
    endpointId !== '' &&
    Number.isFinite(numericScale) &&
    numericScale > 0

  const submit = async () => {
    if (!canSubmit || busy) return
    setBusy(true)
    setError(null)
    try {
      await ipc.addCustomLora({
        name: name.trim(),
        weightsUrl: weightsUrl.trim(),
        scale: numericScale,
        triggerPhrase: triggerPhrase.trim() || null,
        endpointId
      })
      onAdded()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  const inputCls =
    'w-full rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none'

  return (
    <Dialog
      title="Add LoRA style"
      onClose={onClose}
      size="md"
      dismissable={!busy}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || !canSubmit} onClick={() => void submit()}>
            {busy && <Loader2 size={13} className="animate-spin" aria-hidden />}
            Add LoRA
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-neutral-400">
          A LoRA you trained (e.g. with a fal trainer) becomes a selectable model. It generates
          through the base endpoint it was trained for, with your weights riding along.
        </p>
        <label className="block">
          <span className="mb-1 block font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Name
          </span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="My film-noir look"
            className={inputCls}
          />
        </label>
        <label className="block">
          <span className="mb-1 block font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Weights URL (.safetensors)
          </span>
          <input
            type="url"
            value={weightsUrl}
            onChange={(e) => setWeightsUrl(e.target.value)}
            placeholder="https://…/lora_weights.safetensors"
            className={inputCls}
          />
        </label>
        <label className="block">
          <span className="mb-1 block font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Target endpoint (what the LoRA was trained for)
          </span>
          {targets === null ? (
            <p className="text-xs text-neutral-500">Loading LoRA-capable endpoints…</p>
          ) : targets.length === 0 ? (
            <p className="text-xs text-amber-400" role="alert">
              No catalog endpoint declares a LoRA input.
            </p>
          ) : (
            <select
              value={endpointId}
              onChange={(e) => setEndpointId(e.target.value)}
              className={clsx(inputCls, '[&>option]:bg-neutral-900')}
            >
              {targets.map((t) => (
                <option key={t.endpointId} value={t.endpointId}>
                  {t.endpointId} — {t.baseFamilyName} ({t.capability}
                  {t.status !== 'active' ? `, ${t.status}` : ''})
                </option>
              ))}
            </select>
          )}
        </label>
        <div className="flex gap-3">
          <label className="block min-w-0 flex-1">
            <span className="mb-1 block font-meta text-[10px] uppercase tracking-wide text-neutral-500">
              Trigger phrase (optional)
            </span>
            <input
              type="text"
              value={triggerPhrase}
              onChange={(e) => setTriggerPhrase(e.target.value)}
              placeholder="mystyle look."
              className={inputCls}
            />
          </label>
          <label className="block w-24">
            <span className="mb-1 block font-meta text-[10px] uppercase tracking-wide text-neutral-500">
              Scale
            </span>
            <input
              type="number"
              min="0.05"
              max="4"
              step="0.05"
              value={scale}
              onChange={(e) => setScale(e.target.value)}
              className={inputCls}
            />
          </label>
        </div>
        <p className="font-meta text-[10px] leading-relaxed text-neutral-600">
          The trigger phrase replaces your project’s style prompt whenever this model is used —
          prose style on top of a style LoRA double-applies the look. Leave it empty for
          subject/character LoRAs.
        </p>
        {error && (
          <p className="rounded-md bg-red-950/50 px-2 py-1.5 text-[11px] leading-snug text-red-300" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  )
}

// Per-family prompting guide: how the storyboard LLM should author prompts for
// this model. Shows the EFFECTIVE guide (user override ?? shipped default);
// saving stores an override, Reset returns to the shipped default. The `key`
// on the call site remounts this when the custom flag flips so defaultValue
// re-seeds.
function PromptGuideEditor({
  family,
  onSave
}: {
  family: FamilyWithEndpoints
  onSave: (guide: string | null) => void
}) {
  const [value, setValue] = useState(family.promptGuide ?? '')
  return (
    <div className="border-t border-white/[0.06] px-3 py-2">
      <div className="mb-1 flex items-center gap-2">
        <span className="font-meta text-[10px] uppercase tracking-wide text-neutral-500">
          Prompting guide
        </span>
        {family.promptGuideCustom ? (
          <>
            <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-accent">
              customized
            </span>
            <button
              type="button"
              onClick={() => onSave(null)}
              className="text-[11px] text-neutral-500 transition-colors hover:text-white"
            >
              Reset to default
            </button>
          </>
        ) : (
          family.promptGuide && (
            <span className="text-[10px] text-neutral-600">shipped default — edit to customize</span>
          )
        )}
      </div>
      <textarea
        value={value}
        rows={5}
        maxLength={MAX_PROMPT_GUIDE_CHARS}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          if (value !== (family.promptGuide ?? '')) onSave(value)
        }}
        aria-label={`${family.displayName} prompting guide`}
        placeholder="How should storyboard breakdowns write prompts for this model? Structure, vocabulary, camera language, what to avoid…"
        className="w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-xs leading-relaxed text-neutral-300 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
      />
      <p className="mt-0.5 font-meta text-[10px] text-neutral-600">
        Injected into storyboard breakdowns when this model is the video/image target.
      </p>
    </div>
  )
}
