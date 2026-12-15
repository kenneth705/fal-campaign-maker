import { Wand2, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { resolveEffectiveDefaults, type ProjectSnapshot } from '@shared/domain/hierarchy'
import { ipc } from '../../../lib/ipc'
import { thumbUrl } from '../../../lib/mediaUrl'
import { getProjectPref, setProjectPref } from '../../../lib/prefs'
import { buildGenerationRequest } from '@shared/generation/request-builder'
import { recordBatch } from '../../activity/activityStore'
import { useProjectStore } from '../../project/projectStore'
import { useEditor, useEditorStore } from '../store/context'

export interface AiEditTarget {
  clipId: string
  slotId: string
  sourceRevisionId: string
}

/**
 * The marquee feature (WP-A1): describe an edit on a bound clip → the clip's
 * CURRENT video goes to a video-to-video model as `source-video` → the result
 * lands as a NEW TAKE on the bound slot through the ordinary generation queue.
 * Nothing is persisted for the request itself: the source-video reference is a
 * synthetic binding on a locally cloned snapshot.
 */
export function AiEditDialog({
  target,
  onClose
}: {
  target: AiEditTarget
  onClose: () => void
}) {
  const projectId = useEditor((state) => state.doc.projectId)
  const store = useEditorStore()
  const snapshot = useProjectStore((state) => state.snapshot)
  const [families, setFamilies] = useState<FamilyWithEndpoints[]>([])
  const [familyId, setFamilyId] = useState<string | null>(null)
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void ipc.listModelFamilies().then(({ families: all }) => {
      const videoFamilies = all.filter(
        (family) => family.enabled && family.mediaType === 'video'
      )
      setFamilies(videoFamilies)
      const stored = getProjectPref('editorAiEditFamily', projectId)
      const fallback =
        videoFamilies.find((family) => family.id === stored) ??
        videoFamilies.find((family) => family.key === 'seedance-2-0') ??
        videoFamilies.find((family) => family.displayName.toLowerCase().includes('seedance')) ??
        videoFamilies[0]
      setFamilyId(fallback?.id ?? null)
    })
  }, [projectId])

  const family = useMemo(
    () => families.find((candidate) => candidate.id === familyId),
    [families, familyId]
  )

  const submit = async (): Promise<void> => {
    if (!snapshot || !family || !instruction.trim()) return
    setBusy(true)
    setError(null)
    try {
      await submitAiEdit({
        snapshot,
        family,
        slotId: target.slotId,
        sourceRevisionId: target.sourceRevisionId,
        instruction: instruction.trim()
      })
      setProjectPref('editorAiEditFamily', projectId, family.id)
      // The queue's generationEvent stream drives progress badges from here.
      void store.getState().refreshBindings()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60" onPointerDown={onClose}>
      <div
        className="glass-panel-raised flex w-[min(34rem,90vw)] flex-col gap-3 rounded-xl p-4"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm text-neutral-100">
            <Wand2 className="h-4 w-4 text-fuchsia-300" />
            AI edit this clip
          </div>
          <button className="text-neutral-400 hover:text-white" onClick={onClose}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex gap-3">
          <img
            src={thumbUrl(projectId, target.sourceRevisionId)}
            alt=""
            className="aspect-video w-40 shrink-0 rounded-md bg-black object-cover"
          />
          <div className="min-w-0 flex-1 text-xs text-neutral-400">
            The clip&apos;s current video is sent as the source. The result comes back as a{' '}
            <span className="text-neutral-200">new take</span> on this shot — the old take stays
            in the take browser (pin it first to keep it on the timeline).
          </div>
        </div>
        <textarea
          autoFocus
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          placeholder={'Describe the change — e.g. "get rid of the guy walking in the background"'}
          rows={3}
          className="w-full resize-none rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm"
        />
        <div className="flex items-center justify-between gap-3">
          <select
            value={familyId ?? ''}
            onChange={(event) => setFamilyId(event.target.value)}
            className="min-w-0 flex-1 rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1.5 text-xs [&>option]:bg-neutral-900"
          >
            {families.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.displayName}
              </option>
            ))}
          </select>
          <button
            className="glass-panel-raised rounded-md px-4 py-1.5 text-sm disabled:opacity-40"
            disabled={busy || !instruction.trim() || !family || !snapshot}
            onClick={() => void submit()}
          >
            {busy ? 'Submitting…' : 'Generate edit'}
          </button>
        </div>
        {error ? <div className="text-xs text-red-400">{error}</div> : null}
      </div>
    </div>
  )
}

