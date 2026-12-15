import { useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import type { CampaignBrief } from '@shared/campaign/domain'
import { Badge, Button, Field, IconButton, Select } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { INPUT_CLASS, TextArea, TextInput, TriSelect } from './inputs'
import { MentionChips, MentionTextarea, useMentionAssets } from '../mentions/MentionTextarea'

type TextKey =
  'brand' | 'product' | 'purpose' | 'audience' | 'message' | 'tone' | 'cta' | 'destination' | 'artDirection'

const TEXT_FIELDS: Array<{ key: TextKey; label: string; long?: boolean; placeholder?: string }> = [
  { key: 'brand', label: 'Brand' },
  { key: 'product', label: 'Product' },
  { key: 'purpose', label: 'What the campaign is for', long: true },
  { key: 'audience', label: 'Who it’s for', long: true },
  { key: 'message', label: 'Key message', long: true },
  { key: 'tone', label: 'Tone', placeholder: 'e.g. confident, playful' },
  { key: 'cta', label: 'Call to action', placeholder: 'e.g. Try it free' },
  { key: 'destination', label: 'Where the ad links to', placeholder: 'https://…' },
  {
    key: 'artDirection',
    label: 'Art direction — how it should look and what must appear',
    long: true,
    placeholder:
      'e.g. Use our gameplay footage instead of generated video. Keep the game’s pixel-art style and palette. Show #Mascot animated in the bottom-left corner over the footage. Use #Logo. Avoid photoreal people. Type # to reference one of your assets.'
  }
]

function parseDurations(text: string): number[] {
  return text
    .split(/[\s,]+/)
    .map((s) => Number(s.replace(/s$/i, '')))
    .filter((n) => Number.isFinite(n) && n > 0)
}

export function BriefForm() {
  const brief = useCampaignStore((s) => s.state?.campaign.brief)
  const revision = useCampaignStore((s) => s.state?.campaign.briefRevision ?? 0)
  const updateBrief = useCampaignStore((s) => s.updateBrief)
  const projectId = useCampaignStore((s) => s.projectId) ?? ''
  const mentionAssets = useMentionAssets()
  const [draft, setDraft] = useState<CampaignBrief | null>(brief ?? null)
  const [baseRevision, setBaseRevision] = useState(revision)
  const [durations, setDurations] = useState((brief?.videoDurationsSec ?? []).join(', '))
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)

  // Take in chat-driven brief updates unless the user has unsaved edits.
  useEffect(() => {
    if (!brief || revision === baseRevision || dirty) return
    setDraft(brief)
    setDurations(brief.videoDurationsSec.join(', '))
    setBaseRevision(revision)
  }, [brief, revision, baseRevision, dirty])

  if (!draft || !brief) return null
  const changedElsewhere = dirty && revision !== baseRevision

  const patch = (next: Partial<CampaignBrief>) => {
    setDraft({ ...draft, ...next })
    setDirty(true)
  }

  const discard = () => {
    setDraft(brief)
    setDurations(brief.videoDurationsSec.join(', '))
    setBaseRevision(revision)
    setDirty(false)
  }

  const save = async () => {
    setSaving(true)
    const ok = await updateBrief({ ...draft, videoDurationsSec: parseDurations(durations) })
    setSaving(false)
    if (ok) {
      setDirty(false)
    }
  }

  return (
    <section className="glass-panel p-4" aria-labelledby="brief-heading">
      <div className="mb-3 flex items-center gap-2">
        <h2 id="brief-heading" className="text-sm font-medium text-white">
          Brief
        </h2>
        {brief.readyForConcepts && <Badge tone="accent">Ready for concepts</Badge>}
        <div className="ml-auto flex gap-2">
          {dirty && (
            <Button size="sm" variant="ghost" onClick={discard} disabled={saving}>
              Discard changes
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={!dirty}
            busy={saving}
            onClick={() => void save()}
          >
            Save brief
          </Button>
        </div>
      </div>
      {changedElsewhere && (
        <p
          className="mb-3 rounded-md border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200"
          role="status"
        >
          The brief was also updated from the chat. Saving now may be refused — discard your changes
          to see the latest.
        </p>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {TEXT_FIELDS.map((f) => (
          <Field key={f.key} label={f.label} className={f.long ? 'md:col-span-2' : undefined}>
            {f.key === 'artDirection' ? (
              <div className="flex flex-col gap-1.5">
                <MentionTextarea
                  id="brief-art-direction"
                  value={draft.artDirection}
                  onValueChange={(text) => patch({ artDirection: text })}
                  assets={mentionAssets}
                  projectId={projectId}
                  placeholder={f.placeholder}
                  className={`${INPUT_CLASS} min-h-24 resize-y`}
                />
                <MentionChips text={draft.artDirection} assets={mentionAssets} projectId={projectId} />
              </div>
            ) : f.long ? (
              <TextArea
                value={draft[f.key]}
                onChange={(e) => patch({ [f.key]: e.target.value })}
                placeholder={f.placeholder}
              />
            ) : (
              <TextInput
                value={draft[f.key]}
                onChange={(e) => patch({ [f.key]: e.target.value })}
                placeholder={f.placeholder}
              />
            )}
          </Field>
        ))}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Field label="Still images">
          <TriSelect
            label="Still images"
            value={draft.wantsStatic}
            onChange={(v) => patch({ wantsStatic: v })}
          />
        </Field>
        <Field label="Videos">
          <TriSelect
            label="Videos"
            value={draft.wantsVideo}
            onChange={(v) => patch({ wantsVideo: v })}
          />
        </Field>
        <Field label="Video lengths (seconds)" hint="e.g. 6, 15">
          <TextInput
            value={durations}
            onChange={(e) => {
              setDurations(e.target.value)
              setDirty(true)
            }}
          />
        </Field>
        <Field label="Creative versions" hint="How many different takes to test">
          <Select
            value={draft.variants.count === null ? '' : String(draft.variants.count)}
            onChange={(e) =>
              patch({
                variants: {
                  ...draft.variants,
                  count: e.target.value ? Number(e.target.value) : null
                }
              })
            }
          >
            <option value="">Not decided</option>
            <option value="1">Just one</option>
            {[2, 3, 4, 5, 6].map((n) => (
              <option key={n} value={n}>
                {n} versions
              </option>
            ))}
          </Select>
        </Field>
        {(['voiceover', 'music', 'sfx', 'captions'] as const).map((k) => (
          <Field
            key={k}
            label={
              {
                voiceover: 'Voiceover',
                music: 'Music',
                sfx: 'Sound effects',
                captions: 'Captions'
              }[k]
            }
          >
            <TriSelect
              label={k}
              value={draft.sound[k]}
              onChange={(v) => patch({ sound: { ...draft.sound, [k]: v } })}
            />
          </Field>
        ))}
      </div>

      <ClaimsEditor claims={draft.claims} onChange={(claims) => patch({ claims })} />
    </section>
  )
}

function ClaimsEditor({
  claims,
  onChange
}: {
  claims: CampaignBrief['claims']
  onChange: (claims: CampaignBrief['claims']) => void
}) {
  const update = (i: number, next: Partial<CampaignBrief['claims'][number]>) =>
    onChange(claims.map((c, j) => (j === i ? { ...c, ...next } : c)))

  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-xs font-medium text-neutral-400">Claims</h3>
        <span className="text-[11px] text-neutral-600">
          Every number or promise needs a source.
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          icon={<Plus size={12} aria-hidden />}
          onClick={() => onChange([...claims, { claim: '', evidence: null }])}
        >
          Add claim
        </Button>
      </div>
      {claims.length === 0 ? (
        <p className="text-xs text-neutral-600">No claims yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {claims.map((c, i) => (
            <li key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
              <TextInput
                aria-label={`Claim ${i + 1}`}
                value={c.claim}
                onChange={(e) => update(i, { claim: e.target.value })}
              />
              <div className="relative">
                <TextInput
                  aria-label={`Source for claim ${i + 1}`}
                  value={c.evidence ?? ''}
                  placeholder="Source or evidence"
                  onChange={(e) =>
                    update(i, { evidence: e.target.value.trim() ? e.target.value : null })
                  }
                />
                {c.evidence === null && (
                  <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-amber-400/15 px-1.5 text-[10px] text-amber-300">
                    no source
                  </span>
                )}
              </div>
              <IconButton
                label={`Remove claim ${i + 1}`}
                size="sm"
                icon={<Trash2 size={12} aria-hidden />}
                onClick={() => onChange(claims.filter((_, j) => j !== i))}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
