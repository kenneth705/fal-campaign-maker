import { useEffect, useState } from 'react'
import { clsx } from 'clsx'
import { Check, Import, Loader2 } from 'lucide-react'
import type { EntityWithViews } from '@shared/domain/entities'
import { ipc } from '../../lib/ipc'
import { scrimMouseDown, useOverlay } from '../../ui/kit'
import { thumbUrl } from '../../lib/mediaUrl'

// Pick any number of images to ride along with ONE clip's video generation.
//
// The gap it fills: @mentioning an entity attaches exactly one view (its default,
// or the one named), and a LOCATION's view is deliberately dropped once the clip
// has its own still — so "send every angle of this place" (a montage) had no
// route at all short of making each angle a separate location. This is the
// explicit, per-clip escape hatch: multi-select, so a whole entity's views go in
// one action, and nothing is inferred.

interface Candidate {
  revisionId: string
  label: string
  group: string
}

export function ReferencePicker({
  projectId,
  attachedRevisionIds,
  onAdd,
  onClose
}: {
  projectId: string
  /** Already attached to this clip — shown as attached, not offered again. */
  attachedRevisionIds: ReadonlySet<string>
  onAdd: (revisionIds: string[]) => Promise<void> | void
  onClose: () => void
}) {
  const [tab, setTab] = useState<'entities' | 'media'>('entities')
  const [entities, setEntities] = useState<EntityWithViews[] | null>(null)
  const [media, setMedia] = useState<Candidate[] | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Joins the shared escape stack so Escape closes THIS picker, not the clip
  // popup underneath it.
  const panelRef = useOverlay({ onDismiss: onClose, dismissable: !busy })

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      ipc.listEntities({ projectId, type: 'character' }),
      ipc.listEntities({ projectId, type: 'location' }),
      ipc.listEntities({ projectId, type: 'prop' }),
      ipc.listAssets({ projectId })
    ])
      .then(([chars, locs, propEntities, assets]) => {
        if (cancelled) return
        setEntities([...locs.entities, ...chars.entities, ...propEntities.entities])
        setMedia(
          assets.assets
            .filter((a) => a.asset.kind === 'image' && a.activeRevision)
            .map((a) => ({
              revisionId: a.activeRevision!.id,
              label: a.asset.displayName,
              group: 'Media'
            }))
        )
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message)
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  const toggle = (revisionId: string) =>
    setPicked((current) => {
      const next = new Set(current)
      if (next.has(revisionId)) next.delete(revisionId)
      else next.add(revisionId)
      return next
    })

  /** Every view of one entity that has an image and is not attached yet. */
  const addableViews = (entity: EntityWithViews) =>
    entity.views.flatMap((view) =>
      view.activeRevisionId && !attachedRevisionIds.has(view.activeRevisionId)
        ? [view.activeRevisionId]
        : []
    )

  const commit = async () => {
    if (picked.size === 0) return
    setBusy(true)
    setError(null)
    try {
      await onAdd([...picked])
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const upload = async () => {
    setBusy(true)
    setError(null)
    try {
      const { results } = await ipc.importMediaDialog({ projectId })
      const failed = results.find((r) => !r.ok)?.error
      if (failed) setError(failed.message)
      const ids = results.filter((r) => r.ok && r.assetId).map((r) => r.assetId as string)
      if (ids.length === 0) return
      const { assets } = await ipc.listAssets({ projectId })
      const revisions = ids
        .map((id) => assets.find((a) => a.asset.id === id))
        .flatMap((a) =>
          a && a.asset.kind === 'image' && a.activeRevision ? [a.activeRevision.id] : []
        )
      if (revisions.length === 0) {
        setError('Imported into Media, but references have to be image files.')
        return
      }
      await onAdd(revisions)
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const thumb = (revisionId: string, label: string, attached: boolean) => (
    <button
      key={revisionId}
      type="button"
      disabled={attached}
      onClick={() => toggle(revisionId)}
      title={attached ? `${label} — already attached` : label}
      className={clsx(
        'relative overflow-hidden rounded-md border transition-colors',
        attached
          ? 'cursor-default border-white/[0.06] opacity-40'
          : picked.has(revisionId)
            ? 'border-accent'
            : 'border-white/[0.08] hover:border-accent/60'
      )}
    >
      <img
        src={thumbUrl(projectId, revisionId)}
        alt={label}
        draggable={false}
        className="aspect-square w-full object-cover"
        loading="lazy"
      />
      {(picked.has(revisionId) || attached) && (
        <span className="absolute right-1 top-1 rounded-full bg-accent p-0.5 text-white">
          <Check size={9} aria-hidden />
        </span>
      )}
      <span className="block truncate px-1 py-0.5 text-left text-[9px] text-neutral-400">
        {label}
      </span>
    </button>
  )

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      role="dialog"
      aria-modal="true"
      aria-label="Add reference images"
      onMouseDown={(e) => scrimMouseDown(e, !busy, onClose)}
    >
      <div ref={panelRef} tabIndex={-1} className="glass-panel-raised flex max-h-[76vh] w-[38rem] flex-col p-5">
        <h3 className="text-base font-medium">Add reference images</h3>
        <p className="mt-0.5 text-xs text-neutral-500">
          These ride along with this clip’s video generation only — nothing else in the film
          changes.
        </p>

        <div className="mt-3 flex overflow-hidden rounded-md border border-white/[0.08]">
          {(
            [
              ['entities', 'Characters, locations & props'],
              ['media', 'Media library']
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={clsx(
                'flex-1 px-2 py-1.5 text-xs transition-colors',
                tab === key ? 'bg-accent/80 text-white' : 'text-neutral-400 hover:bg-white/[0.06]'
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="mt-3 min-h-0 flex-1 overflow-auto">
          {entities === null || media === null ? (
            <p className="py-10 text-center text-sm text-neutral-500">Loading…</p>
          ) : tab === 'entities' ? (
            entities.length === 0 ? (
              <p className="py-10 text-center text-sm text-neutral-500">
                No characters, locations, or props yet.
              </p>
            ) : (
              <div className="space-y-4">
                {entities.map((entity) => {
                  // Every entity is listed, even one whose views have no image
                  // yet. Hiding it silently is indistinguishable from a bug —
                  // "I made the views, why can't I add them" (spec §12).
                  const addable = addableViews(entity)
                  const allPicked =
                    addable.length > 0 && addable.every((id) => picked.has(id))
                  return (
                    <div key={entity.entity.id}>
                      <div className="mb-1.5 flex items-center gap-2">
                        <h4 className="text-xs text-neutral-300">{entity.entity.name}</h4>
                        <span className="rounded bg-black/60 px-1 py-0.5 text-[9px] uppercase tracking-wide text-neutral-500">
                          {entity.entity.type}
                        </span>
                        {addable.length > 1 && (
                          <button
                            type="button"
                            onClick={() =>
                              setPicked((current) => {
                                const next = new Set(current)
                                for (const id of addable) {
                                  if (allPicked) next.delete(id)
                                  else next.add(id)
                                }
                                return next
                              })
                            }
                            className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-accent transition-colors hover:bg-white/[0.08]"
                          >
                            {allPicked ? 'Clear' : `All ${addable.length} views`}
                          </button>
                        )}
                      </div>
                      {entity.views.length === 0 ? (
                        <p className="font-meta text-[10px] text-neutral-600">
                          No views yet — add one in Characters &amp; locations.
                        </p>
                      ) : (
                        <div className="grid grid-cols-5 gap-2">
                          {entity.views.map((view) =>
                            view.activeRevisionId ? (
                              thumb(
                                view.activeRevisionId,
                                view.label,
                                attachedRevisionIds.has(view.activeRevisionId)
                              )
                            ) : (
                              // Named but empty: say so, rather than leaving a
                              // gap the user has to guess the meaning of.
                              <div
                                key={view.id}
                                title={`${view.label} has no image yet — generate or upload one on this view first`}
                                className="flex aspect-square items-center justify-center rounded-md border border-dashed border-white/[0.10] px-1 text-center text-[9px] leading-tight text-neutral-600"
                              >
                                {view.label}
                                <br />
                                no image
                              </div>
                            )
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          ) : media.length === 0 ? (
            <p className="py-10 text-center text-sm text-neutral-500">
              No images in Media yet — import or generate some first.
            </p>
          ) : (
            <div className="grid grid-cols-5 gap-2">
              {media.map((item) =>
                thumb(item.revisionId, item.label, attachedRevisionIds.has(item.revisionId))
              )}
            </div>
          )}
        </div>

        {error && (
          <p className="mt-2 text-xs text-red-400" role="alert">
            {error}
          </p>
        )}

        <div className="mt-4 flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void upload()}
            className="flex items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-xs text-neutral-300 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
          >
            <Import size={12} aria-hidden /> Upload…
          </button>
          <span className="ml-auto text-xs text-neutral-500">
            {picked.size > 0 ? `${picked.size} selected` : null}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-2.5 py-1.5 text-xs text-neutral-400 transition-colors hover:bg-white/[0.06]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || picked.size === 0}
            onClick={() => void commit()}
            className="flex items-center gap-1.5 rounded-md bg-accent/80 px-3 py-1.5 text-xs text-white transition-colors hover:bg-accent disabled:opacity-50"
          >
            {busy && <Loader2 size={12} className="animate-spin" aria-hidden />}
            Add{picked.size > 0 ? ` ${picked.size}` : ''}
          </button>
        </div>
      </div>
    </div>
  )
}
