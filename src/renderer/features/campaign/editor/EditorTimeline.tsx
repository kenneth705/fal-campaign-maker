/**
 * Motion-master timing strip: one bar per layer for its on-screen window
 * (drag the middle to move, the ends to trim; entrance / exit ramps shown at
 * the ends), sound tracks as bars (drag to offset), a scrubbable playhead and
 * In / Out animation presets for the selected layer.
 */
import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { clsx } from 'clsx'
import { Pause, Play } from 'lucide-react'
import { ENTER_PRESETS, EXIT_PRESETS, type CampaignDesign, type DesignLayer } from '@shared/campaign/design'
import type { DesignOpInput } from '@shared/campaign/design-ops'
import type { CampaignAsset } from '@shared/ipc/schema/campaign'
import { IconButton } from '../../../ui/kit'
import { dragWindow, layerWindow, renderOrder, timeSnapper, timingOps, type TimingDrag } from './editor-math'

const PRESET_LABEL: Record<string, string> = {
  none: 'None',
  fade: 'Fade',
  rise: 'Rise',
  sink: 'Sink',
  'slide-left': 'Slide left',
  'slide-right': 'Slide right',
  'slide-up': 'Slide up',
  'slide-down': 'Slide down',
  'scale-in': 'Grow',
  'scale-out': 'Shrink',
  pop: 'Pop',
  'pop-out': 'Pop out',
  wipe: 'Wipe',
  'blur-in': 'Blur in',
  'blur-out': 'Blur out',
  'type-on': 'Type on'
}

const AUDIO_LABEL = { vo: 'Voice-over', music: 'Music', sfx: 'Sound effect' } as const

