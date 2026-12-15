import { useCallback, useEffect, useMemo, useState } from 'react'
import { Archive, FolderPlus, PackageOpen, Search, Trash2, ArrowLeft } from 'lucide-react'
import type { ProjectSummary, TrashEntry } from '@shared/domain/project'
import { documentCoordinator } from '../editor/store/documentCoordinator'
import { ipc } from '../../lib/ipc'
import { useAppStore } from '../../app/store'
import { useProjectStore } from '../project/projectStore'
import { PromptDialog, ConfirmDialog } from '../../ui/Dialog'
import { ProjectCard } from './ProjectCard'
import { ThumbnailDialog } from './ThumbnailDialog'

type SortMode = 'recent' | 'name' | 'created'
/** Archived and trashed projects each get their own view; they are different
 *  states — archive keeps the project in place, trash moves its directory. */
type View = 'active' | 'archived' | 'trash'

export function ProjectsScreen() {
  const setOpenProject = useAppStore((s) => s.setOpenProject)
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null)
  const [trash, setTrash] = useState<TrashEntry[]>([])
  const [view, setView] = useState<View>('active')
  const showTrash = view === 'trash'
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortMode>('recent')
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<
    | { kind: 'create' }
    | { kind: 'rename'; project: ProjectSummary }
    | { kind: 'trash'; project: ProjectSummary }
    | { kind: 'deleteForever'; entry: TrashEntry }
    | { kind: 'thumbnail'; project: ProjectSummary }
    | null
  >(null)

  const refresh = useCallback(async () => {
    const [{ projects }, { entries }] = await Promise.all([ipc.listProjects(), ipc.listTrash()])
    setProjects(projects)
    setTrash(entries)
  }, [])

  useEffect(() => {
    refresh().catch((err: Error) => setError(err.message))
  }, [refresh])

  const act = useCallback(
    async (fn: () => Promise<unknown>) => {
      setError(null)
      try {
        await fn()
        await refresh()
      } catch (err) {
        setError((err as Error).message)
      }
    },
    [refresh]
  )

  const archivedCount = useMemo(
    () => (projects ?? []).filter((p) => p.archivedAt).length,
    [projects]
  )

  const visibleProjects = useMemo(() => {
    if (!projects) return []
    const inView = projects.filter((p) => Boolean(p.archivedAt) === (view === 'archived'))
    const q = query.trim().toLowerCase()
    const filtered = q ? inView.filter((p) => p.name.toLowerCase().includes(q)) : inView
    const bySort: Record<SortMode, (a: ProjectSummary, b: ProjectSummary) => number> = {
      recent: (a, b) => (b.lastOpenedAt ?? b.createdAt).localeCompare(a.lastOpenedAt ?? a.createdAt),
      name: (a, b) => a.name.localeCompare(b.name),
      created: (a, b) => b.createdAt.localeCompare(a.createdAt)
    }
    return [...filtered].sort(bySort[sort])
  }, [projects, query, sort, view])

  const loadDomain = useProjectStore((s) => s.load)

  const openProject = (project: ProjectSummary) =>
    act(async () => {
      const { project: opened, snapshot } = await openProjectSafely(project.id)
      loadDomain(opened.id, snapshot)
      await setOpenProject(opened)
    })

  return (
    <div className="mx-auto w-full max-w-6xl p-6">
      <div className="mb-6 flex items-center gap-3">
        <h1 className="text-xl font-semibold">
          {showTrash ? 'Project Trash' : view === 'archived' ? 'Archived Projects' : 'Projects'}
        </h1>
        <div className="ml-auto flex items-center gap-2">
          {view === 'active' && (
            <>
              <div className="relative">
                <Search
                  size={14}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-500"
                  aria-hidden
                />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search projects"
                  aria-label="Search projects"
                  className="w-56 rounded-md border border-white/[0.08] bg-white/[0.06] py-1.5 pl-8 pr-3 text-sm placeholder:text-neutral-600"
                />
              </div>
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as SortMode)}
                aria-label="Sort projects"
                className="rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1.5 text-sm text-neutral-300 [&>option]:bg-neutral-900"
              >
                <option value="recent">Recently opened</option>
                <option value="name">Name</option>
                <option value="created">Newest</option>
              </select>
              <button
                type="button"
                onClick={() => setDialog({ kind: 'create' })}
                className="glass-panel-raised flex items-center gap-2 px-4 py-1.5 text-sm transition-colors hover:bg-white/[0.08]"
              >
                <FolderPlus size={15} aria-hidden />
                New Project
              </button>
              <button
                type="button"
                onClick={() =>
                  act(async () => {
                    const { project } = await ipc.importProjectPackageDialog()
                    if (project) {
                      const opened = await openProjectSafely(project.id)
                      loadDomain(opened.project.id, opened.snapshot)
                      setOpenProject(opened.project)
                    }
                  })
                }
                className="glass-panel flex items-center gap-2 px-4 py-1.5 text-sm text-neutral-300 transition-colors hover:bg-white/[0.08]"
              >
                <PackageOpen size={15} aria-hidden />
                Import .falmm
              </button>
            </>
          )}
          {view === 'active' ? (
            <>
              <button
                type="button"
                onClick={() => setView('archived')}
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <Archive size={14} aria-hidden /> Archived
                {archivedCount > 0 ? ` (${archivedCount})` : ''}
              </button>
              <button
                type="button"
                onClick={() => setView('trash')}
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <Trash2 size={14} aria-hidden /> Trash
                {trash.length > 0 ? ` (${trash.length})` : ''}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setView('active')}
              className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-white"
            >
              <ArrowLeft size={14} aria-hidden /> Back
            </button>
          )}
        </div>
      </div>

      {error && (
        <p className="mb-4 text-sm text-red-400" role="alert">
          {error}
        </p>
      )}

      {showTrash ? (
        <TrashList
          entries={trash}
          onRestore={(entry) => act(() => ipc.restoreProject({ projectId: entry.projectId }))}
          onDeleteForever={(entry) => setDialog({ kind: 'deleteForever', entry })}
        />
      ) : projects === null ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : visibleProjects.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-24 text-center">
          <p className="text-sm text-neutral-400">
            {query
              ? 'No projects match your search.'
              : view === 'archived'
                ? 'Nothing archived. Archiving hides a project here without deleting anything.'
                : 'No projects yet.'}
          </p>
          {!query && view === 'active' && (
            <button
              type="button"
              onClick={() => setDialog({ kind: 'create' })}
              className="glass-panel-raised flex items-center gap-2 px-5 py-2.5 text-sm transition-colors hover:bg-white/[0.08]"
            >
              <FolderPlus size={16} aria-hidden />
              Create your first project
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-4">
          {visibleProjects.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              onOpen={() => openProject(project)}
              onRename={() => setDialog({ kind: 'rename', project })}
              onDuplicate={() => act(() => ipc.duplicateProject({ projectId: project.id }))}
              onReveal={() => act(() => ipc.revealProject({ projectId: project.id }))}
              onExport={() =>
                act(() => ipc.exportProjectPackage({ projectId: project.id, includeRenders: false }))
              }
              onTrash={() => setDialog({ kind: 'trash', project })}
              onArchive={() => act(() => ipc.archiveProject({ projectId: project.id }))}
              onUnarchive={() => act(() => ipc.unarchiveProject({ projectId: project.id }))}
              onSetThumbnail={() => setDialog({ kind: 'thumbnail', project })}
            />
          ))}
        </div>
      )}

      {dialog?.kind === 'create' && (
        <PromptDialog
          title="New Project"
          label="Project name"
          confirmLabel="Create"
          onCancel={() => setDialog(null)}
          onConfirm={(name) => {
            setDialog(null)
            act(async () => {
              const { project } = await ipc.createProject({ name })
              const { project: opened, snapshot } = await openProjectSafely(project.id)
              loadDomain(opened.id, snapshot)
              await setOpenProject(opened)
            })
          }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <PromptDialog
          title="Rename Project"
          label="Project name"
          initialValue={dialog.project.name}
          confirmLabel="Rename"
          onCancel={() => setDialog(null)}
          onConfirm={(name) => {
            const id = dialog.project.id
            setDialog(null)
            act(() => ipc.renameProject({ projectId: id, name }))
          }}
        />
      )}
      {dialog?.kind === 'thumbnail' && (
        <ThumbnailDialog
          project={dialog.project}
          onChanged={() => {
            refresh().catch((err: Error) => setError(err.message))
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'trash' && (
        <ConfirmDialog
          title="Move to Trash?"
          body={`"${dialog.project.name}" will move to Trash. Any generations still running will be cancelled.`}
          confirmLabel="Move to Trash"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const id = dialog.project.id
            setDialog(null)
            act(async () => {
              await ipc.moveProjectToTrash({ projectId: id })
              if (useAppStore.getState().project?.id === id) useAppStore.getState().closeProject()
            })
          }}
        />
      )}
      {dialog?.kind === 'deleteForever' && (
        <ConfirmDialog
          title="Delete permanently?"
          body={`"${dialog.entry.name}" and all of its media will be deleted forever. This cannot be undone.`}
          confirmLabel="Delete forever"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const id = dialog.entry.projectId
            setDialog(null)
            act(() => ipc.permanentlyDeleteProject({ projectId: id }))
          }}
        />
      )}
    </div>
  )
}

