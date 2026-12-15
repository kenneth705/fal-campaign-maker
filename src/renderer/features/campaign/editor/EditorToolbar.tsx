/**
 * Contextual style toolbar for the selected layer (Canva-style, above the
 * canvas). Type controls only offer the design's brand fonts plus safe
 * generics. Changes preview live in the frame and commit as one design op.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { clsx } from 'clsx'
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDownToLine,
  ArrowUpToLine,
  CaseUpper,
  Eye,
  EyeOff,
  ImageIcon,
  Minus,
  Plus,
  Trash2
} from 'lucide-react'
import { GENERIC_FONT_FAMILIES, type CampaignDesign, type DesignLayer } from '@shared/campaign/design'
import type { PreviewStyle } from '@shared/campaign/hf-bridge'
import type { DesignOpInput } from '@shared/campaign/design-ops'
import { Button, IconButton, Popover } from '../../../ui/kit'
import { fontSizeToPx, pxToFontSize, type Frame } from './editor-math'

const WEIGHTS: Array<[number, string]> = [
  [300, 'Light'],
  [400, 'Regular'],
  [500, 'Medium'],
  [600, 'Semibold'],
  [700, 'Bold'],
  [800, 'Extra bold'],
  [900, 'Black']
]

const GENERIC_LABEL: Record<string, string> = {
  'sans-serif': 'System sans',
  serif: 'System serif',
  monospace: 'Monospace',
  'system-ui': 'System UI',
  cursive: 'Script'
}

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

/** #rgb / #rrggbb / rgb(a)() → #rrggbb for the native picker (alpha dropped). */
export function toHex6(color: string | undefined): string {
  if (!color) return '#ffffff'
  const c = color.trim()
  if (/^#[0-9a-fA-F]{6}/.test(c)) return c.slice(0, 7).toLowerCase()
  if (/^#[0-9a-fA-F]{3,4}$/.test(c)) return `#${[...c.slice(1, 4)].map((d) => d + d).join('')}`.toLowerCase()
  const m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(c)
  if (m) return `#${[m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)).toString(16).padStart(2, '0')).join('')}`
  if (c === 'white') return '#ffffff'
  if (c === 'black') return '#000000'
  return '#ffffff'
}

/** Solid colours already used by the design (brand palette in practice), most used first. */
export function designPalette(design: CampaignDesign): string[] {
  const counts = new Map<string, number>()
  const add = (c: string | undefined) => {
    if (!c) return
    const t = c.trim()
    if (!/^(#|rgb)/.test(t)) return
    const hex = toHex6(t)
    counts.set(hex, (counts.get(hex) ?? 0) + 1)
  }
  add(design.background.color)
  for (const l of design.layers) {
    add(l.style.color)
    if (l.style.background && !l.style.background.startsWith('linear')) add(l.style.background)
  }
  for (const c of ['#ffffff', '#000000']) if (!counts.has(c)) counts.set(c, 0)
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c).slice(0, 12)
}

function Sep() {
  return <span className="mx-1 h-5 w-px shrink-0 bg-white/[0.08]" aria-hidden />
}

function Toggle({ on, label, onClick, children }: { on: boolean; label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={on}
      title={label}
      onClick={onClick}
      className={clsx(
        'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors',
        on ? 'bg-accent/25 text-white' : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white'
      )}
    >
      {children}
    </button>
  )
}

const selectCls =
  'hairline h-7 rounded-md bg-white/[0.06] px-2 text-xs text-neutral-200 transition-colors focus:border-accent/60 focus:outline-none [&>option]:bg-neutral-900'

function ColorControl({
  label,
  value,
  palette,
  onPreview,
  onCommit
}: {
  label: string
  value: string | undefined
  palette: string[]
  onPreview: (hex: string) => void
  onCommit: (hex: string) => void
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [hex, setHex] = useState(toHex6(value))
  useEffect(() => setHex(toHex6(value)), [value])
  const commitRef = useRef(onCommit)
  commitRef.current = onCommit

  // Native picker: `input` previews live, `change` (picker closed) commits.
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    const onChange = () => commitRef.current(el.value)
    el.addEventListener('change', onChange)
    return () => el.removeEventListener('change', onChange)
  }, [anchor])

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={label}
        title={label}
        onClick={() => setAnchor(anchor ? null : btnRef.current)}
        className="hairline inline-flex h-7 items-center gap-1.5 rounded-md bg-white/[0.04] px-1.5 text-xs text-neutral-300 hover:bg-white/[0.08]"
        data-testid={`color-${label.toLowerCase().replace(/\s+/g, '-')}`}
      >
        <span className="h-4 w-4 rounded-[3px] border border-white/20" style={{ background: value ?? '#fff' }} />
        <span className="hidden xl:inline">{label}</span>
      </button>
      {anchor && (
        <Popover anchorEl={anchor} onClose={() => setAnchor(null)} className="glass-panel-raised w-56 p-3">
          <p className="mb-2 text-[11px] font-medium text-neutral-400">In this design</p>
          <div className="grid grid-cols-6 gap-1.5">
            {palette.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Use ${c}`}
                title={c}
                onClick={() => {
                  onCommit(c)
                  setAnchor(null)
                }}
                className={clsx(
                  'h-7 w-7 rounded-md border transition-transform hover:scale-110',
                  toHex6(value) === c ? 'border-accent ring-1 ring-accent' : 'border-white/15'
                )}
                style={{ background: c }}
              />
            ))}
          </div>
          <div className="mt-3 flex items-center gap-2">
            <input
              ref={inputRef}
              type="color"
              value={hex}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value
                setHex(v)
                onPreview(v)
              }}
              onChange={() => undefined}
              aria-label="Custom colour"
              className="h-8 w-10 cursor-pointer rounded border border-white/15 bg-transparent p-0.5"
            />
            <input
              value={hex}
              onChange={(e) => setHex(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && HEX.test(hex)) {
                  onCommit(toHex6(hex))
                  setAnchor(null)
                }
              }}
              onBlur={() => HEX.test(hex) && toHex6(hex) !== toHex6(value) && onCommit(toHex6(hex))}
              aria-label="Hex colour"
              spellCheck={false}
              className="font-meta hairline h-8 min-w-0 flex-1 rounded-md bg-white/[0.06] px-2 text-xs uppercase text-neutral-200 focus:border-accent/60 focus:outline-none"
            />
          </div>
        </Popover>
      )}
    </>
  )
}

function SizeControl({
  px,
  onPreview,
  onCommit
}: {
  px: number
  onPreview: (px: number) => void
  onCommit: (px: number) => void
}) {
  const [draft, setDraft] = useState(String(px))
  const pending = useRef<number | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => setDraft(String(px)), [px])
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  const step = (d: number) => {
    const base = pending.current ?? px
    const next = Math.max(4, Math.min(600, base + d))
    pending.current = next
    setDraft(String(next))
    onPreview(next)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      const v = pending.current
      pending.current = null
      if (v !== null && v !== px) onCommit(v)
    }, 450)
  }
  const commitDraft = () => {
    const n = Math.round(Number(draft))
    if (Number.isFinite(n) && n >= 4 && n <= 600 && n !== px) onCommit(n)
    else setDraft(String(px))
  }
  const big = px >= 40 ? 4 : 1
  return (
    <div className="hairline flex h-7 items-center rounded-md bg-white/[0.04]" title="Text size (px at full size)">
      <button type="button" aria-label="Smaller text" onClick={() => step(-big)} className="flex h-full w-6 items-center justify-center text-neutral-400 hover:text-white">
        <Minus size={12} aria-hidden />
      </button>
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
        onBlur={commitDraft}
        onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()}
        aria-label="Text size"
        className="font-meta w-9 bg-transparent text-center text-xs tabular-nums text-neutral-100 focus:outline-none"
        data-testid="font-size"
      />
      <button type="button" aria-label="Bigger text" onClick={() => step(big)} className="flex h-full w-6 items-center justify-center text-neutral-400 hover:text-white">
        <Plus size={12} aria-hidden />
      </button>
    </div>
  )
}

function SpacingControl({ value, onPreview, onCommit }: { value: number; onPreview: (v: number) => void; onCommit: (v: number) => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <>
      <button
        type="button"
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        className="hairline inline-flex h-7 items-center gap-1 rounded-md bg-white/[0.04] px-2 text-xs text-neutral-300 hover:bg-white/[0.08]"
        title="Letter spacing"
        aria-label="Letter spacing"
      >
        <span className="tracking-[0.2em]">VA</span>
      </button>
      {anchor && (
        <Popover anchorEl={anchor} onClose={() => setAnchor(null)} className="glass-panel-raised w-60 p-3">
          <div className="mb-2 flex items-center justify-between text-[11px] text-neutral-400">
            <span className="font-medium">Letter spacing</span>
            <span className="font-meta tabular-nums text-neutral-300">{Math.round(v * 1000)}</span>
          </div>
          <input
            type="range"
            min={-0.1}
            max={0.4}
            step={0.005}
            value={v}
            onChange={(e) => {
              const n = Number(e.target.value)
              setV(n)
              onPreview(n)
            }}
            onPointerUp={() => v !== value && onCommit(v)}
            onKeyUp={() => v !== value && onCommit(v)}
            aria-label="Letter spacing"
            className="w-full accent-[rgb(var(--accent))]"
          />
        </Popover>
      )}
    </>
  )
}

export interface EditorToolbarProps {
  design: CampaignDesign
  layer: DesignLayer | null
  name: string
  frame: Frame
  onCommit: (ops: DesignOpInput[], label: string) => void
  onPreview: (layerId: string, style: PreviewStyle | null) => void
  onReplaceImage: (layerId: string) => void
  onReorder: (direction: 'forward' | 'backward') => void
  onDelete: () => void
}

export function EditorToolbar({ design, layer, name, frame, onCommit, onPreview, onReplaceImage, onReorder, onDelete }: EditorToolbarProps) {
  const palette = useMemo(() => designPalette(design), [design])
  const families = useMemo(() => {
    const brand = [...new Set(design.fonts.map((f) => f.family))]
    return { brand, generic: GENERIC_FONT_FAMILIES.filter((g) => g === 'sans-serif' || g === 'serif') }
  }, [design.fonts])

  if (!layer) {
    return (
      <div className="flex h-11 items-center gap-2 px-4 text-xs text-neutral-500" data-testid="editor-toolbar">
        Click a layer to select it · drag to move · double-click text to retype it
      </div>
    )
  }

  const s = layer.style
  const id = layer.id
  const style = (patch: Record<string, unknown>, label: string) => onCommit([{ op: 'setStyle', layerId: id, style: patch }], label)
  const isText = layer.kind === 'text'
  const fill = s.background && !s.background.startsWith('linear') ? s.background : undefined

  return (
    <div className="flex h-11 min-w-0 items-center gap-1 overflow-x-auto px-3" data-testid="editor-toolbar" data-layer-id={id}>
      <span className="mr-2 shrink-0 text-xs font-medium text-neutral-200">{name}</span>
      {isText && (
        <>
          <select
            aria-label="Font"
            value={s.fontFamily ?? 'sans-serif'}
            onChange={(e) => style({ fontFamily: e.target.value }, `${name} font`)}
            className={clsx(selectCls, 'max-w-[10rem]')}
          >
            {families.brand.length > 0 && (
              <optgroup label="Brand fonts">
                {families.brand.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="Fallback">
              {families.generic.map((g) => (
                <option key={g} value={g}>
                  {GENERIC_LABEL[g] ?? g}
                </option>
              ))}
            </optgroup>
          </select>
          <select
            aria-label="Weight"
            value={s.fontWeight ?? 400}
            onChange={(e) => style({ fontWeight: Number(e.target.value) }, `${name} weight`)}
            className={selectCls}
          >
            {WEIGHTS.map(([w, l]) => (
              <option key={w} value={w}>
                {l}
              </option>
            ))}
            {!WEIGHTS.some(([w]) => w === (s.fontWeight ?? 400)) && <option value={s.fontWeight}>{s.fontWeight}</option>}
          </select>
          <SizeControl
            px={fontSizeToPx(s.fontSize ?? 4, frame)}
            onPreview={(px) => onPreview(id, { fontSize: pxToFontSize(px, frame) })}
            onCommit={(px) => style({ fontSize: pxToFontSize(px, frame) }, `${name} size`)}
          />
          <Sep />
          <ColorControl
            label="Text colour"
            value={s.color}
            palette={palette}
            onPreview={(c) => onPreview(id, { color: c })}
            onCommit={(c) => style({ color: c }, `${name} colour`)}
          />
          {fill && (
            <ColorControl
              label="Fill"
              value={fill}
              palette={palette}
              onPreview={() => undefined}
              onCommit={(c) => style({ background: c }, `${name} fill`)}
            />
          )}
          <Sep />
          <Toggle on={(s.textAlign ?? 'left') === 'left'} label="Align left" onClick={() => style({ textAlign: 'left' }, `${name} align`)}>
            <AlignLeft size={14} aria-hidden />
          </Toggle>
          <Toggle on={s.textAlign === 'center'} label="Align centre" onClick={() => style({ textAlign: 'center' }, `${name} align`)}>
            <AlignCenter size={14} aria-hidden />
          </Toggle>
          <Toggle on={s.textAlign === 'right'} label="Align right" onClick={() => style({ textAlign: 'right' }, `${name} align`)}>
            <AlignRight size={14} aria-hidden />
          </Toggle>
          <Toggle
            on={s.textTransform === 'uppercase'}
            label="Uppercase"
            onClick={() => style({ textTransform: s.textTransform === 'uppercase' ? null : 'uppercase' }, `${name} case`)}
          >
            <CaseUpper size={15} aria-hidden />
          </Toggle>
          <SpacingControl
            value={s.letterSpacing ?? 0}
            onPreview={(v) => onPreview(id, { letterSpacing: v })}
            onCommit={(v) => style({ letterSpacing: Math.round(v * 1000) / 1000 }, `${name} spacing`)}
          />
        </>
      )}
      {layer.kind === 'shape' && fill && (
        <ColorControl label="Fill" value={fill} palette={palette} onPreview={() => undefined} onCommit={(c) => style({ background: c }, `${name} fill`)} />
      )}
      {(layer.kind === 'image' || (layer.kind === 'video' && layer.role !== 'footage' && layer.role !== 'plate')) && (
        <Button size="sm" icon={<ImageIcon size={13} aria-hidden />} onClick={() => onReplaceImage(id)}>
          {layer.kind === 'video' ? 'Replace video' : 'Replace image'}
        </Button>
      )}
      <Sep />
      <IconButton label="Bring forward" size="sm" icon={<ArrowUpToLine size={14} aria-hidden />} onClick={() => onReorder('forward')} />
      <IconButton label="Send backward" size="sm" icon={<ArrowDownToLine size={14} aria-hidden />} onClick={() => onReorder('backward')} />
      <IconButton
        label={layer.visible ? 'Hide layer' : 'Show layer'}
        size="sm"
        icon={layer.visible ? <Eye size={14} aria-hidden /> : <EyeOff size={14} aria-hidden />}
        onClick={() => onCommit([{ op: 'setVisible', layerId: id, visible: !layer.visible }], `${name} ${layer.visible ? 'hidden' : 'shown'}`)}
      />
      <IconButton label="Delete layer" size="sm" icon={<Trash2 size={14} aria-hidden />} onClick={onDelete} className="hover:!text-red-300" />
    </div>
  )
}