function fmt(t: number): string {
  const s = Math.max(0, t)
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`
}

interface BarDrag {
  id: string
  kind: 'layer' | 'audio'
  mode: TimingDrag
  sx: number
  win: { start: number; end: number }
  next: { start: number; end: number }
  moved: boolean
}

export interface EditorTimelineProps {
  design: CampaignDesign
  names: Readonly<Record<string, string>>
  selectedId: string | null
  time: number
  playing: boolean
  assets: readonly CampaignAsset[]
  onSelect: (id: string) => void
  onSeek: (t: number) => void
  onTogglePlay: () => void
  onCommit: (ops: DesignOpInput[], label: string) => void
}

const selectCls =
  'hairline h-6 rounded bg-white/[0.06] px-1.5 text-[11px] text-neutral-200 focus:border-accent/60 focus:outline-none [&>option]:bg-neutral-900'

export function EditorTimeline({ design, names, selectedId, time, playing, assets, onSelect, onSeek, onTogglePlay, onCommit }: EditorTimelineProps) {
  const d = design.duration
  const trackRef = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<BarDrag | null>(null)
  const [scrubbing, setScrubbing] = useState(false)
  const layers = useMemo(() => renderOrder(design.layers).reverse(), [design.layers])
  const selected = design.layers.find((l) => l.id === selectedId) ?? null

  const width = () => trackRef.current?.clientWidth ?? 1
  const pct = (t: number) => `${(Math.max(0, Math.min(d, t)) / d) * 100}%`

  const audioWindow = (id: string): { start: number; end: number } => {
    const a = design.audio.find((x) => x.id === id)!
    const src = assets.find((x) => x.revisionId === a.revisionId)?.durationSec ?? null
    const len = src ? Math.max(0.1, src - (a.trimIn ?? 0)) : d
    return { start: a.start, end: Math.min(d, a.start + len) }
  }

  const edges = useMemo(() => {
    const out = [0, d, time]
    for (const l of design.layers) {
      const w = layerWindow(l, d)
      out.push(w.start, w.end)
    }
    return out
  }, [design.layers, d, time])

  const begin = (e: ReactPointerEvent<HTMLElement>, id: string, kind: 'layer' | 'audio', mode: TimingDrag) => {
    if (e.button !== 0) return
    e.stopPropagation()
    const layer = design.layers.find((l) => l.id === id)
    const win = kind === 'layer' && layer ? layerWindow(layer, d) : audioWindow(id)
    if (kind === 'layer') onSelect(id)
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    setDrag({ id, kind, mode, sx: e.clientX, win, next: win, moved: false })
  }

  const move = (e: ReactPointerEvent<HTMLElement>) => {
    if (!drag) return
    const dx = e.clientX - drag.sx
    if (!drag.moved && Math.abs(dx) < 3) return
    const dt = (dx / width()) * d
    const own = [drag.win.start, drag.win.end]
    const snap = timeSnapper(edges.filter((t) => !own.includes(t)), (8 / width()) * d)
    let next: { start: number; end: number }
    if (drag.kind === 'audio') {
      const len = drag.win.end - drag.win.start
      const start = Math.max(0, Math.min(d - 0.1, snap(drag.win.start + dt)))
      next = { start: Math.round(start * 100) / 100, end: Math.min(d, start + len) }
    } else {
      next = dragWindow(drag.win, drag.mode, dt, d, snap)
    }
    setDrag({ ...drag, next, moved: true })
  }

  const end = () => {
    if (!drag) return
    const dr = drag
    setDrag(null)
    if (!dr.moved || (dr.next.start === dr.win.start && dr.next.end === dr.win.end)) return
    if (dr.kind === 'audio') {
      const a = design.audio.find((x) => x.id === dr.id)
      if (a) onCommit([{ op: 'setAudio', id: dr.id, audio: { start: dr.next.start } }], `${AUDIO_LABEL[a.role]} starts at ${dr.next.start.toFixed(1)} s`)
      return
    }
    const layer = design.layers.find((l) => l.id === dr.id)
    if (layer) onCommit(timingOps(layer, dr.next, d), `${names[layer.id] ?? layer.id} timing`)
  }

  const scrubTo = (clientX: number) => {
    const r = trackRef.current?.getBoundingClientRect()
    if (!r) return
    onSeek(Math.round(Math.max(0, Math.min(d, ((clientX - r.left) / r.width) * d)) * 30) / 30)
  }

  const setEnter = (layer: DesignLayer, preset: string) => {
    const w = layerWindow(layer, d)
    const prev = layer.motion?.enter
    const enter =
      preset === 'none' ? null : { preset: preset as (typeof ENTER_PRESETS)[number], at: prev?.at ?? w.start, dur: prev?.dur ?? 0.6, ease: prev?.ease ?? 'out' as const }
    onCommit([{ op: 'setEnterExit', layerId: layer.id, enter }], `${names[layer.id]} entrance ${PRESET_LABEL[preset] ?? preset}`)
  }
  const setExit = (layer: DesignLayer, preset: string) => {
    const w = layerWindow(layer, d)
    const prev = layer.motion?.exit
    const exit =
      preset === 'none'
        ? null
        : { preset: preset as (typeof EXIT_PRESETS)[number], at: prev?.at ?? Math.max(w.start, w.end - 0.5), dur: prev?.dur ?? 0.5, ease: prev?.ease ?? 'in' as const }
    onCommit([{ op: 'setEnterExit', layerId: layer.id, exit }], `${names[layer.id]} exit ${PRESET_LABEL[preset] ?? preset}`)
  }

  const ticks = Array.from({ length: Math.floor(d) + 1 }, (_, i) => i)

  return (
    <div className="border-t border-white/[0.06] bg-black/30 px-4 pb-3 pt-2" data-testid="editor-timeline">
      <div className="mb-2 flex items-center gap-3">
        <IconButton
          label={playing ? 'Pause' : 'Play'}
          size="sm"
          variant="outline"
          icon={playing ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />}
          onClick={onTogglePlay}
        />
        <span className="font-meta text-[11px] tabular-nums text-neutral-400" data-testid="timeline-time">
          {fmt(time)} / {fmt(d)}
        </span>
        {selected && (
          <div className="ml-auto flex items-center gap-2 text-[11px] text-neutral-400">
            <span className="font-medium text-neutral-200">{names[selected.id]}</span>
            <label className="flex items-center gap-1">
              In
              <select aria-label="Entrance animation" className={selectCls} value={selected.motion?.enter?.preset ?? 'none'} onChange={(e) => setEnter(selected, e.target.value)}>
                {ENTER_PRESETS.map((p) => (
                  <option key={p} value={p}>
                    {PRESET_LABEL[p] ?? p}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1">
              Out
              <select aria-label="Exit animation" className={selectCls} value={selected.motion?.exit?.preset ?? 'none'} onChange={(e) => setExit(selected, e.target.value)}>
                {EXIT_PRESETS.map((p) => (
                  <option key={p} value={p}>
                    {PRESET_LABEL[p] ?? p}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </div>

      <div className="grid max-h-60 grid-cols-[8.5rem_1fr] overflow-y-auto">
        {/* Ruler */}
        <div />
        <div
          ref={trackRef}
          className="relative h-5 cursor-ew-resize select-none border-b border-white/[0.06]"
          onPointerDown={(e) => {
            ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
            setScrubbing(true)
            scrubTo(e.clientX)
          }}
          onPointerMove={(e) => scrubbing && scrubTo(e.clientX)}
          onPointerUp={() => setScrubbing(false)}
          data-testid="timeline-ruler"
        >
          {ticks.map((t) => (
            <span key={t} className="absolute top-0 h-full border-l border-white/10" style={{ left: pct(t) }}>
              <span className="font-meta absolute left-1 top-0.5 text-[9px] tabular-nums text-neutral-500">{t}s</span>
            </span>
          ))}
          <span className="absolute top-0 z-10 h-full w-px bg-accent" style={{ left: pct(time) }} aria-hidden>
            <span className="absolute -left-1 top-0 h-2 w-2 rotate-45 bg-accent" />
          </span>
        </div>

        {layers.map((l) => {
          const live = drag && drag.kind === 'layer' && drag.id === l.id ? drag.next : layerWindow(l, d)
          const sel = l.id === selectedId
          const enter = l.motion?.enter && l.motion.enter.preset !== 'none' ? l.motion.enter : null
          const exit = l.motion?.exit && l.motion.exit.preset !== 'none' ? l.motion.exit : null
          const len = Math.max(0.01, live.end - live.start)
          // Ramps keep their offsets from the window's start / end (as timingOps does).
          const base = layerWindow(l, d)
          const enterLeft = enter ? Math.max(0, enter.at - base.start) : 0
          const exitLeft = exit ? Math.max(0, len + (exit.at - base.end)) : 0
          return (
            <Row key={l.id} label={names[l.id] ?? l.id} selected={sel} dim={!l.visible} onClick={() => onSelect(l.id)}>
              <div
                className={clsx(
                  'group absolute top-[3px] h-[18px] cursor-grab touch-none rounded-[4px] active:cursor-grabbing',
                  sel ? 'bg-accent/70 ring-1 ring-accent' : 'bg-white/[0.14] hover:bg-white/[0.2]'
                )}
                style={{ left: pct(live.start), width: `${(len / d) * 100}%` }}
                onPointerDown={(e) => begin(e, l.id, 'layer', 'move')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
                data-timing-bar={l.id}
                title={`${live.start.toFixed(1)}–${live.end.toFixed(1)} s`}
              >
                {enter && (
                  <span
                    className="pointer-events-none absolute inset-y-0 rounded-l-[4px] bg-gradient-to-r from-white/0 to-white/25"
                    style={{ left: `${(enterLeft / len) * 100}%`, width: `${Math.min(100, (enter.dur / len) * 100)}%` }}
                    aria-hidden
                  />
                )}
                {exit && (
                  <span
                    className="pointer-events-none absolute inset-y-0 bg-gradient-to-r from-white/25 to-white/0"
                    style={{ left: `${Math.min(100, (exitLeft / len) * 100)}%`, width: `${Math.min(100, (exit.dur / len) * 100)}%` }}
                    aria-hidden
                  />
                )}
                <span
                  className="absolute inset-y-0 left-0 w-2 cursor-ew-resize rounded-l-[4px] hover:bg-white/30"
                  onPointerDown={(e) => begin(e, l.id, 'layer', 'start')}
                  onPointerMove={move}
                  onPointerUp={end}
                  data-trim="start"
                />
                <span
                  className="absolute inset-y-0 right-0 w-2 cursor-ew-resize rounded-r-[4px] hover:bg-white/30"
                  onPointerDown={(e) => begin(e, l.id, 'layer', 'end')}
                  onPointerMove={move}
                  onPointerUp={end}
                  data-trim="end"
                />
              </div>
              <Playhead left={pct(time)} />
            </Row>
          )
        })}

        {design.audio.map((a) => {
          const w = drag && drag.kind === 'audio' && drag.id === a.id ? drag.next : audioWindow(a.id)
          return (
            <Row key={a.id} label={AUDIO_LABEL[a.role]} selected={false} dim={a.volume === 0} audio>
              <div
                className="absolute top-[3px] h-[18px] cursor-grab touch-none rounded-[4px] bg-sky-400/30 ring-1 ring-sky-300/30 active:cursor-grabbing"
                style={{ left: pct(w.start), width: `${((w.end - w.start) / d) * 100}%` }}
                onPointerDown={(e) => begin(e, a.id, 'audio', 'move')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
                data-audio-bar={a.id}
                title={`Starts at ${w.start.toFixed(1)} s`}
              >
                <span className="pointer-events-none absolute inset-0 bg-[repeating-linear-gradient(90deg,rgba(255,255,255,0.18)_0_1px,transparent_1px_4px)] opacity-60" />
              </div>
              <Playhead left={pct(time)} />
            </Row>
          )
        })}
      </div>
    </div>
  )
}

function Playhead({ left }: { left: string }) {
  return <span className="pointer-events-none absolute inset-y-0 z-10 w-px bg-accent/80" style={{ left }} aria-hidden />
}

function Row({
  label,
  selected,
  dim,
  audio,
  onClick,
  children
}: {
  label: string
  selected: boolean
  dim: boolean
  audio?: boolean
  onClick?: () => void
  children: React.ReactNode
}) {
  return (
    <>
      <button
        type="button"
        onClick={onClick}
        className={clsx(
          'h-6 truncate pr-2 text-left text-[11px]',
          selected ? 'font-medium text-white' : audio ? 'text-sky-200/80' : 'text-neutral-400',
          dim && 'opacity-50'
        )}
        tabIndex={onClick ? 0 : -1}
      >
        {label}
      </button>
      <div className={clsx('relative h-6 border-b border-white/[0.03]', dim && 'opacity-50')}>{children}</div>
    </>
  )
}
