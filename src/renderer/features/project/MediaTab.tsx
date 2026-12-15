import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, FileVideo, FileImage, FileAudio, Import, Trash2, X } from 'lucide-react'
import { clsx } from 'clsx'
import type { AssetWithRevisions } from '@shared/domain/media'
import { IpcError } from '@shared/ipc/envelope'
import { ipc } from '../../lib/ipc'
import { mediaUrl, thumbUrl } from '../../lib/mediaUrl'
import { useProjectStore } from './projectStore'
import { ConfirmDialog } from '../../ui/Dialog'
import { scrimMouseDown, useOverlay } from '../../ui/kit'

const KIND_ICON = { video: FileVideo, image: FileImage, audio: FileAudio } as const
type Kind = keyof typeof KIND_ICON

function formatDuration(seconds?: number): string | null {
  if (seconds === undefined || seconds <= 0) return null
  const m = Math.floor(seconds / 60)
  const s = Math.round(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export function MediaTab() {
  const projectId = useProjectStore((s) => s.projectId)
  const [assets, setAssets] = useState<AssetWithRevisions[] | null>(null)
  const [filter, setFilter] = useState<Kind | 'all'>('all')
  const [selected, setSelected] = useState<AssetWithRevisions | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [blockers, setBlockers] = useState<{ asset: AssetWithRevisions; list: string[] } | null>(
    null
  )
  const [confirmDelete, setConfirmDelete] = useState<AssetWithRevisions | null>(null)

  const refresh = useCallback(async () => {
    if (!projectId) return
    const { assets } = await ipc.listAssets({ projectId })
    setAssets(assets)
  }, [projectId])

  useEffect(() => {
    refresh().catch((err: Error) => setError(err.message))
  }, [refresh])

  const visible = useMemo(
    () => (assets ?? []).filter((a) => filter === 'all' || a.asset.kind === filter),
    [assets, filter]
  )

  if (!projectId) return null

  const importFiles = async () => {
    setError(null)
    try {
      const { results } = await ipc.importMediaDialog({ projectId })
      const failed = results.filter((r) => !r.ok)
      if (failed.length > 0) {
        setError(`${failed.length} file(s) could not be imported: ${failed[0]?.error ?? ''}`)
      }
      await refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const deleteAsset = async (asset: AssetWithRevisions) => {
    setError(null)
    try {
      await ipc.deleteAsset({ projectId, assetId: asset.asset.id })
      setSelected(null)
      await refresh()
    } catch (err) {
      if (err instanceof IpcError && err.code === 'CONFLICT') {
        const detailBlockers = (
          err.details as { blockers?: Array<{ label?: unknown }> } | undefined
        )?.blockers
        if (Array.isArray(detailBlockers)) {
          const labels = detailBlockers
            .map(({ label }) => label)
            .filter((label): label is string => typeof label === 'string')
          if (labels.length > 0) {
            setBlockers({ asset, list: labels })
            return
          }
        }
        const { references } = await ipc.listAssetReferences({ projectId, assetId: asset.asset.id })
        setBlockers({ asset, list: references.map((r) => r.label) })
      } else {
        setError((err as Error).message)
      }
    }
  }

  return (
    <div className="mx-auto w-full max-w-6xl p-6">
      <div className="mb-4 flex items-center gap-2">
        <h2 className="text-lg font-medium">Media</h2>
        <div className="ml-4 flex gap-1">
          {(['all', 'video', 'image', 'audio'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setFilter(k)}
              className={clsx(
                'rounded-md px-3 py-1 text-sm capitalize transition-colors',
                filter === k
                  ? 'glass-panel-raised text-white'
                  : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white'
              )}
            >
              {k}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void importFiles()}
          className="glass-panel-raised ml-auto flex items-center gap-2 px-4 py-1.5 text-sm transition-colors hover:bg-white/[0.08]"
        >
          <Import size={15} aria-hidden />
          Import files…
        </button>
      </div>

      {error && (
        <p className="mb-3 text-sm text-red-400" role="alert">
          {error}
        </p>
      )}

      {assets === null ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : visible.length === 0 ? (
        <p className="py-24 text-center text-sm text-neutral-500">
          No {filter === 'all' ? 'media' : filter} assets yet. Import files or generate clips —
          everything the project touches lands here.
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
          {visible.map((entry) => {
            const { asset, activeRevision } = entry
            const Icon = KIND_ICON[asset.kind as Kind] ?? FileVideo
            const duration = formatDuration(activeRevision?.durationSeconds)
            return (
              <button
                key={asset.id}
                type="button"
                onClick={() => setSelected(entry)}
                className="glass-panel group overflow-hidden text-left transition-colors hover:border-white/20"
              >
                <div className="relative flex aspect-video items-center justify-center bg-black/40">
                  {activeRevision?.thumbnailRelativePath ? (
                    <img
                      src={thumbUrl(projectId, activeRevision.id)}
                      alt=""
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <Icon size={24} className="text-neutral-600" aria-hidden />
                  )}
                  {duration && (
                    <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 font-meta text-[11px] text-neutral-200">
                      {duration}
                    </span>
                  )}
                  {entry.revisions.length > 1 && (
                    <span className="absolute left-1 top-1 rounded bg-black/70 px-1.5 py-0.5 text-[11px] text-neutral-300">
                      v{activeRevision?.version ?? entry.revisions.length} ·{' '}
                      {entry.revisions.length} revisions
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 px-2.5 py-2">
                  <Icon size={13} className="shrink-0 text-neutral-500" aria-hidden />
                  <span className="truncate text-xs">{asset.displayName}</span>
                </div>
              </button>
            )
          })}
        </div>
      )}

      {selected && (
        <AssetViewer
          projectId={projectId}
          entry={selected}
          onClose={() => setSelected(null)}
          onDelete={() => setConfirmDelete(selected)}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={`Delete "${confirmDelete.asset.displayName}" permanently?`}
          body="All revisions, thumbnails, and files are removed. Assets still referenced by clips, views, or voices cannot be deleted."
          confirmLabel="Delete permanently"
          danger
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => {
            const target = confirmDelete
            setConfirmDelete(null)
            void deleteAsset(target)
          }}
        />
      )}

      {blockers && (
        <ConfirmDialog
          title="Asset is still in use"
          body={`It can't be deleted while referenced by: ${blockers.list.join('; ')}. Remove those references first.`}
          confirmLabel="OK"
          onCancel={() => setBlockers(null)}
          onConfirm={() => setBlockers(null)}
        />
      )}
    </div>
  )
}

function AssetViewer({
  projectId,
  entry,
  onClose,
  onDelete
}: {
  projectId: string
  entry: AssetWithRevisions
  onClose: () => void
  onDelete: () => void
}) {
  const { asset, activeRevision } = entry
  const url = activeRevision ? mediaUrl(projectId, activeRevision.id) : null
  // On the kit escape stack, not a window listener of its own: with the delete
  // confirmation open, one Escape has to close only the topmost layer.
  const panelRef = useOverlay({ onDismiss: onClose })

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-8"
      onMouseDown={(e) => scrimMouseDown(e, true, onClose)}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={asset.displayName}
        tabIndex={-1}
        className="glass-panel-raised flex max-h-full w-full max-w-4xl flex-col overflow-hidden focus:outline-none"
      >
        <div className="flex items-center gap-3 border-b border-white/[0.06] px-4 py-3">
          <h3 className="truncate text-sm font-medium">{asset.displayName}</h3>
          <span className="font-meta text-xs text-neutral-500">
            {asset.kind} · {asset.origin}
            {activeRevision ? ` · v${activeRevision.version}` : ''}
            {activeRevision?.width ? ` · ${activeRevision.width}×${activeRevision.height}` : ''}
          </span>
          {activeRevision && (
            <button
              type="button"
              onClick={() =>
                void ipc.exportRevisionDialog({
                  projectId,
                  revisionId: activeRevision.id,
                  suggestedName: asset.displayName
                })
              }
              className="ml-auto rounded-md p-2 text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-white"
              aria-label="Download file"
              title="Download — save to disk for external editing, then re-import"
            >
              <Download size={15} aria-hidden />
            </button>
          )}
          <button
            type="button"
            onClick={onDelete}
            className={
              activeRevision
                ? 'rounded-md p-2 text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-red-400'
                : 'ml-auto rounded-md p-2 text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-red-400'
            }
            aria-label="Delete asset"
            title="Delete asset"
          >
            <Trash2 size={15} aria-hidden />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-2 text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-white"
            aria-label="Close viewer"
          >
            <X size={16} aria-hidden />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center bg-black/50 p-4">
          {!url ? (
            <p className="text-sm text-neutral-500">No active revision.</p>
          ) : asset.kind === 'video' ? (
            <video src={url} controls autoPlay className="max-h-[70vh] max-w-full" />
          ) : asset.kind === 'audio' ? (
            <audio src={url} controls autoPlay className="w-full max-w-lg" />
          ) : (
            <img
              src={url}
              alt={asset.displayName}
              className="max-h-[70vh] max-w-full object-contain"
            />
          )}
        </div>
      </div>
    </div>
  )
}
