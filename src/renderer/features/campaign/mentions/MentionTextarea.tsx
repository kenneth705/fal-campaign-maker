import { forwardRef, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type TextareaHTMLAttributes } from 'react'
import { clsx } from 'clsx'
import { AlertTriangle, FileText, Film, Music } from 'lucide-react'
import type { CampaignAsset } from '@shared/ipc/schema/campaign'
import { activeMentionQuery, filterMentionCandidates, insertMention, resolveMentions } from '@shared/campaign/asset-mentions'
import { thumbUrl } from '../../../lib/mediaUrl'
import { useCampaignStore } from '../campaignStore'

const EMPTY: CampaignAsset[] = []

/** The campaign's own (non-generated) assets, in #token order — the same order main resolves in. */
export function useMentionAssets(): CampaignAsset[] {
  const assets = useCampaignStore((s) => s.state?.assets ?? EMPTY)
  const fonts = useCampaignStore((s) => s.state?.fonts ?? [])
  return useMemo(() => [
    ...assets.filter((a) => a.source !== 'generated'),
    ...fonts.map((font): CampaignAsset => ({ assetId: `font:${font.libraryRevisionId}`, source: 'library', revisionId: font.libraryRevisionId, name: font.family, role: 'font', mediaKind: 'image', width: null, height: null, durationSec: null, url: '', libraryRevisionId: font.libraryRevisionId, provenance: 'brand font' }))
  ], [assets, fonts])
}

export function MentionThumb({ asset, projectId, size = 28 }: { asset: CampaignAsset; projectId: string; size?: number }) {
  const [broken, setBroken] = useState(false)
  const box = { width: size, height: size }
  if (asset.role !== 'font' && (asset.mediaKind === 'image' || asset.mediaKind === 'video') && !broken) {
    return (
      <img
        src={asset.mediaKind === 'video' ? thumbUrl(projectId, asset.revisionId) : asset.url}
        alt=""
        style={box}
        className="shrink-0 rounded bg-black/40 object-contain"
        onError={() => setBroken(true)}
        draggable={false}
      />
    )
  }
  const Icon = asset.role === 'font' ? FileText : asset.mediaKind === 'audio' ? Music : asset.mediaKind === 'video' ? Film : FileText
  return (
    <span style={box} className="flex shrink-0 items-center justify-center rounded bg-black/40">
      <Icon size={Math.round(size * 0.5)} className="text-neutral-500" aria-hidden />
    </span>
  )
}

export interface MentionTextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> {
  value: string
  onValueChange: (text: string) => void
  assets: CampaignAsset[]
  projectId: string
  /** Open the suggestion list above the field (chat composer at the bottom of the pane). */
  placement?: 'above' | 'below'
}

/**
 * Plain-text field with `#` asset autocomplete: typing `#` lists the
 * campaign's assets (thumbnail, name, role), filtered as you type; ↑/↓ move,
 * Enter/Tab/click insert `#Token `, Esc closes. The stored value stays text.
 */
