/**
 * Editor sidebar: the layer stack (top first; select hidden / overlapped
 * layers here) and, for motion masters, the sound tracks.
 */
import { useEffect, useState } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Film,
  ImageIcon,
  ImagePlus,
  Mic,
  Music,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  Type,
  Volume2,
  VolumeX,
  Zap
} from 'lucide-react'
import type { CampaignDesign, DesignAudio, DesignLayer } from '@shared/campaign/design'
import type { DesignOpInput } from '@shared/campaign/design-ops'
import type { CampaignAsset } from '@shared/ipc/schema/campaign'
import { Button, IconButton } from '../../../ui/kit'
import { renderOrder } from './editor-math'
import { CLIP_SOUND_DEFAULT, hasClipSound } from '@shared/campaign/design-compile'

const KIND_ICON = { text: Type, image: ImageIcon, video: Film, shape: Square } as const
const AUDIO_ICON = { vo: Mic, music: Music, sfx: Zap } as const
const AUDIO_LABEL = { vo: 'Voice-over', music: 'Music', sfx: 'Sound effect' } as const

function excerpt(layer: DesignLayer): string | null {
  if (layer.kind !== 'text' || !layer.text) return null
  const t = layer.text.replace(/\s+/g, ' ').trim()
  return t.length > 34 ? `${t.slice(0, 33)}…` : t
}

function SectionTitle({ children, action }: { children: string; action?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-3 pb-1.5 pt-3">
      <h3 className="text-[11px] font-medium uppercase tracking-wider text-neutral-500">{children}</h3>
      {action}
    </div>
  )
}

function VolumeSlider({ track, onCommit }: { track: DesignAudio; onCommit: (v: number) => void }) {
  const [v, setV] = useState(track.volume)
  useEffect(() => setV(track.volume), [track.volume])
  return (
    <input
      type="range"
      min={0}
      max={1.5}
      step={0.05}
      value={v}
      onChange={(e) => setV(Number(e.target.value))}
      onPointerUp={() => v !== track.volume && onCommit(v)}
      onKeyUp={() => v !== track.volume && onCommit(v)}
      aria-label={`${AUDIO_LABEL[track.role]} volume`}
      title={`Volume ${Math.round(v * 100)}%`}
      className="h-1 min-w-0 flex-1 accent-[rgb(var(--accent))]"
    />
  )
}

/** A footage / gameplay clip's own sound level (0 – 150 %). */
function ClipVolume({ layer, name, onCommit }: { layer: DesignLayer; name: string; onCommit: (v: number) => void }) {
  const level = layer.sound?.volume ?? CLIP_SOUND_DEFAULT
  const [v, setV] = useState(level)
  useEffect(() => setV(level), [level])
  return (
    <input
      type="range"
      min={0}
      max={1.5}
      step={0.05}
      value={v}
      disabled={layer.sound?.muted === true}
      onChange={(e) => setV(Number(e.target.value))}
      onPointerUp={() => v !== level && onCommit(v)}
      onKeyUp={() => v !== level && onCommit(v)}
      aria-label={`${name} sound volume`}
      title={`Volume ${Math.round(v * 100)}%`}
      className="h-1 min-w-0 flex-1 accent-[rgb(var(--accent))] disabled:opacity-40"
    />
  )
}

export interface LayersPanelProps {
  design: CampaignDesign
  video: boolean
  names: Readonly<Record<string, string>>
  selectedId: string | null
  overflow: ReadonlySet<string>
  assets: readonly CampaignAsset[]
  onSelect: (id: string) => void
  onCommit: (ops: DesignOpInput[], label: string) => void
  onAddText: () => void
  onAddImage: () => void
  onAddMusic: () => void
  onReplaceAudio: (id: string) => void
  onRemoveAudio: (id: string) => void
}

