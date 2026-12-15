import { useEffect, useMemo, useState } from 'react'
import { Check, ExternalLink, Hammer, Plus, Sparkles, Trash2 } from 'lucide-react'
import { PLACEMENT_PRESETS } from '@shared/campaign/placements'
import { ratioLabel, type PlacementPreset } from '@shared/campaign/deliverables'
import { Button, IconButton, Select } from '../../../ui/kit'
import { ipc } from '../../../lib/ipc'
import { useCampaignStore, type BuildRequest } from '../campaignStore'
import { groupByRatio, parseVersions, versionsForCount } from '../lib/ratio-groups'
import { reportFailure } from '../lib/errors'
import { TextInput } from './inputs'

type CustomSize = BuildRequest['custom'][number]

const BY_PLATFORM: Array<[string, PlacementPreset[]]> = (() => {
  const map = new Map<string, PlacementPreset[]>()
  for (const p of PLACEMENT_PRESETS) map.set(p.platform, [...(map.get(p.platform) ?? []), p])
  return [...map.entries()]
})()

function StatusBadge({ preset }: { preset: PlacementPreset }) {
  if (preset.status === 'verified') {
    return (
      <span
        className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] text-neutral-200"
        title={`Checked against the platform's own spec on ${preset.source.verified}${preset.source.note ? `. ${preset.source.note}` : ''}`}
      >
        verified
      </span>
    )
  }
  if (preset.status === 'partial') {
    return (
      <span
        className="rounded-full bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-300"
        title={preset.source.note ?? 'Some values were not published by the platform.'}
      >
        partial
      </span>
    )
  }
  return (
    <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-neutral-400">
      custom
    </span>
  )
}

async function openSource(url: string) {
  try {
    await ipc.openExternalUrl({ url })
  } catch (error) {
    reportFailure('That page could not be opened', error)
  }
}