async function submitAiEdit(opts: {
  snapshot: ProjectSnapshot
  family: FamilyWithEndpoints
  slotId: string
  sourceRevisionId: string
  instruction: string
}): Promise<void> {
  const { snapshot, family, slotId, sourceRevisionId, instruction } = opts
  const slot = snapshot.clipSlots.find((candidate) => candidate.id === slotId)
  if (!slot) throw new Error('This clip is no longer bound to a storyboard shot')

  // Synthetic source-video binding on a CLONED snapshot — never persisted, no
  // cleanup lifecycle; the upload carries the revisionId durably into the job.
  const syntheticBinding = {
    id: globalThis.crypto.randomUUID(),
    ownerType: 'clip' as const,
    ownerId: slotId,
    role: 'source-video' as const,
    assetRevisionId: sourceRevisionId,
    orderKey: 'a0'
  }
  const existingSlotBindingIds = snapshot.referenceBindings
    .filter((binding) => binding.ownerId === slotId)
    .map((binding) => binding.id)
  const cloned: ProjectSnapshot = {
    ...snapshot,
    referenceBindings: [
      // Existing slot bindings stay in the array (excluded below) so provenance
      // stays truthful; images would contradict a video-to-video edit.
      ...snapshot.referenceBindings,
      syntheticBinding
    ]
  }

  const scene = snapshot.scenes.find((candidate) => candidate.id === slot.sceneId)
  const act = scene ? snapshot.acts.find((candidate) => candidate.id === scene.actId) : undefined
  const defaults = resolveEffectiveDefaults([
    snapshot.project.defaultSettings,
    act?.defaultSettings ?? {},
    scene?.defaultSettings ?? {},
    slot.defaultSettings
  ])

  const endpoint = await ipc.resolveGenerationEndpoint({
    projectId: snapshot.project.id,
    familyId: family.id,
    mediaMode: 'video',
    inputs: {
      hasFirstFrame: false,
      hasLastFrame: false,
      referenceImageCount: 0,
      hasReferenceVideo: true,
      hasSourceAudio: false
    }
  })
  const { controls } = await ipc.getEndpointControls({ endpointId: endpoint.endpointId })

  const built = buildGenerationRequest({
    snapshot: cloned,
    entities: [], // instruction text carries no @mentions; entity images are excluded anyway
    family,
    endpoint,
    controls,
    mediaKind: 'video',
    slot,
    referenceScope: 'clip',
    excludedBindingIds: new Set(existingSlotBindingIds),
    userDocument: { version: 1, nodes: [{ type: 'text', text: instruction }] },
    settings: {
      ...(defaults.durationSeconds != null ? { durationSeconds: defaults.durationSeconds } : {}),
      ...(defaults.resolution != null ? { resolution: defaults.resolution } : {}),
      ...(defaults.aspectRatio != null ? { aspectRatio: defaults.aspectRatio } : {}),
      ...(defaults.fps != null ? { fps: defaults.fps } : {})
    },
    projectName: snapshot.project.name
  })
  const { job } = await ipc.submitGeneration({ request: built.request })
  recordBatch({
    title: `AI edit: ${slot.name} — ${family.displayName}`,
    jobIds: [job.id],
    projectId: snapshot.project.id
  })
}
