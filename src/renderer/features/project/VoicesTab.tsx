import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Mic, Square, Plus, Import, Sparkles, Copy, Loader2 } from 'lucide-react'
import { clsx } from 'clsx'
import {
  MAX_VOICE_SAMPLE_TEXT_CHARS,
  defaultVoiceSampleText,
  type VoiceWithRevisions
} from '@shared/domain/voices'
import { DEFAULT_VOICE_REFERENCE_LIMITS } from '@shared/prompting/voice-references'
import type { EntityWithViews } from '@shared/domain/entities'
import type { GenerationJob } from '@shared/domain/jobs'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { ipc } from '../../lib/ipc'
import { useProjectStore } from './projectStore'
import { PromptDialog, ConfirmDialog } from '../../ui/Dialog'
import { Dialog, toast } from '../../ui/kit'
import { mediaUrl } from '../../lib/mediaUrl'
import { DialogueSection } from './DialogueSection'
import { PresetVoiceDialog } from './PresetVoiceDialog'
import { recoverVoiceCasting } from './castingRecovery'
import {
  VoiceCastingPlanCards,
  type VoiceCastingPlanEntry,
  type VoiceCastingSkipped
} from './VoiceCastingPlanCards'

// Voice Library (spec §4.3, §5.5): recording, import, cloning, design,
// revisions, character assignments. Recording uses MediaRecorder with a
// visible state; OS mic permission is requested by the browser engine.
//
// A voice assigned to a character is also that character's VOICE REFERENCE for
// video: @mention them in a clip prompt and the active sample uploads with the
// generation on models that take reference audio, so the model hears who is
// speaking. Hence the duration readout — the model's window is 2-15s.

const VOICE_REFERENCE_MIN_SECONDS = DEFAULT_VOICE_REFERENCE_LIMITS.minClipSeconds
const VOICE_REFERENCE_MAX_SECONDS = DEFAULT_VOICE_REFERENCE_LIMITS.maxClipSeconds

/** Asset id → its active revision, so every player on the page shares one lookup. */
type AudioIndex = ReadonlyMap<string, { revisionId: string; durationSeconds: number | null }>

/** Design and clone both go through submitGeneration, which returns at ENQUEUE
 *  time — the revision (and its preview asset) is written later by the queue's
 *  voice completion handler, on the ingesting-result event. 'succeeded' is
 *  belt-and-braces for the same job; refresh() is idempotent and cheap. */
export function isVoiceLanding(job: GenerationJob): boolean {
  return (
    job.ownerType === 'voice' && (job.state === 'ingesting-result' || job.state === 'succeeded')
  )
}

