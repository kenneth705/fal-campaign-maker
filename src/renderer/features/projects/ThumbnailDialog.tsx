import { useEffect, useState } from 'react'
import { ImageOff, Upload } from 'lucide-react'
import type { ProjectSummary } from '@shared/domain/project'
import { ipc } from '../../lib/ipc'
import { DialogButton, ModalScrim } from '../../ui/Dialog'

interface Candidate {
  revisionId: string
  kind: 'image' | 'video'
  label: string
  createdAt: string
}

interface ThumbnailDialogProps {
  project: ProjectSummary
  /** Called after any change lands, so the grid can refresh. */
  onChanged: () => void
  onClose: () => void
}

/**
 * Cover picker for a project card. Everything here works on a project that is
 * NOT open — candidates come from `listProjectCoverCandidates` and preview
 * through `falmm-media://candidate/...`, both of which read the project's own
 * database directly rather than going through the single open session.
 */
export function ThumbnailDialog({ project, onChanged, onClose }: ThumbnailDialogProps) {
  const [candidates, setCandidates] = useState<Candidate[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    ipc
      .listProjectCoverCandidates({ projectId: project.id })
      .then(({ candidates }) => {
        if (!cancelled) setCandidates(candidates)
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message)
      })
    return () => {
      cancelled = true
    }
  }, [project.id])

  const run = async (fn: () => Promise<unknown>, closeAfter: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onChanged()
      if (closeAfter) onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalScrim onDismiss={onClose}>
      <div className="glass-panel-raised flex max-h-[80vh] w-[42rem] flex-col p-5">
        <h3 className="text-base font-medium">Project thumbnail</h3>
        <p className="mt-1 text-sm text-neutral-400">
          Pick a still from {project.name}, or upload an image from disk.
        </p>

        {error && (
          <p className="mt-3 text-sm text-red-400" role="alert">
            {error}
          </p>
        )}

        <div className="-mx-1 mt-4 flex-1 overflow-y-auto px-1">
          {candidates === null ? (
            <p className="py-10 text-center text-sm text-neutral-500">Loading media…</p>
          ) : candidates.length === 0 ? (
            <p className="py-10 text-center text-sm text-neutral-500">
              No images or video frames in this project yet. Upload one instead.
            </p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2">
              {candidates.map((candidate) => (
                <button
                  key={candidate.revisionId}
                  type="button"
                  disabled={busy}
                  title={candidate.label}
                  onClick={() =>
                    run(
                      () =>
                        ipc.setProjectThumbnailFromRevision({
                          projectId: project.id,
                          revisionId: candidate.revisionId
                        }),
                      true
                    )
                  }
                  className="group relative aspect-video overflow-hidden rounded-md border border-white/[0.06] bg-black/40 transition-colors hover:border-white/30 disabled:opacity-50"
                >
                  <img
                    src={`falmm-media://candidate/${project.id}/${candidate.revisionId}`}
                    alt={candidate.label}
                    loading="lazy"
                    className="h-full w-full object-cover"
                  />
                  {candidate.kind === 'video' && (
                    <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 text-[10px] text-neutral-300">
                      video
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="mt-4 flex items-center gap-2 border-t border-white/[0.06] pt-4">
          <DialogButton
            onClick={() =>
              run(async () => {
                const { project: updated } = await ipc.setProjectThumbnailFromFile({
                  projectId: project.id
                })
                // Null means the user cancelled the file dialog — stay open.
                if (updated) onClose()
              }, false)
            }
          >
            <span className="flex items-center gap-1.5">
              <Upload size={14} aria-hidden />
              Upload…
            </span>
          </DialogButton>
          {project.thumbnailPath && (
            <DialogButton
              onClick={() => run(() => ipc.clearProjectThumbnail({ projectId: project.id }), true)}
            >
              <span className="flex items-center gap-1.5">
                <ImageOff size={14} aria-hidden />
                Remove
              </span>
            </DialogButton>
          )}
          <div className="ml-auto">
            <DialogButton primary onClick={onClose}>
              Done
            </DialogButton>
          </div>
        </div>
      </div>
    </ModalScrim>
  )
}
