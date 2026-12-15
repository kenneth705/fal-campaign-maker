import { useEffect, useState } from 'react'
import { ArrowRight, BookOpen, Check, Circle, Loader2, Sparkles, X } from 'lucide-react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import type { FilmBible } from '@shared/domain/onboarding'
import { ipc } from '../../lib/ipc'
import { ConfirmDialog } from '../../ui/Dialog'
import { Select, toast } from '../../ui/kit'
import { useProjectStore } from '../project/projectStore'
import { patchLayerDefaults } from '../project/layerDefaults'
import { useOnboardingStore } from './onboardingStore'

// The live Film Bible: fills in as the interview lands decisions, every field
// is click-to-edit (blur commit via bible.update), themes arrive as keep/dismiss
// chips, and the production-settings foot writes PROJECT defaults through the
// same patchLayerDefaults chain as SetupChecklist. Fields the user hand-edited
// carry a "yours" marker (renderer pref — main has no pinning yet).

type EditableKey = Exclude<keyof FilmBible, 'videoFamilyId' | 'imageFamilyId' | 'themes' | 'styleKeywords'>

const FIELDS: { key: EditableKey; label: string; multiline?: boolean }[] = [
  { key: 'genre', label: 'Genre' },
  { key: 'audience', label: 'Audience' },
  { key: 'tone', label: 'Tone' },
  { key: 'visualStyle', label: 'Visual style', multiline: true },
  { key: 'aspectRatio', label: 'Aspect ratio' },
  { key: 'targetDurationSeconds', label: 'Target length (s)' }
]

