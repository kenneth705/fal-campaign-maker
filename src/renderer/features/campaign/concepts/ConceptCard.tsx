import { clsx } from 'clsx'
import type { ReactNode } from 'react'
import { Check } from 'lucide-react'
import type { Concept, ConceptEditPatch } from '@shared/campaign/domain'
import { Badge, Button } from '../../../ui/kit'
import { InlineEdit } from './InlineEdit'

type TextField = Exclude<keyof ConceptEditPatch, 'beats'>
/** Commit handler for a field, or undefined when the card is read-only right now. */
type Editor = (field: TextField) => ((next: string) => Promise<boolean>) | undefined

function Swatches({ palette }: { palette: NonNullable<Concept['palette']> }) {
  const entries: Array<[string, string | null]> = [
    ['Background', palette.background],
    ['Text', palette.text],
    ['Accent', palette.accent],
    ['Button text', palette.ctaText],
    ['Dust', palette.dust],
    ['Dust (secondary)', palette.dustSecondary]
  ]
  return (
    <ul className="flex gap-1" aria-label="Colour palette">
      {entries.map(([name, color]) =>
        color ? (
          <li
            key={name}
            title={`${name}: ${color}`}
            className="h-5 w-5 rounded-full border border-white/15"
            style={{ background: color }}
          >
            <span className="sr-only">
              {name} {color}
            </span>
          </li>
        ) : null
      )}
    </ul>
  )
}

function Updated({ changed, children }: { changed: boolean; children: ReactNode }) {
  return (
    <div className={clsx(changed && 'border-l-2 border-accent/70 pl-2')}>
      {children}
      {changed && <span className="text-[9px] font-medium uppercase tracking-wide text-accent">Updated</span>}
    </div>
  )
}

/** Headline / subhead / CTA set in the concept's own colours. */
function TypeSpecimen({ concept, changed, edit }: { concept: Concept; changed: Set<string>; edit: Editor }) {
  const p = concept.palette
  return (
    <div
      className="flex flex-col items-start gap-1.5 rounded-md p-4"
      style={{ background: p?.background ?? 'rgba(255,255,255,0.04)', color: p?.text ?? '#fff' }}
    >
      <Updated changed={changed.has('headline')}>
        <InlineEdit label="Headline" value={concept.headline} onCommit={edit('headline')} className="text-lg font-semibold leading-tight" />
      </Updated>
      {(concept.subhead || changed.has('subhead')) && (
        <Updated changed={changed.has('subhead')}>
          {concept.subhead
            ? <InlineEdit label="Subhead" value={concept.subhead} onCommit={edit('subhead')} className="text-xs opacity-80" />
            : <p className="text-xs opacity-80">Subhead removed</p>}
        </Updated>
      )}
      {(concept.cta || changed.has('cta')) && (
        <Updated changed={changed.has('cta')}>
          {concept.cta ? (
            <span
              className="mt-1 inline-block rounded-full px-3 py-1 text-[11px] font-medium"
              style={{ background: p?.accent ?? 'rgb(var(--accent))', color: p?.ctaText ?? '#fff' }}
            >
              <InlineEdit label="Call to action" as="span" fit value={concept.cta} onCommit={edit('cta')} />
            </span>
          ) : <p className="text-xs opacity-80">CTA removed</p>}
        </Updated>
      )}
    </div>
  )
}

function Section({ label, children, changed = false, onCommit }: { label: string; children: string; changed?: boolean; onCommit?: (next: string) => Promise<boolean> }) {
  if (!children.trim() && !changed) return null
  return (
    <div className={clsx(changed && 'border-l-2 border-accent/70 pl-2')}>
      <p className="text-[10px] font-medium uppercase tracking-wide text-neutral-500">{label}</p>
      {children
        ? <InlineEdit label={label} multiline value={children} onCommit={onCommit} className="whitespace-pre-wrap text-xs text-neutral-300" />
        : <p className="whitespace-pre-wrap text-xs text-neutral-300">Removed</p>}
      {changed && <span className="text-[9px] font-medium uppercase tracking-wide text-accent">Updated</span>}
    </div>
  )
}

export interface ConceptCardProps {
  concept: Concept
  history?: Concept[]
  onSelect?: () => void
  selecting?: boolean
  disabled?: boolean
  /** Hand edit of the card's copy; omitted for read-only cards. */
  onEdit?: (patch: ConceptEditPatch) => Promise<boolean>
  /** Editing is paused (selection, generation or another save in progress). */
  editDisabled?: boolean
}

