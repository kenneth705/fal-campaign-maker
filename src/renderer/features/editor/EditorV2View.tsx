import { useCallback, useEffect, useRef, useState } from 'react'
import type { StoreApi } from 'zustand'
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels'
import { ExportDialog } from './export/ExportDialog'
import { DisassembleAllDialog } from './popup/DisassembleAllDialog'
import { RedubCharacterDialog } from './popup/RedubCharacterDialog'
import { createEmptyDocument, serializeEditorDocument } from '@shared/editor/document'
import { ipc } from '../../lib/ipc'
import { ConfirmDialog } from '../../ui/Dialog'
import { Popover, toast } from '../../ui/kit'
import { syncStoryboardToFilm } from '../assembly/assembleToEditorV2'
import { runAutoVoiceoverAfterSync } from '../assembly/autoVoiceoverRunner'
import { IpcError } from '@shared/ipc/envelope'
import { useProjectStore } from '../project/projectStore'
import { useEditorActions } from './actions/useEditorActions'
import { ShortcutsDialogHost } from './actions/ShortcutsDialog'
import { importCaptionsFromFile, seedCaptionsFromDialogue } from './lib/captionsCommands'
import { useTakeDecisionStore } from './lib/takeDecision'
import { useTakeLanding } from './lib/useTakeLanding'
import { useDisassemblyLanding } from './lib/useDisassemblyLanding'
import { useRedubLanding } from './lib/useRedubLanding'
import { useDenoiseLanding } from './lib/useDenoiseLanding'
import { useTransport } from './playback/useTransport'
import { ClipTrimDialog } from './popup/ClipTrimDialog'
import { MediaBrowser } from './media/MediaBrowser'
import { PreviewPanel } from './monitor/PreviewPanel'
import { PropertiesPanel } from './panels/PropertiesPanel'
import { documentCoordinator, flushAllDocuments } from './store/documentCoordinator'
import { EditorStoreProvider, useEditor, useEditorStore } from './store/context'
import type { EditorStoreState } from './store/types'
import { Timeline } from './timeline/Timeline'
import { TimelineToolbar } from './timeline/TimelineToolbar'
import { getActiveDocumentId, setActiveDocumentId } from './activeDocument'
import { TimelineSwitcher, type TimelineControls } from './TimelineSwitcher'

type TimelineSummary = { id: string; name: string; scopeType: 'film' | 'act' | 'custom' }

type LoadState =
  | { phase: 'loading' }
  | { phase: 'empty' } // no v2 document yet — offer assemble / start empty
  | { phase: 'error'; message: string }
  | {
      phase: 'ready'
      documentId: string
      documents: TimelineSummary[]
      store: StoreApi<EditorStoreState>
    }

/** The rebuilt editor screen (v2). Mounted by the app shell; hard-unmounts on
 *  tab switch, which is what keeps assemble-while-unmounted safe. */
