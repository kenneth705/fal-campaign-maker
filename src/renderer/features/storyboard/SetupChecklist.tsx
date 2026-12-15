import { useEffect, useState } from 'react'
import { ArrowRight, Check, Circle } from 'lucide-react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { ipc } from '../../lib/ipc'
import { Select } from '../../ui/kit'
import { useAppStore } from '../../app/store'
import { useProjectStore } from '../project/projectStore'
import { patchLayerDefaults } from '../project/layerDefaults'

/**
 * The Write state's setup checklist: the journey's hidden prerequisites —
 * default models and a cast — surfaced IN the flow instead of buried in
 * Library/Settings. The model picks write the PROJECT defaults (the same
 * chain everything resolves against), not some checklist-local state.
 */
export function SetupChecklist({ projectId }: { projectId: string }) {
  const snapshot = useProjectStore((s) => s.snapshot)
  const navigate = useAppStore((s) => s.navigate)
  const [families, setFamilies] = useState<FamilyWithEndpoints[]>([])
  const [counts, setCounts] = useState<{ characters: number; locations: number } | null>(null)

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      ipc.listModelFamilies(),
      ipc.listEntities({ projectId, type: 'character' }),
      ipc.listEntities({ projectId, type: 'location' })
    ]).then(([{ families }, chars, locs]) => {
      if (cancelled) return
      setFamilies(
        families
          .filter((f) => f.enabled)
          .sort(
            (a, b) =>
              Number(b.favorite) - Number(a.favorite) || a.displayName.localeCompare(b.displayName)
          )
      )
      setCounts({ characters: chars.entities.length, locations: locs.entities.length })
    })
    return () => {
      cancelled = true
    }
  }, [projectId])

  if (!snapshot) return null
  const defaults = snapshot.project.defaultSettings ?? {}
  const modelsDone = Boolean(defaults.imageModelFamilyId && defaults.videoModelFamilyId)
  const castDone = (counts?.characters ?? 0) > 0

  // Serialized and merged against the freshest snapshot — picking the image and
  // the video model in quick succession used to make the second write restore
  // the first one's previous value.
  const setDefault = (key: 'imageModelFamilyId' | 'videoModelFamilyId', value: string | null) =>
    void patchLayerDefaults('project', snapshot.project.id, defaults, {
      [key]: value ?? undefined
    })

  return (
    <div className="glass-panel mb-5 space-y-3 p-4">
      <p className="text-sm font-medium text-neutral-200">Start your film</p>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        {modelsDone ? (
          <Check size={13} className="shrink-0 text-emerald-400" aria-hidden />
        ) : (
          <Circle size={13} className="shrink-0 text-neutral-600" aria-hidden />
        )}
        <span className="text-neutral-400">Default models</span>
        <Select
          value={defaults.imageModelFamilyId ?? ''}
          onChange={(e) => setDefault('imageModelFamilyId', e.target.value || null)}
          aria-label="Default image model"
          className="w-44"
        >
          <option value="">image: not set</option>
          {families
            .filter((f) => f.mediaType === 'image')
            .map((f) => (
              <option key={f.id} value={f.id}>
                image: {f.displayName}
              </option>
            ))}
        </Select>
        <Select
          value={defaults.videoModelFamilyId ?? ''}
          onChange={(e) => setDefault('videoModelFamilyId', e.target.value || null)}
          aria-label="Default video model"
          className="w-44"
        >
          <option value="">video: not set</option>
          {families
            .filter((f) => f.mediaType === 'video')
            .map((f) => (
              <option key={f.id} value={f.id}>
                video: {f.displayName}
              </option>
            ))}
        </Select>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        {castDone ? (
          <Check size={13} className="shrink-0 text-emerald-400" aria-hidden />
        ) : (
          <Circle size={13} className="shrink-0 text-neutral-600" aria-hidden />
        )}
        <span className="text-neutral-400">Cast &amp; places</span>
        <span className="text-neutral-500">
          {counts ? `${counts.characters} characters · ${counts.locations} locations` : '…'}
        </span>
        <button
          type="button"
          onClick={() => navigate('project')}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-accent transition-colors hover:bg-white/[0.06]"
        >
          Open Library <ArrowRight size={11} aria-hidden />
        </button>
        <span className="text-neutral-600">
          Optional — the breakdown proposes characters too; adding views first gets consistent
          faces.
        </span>
      </div>
    </div>
  )
}
