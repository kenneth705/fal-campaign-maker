import { useRef, useState } from 'react'
import { clsx } from 'clsx'
import { X } from 'lucide-react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import type { GenerationDefaults } from '@shared/domain/hierarchy'
import { useModelFamilies } from '../../data'
import { Chip, IconButton, ModelSelect, Popover } from '../../ui/kit'
import * as cmd from '../project/commands'
import { useProjectStore } from '../project/projectStore'
import {
  buildDefaultsChain,
  inheritedAbove,
  resolveChainSource,
  type ChainLevel,
  type ChainTarget,
  type DefaultsKey
} from './chain'

// Which model generates a clip was decided by a chain nothing on screen showed.
// This chip is that chain: the effective video family and where it comes from,
// and one click opens every level of it, editable in place.

const LEVEL_WORD: Record<ChainLevel['label'], string> = {
  project: 'Project',
  act: 'Act',
  scene: 'Scene',
  clip: 'Clip'
}

const patchFor = (key: DefaultsKey, familyId: string | null): Partial<GenerationDefaults> =>
  key === 'videoModelFamilyId'
    ? { videoModelFamilyId: familyId }
    : { imageModelFamilyId: familyId }

export function EffectiveModelChip({
  target,
  compact = false,
  className
}: {
  target: ChainTarget
  /** Card-sized: no leading caption, tighter type. */
  compact?: boolean
  className?: string
}) {
  const snapshot = useProjectStore((s) => s.snapshot)
  const { data } = useModelFamilies()
  const families = data ?? []
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLSpanElement>(null)

  const chain = snapshot ? buildDefaultsChain(snapshot, target) : []
  if (chain.length === 0) return null

  // Names come from the WHOLE catalog, options only from enabled families: a
  // chain pointing at a disabled model must still say which one it is.
  const nameOf = (familyId: string | null) =>
    familyId ? (families.find((f) => f.id === familyId)?.displayName ?? 'unknown model') : null

  const video = resolveChainSource(chain, 'videoModelFamilyId')
  const videoName = nameOf(video.familyId)
  const sourceLevel = video.index === null ? null : chain[video.index]!

  return (
    <>
      <span
        ref={anchorRef}
        className={clsx('inline-flex', className)}
        // The chip lives inside clickable cards; opening it must not select them.
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
        }}
      >
        <Chip
          onClick={() => setOpen((v) => !v)}
          title={
            videoName
              ? `Video model: ${videoName} — set at ${sourceLevel ? LEVEL_WORD[sourceLevel.label] : 'project'} level. Click to change.`
              : 'No video model set anywhere in the chain. Click to set one.'
          }
          tone={videoName ? 'neutral' : 'warning'}
          className={compact ? 'text-[10px]' : undefined}
        >
          {compact ? null : <span className="text-neutral-500">model </span>}
          {videoName ?? '—'}
          <span className="text-neutral-500">
            {' · '}
            {sourceLevel ? LEVEL_WORD[sourceLevel.label] : 'unset'}
          </span>
        </Chip>
      </span>
      {open && (
        <Popover
          anchorEl={anchorRef.current}
          onClose={() => setOpen(false)}
          align="start"
          role="dialog"
          className="w-[24rem] p-3"
        >
          <p className="mb-2 text-xs text-neutral-300">
            {videoName ? (
              <>
                Effective: <span className="text-neutral-100">{videoName}</span>
                {sourceLevel && (
                  <span className="text-neutral-500"> (from {sourceLevel.name})</span>
                )}
              </>
            ) : (
              <span className="text-amber-300">No video model set — generation will skip.</span>
            )}
          </p>
          <ChainRows
            chain={chain}
            familyKey="videoModelFamilyId"
            families={families}
            mediaType="video"
            effectiveIndex={video.index}
          />
          <div className="my-3 border-t border-white/[0.08]" />
          <p className="mb-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
            Image model
          </p>
          <ChainRows
            chain={chain}
            familyKey="imageModelFamilyId"
            families={families}
            mediaType="image"
            effectiveIndex={resolveChainSource(chain, 'imageModelFamilyId').index}
          />
        </Popover>
      )}
    </>
  )
}

function ChainRows({
  chain,
  familyKey,
  families,
  mediaType,
  effectiveIndex
}: {
  chain: ChainLevel[]
  familyKey: DefaultsKey
  families: FamilyWithEndpoints[]
  mediaType: 'video' | 'image'
  effectiveIndex: number | null
}) {
  const execute = useProjectStore((s) => s.execute)
  const options = families
    .filter((f) => f.enabled && f.mediaType === mediaType)
    .map((f) => ({ id: f.id, name: f.displayName, favorite: f.favorite }))

  const set = (level: ChainLevel, familyId: string | null) =>
    void execute(
      cmd.patchDefaults(level.ownerType, level.ownerId, level.defaults, patchFor(familyKey, familyId))
    )

  // Closest level first: the one being looked at is the one most likely edited.
  const rows = chain.map((level, index) => ({ level, index })).reverse()

  return (
    <div className="space-y-1">
      {rows.map(({ level, index }) => {
        const own = level.defaults[familyKey] ?? null
        const inherited = inheritedAbove(chain, index, familyKey)
        const inheritedName = inherited.familyId
          ? (families.find((f) => f.id === inherited.familyId)?.displayName ?? 'unknown model')
          : null
        const inheritedFrom = inherited.index === null ? null : chain[inherited.index]!
        return (
          <div key={`${level.ownerType}:${level.ownerId}`} className="flex items-center gap-1.5">
            <span
              className={clsx(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                index === effectiveIndex ? 'bg-accent' : 'bg-transparent'
              )}
              aria-hidden
            />
            <span className="w-11 shrink-0 text-[11px] text-neutral-500">{level.label}</span>
            <ModelSelect
              families={options}
              value={own}
              onChange={(id) => set(level, id)}
              aria-label={`${level.label} ${mediaType} model`}
              className="min-w-0 flex-1 py-1 text-xs"
              inheritLabel={
                index === 0
                  ? 'None set'
                  : inheritedName && inheritedFrom
                    ? `Inherit — ${inheritedName} (from ${inheritedFrom.name})`
                    : 'Inherit — nothing set above'
              }
            />
            <IconButton
              label={`Clear the ${level.label} ${mediaType} model`}
              icon={<X size={12} aria-hidden />}
              size="sm"
              disabled={own === null}
              onClick={() => set(level, null)}
              className={own === null ? 'invisible' : undefined}
            />
          </div>
        )
      })}
    </div>
  )
}
