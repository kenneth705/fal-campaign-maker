/**
 * WYSIWYG editor for a HyperFrames design document — a master (still or
 * motion) or one deliverable. A deliverable's design is already rebased onto
 * its family at its exact pixel size (`deriveForOutput`), and the preview /
 * export compile its base layers, so family-less ops (base + mirrored own
 * family override, see design-ops `selfFamily`) land in exactly the box that
 * placement renders. Edits change that one document only.
 *
 * Every commit is ONE `campaignApplyDesignOps` call → one immutable revision
 * (an ordinary change set, so chat-side undo, provenance and "approve again"
 * keep working). Commits run strictly in order against the latest head
 * revision (compare-and-set). The editor keeps its own undo / redo stack of
 * the change sets it made; undo is the existing campaignUndo, redo is undoing
 * that undo.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Check, Loader2, Pencil, Redo2, Undo2 } from 'lucide-react'
import type { CampaignDesign, DesignBox, DesignLayer } from '@shared/campaign/design'
import type { DesignOpInput } from '@shared/campaign/design-ops'
import { parentMsg, type PreviewStyle } from '@shared/campaign/hf-bridge'
import type { CampaignAsset } from '@shared/ipc/schema/campaign'
import { ipc } from '../../../lib/ipc'
import { Button, IconButton, toast, useOverlay } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { errorText } from '../lib/errors'
import { AssetPickerDialog } from './AssetPickerDialog'
import { EditorStage, type StageApi, type StageReport } from './EditorStage'
import { EditorTimeline } from './EditorTimeline'
import { EditorToolbar } from './EditorToolbar'
import { LayersPanel } from './LayersPanel'
import {
  bestEditTime,
  clampBox,
  layerNames,
  newImageLayer,
  nudgeBox,
  reorderOps,
  settledAt,
  settledVisible,
  uniqueLayerId
} from './editor-math'

const EMPTY_A: CampaignAsset[] = []

/** Latest loaded design revision; keeps showing the previous one while the next loads. */
function useLatestDesign(projectId: string, documentId: string, revision: number | null) {
  const [loaded, setLoaded] = useState<{ revision: number; design: CampaignDesign } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (revision === null) return
    let live = true
    ipc.campaignGetDocument({ projectId, documentId, revision }).then(
      (r) => {
        if (!live) return
        if (!r.doc.design) setError('This master is not a HyperFrames design')
        else setLoaded((prev) => (prev && prev.revision > r.revision ? prev : { revision: r.revision, design: r.doc.design! }))
      },
      (e: unknown) => live && setError(errorText(e))
    )
    return () => {
      live = false
    }
  }, [projectId, documentId, revision])
  return { loaded, error }
}

interface Pending {
  box: DesignBox
  /** Head revision the commit was applied on (Infinity while queued). */
  after: number
}

type Picker = { kind: 'image' | 'audio'; replace: string | null } | null

export interface DesignEditorProps {
  projectId: string
  /** Deliverable id of the document to edit (a master or a derived deliverable). */
  masterId: string
  onClose: () => void
}

