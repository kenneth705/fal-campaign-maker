import { useEffect, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Clapperboard, Copy, MoreHorizontal } from 'lucide-react'
import type { ProjectSummary } from '@shared/domain/project'

function formatDuration(seconds: number): string {
  if (seconds <= 0) return '0:00'
  const m = Math.floor(seconds / 60)
  const s = Math.round(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

function formatOpened(iso: string | null): string {
  if (!iso) return 'Never opened'
  const d = new Date(iso)
  const days = (Date.now() - d.getTime()) / 86_400_000
  if (days < 1) return `Opened ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
  if (days < 7) return `Opened ${d.toLocaleDateString([], { weekday: 'long' })}`
  return `Opened ${d.toLocaleDateString()}`
}

interface ProjectCardProps {
  project: ProjectSummary
  onOpen: () => void
  onRename: () => void
  onDuplicate: () => void
  onReveal: () => void
  onTrash: () => void
  onExport: () => void
  onArchive: () => void
  onUnarchive: () => void
  onSetThumbnail: () => void
}

export function ProjectCard({
  project,
  onOpen,
  onRename,
  onDuplicate,
  onReveal,
  onTrash,
  onExport,
  onArchive,
  onUnarchive,
  onSetThumbnail
}: ProjectCardProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [menuOpen])

  return (
    <div className="glass-panel group relative overflow-hidden transition-colors hover:border-white/20">
      <button
        type="button"
        onClick={onOpen}
        className="block w-full text-left"
        aria-label={`Open ${project.name}`}
      >
        <div className="flex aspect-video items-center justify-center overflow-hidden bg-black/40">
          {project.thumbnailPath ? (
            // The cover route reads the project index, not the open session —
            // the grid has no project open. thumbnailPath changes filename on
            // every set, which is what busts the renderer's URL cache.
            <img
              src={`falmm-media://cover/${project.id}`}
              alt=""
              className="h-full w-full object-cover"
            />
          ) : (
            <Clapperboard size={28} className="text-neutral-700" aria-hidden />
          )}
        </div>
        <div className="p-3">
          <p className="truncate text-sm font-medium">{project.name}</p>
          <p className="mt-0.5 text-xs text-neutral-500">{formatOpened(project.lastOpenedAt)}</p>
          <p className="mt-1.5 text-xs text-neutral-500">
            {project.actCount} acts · {project.sceneCount} scenes · {project.clipCount} clips ·{' '}
            {formatDuration(project.durationSeconds)}
          </p>
        </div>
      </button>

      {/* Clone and Archive sit on the card itself rather than inside the ⋯ menu:
          they are the two actions worth reaching for without hunting. */}
      <div className="flex items-center gap-1 border-t border-white/[0.06] px-2 py-1.5">
        <button
          type="button"
          onClick={onDuplicate}
          aria-label={`Clone ${project.name}`}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white"
        >
          <Copy size={13} aria-hidden />
          Clone
        </button>
        {project.archivedAt ? (
          <button
            type="button"
            onClick={onUnarchive}
            aria-label={`Unarchive ${project.name}`}
            className="ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <ArchiveRestore size={13} aria-hidden />
            Unarchive
          </button>
        ) : (
          <button
            type="button"
            onClick={onArchive}
            aria-label={`Archive ${project.name}`}
            className="ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <Archive size={13} aria-hidden />
            Archive
          </button>
        )}
      </div>

      <div ref={menuRef} className="absolute right-2 top-2">
        <button
          type="button"
          onClick={() => setMenuOpen(!menuOpen)}
          aria-label={`Actions for ${project.name}`}
          aria-expanded={menuOpen}
          className="rounded-md bg-black/50 p-1.5 text-neutral-300 opacity-0 backdrop-blur transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
        >
          <MoreHorizontal size={15} aria-hidden />
        </button>
        {menuOpen && (
          <ul className="glass-panel-raised absolute right-0 z-10 mt-1 w-44 overflow-hidden py-1 text-sm">
            {(
              [
                ['Rename', onRename],
                ['Set thumbnail…', onSetThumbnail],
                ['Reveal in Finder', onReveal],
                ['Export package…', onExport]
              ] as const
            ).map(([label, handler]) => (
              <li key={label}>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    handler()
                  }}
                  className="w-full px-3 py-1.5 text-left text-neutral-300 transition-colors hover:bg-white/[0.08] hover:text-white"
                >
                  {label}
                </button>
              </li>
            ))}
            <li>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false)
                  onTrash()
                }}
                className="w-full px-3 py-1.5 text-left text-neutral-400 transition-colors hover:bg-white/[0.08] hover:text-red-400"
              >
                Move to Trash
              </button>
            </li>
          </ul>
        )}
      </div>
    </div>
  )
}