export const MentionTextarea = forwardRef<HTMLTextAreaElement, MentionTextareaProps>(function MentionTextarea(
  { value, onValueChange, assets, projectId, placement = 'below', onKeyDown, className, ...rest },
  forwarded
) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(forwarded, () => ref.current!, [])
  const [caret, setCaret] = useState<number | null>(null)
  const [active, setActive] = useState(0)
  const [dismissedAt, setDismissedAt] = useState<number | null>(null)
  const query = caret === null ? null : activeMentionQuery(value, caret)
  const open = query !== null && dismissedAt !== query.start && assets.length > 0
  const candidates = useMemo(() => (open && query ? filterMentionCandidates(assets, query.query) : []), [open, query, assets])
  const listId = `${rest.id ?? 'mention'}-suggestions`

  const sync = () => setCaret(ref.current?.selectionStart ?? null)

  const choose = (token: string) => {
    if (!query || caret === null) return
    const next = insertMention(value, query.start, caret, token)
    onValueChange(next.text)
    setActive(0)
    setCaret(next.caret)
    requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open && candidates.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : candidates.length - 1)) % candidates.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
        e.preventDefault()
        choose(candidates[Math.min(active, candidates.length - 1)]!.token)
        return
      }
    }
    if (open && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setDismissedAt(query!.start)
      return
    }
    onKeyDown?.(e)
  }

  return (
    <div className="relative flex-1">
      <textarea
        {...rest}
        ref={ref}
        value={value}
        className={className}
        role="combobox"
        aria-expanded={open && candidates.length > 0}
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        onChange={(e) => {
          onValueChange(e.target.value)
          setCaret(e.target.selectionStart)
          setActive(0)
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={(e) => {
          if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) sync()
        }}
        onClick={sync}
        onBlur={(e) => {
          rest.onBlur?.(e)
          // Let a click on a suggestion land first.
          window.setTimeout(() => setCaret(null), 150)
        }}
      />
      {open && candidates.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Campaign assets"
          className={clsx(
            'absolute left-0 z-30 max-h-64 w-72 overflow-auto rounded-lg border border-white/15 bg-neutral-900/95 p-1 shadow-xl backdrop-blur',
            placement === 'above' ? 'bottom-full mb-1' : 'top-full mt-1'
          )}
        >
          {candidates.map((c, i) => (
            <li
              key={c.asset.assetId}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault()
                choose(c.token)
              }}
              onMouseEnter={() => setActive(i)}
              className={clsx('flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5', i === active ? 'bg-white/10' : 'hover:bg-white/5')}
            >
              <MentionThumb asset={c.asset} projectId={projectId} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs text-neutral-100">#{c.token}</span>
                <span className="block truncate text-[10px] capitalize text-neutral-500">
                  {c.asset.role} · {c.asset.mediaKind}
                  {c.asset.width && c.asset.height ? ` ${c.asset.width}×${c.asset.height}` : ''}
                  {c.asset.durationSec && c.asset.mediaKind !== 'image' ? ` · ${c.asset.durationSec.toFixed(1)} s` : ''}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
})

/** Chips for the assets a text references (thumbnail + token + role); unknown tokens flagged. */
export function MentionChips({ text, assets, projectId, className }: { text: string; assets: CampaignAsset[]; projectId: string; className?: string }) {
  const { mentions, unknown } = useMemo(() => {
    const r = resolveMentions(text, assets)
    // A token at the very end that still prefixes an asset token is being typed, not wrong.
    const tail = /#([A-Za-z0-9_.-]+)$/.exec(text)?.[1]?.toLowerCase()
    const typing = tail && filterMentionCandidates(assets, tail).some((c) => c.token.toLowerCase().startsWith(tail)) ? tail : null
    return { mentions: r.mentions, unknown: r.unknown.filter((t) => t.toLowerCase() !== typing) }
  }, [text, assets])
  if (!mentions.length && !unknown.length) return null
  return (
    <ul className={clsx('flex flex-wrap gap-1.5', className)} aria-label="Referenced assets">
      {mentions.map((m) => (
        <li key={`${m.asset.assetId}-${m.token}`} className="hairline flex items-center gap-1.5 rounded-full bg-white/[0.04] py-0.5 pl-0.5 pr-2.5 text-[11px] text-neutral-200" title={m.asset.name}>
          <MentionThumb asset={m.asset} projectId={projectId} size={20} />
          <span>#{m.token}</span>
          <span className="capitalize text-neutral-500">{m.asset.role}</span>
        </li>
      ))}
      {unknown.map((t) => (
        <li key={`unknown-${t}`} className="flex items-center gap-1 rounded-full border border-amber-400/30 bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-200">
          <AlertTriangle size={11} aria-hidden />#{t} isn’t one of this campaign’s assets
        </li>
      ))}
    </ul>
  )
}