export function ConceptCard({ concept, history = [], onSelect, selecting, disabled, onEdit, editDisabled }: ConceptCardProps) {
  const selected = concept.status === 'selected'
  const canEdit = Boolean(onEdit) && !editDisabled
  const edit: Editor = (field) => (canEdit && onEdit ? (next) => onEdit({ [field]: next }) : undefined)
  const commitBeats = canEdit && onEdit
    ? (next: string) => onEdit({ beats: next.split('\n').map((beat) => beat.trim()).filter(Boolean) })
    : undefined
  const changed = new Set((concept.version ?? 1) > 1 ? concept.changedFields ?? [] : [])
  const earlier = history.filter((entry) => entry.id !== concept.id)
  return (
    <article
      className={clsx(
        'glass-panel flex flex-col gap-3 p-4',
        selected && 'border-accent/60 ring-1 ring-accent/40'
      )}
      aria-label={`Concept: ${concept.title}`}
    >
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <Updated changed={changed.has('title')}>
            <InlineEdit as="h3" label="Title" value={concept.title} onCommit={edit('title')} className="text-sm font-medium text-white" />
          </Updated>
          <Updated changed={changed.has('hook')}>
            <InlineEdit label="Hook" multiline value={concept.hook} onCommit={edit('hook')} className="text-xs text-neutral-400" />
          </Updated>
        </div>
        {(concept.version ?? 1) > 1 && <Badge tone="neutral">v{concept.version}</Badge>}
        {selected && (
          <Badge tone="accent" className="gap-1">
            <Check size={10} aria-hidden /> Chosen
          </Badge>
        )}
      </header>
      {(concept.version ?? 1) > 1 && concept.revisionNote && (
        <p className="text-[11px] text-accent">
          {concept.revisionSource === 'hand' ? 'Edited by hand' : concept.revisionSource === 'undo' ? concept.revisionNote : `Revised in chat: ${concept.revisionNote}`}
        </p>
      )}
      <TypeSpecimen concept={concept} changed={changed} edit={edit} />
      {concept.palette && (
        <Updated changed={changed.has('palette')}>
          <Swatches palette={concept.palette} />
        </Updated>
      )}
      <Section label="The idea" changed={changed.has('compositionIdea')} onCommit={edit('compositionIdea')}>{concept.compositionIdea}</Section>
      <Section label="Voiceover" changed={changed.has('voScript')} onCommit={edit('voScript')}>{concept.voScript}</Section>
      {(concept.beats.length > 0 || changed.has('beats')) && (
        <div className={clsx(changed.has('beats') && 'border-l-2 border-accent/70 pl-2')}>
          <p className="text-[10px] font-medium uppercase tracking-wide text-neutral-500">Beats</p>
          {concept.beats.length > 0 ? (
            <InlineEdit label="Beats (one per line)" multiline value={concept.beats.join('\n')} onCommit={commitBeats} className="mt-1 text-[10px] text-neutral-300">
              <span className="flex flex-wrap gap-1">
                {concept.beats.map((beat, index) => (
                  <span key={`${beat}-${index}`} className="rounded bg-white/5 px-1.5 py-0.5">{beat}</span>
                ))}
              </span>
            </InlineEdit>
          ) : <span className="mt-1 block text-[10px] text-neutral-400">Removed</span>}
          {changed.has('beats') && <span className="text-[9px] font-medium uppercase tracking-wide text-accent">Updated</span>}
        </div>
      )}
      {(concept.mediaPlan.some((item) => item.source === 'supplied') || (concept.overlays?.length ?? 0) > 0 || changed.has('overlays')) && (
        <Section label="Uses your assets" changed={changed.has('overlays') || changed.has('mediaPlan')}>
          {[
            ...concept.mediaPlan.filter((item) => item.source === 'supplied').map((item) => `${item.role}: ${item.assets.length ? item.assets.join(', ') : 'your supplied media'}`),
            ...(concept.overlays ?? []).map((o) => `${o.asset} — ${o.position.replace('-', ' ')}${o.motion === 'none' ? '' : `, ${o.motion === 'pop' ? 'pops in' : 'idle motion'}`}`)
          ].join('\n')}
        </Section>
      )}
      {(concept.montage.length > 0 || concept.voDirection || concept.musicDirection || concept.sfxDirection || concept.mediaPlan.length > 0 || concept.message || ['montage', 'voDirection', 'musicDirection', 'sfxDirection', 'mediaPlan', 'message'].some((field) => changed.has(field))) && (
        <details className="text-xs">
          <summary className="cursor-pointer text-neutral-400">More detail</summary>
          <div className="mt-2 flex flex-col gap-2">
            <Section label="Message" changed={changed.has('message')} onCommit={edit('message')}>{concept.message}</Section>
            <Section label="Voice direction" changed={changed.has('voDirection')} onCommit={edit('voDirection')}>{concept.voDirection}</Section>
            <Section label="Music direction" changed={changed.has('musicDirection')} onCommit={edit('musicDirection')}>{concept.musicDirection}</Section>
            <Section label="Sound effects" changed={changed.has('sfxDirection')} onCommit={edit('sfxDirection')}>{concept.sfxDirection}</Section>
            {(concept.montage.length > 0 || changed.has('montage')) && (
              <Section label="Montage subjects" changed={changed.has('montage')}>
                {concept.montage.map((shot) => shot.subject).join(' · ')}
              </Section>
            )}
            {(concept.mediaPlan.length > 0 || changed.has('mediaPlan')) && (
              <Section label="Media plan" changed={changed.has('mediaPlan')}>
                {concept.mediaPlan.map((item) => `${item.role}${item.source === 'supplied' ? ' (your media)' : ''}: ${item.description}`).join('\n')}
              </Section>
            )}
          </div>
        </details>
      )}
      <Section label="Why it fits">{concept.whyItFits}</Section>
      {earlier.length > 0 && (
        <details className="border-t border-white/10 pt-2 text-xs">
          <summary className="cursor-pointer text-neutral-400">History ({earlier.length} earlier)</summary>
          <ol className="mt-2 space-y-2">
            {earlier.map((entry) => (
              <li key={entry.id} className="border-l border-white/10 pl-2 text-neutral-400">
                <span className="font-medium text-neutral-300">v{entry.version ?? 1}</span>
                <span className="ml-2 text-[10px] text-neutral-500">{new Date(entry.createdAt).toLocaleString()}</span>
                <p>{entry.revisionNote || 'Original concept'}</p>
                <p className="text-neutral-300">{entry.headline}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
      {onSelect && !selected && (
        <Button
          variant="outline"
          className="mt-auto"
          busy={selecting}
          disabled={disabled}
          onClick={onSelect}
        >
          Choose this concept
        </Button>
      )}
    </article>
  )
}
