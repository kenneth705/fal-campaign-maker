import { useState } from 'react'
import { clsx } from 'clsx'
import { PackageOpen, PackagePlus } from 'lucide-react'
import { ipc } from '../../lib/ipc'
import { invalidateProjectData } from '../../data/resources'
import { toast } from '../../ui/kit'
import { useProjectUndoKeys } from '../../lib/useProjectUndoKeys'
import { useStoryboardStore } from '../storyboard/storyboardStore'
import { useProjectStore } from './projectStore'
import { MediaTab } from './MediaTab'
import { EntitiesTab } from './EntitiesTab'
import { VoicesTab } from './VoicesTab'

// The Library: the project's reusable assets — cast, places, props, voices, media.
// The old Overview subtab is gone: its project layer lives in the Storyboard's
// Film panel, act/scene direction inline on the board headers.

const SUBTABS = ['Characters', 'Locations', 'Props', 'Media', 'Voices'] as const
type Subtab = (typeof SUBTABS)[number]

// One-shot deep link: the next ProjectView mount opens on this subtab
// (subtab state is otherwise local — onboarding's "Open Voices tab" uses this).
let requestedSubtab: Subtab | null = null
export function requestLibrarySubtab(tab: Subtab): void {
  requestedSubtab = tab
}

export function ProjectView() {
  const [tab, setTab] = useState<Subtab>(() => {
    const requested = requestedSubtab
    requestedSubtab = null
    return requested ?? 'Characters'
  })
  const [packageBusy, setPackageBusy] = useState(false)
  const snapshot = useProjectStore((s) => s.snapshot)
  const undo = useProjectStore((s) => s.undo)
  const redo = useProjectStore((s) => s.redo)
  const error = useProjectStore((s) => s.error)

  useProjectUndoKeys(undo, redo)

  if (!snapshot) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-neutral-500">
        No project open.
      </div>
    )
  }
  const projectId = snapshot.project.id

  const exportLibrary = async () => {
    if (packageBusy) return
    setPackageBusy(true)
    try {
      const result = await ipc.exportLibraryPackage({ projectId, outputPath: null })
      if (result.path) toast({ title: 'Library exported', detail: result.path, tone: 'success' })
    } catch (err) {
      toast({ title: 'Library export failed', detail: (err as Error).message, tone: 'error' })
    } finally {
      setPackageBusy(false)
    }
  }

  const importPackage = async () => {
    if (packageBusy) return
    setPackageBusy(true)
    try {
      const { summary } = await ipc.importContentPackage({ projectId, inputPath: null })
      if (!summary) return // user cancelled the open dialog
      const parts: string[] = []
      if (summary.actTitle) parts.push(`${summary.scenes} scenes · ${summary.clips} clips · ${summary.takes} takes`)
      if (summary.entitiesCreated) parts.push(`${summary.entitiesCreated} reference entities added`)
      if (summary.entitiesMatched) parts.push(`${summary.entitiesMatched} matched existing`)
      if (summary.voicesCreated) parts.push(`${summary.voicesCreated} voices added`)
      if (summary.mediaAssetsCreated) parts.push(`${summary.mediaAssetsCreated} media assets added`)
      // The board, the snapshot, and every library resource just changed.
      await Promise.all([
        useProjectStore.getState().refresh(),
        useStoryboardStore.getState().refresh()
      ])
      invalidateProjectData(projectId)
      toast({
        title: summary.actTitle
          ? `Imported "${summary.actTitle}" from ${summary.sourceProjectName}`
          : `Imported the ${summary.sourceProjectName} library`,
        detail: parts.join(' · '),
        tone: summary.warnings.length ? 'warning' : 'success'
      })
      for (const warning of summary.warnings.slice(0, 5)) {
        toast({ title: 'Import note', detail: warning, tone: 'warning' })
      }
    } catch (err) {
      toast({ title: 'Import failed', detail: (err as Error).message, tone: 'error' })
    } finally {
      setPackageBusy(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      {/* 3-column grid keeps the tabs truly centered (like the TopBar nav)
          regardless of how wide the error text or package buttons get. */}
      <div className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center border-b border-white/[0.06] px-6 pt-3">
        <span
          className={clsx('min-w-0 truncate pb-1 pr-3 text-xs text-red-400', !error && 'invisible')}
          role={error ? 'alert' : undefined}
          title={error ?? undefined}
        >
          {error}
        </span>
        {/* Equal columns keep the expanded five-tab group centered as one unit. */}
        <div className="grid grid-cols-5 items-center gap-1">
          {SUBTABS.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={clsx(
                'rounded-t-md px-4 py-2 text-sm transition-colors',
                tab === t
                  ? 'border-b-2 border-accent text-white'
                  : 'text-neutral-400 hover:text-white'
              )}
            >
              {t}
            </button>
          ))}
        </div>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={packageBusy}
            title="Bring an exported act (.falmmact) or library (.falmmlib) into this project"
            onClick={() => void importPackage()}
            className="mb-1 flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-neutral-200 disabled:opacity-50"
          >
            <PackagePlus size={11} aria-hidden /> Import package…
          </button>
          <button
            type="button"
            disabled={packageBusy}
            title="Save this project's characters, locations, props, voices, and imported media as a package for another project"
            onClick={() => void exportLibrary()}
            className="mb-1 flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-neutral-200 disabled:opacity-50"
          >
            <PackageOpen size={11} aria-hidden /> Export library…
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {tab === 'Media' ? (
          <MediaTab />
        ) : tab === 'Characters' ? (
          <EntitiesTab type="character" />
        ) : tab === 'Locations' ? (
          <EntitiesTab type="location" />
        ) : tab === 'Props' ? (
          <EntitiesTab type="prop" />
        ) : (
          <VoicesTab />
        )}
      </div>
    </div>
  )
}