export function EditorV2View() {
  const projectId = useProjectStore((state) => state.projectId)
  const snapshot = useProjectStore((state) => state.snapshot)
  const [load, setLoad] = useState<LoadState>({ phase: 'loading' })
  const [busy, setBusy] = useState(false)
  const loadEpoch = useRef(0)
  /** The mounted document's save-flusher — switching/deleting timelines awaits
   *  it so the outgoing document's edits are durably saved first. Resolves
   *  false when the document is still dirty or conflict-frozen after the
   *  flush (save failed / conflict banner open): the switch must NOT proceed,
   *  or unmounting would silently discard those edits. */
  const flushRef = useRef<(() => Promise<boolean>) | null>(null)
  /** One switch at a time — two racing selects could commit out of order. */
  const switchingRef = useRef(false)
  const flushIsClean = async (): Promise<boolean> => {
    let clean = false
    try {
      clean = (await flushRef.current?.()) ?? true
    } catch {
      /* retained store owns the error banner */
    }
    if (!clean) {
      toast({
        title: 'Your latest edits are not saved yet',
        detail:
          'A save failed or a conflict is open — the timeline was left as it is. Resolve the banner or wait for the save, then try again.',
        tone: 'warning',
        sticky: true
      })
    }
    return clean
  }

  const reload = useCallback(async () => {
    if (!projectId) return
    const epoch = ++loadEpoch.current
    const update = (state: LoadState): void => {
      if (loadEpoch.current === epoch) setLoad(state)
    }
    update({ phase: 'loading' })
    try {
      const list = async (retryDeleted: boolean): Promise<void> => {
        const { documents } = await ipc.listEditorDocuments({ projectId })
        if (documents.length === 0) {
          setActiveDocumentId(projectId, null)
          update({ phase: 'empty' })
          return
        }
        const storedId = getActiveDocumentId(projectId)
        const documentId = documents.some(({ id }) => id === storedId)
          ? (storedId as string)
          : (documents[0]?.id as string)
        setActiveDocumentId(projectId, documentId)
        try {
          const store = await documentCoordinator.open({ projectId, documentId })
          update({
            phase: 'ready',
            documentId,
            documents: documents.map(({ id, name, scopeType }) => ({ id, name, scopeType })),
            store
          })
        } catch (error) {
          if (retryDeleted && error instanceof IpcError && error.code === 'NOT_FOUND') {
            setActiveDocumentId(projectId, null)
            await list(false)
            return
          }
          throw error
        }
      }
      await list(true)
    } catch (error) {
      update({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }, [projectId])

  useEffect(() => {
    void reload()
    return () => {
      loadEpoch.current += 1
    }
  }, [reload])

  const assemble = useCallback(async () => {
    if (!projectId || !snapshot) return
    setBusy(true)
    try {
      const summary = await syncStoryboardToFilm({
        projectId,
        snapshot
      })
      void runAutoVoiceoverAfterSync(projectId)
      setActiveDocumentId(projectId, summary.documentId)
      await reload()
    } catch (error) {
      setLoad({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [projectId, snapshot, reload])

  const startEmpty = useCallback(async () => {
    if (!projectId) return
    setBusy(true)
    try {
      const doc = createEmptyDocument(projectId)
      const created = await ipc.createEditorDocument({
        projectId,
        name: 'Timeline 1',
        body: serializeEditorDocument(doc),
        scopeType: 'custom'
      })
      setActiveDocumentId(projectId, created.documentId)
      await reload()
    } catch (error) {
      setLoad({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [projectId, reload])

  const timelineControls: TimelineControls | null =
    projectId && load.phase === 'ready'
      ? {
          documents: load.documents,
          activeId: load.documentId,
          onSelect: (id) => {
            if (switchingRef.current) return
            switchingRef.current = true
            void (async () => {
              try {
                if (!(await flushIsClean())) return
                setActiveDocumentId(projectId, id)
                await reload()
              } finally {
                switchingRef.current = false
              }
            })()
          },
          onCreate: async (name) => {
            if (switchingRef.current) return 'Another timeline action is in progress — try again.'
            switchingRef.current = true
            try {
              if (!(await flushIsClean())) return 'Unsaved edits — resolve the save banner first.'
              const created = await ipc.createEditorDocument({
                projectId,
                name,
                body: serializeEditorDocument(createEmptyDocument(projectId)),
                scopeType: 'custom'
              })
              setActiveDocumentId(projectId, created.documentId)
              void reload()
              return null
            } catch (error) {
              return error instanceof Error ? error.message : String(error)
            } finally {
              switchingRef.current = false
            }
          },
          onRename: async (id, name) => {
            try {
              await ipc.renameEditorDocument({ projectId, documentId: id, name })
              // Rename never bumps the revision, so update the list in place —
              // a full reload would remount the editor and drop undo history.
              setLoad((prev) =>
                prev.phase === 'ready'
                  ? {
                      ...prev,
                      documents: prev.documents.map((d) => (d.id === id ? { ...d, name } : d))
                    }
                  : prev
              )
              return null
            } catch (error) {
              return error instanceof Error ? error.message : String(error)
            }
          },
          onDelete: (id) => {
            if (switchingRef.current) return
            switchingRef.current = true
            void (async () => {
              try {
                // Deleting the OPEN timeline discards it wholesale — no flush
                // gate needed; a delete of a different timeline never touches
                // the mounted document.
                await ipc.deleteEditorDocument({ projectId, documentId: id })
                await documentCoordinator.forget({ projectId, documentId: id }, true)
                if (getActiveDocumentId(projectId) === id) setActiveDocumentId(projectId, null)
                await reload()
              } catch (error) {
                setLoad({
                  phase: 'error',
                  message: error instanceof Error ? error.message : String(error)
                })
              } finally {
                switchingRef.current = false
              }
            })()
          }
        }
      : null

  if (!projectId) {
    return <Centered>Open a project first.</Centered>
  }
  if (load.phase === 'loading') {
    return <Centered>Loading timeline…</Centered>
  }
  if (load.phase === 'error') {
    return (
      <Centered>
        <div className="max-w-md text-center">
          <div className="text-sm text-red-400">{load.message}</div>
          <button
            className="glass-panel-raised mt-3 rounded-md px-3 py-1.5 text-sm"
            onClick={() => void reload()}
          >
            Retry
          </button>
        </div>
      </Centered>
    )
  }
  if (load.phase === 'empty') {
    return (
      <Centered>
        <div className="max-w-md text-center">
          <div className="text-base text-neutral-200">
            This project&apos;s Film timeline hasn&apos;t been built yet.
          </div>
          <div className="mt-1 text-sm text-neutral-500">
            Sync lays out every storyboard clip — including placeholders for shots without video —
            in story order with act and scene markers. Re-sync any time from here or the
            Storyboard&apos;s Sync chip.
          </div>
          <div className="mt-4 flex justify-center gap-2">
            <button
              className="glass-panel-raised rounded-md px-4 py-2 text-sm disabled:opacity-40"
              disabled={busy || !snapshot}
              onClick={() => void assemble()}
            >
              {busy ? 'Syncing…' : 'Sync from storyboard'}
            </button>
            <button
              className="glass-panel rounded-md px-4 py-2 text-sm text-neutral-400 disabled:opacity-40"
              disabled={busy}
              onClick={() => void startEmpty()}
            >
              New empty timeline
            </button>
          </div>
        </div>
      </Centered>
    )
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <LoadedEditor
          key={`${projectId}:${load.documentId}`}
          store={load.store}
          timelines={timelineControls}
          flushRef={flushRef}
        />
      </div>
    </div>
  )
}

function LoadedEditor({
  store,
  timelines,
  flushRef
}: {
  store: StoreApi<EditorStoreState>
  timelines: TimelineControls | null
  flushRef: React.MutableRefObject<(() => Promise<boolean>) | null>
}) {
  useEffect(() => {
    const state = store.getState()
    void state.refreshMediaIndex()
    void state.refreshBindings()
    flushRef.current = async () => {
      await flushAllDocuments()
      const { save } = store.getState()
      // Clean only when nothing is left unsaved AND no conflict freeze is
      // open — flushSave resolves in both of those states without saving.
      return !save.dirty && !save.conflict
    }
    return () => {
      flushRef.current = null
      // The coordinator retains this session after unmount. Navigation awaits
      // its save barrier; unexpected unmounts still preserve dirty edits.
      store.getState().endGesture()
      store.getState().setSession({ isPlaying: false })
    }
  }, [store, flushRef])

  return (
    <EditorStoreProvider store={store}>
      <EditorSurface timelines={timelines} />
    </EditorStoreProvider>
  )
}

function EditorSurface({ timelines }: { timelines: TimelineControls | null }) {
  const store = useEditorStore()
  const engine = useTransport()
  const timelineScrollRef = useRef<HTMLDivElement | null>(null)
  useEditorActions(store, engine, timelineScrollRef)
  useTakeLanding(store)
  useDisassemblyLanding(store)
  useRedubLanding(store)
  useDenoiseLanding(store)
  const [exporting, setExporting] = useState(false)
  const [disassembling, setDisassembling] = useState(false)
  const [redubbing, setRedubbing] = useState(false)
  const [captionsAnchor, setCaptionsAnchor] = useState<HTMLElement | null>(null)
  const editorStore = useEditorStore()
  const projectId = useEditor((state) => state.doc.projectId)
  const transactionBusy = useEditor((state) => state.transactionBusy)
  const saveState = useEditor((state) =>
    state.save.saving ? 'saving' : state.save.dirty ? 'unsaved' : 'saved'
  )
  const vertical = useDefaultLayout({ id: 'falmm-editor-v', storage: window.localStorage })
  const horizontal = useDefaultLayout({ id: 'falmm-editor-h', storage: window.localStorage })
  return (
    <div className="relative flex h-full min-h-0 flex-col" aria-busy={transactionBusy}>
      {transactionBusy && (
        <div
          className="absolute inset-0 z-50 flex items-center justify-center bg-black/30"
          role="status"
        >
          Updating timeline…
        </div>
      )}
      <div className="flex items-center justify-between border-b border-white/[0.06] px-3 py-1.5 text-xs">
        <div className="flex items-center gap-3 text-neutral-500">
          {timelines && <TimelineSwitcher {...timelines} />}
          <TimelineToolbar engine={engine} timelineScrollRef={timelineScrollRef} />
        </div>
        <div className="flex items-center gap-3">
          <span className="text-neutral-600">{saveState}</span>
          <button
            className="glass-panel-raised rounded-md px-3 py-1 hover:bg-white/[0.1]"
            title="Seed captions from disassembled dialogue, or import SRT/ASS"
            onClick={(event) => setCaptionsAnchor(event.currentTarget)}
          >
            Captions
          </button>
          {/* Conditional like every other Popover call site: a mounted Popover
              occupies the overlay stack, and hasOpenOverlay() silences ALL
              editor shortcuts (the 2026-08-26 dead-keyboard field bug). */}
          {captionsAnchor && (
            <Popover anchorEl={captionsAnchor} onClose={() => setCaptionsAnchor(null)}>
              <div className="flex w-56 flex-col p-1 text-xs">
                <button
                  className="rounded px-2 py-1.5 text-left hover:bg-white/[0.08]"
                  onClick={() => {
                    setCaptionsAnchor(null)
                    void seedCaptionsFromDialogue(editorStore, projectId)
                  }}
                >
                  Seed from dialogue
                  <div className="text-[10px] text-neutral-500">
                    Captions for every disassembled dialogue line (re-run to refresh)
                  </div>
                </button>
                <button
                  className="rounded px-2 py-1.5 text-left hover:bg-white/[0.08]"
                  onClick={() => {
                    setCaptionsAnchor(null)
                    void importCaptionsFromFile(editorStore)
                  }}
                >
                  Import SRT/ASS…
                </button>
              </div>
            </Popover>
          )}
          <button
            className="glass-panel-raised rounded-md px-3 py-1 hover:bg-white/[0.1]"
            title="Split every clip's audio into Dialogue / Music / SFX stems"
            onClick={() => setDisassembling(true)}
          >
            Disassemble
          </button>
          <button
            className="glass-panel-raised rounded-md px-3 py-1 hover:bg-white/[0.1]"
            title="Voice-convert a character's tagged dialogue lines with a target voice sample"
            onClick={() => setRedubbing(true)}
          >
            Redub
          </button>
          <button
            className="glass-panel-raised rounded-md px-3 py-1 hover:bg-white/[0.1]"
            onClick={() => setExporting(true)}
          >
            Export
          </button>
        </div>
      </div>
      <Group
        orientation="vertical"
        className="min-h-0 flex-1"
        defaultLayout={vertical.defaultLayout}
        onLayoutChanged={vertical.onLayoutChanged}
      >
        <Panel id="editor-top" defaultSize="55" minSize="25" className="min-h-0">
          <Group
            orientation="horizontal"
            className="h-full min-w-0"
            defaultLayout={horizontal.defaultLayout}
            onLayoutChanged={horizontal.onLayoutChanged}
          >
            <Panel id="editor-media" defaultSize={288} minSize={200} className="min-w-0">
              <MediaBrowser timelineScrollRef={timelineScrollRef} />
            </Panel>
            <Separator className="w-px bg-white/[0.06] transition-colors hover:bg-cyan-400/40 data-[resizing]:bg-cyan-400/60" />
            <Panel id="editor-preview" minSize="30" className="min-w-0">
              <PreviewPanel engine={engine} />
            </Panel>
            <Separator className="w-px bg-white/[0.06] transition-colors hover:bg-cyan-400/40 data-[resizing]:bg-cyan-400/60" />
            <Panel
              id="editor-props"
              defaultSize={288}
              minSize={200}
              className="min-w-0 overflow-y-auto"
            >
              <PropertiesPanel />
            </Panel>
          </Group>
        </Panel>
        <Separator className="h-px bg-white/[0.06] transition-colors hover:bg-cyan-400/40 data-[resizing]:bg-cyan-400/60" />
        <Panel id="editor-timeline" defaultSize="45" minSize="20" className="min-h-0">
          <Timeline engine={engine} scrollRef={timelineScrollRef} />
        </Panel>
      </Group>
      <ConflictBanner />
      <ClipTrimDialog />
      <ShortcutsDialogHost />
      {exporting ? (
        <ExportDialog
          onClose={() => setExporting(false)}
          timelineName={timelines?.documents.find((d) => d.id === timelines.activeId)?.name}
        />
      ) : null}
      {disassembling ? (
        <DisassembleAllDialog onClose={() => setDisassembling(false)} projectId={projectId} />
      ) : null}
      {redubbing ? (
        <RedubCharacterDialog onClose={() => setRedubbing(false)} projectId={projectId} />
      ) : null}
      <LongerTakeDialogHost />
    </div>
  )
}

/** The landing handler parks on this decision (see useTakeLanding): a landed
 *  take LONGER than the placed clip must not silently ripple the timeline. */
function LongerTakeDialogHost() {
  const pending = useTakeDecisionStore((s) => s.pending)
  const settle = useTakeDecisionStore((s) => s.settle)
  if (!pending) return null
  return (
    <ConfirmDialog
      title="New take is longer"
      body={`The new take for “${pending.clipName ?? 'this clip'}” runs ${pending.deltaSeconds.toFixed(1)}s longer than what's placed. Update the timeline and ripple everything after it, or keep the cut and place it yourself from the take browser?`}
      confirmLabel="Update & ripple"
      cancelLabel="Handle manually"
      onConfirm={() => settle('update')}
      onCancel={() => settle('manual')}
    />
  )
}

/** Lightweight inline conflict UI; a richer modal can replace it later. */
function ConflictBanner() {
  const conflict = useEditor((state) => state.save.conflict)
  const error = useEditor((state) => state.save.error)
  const store = useEditorStore()
  if (!conflict && !error) return null
  const attempt = (work: () => Promise<void>): void => {
    void work().catch((failure: unknown) =>
      toast({
        title: 'Timeline was not saved',
        detail: failure instanceof Error ? failure.message : String(failure),
        tone: 'error'
      })
    )
  }
  if (!conflict)
    return (
      <div
        role="alert"
        className="flex items-center justify-between border-t border-amber-500/40 bg-amber-950/60 px-3 py-2 text-xs text-amber-200"
      >
        <span>Unsaved edits: {error}</span>
        <button onClick={() => attempt(() => store.getState().flushSave())}>Retry save</button>
      </div>
    )
  return (
    <div className="flex items-center justify-between gap-3 border-t border-amber-500/40 bg-amber-950/60 px-3 py-2 text-xs text-amber-200">
      <span>The timeline was changed elsewhere (assemble ran, or another window saved).</span>
      <span className="flex gap-2">
        <button
          className="rounded border border-amber-400/40 px-2 py-1 hover:bg-amber-400/10"
          onClick={() => attempt(() => store.getState().resolveConflict('reload'))}
        >
          Reload timeline
        </button>
        <button
          className="rounded border border-amber-400/40 px-2 py-1 hover:bg-amber-400/10"
          onClick={() => attempt(() => store.getState().resolveConflict('keepMine'))}
        >
          Keep my edits
        </button>
      </span>
    </div>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center text-sm text-neutral-500">
      {children}
    </div>
  )
}