export function DeploymentPicker({ title = 'Where will the ads run?' }: { title?: string }) {
  const brief = useCampaignStore((s) => s.state?.campaign.brief)
  const buildDeliverables = useCampaignStore((s) => s.buildDeliverables)
  const updateBrief = useCampaignStore((s) => s.updateBrief)
  // Deliverables are derived from approved masters. Before that exists, this
  // panel only records the placements in the brief (no jump to Deliverables).
  const mastersApproved = useCampaignStore((s) =>
    (s.state?.deliverables ?? []).some((d) => d.isMaster && d.approvedRevision !== null)
  )
  const [saved, setSaved] = useState(false)
  const proposeConcepts = useCampaignStore((s) => s.proposeConcepts)
  const hasConcepts = useCampaignStore((s) => (s.state?.concepts ?? []).length > 0)
  const [proposing, setProposing] = useState(false)
  const briefPresetKey = useMemo(
    () => [...new Set((brief?.channels ?? []).flatMap((c) => c.presetIds))].sort().join('|'),
    [brief]
  )
  const [checked, setChecked] = useState<Set<string>>(
    () => new Set(briefPresetKey ? briefPresetKey.split('|') : [])
  )
  const [touched, setTouched] = useState(false)
  const [custom, setCustom] = useState<CustomSize[]>([])
  const [versionsText, setVersionsText] = useState(
    versionsForCount(brief?.variants.count ?? null).join(', ')
  )
  const [building, setBuilding] = useState(false)

  // Follow the brief (the interview may pick channels) until the user edits here.
  useEffect(() => {
    if (!touched) setChecked(new Set(briefPresetKey ? briefPresetKey.split('|') : []))
  }, [briefPresetKey, touched])
  const variantCount = brief?.variants.count ?? null
  useEffect(() => {
    if (!touched) setVersionsText(versionsForCount(variantCount).join(', '))
  }, [variantCount, touched])

  const setPicked = useCampaignStore((s) => s.setPickedPresetIds)
  // The chat's "Build deliverables" shortcut builds what is ticked here, not
  // only what the brief last saved.
  useEffect(() => {
    setPicked(touched ? [...checked] : null)
  }, [checked, touched, setPicked])
  useEffect(() => () => setPicked(null), [setPicked])

  const toggle = (id: string) => {
    setTouched(true)
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const chosen = useMemo(
    () => [
      ...PLACEMENT_PRESETS.filter((p) => checked.has(p.id)).map((p) => ({
        key: p.id,
        label: p.label,
        width: p.width,
        height: p.height
      })),
      ...custom.map((c, i) => ({
        key: `custom-${i}`,
        label: `${c.platform} ${c.placement} (custom)`,
        width: c.width,
        height: c.height
      }))
    ],
    [checked, custom]
  )
  const groups = useMemo(() => groupByRatio(chosen), [chosen])
  const versions = parseVersions(versionsText)

  const build = async () => {
    setBuilding(true)
    await buildDeliverables({ presetIds: [...checked], custom, versions })
    setBuilding(false)
  }

  const savePlacements = async () => {
    if (!brief) return
    setBuilding(true)
    const byChannel = new Map<string, { platform: string; placement: string | null; presetIds: string[]; paid: boolean | null }>()
    for (const preset of PLACEMENT_PRESETS.filter((p) => checked.has(p.id))) {
      const key = `${preset.platform}|${preset.placement}`
      const existing = brief.channels.find((c) => c.platform === preset.platform && c.placement === preset.placement)
      const channel = byChannel.get(key) ?? { platform: preset.platform, placement: preset.placement, presetIds: [], paid: existing?.paid ?? null }
      channel.presetIds.push(preset.id)
      byChannel.set(key, channel)
    }
    // Channels the user named without sizes stay; ticked sizes replace the rest.
    const unsized = brief.channels.filter((c) => c.presetIds.length === 0 && ![...byChannel.values()].some((n) => n.platform === c.platform))
    const ok = await updateBrief({ ...brief, channels: [...byChannel.values(), ...unsized] })
    setBuilding(false)
    if (ok) {
      setTouched(false)
      setSaved(true)
    }
  }

  return (
    <section className="glass-panel p-4" aria-labelledby="deploy-heading">
      <h2 id="deploy-heading" className="mb-1 text-sm font-medium text-white">
        {title}
      </h2>
      <p className="mb-3 text-xs text-neutral-500">
        Tick every placement you need. Each one becomes its own file with its own approval.
      </p>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {BY_PLATFORM.map(([platform, presets]) => (
          <fieldset key={platform} className="min-w-0">
            <legend className="mb-1.5 text-xs font-medium text-neutral-300">{platform}</legend>
            <ul className="flex flex-col gap-0.5">
              {presets.map((p) => (
                <li
                  key={p.id}
                  className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-white/[0.04]"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={checked.has(p.id)}
                      onChange={() => toggle(p.id)}
                      className="accent-[rgb(var(--accent))]"
                    />
                    <span className="min-w-0 truncate text-neutral-200">{p.placement}</span>
                    <span className="shrink-0 text-neutral-500">
                      {p.kinds.includes('video') ? 'video' : 'still'} · {p.width}×{p.height} ·{' '}
                      {ratioLabel(p.width, p.height)}
                    </span>
                  </label>
                  <StatusBadge preset={p} />
                  {p.source.url && (
                    <IconButton
                      label={`Open ${platform}'s spec page`}
                      size="sm"
                      icon={<ExternalLink size={11} aria-hidden />}
                      onClick={() => void openSource(p.source.url)}
                    />
                  )}
                </li>
              ))}
            </ul>
          </fieldset>
        ))}
      </div>

      <CustomSizes
        custom={custom}
        onChange={(next) => {
          setTouched(true)
          setCustom(next)
        }}
      />

      <div className="mt-4 border-t border-white/[0.06] pt-3">
        <h3 className="mb-2 text-xs font-medium text-neutral-400">
          Your deliverables ({chosen.length}
          {versions.length > 1 ? ` × ${versions.length} versions` : ''})
        </h3>
        {groups.length === 0 ? (
          <p className="text-xs text-neutral-600">Nothing picked yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {groups.map((g) => (
              <li key={g.ratio} className="hairline rounded-md px-3 py-2">
                <p className="mb-1 text-[11px] font-medium text-neutral-300">{g.heading}</p>
                <ul className="flex flex-wrap gap-1.5">
                  {g.items.map((item) => (
                    <li
                      key={item.key}
                      className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] text-neutral-300"
                    >
                      {item.label} · {item.width}×{item.height}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-neutral-400">
            Creative versions
            <TextInput
              className="w-32"
              value={versionsText}
              onChange={(e) => {
                setTouched(true)
                setVersionsText(e.target.value)
              }}
              aria-describedby="versions-hint"
            />
          </label>
          <p id="versions-hint" className="flex-1 text-[11px] text-neutral-600">
            One letter per version, e.g. “A” or “A, B”.
          </p>
          {mastersApproved ? (
            <Button
              variant="primary"
              icon={<Hammer size={14} aria-hidden />}
              disabled={chosen.length === 0}
              busy={building}
              onClick={() => void build()}
            >
              Build deliverables
            </Button>
          ) : (
            <div className="flex flex-col items-end gap-1">
              <Button
                variant="primary"
                icon={<Check size={14} aria-hidden />}
                disabled={chosen.length === 0}
                busy={building}
                onClick={() => void savePlacements()}
              >
                {saved && !touched ? 'Placements saved' : 'Save placements'}
              </Button>
              <p className="text-[11px] text-neutral-500">
                {custom.length ? 'Custom sizes are added when you build. ' : ''}
                Deliverables are built after you approve the masters.
              </p>
              {!hasConcepts && (
                <Button
                  variant="outline"
                  icon={<Sparkles size={14} aria-hidden />}
                  busy={proposing}
                  disabled={!brief?.readyForConcepts}
                  title={brief?.readyForConcepts ? undefined : 'Finish the interview first — the chat will say when the brief is ready.'}
                  onClick={async () => {
                    setProposing(true)
                    await proposeConcepts(3)
                    setProposing(false)
                  }}
                >
                  Next: propose concepts
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

function CustomSizes({
  custom,
  onChange
}: {
  custom: CustomSize[]
  onChange: (next: CustomSize[]) => void
}) {
  const [row, setRow] = useState<CustomSize>({
    platform: '',
    placement: '',
    kind: 'static',
    width: 1080,
    height: 1080
  })
  const valid =
    row.platform.trim() !== '' &&
    row.placement.trim() !== '' &&
    Number.isInteger(row.width) &&
    Number.isInteger(row.height) &&
    row.width >= 16 &&
    row.height >= 16 &&
    row.width <= 8192 &&
    row.height <= 8192

  return (
    <div className="mt-4">
      <h3 className="mb-1.5 text-xs font-medium text-neutral-400">Custom size</h3>
      {custom.length > 0 && (
        <ul className="mb-2 flex flex-col gap-1">
          {custom.map((c, i) => (
            <li key={i} className="flex items-center gap-2 text-xs text-neutral-300">
              <span className="flex-1">
                {c.platform} · {c.placement} · {c.kind === 'video' ? 'video' : 'still'} · {c.width}×
                {c.height}
              </span>
              <IconButton
                label="Remove custom size"
                size="sm"
                icon={<Trash2 size={11} aria-hidden />}
                onClick={() => onChange(custom.filter((_, j) => j !== i))}
              />
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-[1fr_1fr_6rem_5rem_5rem_auto] items-center gap-2">
        <TextInput
          aria-label="Platform"
          placeholder="Platform"
          value={row.platform}
          onChange={(e) => setRow({ ...row, platform: e.target.value })}
        />
        <TextInput
          aria-label="Placement"
          placeholder="Placement"
          value={row.placement}
          onChange={(e) => setRow({ ...row, placement: e.target.value })}
        />
        <Select
          aria-label="Kind"
          value={row.kind}
          onChange={(e) =>
            setRow({ ...row, kind: e.target.value === 'video' ? 'video' : 'static' })
          }
        >
          <option value="static">Still</option>
          <option value="video">Video</option>
        </Select>
        <TextInput
          aria-label="Width"
          type="number"
          min={16}
          max={8192}
          value={row.width}
          onChange={(e) => setRow({ ...row, width: Math.round(Number(e.target.value)) })}
        />
        <TextInput
          aria-label="Height"
          type="number"
          min={16}
          max={8192}
          value={row.height}
          onChange={(e) => setRow({ ...row, height: Math.round(Number(e.target.value)) })}
        />
        <Button
          size="sm"
          icon={<Plus size={12} aria-hidden />}
          disabled={!valid}
          onClick={() => {
            onChange([
              ...custom,
              { ...row, platform: row.platform.trim(), placement: row.placement.trim() }
            ])
            setRow({ ...row, placement: '' })
          }}
        >
          Add
        </Button>
      </div>
    </div>
  )
}