export function VoicesTab() {
  const projectId = useProjectStore((s) => s.projectId)
  const [voices, setVoices] = useState<VoiceWithRevisions[] | null>(null)
  const [characters, setCharacters] = useState<EntityWithViews[]>([])
  const [families, setFamilies] = useState<FamilyWithEndpoints[]>([])
  const [audioByAssetId, setAudioByAssetId] = useState<AudioIndex>(new Map())
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<
    | { kind: 'create' }
    | { kind: 'rename'; voice: VoiceWithRevisions }
    | { kind: 'delete'; voice: VoiceWithRevisions }
    | { kind: 'design'; voice: VoiceWithRevisions }
    | { kind: 'preset'; voice: VoiceWithRevisions }
    | { kind: 'autocast'; plan: VoiceCastingPlanEntry[]; skipped: VoiceCastingSkipped[] }
    | null
  >(null)
  const [autocastBusy, setAutocastBusy] = useState(false)
  const [savedCasting, setSavedCasting] = useState<ReturnType<typeof recoverVoiceCasting>>({
    plan: null,
    rationale: {}
  })

  const refresh = useCallback(async () => {
    if (!projectId) return
    const [{ voices }, chars, fams, assets] = await Promise.all([
      ipc.listVoices({ projectId }),
      ipc.listEntities({ projectId, type: 'character' }),
      ipc.listModelFamilies(),
      ipc.listAssets({ projectId })
    ])
    setVoices(voices)
    const { operations } = await ipc.listProductionOperations({ projectId })
    setSavedCasting(recoverVoiceCasting(operations, voices))
    setCharacters(chars.entities)
    setFamilies(fams.families.filter((f) => f.enabled))
    // One lookup for every player on the page — each preview used to fetch the
    // whole asset list itself just to turn an asset id into a revision id.
    setAudioByAssetId(
      new Map(
        assets.assets.map((a) => [
          a.asset.id,
          {
            revisionId: a.activeRevision.id,
            durationSeconds: a.activeRevision.durationSeconds ?? null
          }
        ])
      )
    )
  }, [projectId])

  useEffect(() => {
    refresh().catch((err: Error) => setError(err.message))
  }, [refresh])

  // A landed voice job is the only mutation this tab doesn't make itself: no
  // renderer event reaches it, so without this the designed/cloned voice stays
  // invisible until an unrelated mutation or a remount.
  useEffect(() => {
    if (!projectId) return
    return window.falmm.onGenerationEvent(({ projectId: eventProject, job }) => {
      if (eventProject !== projectId || !isVoiceLanding(job)) return
      refresh().catch((err: Error) => setError(err.message))
    })
  }, [projectId, refresh])

  const selected = useMemo(
    () => voices?.find((v) => v.voice.id === selectedId) ?? voices?.[0] ?? null,
    [voices, selectedId]
  )

  if (!projectId) return null

  const act = async (fn: () => Promise<unknown>) => {
    setError(null)
    try {
      await fn()
      await refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const familiesFor = (capability: string) =>
    families.filter((f) =>
      f.endpoints.some((e) => e.capability === capability && e.status === 'active')
    )

  return (
    <div className="mx-auto w-full max-w-5xl p-6">
      <div className="mb-4 flex items-center gap-3">
        <h2 className="text-lg font-medium">Voices</h2>
        {savedCasting.plan?.plan.length ? (
          <button
            type="button"
            className="text-sm text-neutral-400"
            onClick={() => setDialog({ kind: 'autocast', ...savedCasting.plan! })}
          >
            Review saved casting
          </button>
        ) : null}
        <button
          type="button"
          disabled={autocastBusy}
          onClick={() => {
            setAutocastBusy(true)
            void ipc
              .proposeVoiceCasting({ projectId })
              .then((result) => setDialog({ kind: 'autocast', ...result }))
              .catch((err: Error) =>
                toast({ title: 'Auto-cast failed', detail: err.message, tone: 'error' })
              )
              .finally(() => setAutocastBusy(false))
          }}
          className="glass-panel-raised ml-auto flex items-center gap-2 px-4 py-1.5 text-sm transition-colors hover:bg-white/[0.08] disabled:opacity-50"
        >
          {autocastBusy ? (
            <Loader2 size={15} className="animate-spin" aria-hidden />
          ) : (
            <Sparkles size={15} aria-hidden />
          )}
          Auto-cast…
        </button>
        <button
          type="button"
          onClick={() => setDialog({ kind: 'create' })}
          className="glass-panel-raised flex items-center gap-2 px-4 py-1.5 text-sm transition-colors hover:bg-white/[0.08]"
        >
          <Plus size={15} aria-hidden />
          New Voice
        </button>
      </div>

      {error && (
        <p className="mb-3 text-sm text-red-400" role="alert">
          {error}
        </p>
      )}

      {voices === null ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : voices.length === 0 ? (
        <p className="py-16 text-center text-sm text-neutral-500">
          No voices yet. Create one, then record, import, clone, or design its sound.
        </p>
      ) : (
        <div className="flex gap-4">
          <ul className="w-56 shrink-0 space-y-1.5">
            {voices.map((v) => (
              <li key={v.voice.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(v.voice.id)}
                  className={clsx(
                    'glass-panel w-full px-3 py-2 text-left transition-colors',
                    selected?.voice.id === v.voice.id ? 'border-accent/60' : 'hover:border-white/20'
                  )}
                >
                  <p className="truncate text-sm">{v.voice.name}</p>
                  <p className="text-[11px] text-neutral-500">
                    {v.revisions.length} revision{v.revisions.length === 1 ? '' : 's'}
                    {v.voice.assignedCharacterIds.length > 0 &&
                      ` · ${v.voice.assignedCharacterIds.length} character(s)`}
                  </p>
                </button>
              </li>
            ))}
          </ul>

          {selected && (
            <VoiceDetails
              projectId={projectId}
              entry={selected}
              characters={characters}
              audio={audioByAssetId}
              castingRationale={selected.voice.assignedCharacterIds
                .map((id) => savedCasting.rationale[id])
                .filter(Boolean)
                .join(' ')}
              cloneFamilies={familiesFor('voice-clone')}
              onRename={() => setDialog({ kind: 'rename', voice: selected })}
              onDelete={() => setDialog({ kind: 'delete', voice: selected })}
              onDesign={() => setDialog({ kind: 'design', voice: selected })}
              onPreset={() => setDialog({ kind: 'preset', voice: selected })}
              act={act}
            />
          )}
        </div>
      )}

      <DialogueSection characters={characters} families={families} />

      {dialog?.kind === 'create' && (
        <PromptDialog
          title="New Voice"
          label="Voice name"
          confirmLabel="Create"
          onCancel={() => setDialog(null)}
          onConfirm={(name) => {
            setDialog(null)
            void act(() => ipc.createVoice({ projectId, name }))
          }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <PromptDialog
          title="Rename Voice"
          label="Voice name"
          initialValue={dialog.voice.voice.name}
          confirmLabel="Rename"
          onCancel={() => setDialog(null)}
          onConfirm={(name) => {
            const id = dialog.voice.voice.id
            setDialog(null)
            void act(() => ipc.renameVoice({ projectId, voiceId: id, name }))
          }}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title={`Delete voice "${dialog.voice.voice.name}"?`}
          body="Its audio stays in Media. Voices still used as replacement audio cannot be deleted."
          confirmLabel="Delete voice"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const id = dialog.voice.voice.id
            setDialog(null)
            void act(() => ipc.deleteVoice({ projectId, voiceId: id }))
          }}
        />
      )}
      {dialog?.kind === 'autocast' && (
        <Dialog title="Auto-cast voices" onClose={() => setDialog(null)} size="lg" showClose>
          <VoiceCastingPlanCards
            projectId={projectId}
            plan={dialog.plan}
            skipped={dialog.skipped}
            designFamilies={familiesFor('voice-design')}
            onApplied={(entry, voiceId) => {
              const voiceName =
                entry.choice === 'existing'
                  ? (entry.voiceName ?? voices?.find((v) => v.voice.id === voiceId)?.voice.name)
                  : `${entry.characterName} (auto)`
              toast({
                title: `${entry.characterName} → ${voiceName ?? 'voice'}`,
                detail: entry.rationale
              })
              void refresh()
            }}
          />
        </Dialog>
      )}
      {dialog?.kind === 'preset' && (
        <PresetVoiceDialog
          projectId={projectId}
          voiceId={dialog.voice.voice.id}
          voiceName={dialog.voice.voice.name}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'design' && (
        <DesignDialog
          families={familiesFor('voice-design')}
          voiceName={dialog.voice.voice.name}
          initialPrompt={dialog.voice.voice.description}
          onCancel={() => setDialog(null)}
          onConfirm={(familyId, prompt, sampleText) => {
            const id = dialog.voice.voice.id
            setDialog(null)
            void act(async () => {
              const { request } = await ipc.prepareVoiceDesignJob({
                projectId,
                voiceId: id,
                familyId,
                designPrompt: prompt,
                sampleText
              })
              await ipc.submitGeneration({ request })
            })
          }}
        />
      )}
    </div>
  )
}

function VoiceDetails({
  projectId,
  entry,
  characters,
  audio,
  castingRationale,
  cloneFamilies,
  onRename,
  onDelete,
  onDesign,
  onPreset,
  act
}: {
  projectId: string
  entry: VoiceWithRevisions
  characters: EntityWithViews[]
  audio: AudioIndex
  castingRationale: string
  cloneFamilies: FamilyWithEndpoints[]
  onRename: () => void
  onDelete: () => void
  onDesign: () => void
  onPreset: () => void
  act: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const { voice, revisions } = entry
  const active = revisions.find((r) => r.id === voice.activeRevisionId) ?? null

  return (
    <section className="glass-panel min-w-0 flex-1 p-5">
      <div className="mb-1 flex items-center gap-2">
        <h3 className="text-base font-medium">{voice.name}</h3>
        <div className="ml-auto flex gap-2">
          <SmallButton onClick={onRename}>Rename</SmallButton>
          <SmallButton onClick={onDelete} danger>
            Delete
          </SmallButton>
        </div>
      </div>

      {castingRationale && <p className="mb-3 text-sm text-neutral-400">{castingRationale}</p>}
      {active?.previewAssetId && (
        <ActivePreview
          projectId={projectId}
          assetId={active.previewAssetId}
          audio={audio}
          assignedCount={voice.assignedCharacterIds.length}
        />
      )}

      <div className="mb-4 mt-3 flex flex-wrap gap-2">
        <Recorder
          onFinished={(base64, mimeType) =>
            void act(() =>
              ipc.saveRecordedVoiceAudio({ projectId, voiceId: voice.id, base64, mimeType })
            )
          }
        />
        <SmallButton
          onClick={() =>
            void act(async () => {
              await ipc.importVoiceAudioDialog({ projectId, voiceId: voice.id })
            })
          }
        >
          <Import size={11} className="mr-1 inline" aria-hidden />
          Import audio
        </SmallButton>
        {/* Always present — an absent button is indistinguishable from a
            missing feature. Without a sample it explains what to do instead. */}
        {cloneFamilies.length > 0 &&
          (active?.previewAssetId ? (
            <CloneButton
              projectId={projectId}
              voiceId={voice.id}
              voiceName={voice.name}
              families={cloneFamilies}
              revisions={revisions}
              act={act}
            />
          ) : (
            <SmallButton
              disabled
              title="Record or import a voice sample first — cloning needs audio to learn from"
            >
              Clone…
            </SmallButton>
          ))}
        <SmallButton onClick={onPreset}>Stock voice sample…</SmallButton>
        <SmallButton onClick={onDesign}>
          <Sparkles size={11} className="mr-1 inline" aria-hidden />
          Design…
        </SmallButton>
      </div>

      <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-neutral-500">
        Assigned characters
      </h4>
      <div className="mb-4 flex flex-wrap gap-1.5">
        {characters.map((c) => {
          const assigned = voice.assignedCharacterIds.includes(c.entity.id)
          return (
            <button
              key={c.entity.id}
              type="button"
              onClick={() =>
                void act(() =>
                  assigned
                    ? ipc.unassignVoiceCharacter({
                        projectId,
                        voiceId: voice.id,
                        characterId: c.entity.id
                      })
                    : ipc.assignVoiceCharacter({
                        projectId,
                        voiceId: voice.id,
                        characterId: c.entity.id
                      })
                )
              }
              className={clsx(
                'rounded-full border px-2.5 py-1 text-xs transition-colors',
                assigned
                  ? 'border-accent/50 bg-accent/20 text-white'
                  : 'border-white/[0.08] text-neutral-400 hover:bg-white/[0.06]'
              )}
            >
              {c.entity.name}
            </button>
          )
        })}
        {characters.length === 0 && (
          <p className="text-xs text-neutral-600">
            No characters yet — create them in the Characters tab.
          </p>
        )}
      </div>

      <h4 className="mb-1.5 text-xs font-medium uppercase tracking-wide text-neutral-500">
        Revisions
      </h4>
      <ul className="space-y-1">
        {revisions.map((r) => (
          <li
            key={r.id}
            className="flex items-center gap-2 rounded-md bg-white/[0.03] px-2.5 py-1.5 text-xs"
          >
            <span className="font-meta text-neutral-500">v{r.version}</span>
            <span className="capitalize text-neutral-300">{r.source}</span>
            {r.designPrompt && (
              <span className="truncate text-neutral-500">“{r.designPrompt}”</span>
            )}
            {r.providerVoiceId && (
              <span className="font-meta text-[10px] text-neutral-600">{r.providerVoiceId}</span>
            )}
            <div className="ml-auto flex items-center gap-2">
              {r.previewAssetId && (
                <RevisionPlayer projectId={projectId} assetId={r.previewAssetId} audio={audio} />
              )}
              {voice.activeRevisionId === r.id ? (
                <span className="text-accent">active</span>
              ) : (
                <SmallButton
                  onClick={() =>
                    void act(() =>
                      ipc.setActiveVoiceRevision({ projectId, voiceId: voice.id, revisionId: r.id })
                    )
                  }
                >
                  Set active
                </SmallButton>
              )}
            </div>
          </li>
        ))}
        {revisions.length === 0 && (
          <p className="text-xs text-neutral-600">
            No revisions yet — record, import, clone, or design one.
          </p>
        )}
      </ul>
    </section>
  )
}

function ActivePreview({
  projectId,
  assetId,
  audio,
  assignedCount
}: {
  projectId: string
  assetId: string
  audio: AudioIndex
  assignedCount: number
}) {
  const entry = audio.get(assetId)
  if (!entry) return null
  return (
    <>
      <audio src={mediaUrl(projectId, entry.revisionId)} controls className="h-9 w-full" />
      <ReferenceReadiness durationSeconds={entry.durationSeconds} assignedCount={assignedCount} />
    </>
  )
}

/**
 * Whether this sample can actually travel with a video generation. The window
 * is the video model's, not ours (h3: 2-15s per reference audio clip), and a
 * sample outside it is dropped at generate time — say so here instead.
 */
function ReferenceReadiness({
  durationSeconds,
  assignedCount
}: {
  durationSeconds: number | null
  assignedCount: number
}) {
  const { text, tone } =
    durationSeconds === null
      ? { text: 'Duration unknown — may not be usable as a video voice reference.', tone: 'warn' }
      : durationSeconds < VOICE_REFERENCE_MIN_SECONDS
        ? {
            text: `${format(durationSeconds)} — too short to send as a video voice reference (needs ${VOICE_REFERENCE_MIN_SECONDS}s+). Try a longer sample line.`,
            tone: 'warn'
          }
        : durationSeconds > VOICE_REFERENCE_MAX_SECONDS
          ? {
              text: `${format(durationSeconds)} — too long to send as a video voice reference (max ${VOICE_REFERENCE_MAX_SECONDS}s).`,
              tone: 'warn'
            }
          : assignedCount === 0
            ? {
                text: `${format(durationSeconds)} — assign this voice to a character below to send it as a voice reference.`,
                tone: 'warn'
              }
            : {
                text: `${format(durationSeconds)} — sent as a voice reference when that character is @mentioned in a clip.`,
                tone: 'ok'
              }
  return (
    <p
      className={clsx('mt-1 text-[11px]', tone === 'ok' ? 'text-neutral-500' : 'text-amber-400/90')}
    >
      {text}
    </p>
  )
}

const format = (seconds: number) => `${seconds.toFixed(1)}s`

function RevisionPlayer({
  projectId,
  assetId,
  audio
}: {
  projectId: string
  assetId: string
  audio: AudioIndex
}) {
  const entry = audio.get(assetId)
  if (!entry) return null
  return <audio src={mediaUrl(projectId, entry.revisionId)} controls className="h-7 max-w-44" />
}

/** Exported for the lifecycle regression tests (leaked mic stream, double stop). */
export function Recorder({
  onFinished
}: {
  onFinished: (base64: string, mimeType: string) => void
}) {
  const [recording, setRecording] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Bumped by every stop and by unmount. The OS permission prompt can outlive
  // both, and the stream it eventually resolves to is a mic nobody would hold a
  // handle to — the indicator would stay on for the app's lifetime.
  const startTokenRef = useRef(0)

  const stop = () => {
    startTokenRef.current += 1
    const recorder = recorderRef.current
    recorderRef.current = null
    // stop() on an already-inactive recorder throws InvalidStateError, and this
    // also runs from the unmount cleanup (Library sub-tab switch) after the user
    // already stopped — a throw there tears down the whole tree (no ErrorBoundary).
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    recorder?.stream.getTracks().forEach((t) => t.stop())
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = null
    setRecording(false)
  }

  const start = async () => {
    const token = startTokenRef.current + 1
    startTokenRef.current = token
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (startTokenRef.current !== token) {
      // Unmounted (or stopped/restarted) while permission was pending.
      stream.getTracks().forEach((t) => t.stop())
      return
    }
    const recorder = new MediaRecorder(stream)
    chunksRef.current = []
    recorder.ondataavailable = (e) => chunksRef.current.push(e.data)
    recorder.onstop = async () => {
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType })
      const buffer = await blob.arrayBuffer()
      let binary = ''
      const bytes = new Uint8Array(buffer)
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      onFinished(btoa(binary), recorder.mimeType)
    }
    recorderRef.current = recorder
    recorder.start()
    setSeconds(0)
    timerRef.current = setInterval(() => setSeconds((s) => s + 1), 1000)
    setRecording(true)
  }

  useEffect(() => () => stop(), [])

  return recording ? (
    <button
      type="button"
      onClick={stop}
      className="flex items-center gap-1.5 rounded border border-red-500/40 bg-red-500/15 px-2 py-1 text-[11px] text-red-300"
    >
      <Square size={10} fill="currentColor" aria-hidden />
      Recording {seconds}s — stop
    </button>
  ) : (
    <SmallButton
      onClick={() =>
        void start().catch((err) => console.warn('[voices] microphone unavailable:', err))
      }
    >
      <Mic size={11} className="mr-1 inline" aria-hidden />
      Record
    </SmallButton>
  )
}

function CloneButton({
  projectId,
  voiceId,
  voiceName,
  families,
  revisions,
  act
}: {
  projectId: string
  voiceId: string
  voiceName: string
  families: FamilyWithEndpoints[]
  revisions: VoiceWithRevisions['revisions']
  act: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const sourceAudio = revisions.find((r) => r.sourceAudioRevisionIds.length > 0)
  if (!sourceAudio) return null
  const family = families[0]
  if (!family) return null
  return (
    <SmallButton
      onClick={() => {
        setBusy(true)
        void act(async () => {
          const { request } = await ipc.prepareVoiceCloneJob({
            projectId,
            voiceId,
            familyId: family.id,
            sourceAudioRevisionId: sourceAudio.sourceAudioRevisionIds[0]!,
            // The clone preview IS the clip attached to video generations, so
            // it says the same line a designed voice does.
            sampleText: defaultVoiceSampleText(voiceName)
          })
          await ipc.submitGeneration({ request })
        }).finally(() => setBusy(false))
      }}
    >
      {busy ? (
        <Loader2 size={11} className="mr-1 inline animate-spin" aria-hidden />
      ) : (
        <Copy size={11} className="mr-1 inline" aria-hidden />
      )}
      Clone ({family.displayName})
    </SmallButton>
  )
}

function DesignDialog({
  families,
  voiceName,
  initialPrompt,
  onCancel,
  onConfirm
}: {
  families: FamilyWithEndpoints[]
  voiceName: string
  initialPrompt: string
  onCancel: () => void
  onConfirm: (familyId: string, prompt: string, sampleText: string) => void
}) {
  const [familyId, setFamilyId] = useState(families[0]?.id ?? '')
  const [prompt, setPrompt] = useState(initialPrompt)
  const [sampleText, setSampleText] = useState(defaultVoiceSampleText(voiceName))
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div className="glass-panel-raised w-[26rem] p-5">
        <h3 className="mb-3 text-base font-medium">Design a voice</h3>
        <select
          value={familyId}
          onChange={(e) => setFamilyId(e.target.value)}
          aria-label="Voice design model"
          className="mb-2 w-full rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1.5 text-sm [&>option]:bg-neutral-900"
        >
          {families.map((f) => (
            <option key={f.id} value={f.id}>
              {f.displayName}
            </option>
          ))}
        </select>
        <label className="mb-1 block text-[11px] uppercase tracking-wide text-neutral-500">
          Describe the voice
        </label>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={3}
          placeholder="A warm, gravelly narrator in his fifties, slight Boston accent…"
          aria-label="Voice design prompt"
          className="mb-3 w-full rounded-md border border-white/[0.06] bg-black/30 px-3 py-2 text-sm placeholder:text-neutral-600"
        />
        <label className="mb-1 block text-[11px] uppercase tracking-wide text-neutral-500">
          Sample line
        </label>
        <textarea
          value={sampleText}
          onChange={(e) => setSampleText(e.target.value.slice(0, MAX_VOICE_SAMPLE_TEXT_CHARS))}
          rows={2}
          aria-label="Voice sample text"
          className="w-full rounded-md border border-white/[0.06] bg-black/30 px-3 py-2 text-sm placeholder:text-neutral-600"
        />
        <p className="mb-3 mt-1 text-[11px] text-neutral-600">
          What the sample says. Keep it 2–15 seconds — that is the window video models accept for a
          voice reference.
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-sm text-neutral-400 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!prompt.trim() || !familyId || !sampleText.trim()}
            onClick={() => onConfirm(familyId, prompt.trim(), sampleText.trim())}
            className="glass-panel-raised px-4 py-1.5 text-sm hover:bg-white/[0.08] disabled:opacity-50"
          >
            Design
          </button>
        </div>
      </div>
    </div>
  )
}

function SmallButton({
  children,
  onClick,
  danger = false,
  disabled = false,
  title
}: {
  children: React.ReactNode
  onClick?: () => void
  danger?: boolean
  disabled?: boolean
  title?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={clsx(
        'rounded border border-white/[0.08] bg-white/[0.04] px-2 py-1 text-[11px] transition-colors',
        'disabled:cursor-not-allowed disabled:opacity-40',
        danger ? 'text-neutral-400 hover:text-red-400' : 'text-neutral-300 hover:bg-white/[0.08]'
      )}
    >
      {children}
    </button>
  )
}
