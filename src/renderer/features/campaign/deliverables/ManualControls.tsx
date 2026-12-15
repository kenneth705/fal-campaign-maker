import { useEffect, useState } from 'react'
import { Minus, Plus } from 'lucide-react'
import type { DeliverableView } from '@shared/campaign/domain'
import type { CampaignComposition } from '@shared/campaign/composition'
import { Button } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { useDocument } from '../preview/useDocument'
import { TextInput } from '../brief/inputs'

function roleText(doc: CampaignComposition, role: 'headline' | 'cta'): string | null {
  const layer = doc.layers.find((l) => l.role === role && l.kind === 'text')
  return layer && layer.kind === 'text' ? layer.text : null
}

function TextEdit({
  label,
  initial,
  onApply,
  disabled
}: {
  label: string
  initial: string
  onApply: (text: string) => Promise<boolean>
  disabled: boolean
}) {
  const [value, setValue] = useState(initial)
  const [saving, setSaving] = useState(false)
  useEffect(() => setValue(initial), [initial])
  const changed = value.trim() !== initial.trim() && value.trim() !== ''

  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={async (e) => {
        e.preventDefault()
        if (!changed) return
        setSaving(true)
        await onApply(value.trim())
        setSaving(false)
      }}
    >
      <span className="text-[11px] text-neutral-400">{label}</span>
      <div className="flex gap-1.5">
        <TextInput
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label={label}
          disabled={disabled}
        />
        <Button type="submit" size="sm" disabled={!changed || disabled} busy={saving}>
          Apply
        </Button>
      </div>
    </form>
  )
}

/** Small direct edits on this one deliverable — the same typed path chat edits use. */
export function ManualControls({
  projectId,
  deliverable: d
}: {
  projectId: string
  deliverable: DeliverableView
}) {
  const applyEdit = useCampaignStore((s) => s.applyEdit)
  const busy = useCampaignStore((s) => s.busy !== null)
  const docState = useDocument(projectId, d.documentId, d.headRevision)
  const doc = docState.kind === 'ready' ? docState.fetched.doc : null
  const hasLogo = doc?.layers.some((l) => l.role === 'logo') ?? false
  const headline = doc ? roleText(doc, 'headline') : null
  const cta = doc ? roleText(doc, 'cta') : null

  const scaleLogo = (factor: number, words: string) =>
    applyEdit([d.id], `Make the logo ${words} on ${d.label}`, [
      { op: 'scale', match: { roles: ['logo'] }, factor }
    ])

  return (
    <section
      className="flex flex-col gap-3 border-t border-white/[0.06] pt-3"
      aria-label="Quick edits"
    >
      <h4 className="text-xs font-medium text-neutral-300">Quick edits to this one</h4>
      {docState.kind === 'loading' && <p className="text-[11px] text-neutral-500">Loading…</p>}
      {docState.kind === 'error' && (
        <p className="text-[11px] text-red-300">Could not load this design: {docState.message}</p>
      )}
      {hasLogo && (
        <div className="flex items-center gap-2">
          <span className="flex-1 text-[11px] text-neutral-400">Logo size</span>
          <Button
            size="sm"
            icon={<Minus size={12} aria-hidden />}
            disabled={busy}
            onClick={() => void scaleLogo(0.9, '10% smaller')}
          >
            10%
          </Button>
          <Button
            size="sm"
            icon={<Plus size={12} aria-hidden />}
            disabled={busy}
            onClick={() => void scaleLogo(1.1, '10% bigger')}
          >
            10%
          </Button>
        </div>
      )}
      {headline !== null && (
        <TextEdit
          label="Headline"
          initial={headline}
          disabled={busy}
          onApply={(text) =>
            applyEdit([d.id], `Change the headline on ${d.label} to "${text}"`, [
              { op: 'setText', match: { roles: ['headline'] }, text }
            ])
          }
        />
      )}
      {cta !== null && (
        <TextEdit
          label="Button text"
          initial={cta}
          disabled={busy}
          onApply={(text) =>
            applyEdit([d.id], `Change the button text on ${d.label} to "${text}"`, [
              { op: 'setText', match: { roles: ['cta'] }, text }
            ])
          }
        />
      )}
    </section>
  )
}