export function FilmBiblePanel({ projectId }: { projectId: string }) {
  const session = useOnboardingStore((s) => s.session)
  const finishBusy = useOnboardingStore((s) => s.finishBusy)
  const applyBusy = useOnboardingStore((s) => s.applyBusy)
  const editedKeys = useOnboardingStore((s) => s.editedBibleKeys)
  const finishInterview = useOnboardingStore((s) => s.finishInterview)
  const applyBible = useOnboardingStore((s) => s.applyBible)
  const updateBible = useOnboardingStore((s) => s.updateBible)
  const markBibleEdited = useOnboardingStore((s) => s.markBibleEdited)
  const advanceStage = useOnboardingStore((s) => s.advanceStage)
  const snapshot = useProjectStore((s) => s.snapshot)

  const [families, setFamilies] = useState<FamilyWithEndpoints[]>([])
  const [confirmOverwrite, setConfirmOverwrite] = useState(false)

  useEffect(() => {
    let cancelled = false
    void ipc.listModelFamilies().then(({ families }) => {
      if (cancelled) return
      setFamilies(
        families
          .filter((f) => f.enabled)
          .sort(
            (a, b) =>
              Number(b.favorite) - Number(a.favorite) || a.displayName.localeCompare(b.displayName)
          )
      )
    })
    return () => {
      cancelled = true
    }
  }, [projectId])

  if (!session) return null
  const bible = session.state.filmBible
  const applied = session.state.bibleAppliedAt

  const commitField = (key: EditableKey, raw: string) => {
    const current = bible?.[key]
    let value: string | number | null
    if (key === 'targetDurationSeconds') {
      const n = Number(raw)
      value = raw.trim() === '' || !Number.isFinite(n) || n <= 0 ? null : n
    } else if (key === 'aspectRatio') {
      value = raw.trim() === '' ? null : raw.trim()
    } else {
      value = raw
    }
    if (value === (current ?? (typeof value === 'string' ? '' : null))) return
    markBibleEdited(key)
    void updateBible({ [key]: value } as Partial<FilmBible>)
  }

  const dismissTheme = (theme: string) => {
    if (!bible) return
    void updateBible({ themes: bible.themes.filter((t) => t !== theme) })
  }

  const apply = async (overwrite: boolean) => {
    const result = await applyBible(overwrite)
    if (result === 'conflict') setConfirmOverwrite(true)
    if (result === 'ok') toast({ title: 'Film bible applied to the project', tone: 'success' })
  }

  const defaults = snapshot?.project.defaultSettings ?? {}
  const setDefault = (key: 'imageModelFamilyId' | 'videoModelFamilyId', value: string | null) =>
    void patchLayerDefaults('project', projectId, defaults, { [key]: value ?? undefined })

  return (
    <aside className="glass-panel flex min-h-0 w-[340px] shrink-0 flex-col overflow-y-auto p-4">
      <div className="mb-3 flex items-center gap-2">
        <BookOpen size={15} className="text-accent" aria-hidden />
        <h2 className="text-sm font-medium text-neutral-200">Film bible</h2>
        {applied && (
          <span
            className="ml-auto flex items-center gap-1 font-meta text-[10px] text-emerald-400"
            title={`Applied ${new Date(applied).toLocaleString()}`}
          >
            <Check size={11} aria-hidden /> applied
          </span>
        )}
      </div>

      {!bible && (
        <p className="mb-3 text-xs leading-relaxed text-neutral-500">
          Decisions land here as the interview settles them. When you&rsquo;ve covered the ground,
          wrap up and I&rsquo;ll draft the bible from the whole conversation.
        </p>
      )}

      <dl className="space-y-2">
        {FIELDS.map(({ key, label, multiline }) => (
          <BibleField
            key={key}
            label={label}
            value={fieldText(bible, key)}
            filled={fieldFilled(bible, key)}
            yours={editedKeys.includes(key)}
            multiline={multiline}
            onCommit={(raw) => commitField(key, raw)}
          />
        ))}
      </dl>

      {bible && bible.themes.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Noticed in your story
          </p>
          <div className="flex flex-wrap gap-1.5">
            {bible.themes.map((theme) => (
              <span
                key={theme}
                className="flex items-center gap-1 rounded-full border border-accent/30 bg-accent/[0.08] px-2 py-0.5 text-xs text-neutral-200"
              >
                {theme}
                <button
                  type="button"
                  onClick={() => dismissTheme(theme)}
                  aria-label={`Dismiss theme: ${theme}`}
                  className="text-neutral-500 transition-colors hover:text-neutral-200"
                >
                  <X size={11} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {bible && bible.styleKeywords.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Style keywords
          </p>
          <div className="flex flex-wrap gap-1.5">
            {bible.styleKeywords.map((kw) => (
              <span
                key={kw}
                className="rounded-full bg-white/[0.06] px-2 py-0.5 text-xs text-neutral-300"
              >
                {kw}
              </span>
            ))}
          </div>
        </div>
      )}

      {bible && bible.significantObjects.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Significant objects
          </p>
          <ul className="space-y-1.5">
            {bible.significantObjects.map((obj) => (
              <li key={obj.name} className="text-xs leading-relaxed">
                <span className="font-medium text-neutral-200">{obj.name}</span>
                {obj.ownerName && (
                  <span className="font-meta text-[10px] text-neutral-500"> · {obj.ownerName}’s</span>
                )}
                <span className="block text-neutral-500">{obj.description}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {bible?.notes && (
        <p className="mt-3 border-l-2 border-white/[0.08] pl-2 text-[11px] leading-relaxed text-neutral-500">
          {bible.notes}
        </p>
      )}

      <div className="mt-4 border-t border-white/[0.06] pt-3">
        <p className="mb-2 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
          Production settings
        </p>
        <div className="flex flex-col gap-2">
          <label className="flex items-center justify-between gap-2 text-xs text-neutral-400">
            Image model
            <Select
              value={defaults.imageModelFamilyId ?? ''}
              onChange={(e) => setDefault('imageModelFamilyId', e.target.value || null)}
              aria-label="Default image model"
              className="w-44"
            >
              <option value="">not set</option>
              {families
                .filter((f) => f.mediaType === 'image')
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.displayName}
                  </option>
                ))}
            </Select>
          </label>
          <label className="flex items-center justify-between gap-2 text-xs text-neutral-400">
            Video model
            <Select
              value={defaults.videoModelFamilyId ?? ''}
              onChange={(e) => setDefault('videoModelFamilyId', e.target.value || null)}
              aria-label="Default video model"
              className="w-44"
            >
              <option value="">not set</option>
              {families
                .filter((f) => f.mediaType === 'video')
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.displayName}
                  </option>
                ))}
            </Select>
          </label>
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-2">
        {!bible ? (
          <button
            type="button"
            onClick={() => void finishInterview()}
            disabled={finishBusy || session.transcript.length < 2}
            className="flex items-center justify-center gap-1.5 rounded-md bg-accent/90 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            {finishBusy ? (
              <Loader2 size={14} className="animate-spin" aria-hidden />
            ) : (
              <Sparkles size={14} aria-hidden />
            )}
            {finishBusy ? 'Drafting your film bible…' : 'Wrap up — draft my film bible'}
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void advanceStage('characters')}
              className="flex items-center justify-center gap-1.5 rounded-md bg-accent/90 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent"
            >
              Continue to Cast <ArrowRight size={14} aria-hidden />
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void apply(false)}
                disabled={applyBusy}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-white/[0.08] px-3 py-1.5 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
              >
                {applyBusy ? (
                  <Loader2 size={12} className="animate-spin" aria-hidden />
                ) : applied ? (
                  <Check size={12} className="text-emerald-400" aria-hidden />
                ) : (
                  <Circle size={12} aria-hidden />
                )}
                {applied ? 'Re-apply to project' : 'Apply to project'}
              </button>
              <button
                type="button"
                onClick={() => void finishInterview()}
                disabled={finishBusy}
                title="Re-draft the bible from the whole conversation (your edits are overwritten)"
                className="rounded-md border border-white/[0.08] px-3 py-1.5 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
              >
                {finishBusy ? <Loader2 size={12} className="animate-spin" aria-hidden /> : 'Re-draft'}
              </button>
            </div>
          </>
        )}
      </div>

      {confirmOverwrite && (
        <ConfirmDialog
          title="Overwrite the project style?"
          body="This project already has style guidance. Applying the film bible replaces it with the bible's style text."
          confirmLabel="Overwrite style"
          danger
          onConfirm={() => {
            setConfirmOverwrite(false)
            void apply(true)
          }}
          onCancel={() => setConfirmOverwrite(false)}
        />
      )}
    </aside>
  )
}