function TrashList({
  entries,
  onRestore,
  onDeleteForever
}: {
  entries: TrashEntry[]
  onRestore: (entry: TrashEntry) => void
  onDeleteForever: (entry: TrashEntry) => void
}) {
  if (entries.length === 0) {
    return <p className="py-24 text-center text-sm text-neutral-500">Trash is empty.</p>
  }
  return (
    <ul className="space-y-2">
      {entries.map((entry) => (
        <li key={entry.projectId} className="glass-panel flex items-center gap-3 px-4 py-3">
          <Trash2 size={16} className="text-neutral-500" aria-hidden />
          <div className="min-w-0">
            <p className="truncate text-sm">{entry.name}</p>
            <p className="text-xs text-neutral-500">
              Trashed {new Date(entry.trashedAt).toLocaleString()}
            </p>
          </div>
          <div className="ml-auto flex gap-2">
            <button
              type="button"
              onClick={() => onRestore(entry)}
              className="glass-panel-raised px-3 py-1.5 text-sm transition-colors hover:bg-white/[0.08]"
            >
              Restore
            </button>
            <button
              type="button"
              onClick={() => onDeleteForever(entry)}
              className="px-3 py-1.5 text-sm text-neutral-400 transition-colors hover:text-red-400"
            >
              Delete forever
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}

async function openProjectSafely(projectId: string) {
  const previousId = useProjectStore.getState().projectId
  const lease = await documentCoordinator.beginExit()
  try {
    const opened = await ipc.openProject({ projectId })
    // Main has already closed the old database. Its saved cache can be removed
    // without another IPC write; a failed open keeps the old session intact.
    if (previousId) await documentCoordinator.forgetProject(previousId, true)
    return opened
  } finally {
    lease.release()
  }
}