export function LayersPanel({
  design,
  video,
  names,
  selectedId,
  overflow,
  assets,
  onSelect,
  onCommit,
  onAddText,
  onAddImage,
  onAddMusic,
  onReplaceAudio,
  onRemoveAudio
}: LayersPanelProps) {
  const top = renderOrder(design.layers).reverse()
  // Footage / gameplay clips (muted ones included, so they can be unmuted).
  const clips = design.layers.filter((l) => hasClipSound({ ...l, sound: l.sound ? { ...l.sound, muted: false } : undefined }))
  const assetName = (rev: string) => assets.find((a) => a.revisionId === rev)?.name ?? 'Audio file'

  return (
    <div className="flex h-full flex-col overflow-y-auto" data-testid="layers-panel">
      <SectionTitle
        action={
          <div className="flex gap-0.5">
            <IconButton label="Add text" size="sm" icon={<Type size={13} aria-hidden />} onClick={onAddText} />
            <IconButton label="Add image" size="sm" icon={<ImagePlus size={13} aria-hidden />} onClick={onAddImage} />
          </div>
        }
      >
        Layers
      </SectionTitle>
      <ul className="flex flex-col gap-px px-1.5" role="listbox" aria-label="Layers">
        {top.map((l) => {
          const Icon = KIND_ICON[l.kind]
          const sel = l.id === selectedId
          const sub = excerpt(l)
          return (
            <li key={l.id}>
              <div
                role="option"
                aria-selected={sel}
                tabIndex={0}
                onClick={() => onSelect(l.id)}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onSelect(l.id)}
                className={clsx(
                  'group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 transition-colors',
                  sel ? 'bg-accent/20 text-white' : 'text-neutral-300 hover:bg-white/[0.05]',
                  !l.visible && 'opacity-50'
                )}
                data-layer-row={l.id}
              >
                <Icon size={13} className={clsx('shrink-0', sel ? 'text-accent' : 'text-neutral-500')} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs">{names[l.id] ?? l.id}</span>
                  {sub && <span className="block truncate text-[10px] text-neutral-500">{sub}</span>}
                </span>
                {overflow.has(l.id) && (
                  <span title="The text is bigger than its box" className="text-amber-300">
                    <AlertTriangle size={12} aria-label="Text does not fit" />
                  </span>
                )}
                <button
                  type="button"
                  aria-label={l.visible ? `Hide ${names[l.id]}` : `Show ${names[l.id]}`}
                  title={l.visible ? 'Hide' : 'Show'}
                  onClick={(e) => {
                    e.stopPropagation()
                    onCommit([{ op: 'setVisible', layerId: l.id, visible: !l.visible }], `${names[l.id]} ${l.visible ? 'hidden' : 'shown'}`)
                  }}
                  className={clsx(
                    'flex h-6 w-6 shrink-0 items-center justify-center rounded text-neutral-500 hover:bg-white/[0.08] hover:text-white',
                    l.visible && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                  )}
                >
                  {l.visible ? <Eye size={12} aria-hidden /> : <EyeOff size={12} aria-hidden />}
                </button>
              </div>
            </li>
          )
        })}
      </ul>

      {video && (
        <>
          <div className="mx-3 mt-3 border-t border-white/[0.06]" />
          <SectionTitle>Sound</SectionTitle>
          <ul className="flex flex-col gap-2 px-3" aria-label="Sound tracks" data-testid="sound-panel">
            {design.audio.length === 0 && !clips.length && <li className="text-xs text-neutral-500">No sound yet.</li>}
            {clips.map((l) => {
              const name = names[l.id] ?? l.id
              const muted = l.sound?.muted === true
              return (
                <li key={`clip-${l.id}`} className="hairline flex flex-col gap-1.5 rounded-md bg-white/[0.02] p-2" data-clip-sound-row={l.id}>
                  <div className="flex items-center gap-2">
                    <Film size={13} className="shrink-0 text-neutral-400" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs text-neutral-200">Clip sound</span>
                      <span className="block truncate text-[10px] text-neutral-500">{name} · ducks under the voice-over</span>
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-label={muted ? `Unmute ${name}` : `Mute ${name}`}
                      title={muted ? 'Unmute' : 'Mute'}
                      onClick={() => onCommit([{ op: 'setLayerSound', layerId: l.id, sound: { muted: muted ? null : true } }], `${name} sound ${muted ? 'unmuted' : 'muted'}`)}
                      className={clsx('flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-white/[0.08]', muted ? 'text-amber-300' : 'text-neutral-400')}
                    >
                      {muted ? <VolumeX size={12} aria-hidden /> : <Volume2 size={12} aria-hidden />}
                    </button>
                    <ClipVolume layer={l} name={name} onCommit={(v) => onCommit([{ op: 'setLayerSound', layerId: l.id, sound: { volume: v } }], `${name} sound volume`)} />
                    <span className="font-meta w-8 text-right text-[10px] tabular-nums text-neutral-500">{muted ? '—' : `${Math.round((l.sound?.volume ?? CLIP_SOUND_DEFAULT) * 100)}%`}</span>
                  </div>
                </li>
              )
            })}
            {design.audio.map((a) => {
              const Icon = AUDIO_ICON[a.role]
              const muted = a.volume === 0
              return (
                <li key={a.id} className="hairline flex flex-col gap-1.5 rounded-md bg-white/[0.02] p-2" data-audio-row={a.id}>
                  <div className="flex items-center gap-2">
                    <Icon size={13} className="shrink-0 text-neutral-400" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs text-neutral-200">{AUDIO_LABEL[a.role]}</span>
                      <span className="block truncate text-[10px] text-neutral-500">{assetName(a.revisionId)}</span>
                    </span>
                    <IconButton label={`Replace ${AUDIO_LABEL[a.role]}`} size="sm" icon={<RefreshCw size={12} aria-hidden />} onClick={() => onReplaceAudio(a.id)} />
                    <IconButton
                      label={`Remove ${AUDIO_LABEL[a.role]}`}
                      size="sm"
                      icon={<Trash2 size={12} aria-hidden />}
                      onClick={() => onRemoveAudio(a.id)}
                      className="hover:!text-red-300"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-label={muted ? 'Unmute' : 'Mute'}
                      title={muted ? 'Unmute' : 'Mute'}
                      onClick={() =>
                        onCommit(
                          [{ op: 'setAudio', id: a.id, audio: { volume: muted ? (a.role === 'music' ? 0.4 : 1) : 0 } }],
                          `${AUDIO_LABEL[a.role]} ${muted ? 'unmuted' : 'muted'}`
                        )
                      }
                      className={clsx('flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-white/[0.08]', muted ? 'text-amber-300' : 'text-neutral-400')}
                    >
                      {muted ? <VolumeX size={12} aria-hidden /> : <Volume2 size={12} aria-hidden />}
                    </button>
                    <VolumeSlider
                      track={a}
                      onCommit={(v) => onCommit([{ op: 'setAudio', id: a.id, audio: { volume: v } }], `${AUDIO_LABEL[a.role]} volume`)}
                    />
                    <span className="font-meta w-8 text-right text-[10px] tabular-nums text-neutral-500">{Math.round(a.volume * 100)}%</span>
                  </div>
                </li>
              )
            })}
          </ul>
          <div className="px-3 pb-4 pt-2">
            <Button size="sm" variant="outline" icon={<Plus size={13} aria-hidden />} onClick={onAddMusic} className="w-full">
              {design.audio.some((a) => a.role === 'music') ? 'Add another track' : 'Add music'}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