function fieldText(bible: FilmBible | null, key: EditableKey): string {
  if (!bible) return ''
  const v = bible[key]
  if (v == null) return ''
  return String(v)
}

function fieldFilled(bible: FilmBible | null, key: EditableKey): boolean {
  return fieldText(bible, key).trim().length > 0
}

function BibleField({
  label,
  value,
  filled,
  yours,
  multiline,
  onCommit
}: {
  label: string
  value: string
  filled: boolean
  yours: boolean
  multiline?: boolean
  onCommit: (raw: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)

  const startEdit = () => {
    setDraft(value)
    setEditing(true)
  }

  const commit = () => {
    setEditing(false)
    onCommit(draft)
  }

  return (
    <div className="group">
      <dt className="flex items-center gap-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
        {filled ? (
          <Check size={11} className="text-emerald-400" aria-hidden />
        ) : (
          <Circle size={11} className="text-neutral-700" aria-hidden />
        )}
        {label}
        {yours && (
          <span className="rounded bg-accent/15 px-1 font-meta text-[9px] lowercase text-accent">
            yours
          </span>
        )}
      </dt>
      <dd className="mt-0.5 pl-[19px]">
        {editing ? (
          multiline ? (
            <textarea
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              rows={3}
              aria-label={`Edit ${label}`}
              className="w-full resize-y rounded-md border border-accent/40 bg-white/[0.06] px-2 py-1 text-xs leading-relaxed text-neutral-200 focus:outline-none"
            />
          ) : (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit()
                if (e.key === 'Escape') setEditing(false)
              }}
              aria-label={`Edit ${label}`}
              className="w-full rounded-md border border-accent/40 bg-white/[0.06] px-2 py-1 text-xs text-neutral-200 focus:outline-none"
            />
          )
        ) : (
          <button
            type="button"
            onClick={startEdit}
            aria-label={`Edit ${label}`}
            title={`Edit ${label}`}
            className="w-full rounded px-0.5 text-left text-xs leading-relaxed text-neutral-300 transition-colors hover:bg-white/[0.04]"
          >
            {filled ? value : <span className="text-neutral-600">—</span>}
          </button>
        )}
      </dd>
    </div>
  )
}