export function DesignEditor({ projectId, masterId, onClose }: DesignEditorProps) {
  const master = useCampaignStore((s) => s.state?.deliverables.find((d) => d.id === masterId) ?? null)
  const assets = useCampaignStore((s) => s.state?.assets ?? EMPTY_A)
  const applyDesignOps = useCampaignStore((s) => s.applyDesignOps)
  const undoChangeSet = useCampaignStore((s) => s.undo)
  const documentId = master?.documentId ?? ''
  const head = master?.headRevision ?? null
  const { loaded, error } = useLatestDesign(projectId, documentId, head)
  const design = loaded?.design ?? null
  const video = master?.kind === 'video'

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editingTextId, setEditingTextId] = useState<string | null>(null)
  const [pendingEdit, setPendingEdit] = useState<string | null>(null)
  const [pending, setPending] = useState<Record<string, Pending>>({})
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [saving, setSaving] = useState(0)
  const [saved, setSaved] = useState(false)
  const [picker, setPicker] = useState<Picker>(null)
  const [report, setReport] = useState<StageReport>({ hidden: new Set(), overflow: new Set() })
  const [stacks, setStacks] = useState<{ undo: Array<{ id: string; label: string }>; redo: Array<{ id: string; label: string }> }>({
    undo: [],
    redo: []
  })
  const stacksRef = useRef(stacks)
  stacksRef.current = stacks
  const stage = useRef<StageApi>(null)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const closeAfterText = useRef(false)
  const timeInit = useRef(false)

  const names = useMemo(() => (design ? layerNames(design.layers) : {}), [design])
  const selected = useMemo(() => design?.layers.find((l) => l.id === selectedId) ?? null, [design, selectedId])

  // Motion masters open paused where the most layers are settled on screen.
  useEffect(() => {
    if (!design || timeInit.current) return
    timeInit.current = true
    if (video) setTime(bestEditTime(design))
  }, [design, video])

  // A box committed on revision N is in the design once revision > N loads.
  useEffect(() => {
    if (!loaded) return
    setPending((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([, p]) => loaded.revision <= p.after))
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [loaded])

  // Selection that no longer exists (undo of an add, delete) clears.
  // Only judge against the current head: a just-added layer is not in the previous revision yet.
  useEffect(() => {
    if (!loaded || loaded.revision !== head || saving > 0) return
    if (selectedId && !loaded.design.layers.some((l) => l.id === selectedId)) setSelectedId(null)
  }, [loaded, head, saving, selectedId])

  // A just-added text layer opens for typing once it is in the design.
  useEffect(() => {
    if (pendingEdit && design?.layers.some((l) => l.id === pendingEdit)) {
      setSelectedId(pendingEdit)
      setEditingTextId(pendingEdit)
      setPendingEdit(null)
    }
  }, [design, pendingEdit])

  const enqueue = useCallback((job: () => Promise<void>) => {
    setSaving((n) => n + 1)
    queue.current = queue.current
      .then(job)
      .catch(() => undefined)
      .finally(() => setSaving((n) => n - 1))
    return queue.current
  }, [])

  const commit = useCallback(
    (ops: DesignOpInput[], label: string, box?: { id: string; box: DesignBox }): Promise<string | null> => {
      if (box) setPending((p) => ({ ...p, [box.id]: { box: box.box, after: Infinity } }))
      let result: string | null = null
      return enqueue(async () => {
        const view = useCampaignStore.getState().state?.deliverables.find((d) => d.id === masterId)
        if (!view) return
        if (box) setPending((p) => (p[box.id] ? { ...p, [box.id]: { ...p[box.id]!, after: view.headRevision } } : p))
        const id = await applyDesignOps(view.documentId, view.headRevision, label, ops)
        if (id) {
          result = id
          setSaved(true)
          setStacks((s) => ({ undo: [...s.undo, { id, label }].slice(-100), redo: [] }))
        } else if (box) {
          setPending((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== box.id)))
          stage.current?.post(parentMsg.previewBox(box.id, null))
        }
      }).then(() => result)
    },
    [enqueue, applyDesignOps, masterId]
  )

  const undoneBy = (changeSetId: string): string | null =>
    useCampaignStore.getState().state?.changeSets.find((c) => c.undoOf === changeSetId)?.id ?? null

  const undo = useCallback(
    (specific?: string) =>
      enqueue(async () => {
        const s = stacksRef.current
        const item = specific ? s.undo.find((u) => u.id === specific) : s.undo[s.undo.length - 1]
        if (!item) return
        const ok = await undoChangeSet(item.id)
        if (!ok) return
        const u = undoneBy(item.id)
        setStacks((st) => ({
          undo: st.undo.filter((x) => x.id !== item.id),
          redo: u ? [...st.redo, { id: u, label: item.label }] : st.redo
        }))
      }),
    [enqueue, undoChangeSet]
  )

  const redo = useCallback(
    () =>
      enqueue(async () => {
        const item = stacksRef.current.redo[stacksRef.current.redo.length - 1]
        if (!item) return
        const ok = await undoChangeSet(item.id)
        if (!ok) return
        const again = undoneBy(item.id)
        setStacks((st) => ({
          undo: again ? [...st.undo, { id: again, label: item.label }] : st.undo,
          redo: st.redo.filter((x) => x.id !== item.id)
        }))
      }),
    [enqueue, undoChangeSet]
  )

  const select = useCallback(
    (id: string | null) => {
      setSelectedId(id)
      if (!id || !design || !video || playing) return
      const layer = design.layers.find((l) => l.id === id)
      // Jump to where the layer is settled on screen so what you edit is visible.
      if (layer && !settledVisible(layer, time, design.duration)) setTime(Math.round(settledAt(layer, design.duration) * 30) / 30)
    },
    [design, video, playing, time]
  )

  const deleteLayer = useCallback(
    async (layer: DesignLayer) => {
      const name = names[layer.id] ?? layer.id
      setSelectedId(null)
      const id = await commit([{ op: 'removeLayer', layerId: layer.id }], `Deleted ${name}`)
      if (id) toast({ title: `Deleted ${name}`, tone: 'info', action: { label: 'Undo', run: () => void undo(id) } })
    },
    [commit, names, undo]
  )

  const startTextEdit = useCallback(
    (id: string) => {
      if (playing) setPlaying(false)
      select(id)
      setEditingTextId(id)
    },
    [playing, select]
  )

  const onTextResult = useCallback(
    (id: string, text: string | null) => {
      setEditingTextId((cur) => (cur === id ? null : cur))
      const layer = design?.layers.find((l) => l.id === id)
      if (layer && text !== null && text !== layer.text) void commit([{ op: 'setText', layerId: id, text }], `Edited ${names[id] ?? id} text`)
      if (closeAfterText.current) {
        closeAfterText.current = false
        onClose()
      }
    },
    [design, commit, names, onClose]
  )

  const done = useCallback(() => {
    if (editingTextId) {
      closeAfterText.current = true
      stage.current?.post(parentMsg.endTextEdit(true))
      // The frame answers immediately; never strand the user if it does not.
      setTimeout(() => closeAfterText.current && onClose(), 600)
      return
    }
    onClose()
  }, [editingTextId, onClose])

  // Escape: deselect first, then leave the editor (popovers / dialogs above take it first).
  const panelRef = useOverlay({
    onDismiss: () => {
      if (editingTextId) return
      if (selectedId) setSelectedId(null)
      else done()
    },
    trapFocus: false
  })

  // Keyboard: delete, nudge (live, committed after a pause), undo / redo, play.
  const nudge = useRef<{ id: string; box: DesignBox; timer: ReturnType<typeof setTimeout> } | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (picker || editingTextId || !design) return
      const t = e.target as HTMLElement | null
      if (t && (t.closest('input, select, textarea, [contenteditable]') || t.closest('[role="dialog"]'))) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        void (e.shiftKey ? redo() : undo())
        return
      }
      if (mod) return
      if (selected && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault()
        void deleteLayer(selected)
        return
      }
      if (selected && e.key === 'Enter' && selected.kind === 'text') {
        e.preventDefault()
        startTextEdit(selected.id)
        return
      }
      if (video && e.key === ' ') {
        e.preventDefault()
        setPlaying((p) => !p)
        return
      }
      if (selected && e.key.startsWith('Arrow')) {
        const from = nudge.current?.id === selected.id ? nudge.current.box : (pending[selected.id]?.box ?? selected.box)
        const next = nudgeBox(from, e.key, e.shiftKey, design.base)
        if (!next) return
        e.preventDefault()
        const box = clampBox(next, 0.1)
        if (nudge.current) clearTimeout(nudge.current.timer)
        stage.current?.post(parentMsg.previewBox(selected.id, box))
        setPending((p) => ({ ...p, [selected.id]: { box, after: Infinity } }))
        const id = selected.id
        nudge.current = {
          id,
          box,
          timer: setTimeout(() => {
            nudge.current = null
            void commit([{ op: 'setBox', layerId: id, box }], `Moved ${names[id] ?? id}`, { id, box })
          }, 450)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [picker, editingTextId, design, selected, pending, video, undo, redo, deleteLayer, startTextEdit, commit, names])

  const preview = useCallback((layerId: string, style: PreviewStyle | null) => {
    stage.current?.post(parentMsg.previewStyle(layerId, style))
  }, [])

  const commitBox = useCallback(
    (id: string, box: DesignBox, kind: 'move' | 'resize') => {
      void commit([{ op: 'setBox', layerId: id, box }], `${kind === 'move' ? 'Moved' : 'Resized'} ${names[id] ?? id}`, { id, box })
    },
    [commit, names]
  )

  const addText = useCallback(async () => {
    if (!design) return
    const id = uniqueLayerId('text', design)
    const brand = design.fonts[0]?.family
    const headline = design.layers.find((l) => l.role === 'headline')
    const layer: DesignLayer = {
      id,
      role: 'other',
      kind: 'text',
      z: Math.min(1000, Math.max(0, ...design.layers.map((l) => l.z)) + 1),
      box: { x: 20, y: 43, w: 60, h: 14 },
      rotation: 0,
      opacity: 1,
      visible: true,
      text: 'Your text',
      fit: 'cover',
      style: {
        ...(brand ? { fontFamily: brand } : {}),
        fontSize: 6,
        fontWeight: 500,
        lineHeight: 1.1,
        textAlign: 'center',
        color: headline?.style.color ?? '#FFFFFF'
      },
      ...(video ? { motion: { start: 0, end: design.duration, enter: { preset: 'fade' as const, at: Math.min(time, design.duration - 0.5), dur: 0.5, ease: 'out' as const } } } : {})
    }
    const cs = await commit([{ op: 'addLayer', layer }], 'Added text')
    if (cs) setPendingEdit(id)
  }, [design, commit, video, time])

  const onPick = useCallback(
    async (asset: CampaignAsset) => {
      const p = picker
      setPicker(null)
      if (!p || !design) return
      if (p.kind === 'image') {
        if (p.replace) {
          await commit([{ op: 'replaceSrc', layerId: p.replace, revisionId: asset.revisionId }], `Replaced ${names[p.replace] ?? 'image'}`)
          return
        }
        const layer = newImageLayer(design, asset, asset.role === 'logo' ? 'logo' : asset.role === 'character' ? 'character' : 'image')
        // A video asset becomes a muted, fit-contain video layer (main keys green screens / keeps alpha).
        if (asset.mediaKind === 'video') layer.kind = 'video'
        if (video && layer.motion) layer.motion = { ...layer.motion, enter: { preset: 'fade', at: Math.min(time, design.duration - 0.5), dur: 0.5, ease: 'out' } }
        const cs = await commit([{ op: 'addLayer', layer }], `Added ${asset.name}`)
        if (cs) setSelectedId(layer.id)
        return
      }
      if (p.replace) {
        await commit([{ op: 'setAudio', id: p.replace, audio: { revisionId: asset.revisionId } }], `Replaced sound with ${asset.name}`)
        return
      }
      const role = /vo|voice/i.test(asset.name) ? 'vo' : 'music'
      await commit(
        [
          {
            op: 'addAudio',
            track: {
              id: uniqueLayerId(role, design),
              role,
              revisionId: asset.revisionId,
              start: 0,
              volume: role === 'music' ? 0.4 : 1,
              fadeIn: role === 'music' ? 0.5 : 0,
              fadeOut: role === 'music' ? 1 : 0
            }
          }
        ],
        `Added ${role === 'music' ? 'music' : 'voice-over'} ${asset.name}`
      )
    },
    [picker, design, commit, names, video, time]
  )

  const removeAudio = useCallback(
    async (id: string) => {
      const cs = await commit([{ op: 'removeAudio', id }], 'Removed sound')
      if (cs) toast({ title: 'Removed the sound track', tone: 'info', action: { label: 'Undo', run: () => void undo(cs) } })
    },
    [commit, undo]
  )

  const pendingBoxes = useMemo(() => Object.fromEntries(Object.entries(pending).map(([k, v]) => [k, v.box])), [pending])

  if (!master) return null
  const needsApproval = master.approvedRevision !== null && master.approvedRevision !== master.headRevision
  const title = master.isMaster ? (video ? 'Editing master motion' : 'Editing master still') : `Editing ${master.label}`
  const frame = design?.base ?? { width: master.width, height: master.height }

  return createPortal(
    <div
      ref={panelRef}
      className="fixed inset-0 z-50 flex flex-col bg-app-bg"
      role="dialog"
      aria-modal="true"
      aria-label={master.isMaster ? (video ? 'Edit master motion' : 'Edit master still') : `Edit ${master.label}`}
      data-testid="design-editor"
    >
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-white/[0.06] px-4">
        <Pencil size={14} className="text-accent" aria-hidden />
        <h2 className="text-sm font-medium text-white">{title}</h2>
        <span className="text-xs text-neutral-500">
          {master.width}×{master.height}
          {video ? ` · ${master.duration.toFixed(1)}s` : ''}
        </span>
        <span className="flex items-center gap-1.5 text-xs text-neutral-400" data-testid="save-status" aria-live="polite">
          {saving > 0 ? (
            <>
              <Loader2 size={12} className="animate-spin" aria-hidden /> Saving…
            </>
          ) : saved ? (
            <>
              <Check size={12} className="text-emerald-400" aria-hidden /> Saved r{master.headRevision}
            </>
          ) : (
            <>r{master.headRevision}</>
          )}
        </span>
        {!master.isMaster && (
          <span className="text-xs text-neutral-500" title="Changes apply to this size only; the masters and other sizes are unchanged">
            · this size only
          </span>
        )}
        {needsApproval && (
          <span className="flex items-center gap-1 text-xs text-amber-300/90">
            <AlertTriangle size={12} aria-hidden /> You approved r{master.approvedRevision} — approve again when you are done
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <IconButton label="Undo (⌘Z)" size="sm" icon={<Undo2 size={15} aria-hidden />} disabled={stacks.undo.length === 0} onClick={() => void undo()} />
          <IconButton label="Redo (⇧⌘Z)" size="sm" icon={<Redo2 size={15} aria-hidden />} disabled={stacks.redo.length === 0} onClick={() => void redo()} />
          <Button variant="primary" size="sm" onClick={done} className="ml-2 px-4">
            Done
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="w-60 shrink-0 border-r border-white/[0.06] bg-black/20">
          {design && (
            <LayersPanel
              design={design}
              video={video}
              names={names}
              selectedId={selectedId}
              overflow={report.overflow}
              assets={assets}
              onSelect={select}
              onCommit={(ops, label) => void commit(ops, label)}
              onAddText={() => void addText()}
              onAddImage={() => setPicker({ kind: 'image', replace: null })}
              onAddMusic={() => setPicker({ kind: 'audio', replace: null })}
              onReplaceAudio={(id) => setPicker({ kind: 'audio', replace: id })}
              onRemoveAudio={(id) => void removeAudio(id)}
            />
          )}
        </aside>
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="shrink-0 border-b border-white/[0.06]">
            {design && (
              <EditorToolbar
                design={design}
                layer={selected}
                name={selected ? (names[selected.id] ?? selected.id) : ''}
                frame={frame}
                onCommit={(ops, label) => void commit(ops, label)}
                onPreview={preview}
                onReplaceImage={(id) => setPicker({ kind: 'image', replace: id })}
                onReorder={(dir) => {
                  if (!selected) return
                  const ops = reorderOps(design.layers, selected.id, dir)
                  if (ops.length) void commit(ops, `${names[selected.id]} ${dir === 'forward' ? 'brought forward' : 'sent backward'}`)
                }}
                onDelete={() => selected && void deleteLayer(selected)}
              />
            )}
          </div>
          <div
            className="relative min-h-0 flex-1 p-8"
            onPointerDown={(e) => {
              if (e.target === e.currentTarget) setSelectedId(null)
            }}
          >
            {error ? (
              <p className="text-sm text-red-300">{error}</p>
            ) : design && loaded ? (
              <EditorStage
                ref={stage}
                projectId={projectId}
                documentId={documentId}
                revision={loaded.revision}
                design={design}
                mode={video ? 'video' : 'static'}
                time={time}
                playing={playing}
                selectedId={selectedId}
                editingTextId={editingTextId}
                pendingBoxes={pendingBoxes}
                names={names}
                onSelect={select}
                onCommitBox={commitBox}
                onStartTextEdit={startTextEdit}
                onTextResult={onTextResult}
                onActivateImage={(id) => setPicker({ kind: 'image', replace: id })}
                onTime={(t, isPlaying) => {
                  setTime(Math.min(t, design.duration))
                  if (!isPlaying) setPlaying(false)
                }}
                onReport={setReport}
              />
            ) : (
              <div className="flex h-full items-center justify-center text-neutral-500">
                <Loader2 size={18} className="animate-spin" aria-label="Loading the design" />
              </div>
            )}
            {editingTextId && (
              <p className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-black/70 px-3 py-1 text-[11px] text-neutral-300">
                Typing · Enter to save · Shift+Enter for a new line · Esc to cancel
              </p>
            )}
          </div>
          {video && design && (
            <EditorTimeline
              design={design}
              names={names}
              selectedId={selectedId}
              time={time}
              playing={playing}
              assets={assets}
              onSelect={select}
              onSeek={(t) => {
                setPlaying(false)
                setTime(t)
              }}
              onTogglePlay={() => setPlaying((p) => !p)}
              onCommit={(ops, label) => void commit(ops, label)}
            />
          )}
        </main>
      </div>
      {picker && (
        <AssetPickerDialog
          kind={picker.kind}
          title={
            picker.kind === 'image'
              ? picker.replace
                ? `Replace ${names[picker.replace] ?? 'image'}`
                : 'Add an image'
              : picker.replace
                ? 'Replace the sound'
                : 'Add music'
          }
          onPick={(a) => void onPick(a)}
          onClose={() => setPicker(null)}
        />
      )}
    </div>,
    document.body
  )
}
