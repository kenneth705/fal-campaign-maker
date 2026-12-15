import { useEffect, useState } from 'react'
import type { GenerationDefaults } from '@shared/domain/hierarchy'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { ipc } from '../../lib/ipc'
import { patchLayerDefaults } from './layerDefaults'

// Inheritable generation defaults per layer (spec §5.2): closest non-null
// wins clip→scene→act→project; empty select = "Use inherited value".

export function DefaultsRow({
  ownerType,
  ownerId,
  defaults
}: {
  ownerType: 'project' | 'act' | 'scene'
  ownerId: string
  defaults: GenerationDefaults
}) {
  const [families, setFamilies] = useState<FamilyWithEndpoints[]>([])

  useEffect(() => {
    void ipc.listModelFamilies().then(({ families }) => setFamilies(families.filter((f) => f.enabled)))
  }, [])

  // Never merges onto the render-time `defaults` prop: two selects changed
  // inside one IPC round trip would each write the other's stale value back.
  const set = (patch: Partial<GenerationDefaults>) =>
    void patchLayerDefaults(ownerType, ownerId, defaults, patch)

  const familySelect = (
    kind: 'video' | 'image',
    key: 'videoModelFamilyId' | 'imageModelFamilyId'
  ) => (
    <label className="flex items-center gap-1.5">
      <span className="text-neutral-500">{kind} model</span>
      <select
        value={defaults[key] ?? ''}
        onChange={(e) => set({ [key]: e.target.value === '' ? null : e.target.value })}
        aria-label={`Default ${kind} model`}
        className="max-w-44 rounded border border-white/[0.08] bg-white/[0.06] px-1.5 py-0.5 [&>option]:bg-neutral-900"
      >
        <option value="">{ownerType === 'project' ? 'none' : 'inherit'}</option>
        {families
          .filter((f) => f.mediaType === kind)
          .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.displayName.localeCompare(b.displayName))
          .map((f) => (
            <option key={f.id} value={f.id}>
              {f.favorite ? '★ ' : ''}
              {f.displayName}
            </option>
          ))}
      </select>
    </label>
  )

  const chip = (
    label: string,
    key: 'durationSeconds' | 'resolution' | 'aspectRatio',
    options: string[],
    numeric = false
  ) => (
    <label className="flex items-center gap-1.5">
      <span className="text-neutral-500">{label}</span>
      <select
        value={defaults[key]?.toString() ?? ''}
        onChange={(e) =>
          set({ [key]: e.target.value === '' ? null : numeric ? Number(e.target.value) : e.target.value })
        }
        aria-label={`Default ${label}`}
        className="rounded border border-white/[0.08] bg-white/[0.06] px-1.5 py-0.5 [&>option]:bg-neutral-900"
      >
        <option value="">{ownerType === 'project' ? 'auto' : 'inherit'}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  )

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
      {familySelect('video', 'videoModelFamilyId')}
      {familySelect('image', 'imageModelFamilyId')}
      {chip('duration', 'durationSeconds', ['4', '5', '6', '8', '10', '12', '15'], true)}
      {chip('resolution', 'resolution', ['480p', '720p', '1080p'])}
      {chip('aspect', 'aspectRatio', ['16:9', '9:16', '1:1', '4:3'])}
    </div>
  )
}
