import { useCallback, useEffect, useMemo, useState } from 'react'
import { FolderOpen, Loader2, MapPin, Package, Plus, Sparkles, Star, User } from 'lucide-react'
import { clsx } from 'clsx'
import {
  autoCharacterColor,
  CHARACTER_COLOR_PALETTE,
  effectiveCharacterColor
} from '@shared/domain/character-colors'
import type { EntityWithViews, EntityView, ReferenceEntityType } from '@shared/domain/entities'
import { IpcError } from '@shared/ipc/envelope'
import { ipc } from '../../lib/ipc'
import { invalidateProjectData } from '../../data/resources'
import { useProjectStore } from './projectStore'
import { PromptDialog, ConfirmDialog } from '../../ui/Dialog'
import { MediaPicker, toast } from '../../ui/kit'
import { isJobActive, useQueueStore } from '../generation/queueStore'
import { thumbUrl } from '../../lib/mediaUrl'
import { BuildMissingSheetsButton } from '../character-sheets/BuildMissingSheetsButton'

// Characters, locations, and props (spec §4.3, §5.4): entity library with ordered view
// slots; slots are the canonical representation. View images come from upload,
// Browse (media library), or generation elsewhere landing in Media.

export function EntitiesTab({ type }: { type: ReferenceEntityType }) {
  const projectId = useProjectStore((s) => s.projectId)
  const [entities, setEntities] = useState<EntityWithViews[] | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<
    | { kind: 'create' }
    | { kind: 'rename'; entity: EntityWithViews }
    | { kind: 'delete'; entity: EntityWithViews }
    | { kind: 'addView'; entity: EntityWithViews }
    | { kind: 'renameView'; view: EntityView }
    | { kind: 'deleteView'; view: EntityView }
    | { kind: 'pickViewImage'; view: EntityView }
    | null
  >(null)

  const noun: Record<ReferenceEntityType, string> = {
    character: 'Character',
    location: 'Location',
    prop: 'Prop'
  }

  const refresh = useCallback(async () => {
    if (!projectId) return
    const { entities } = await ipc.listEntities({ projectId, type })
    setEntities(entities)
  }, [projectId, type])

  useEffect(() => {
    refresh().catch((err: Error) => setError(err.message))
  }, [refresh])

  // This tab holds its own entity list (not the shared resource), so a finished
  // view generation must refresh it here; resources.ts handles the shared copy.
  useEffect(() => {
    if (!projectId) return
    return window.falmm.onGenerationEvent(({ projectId: eventProjectId, job }) => {
      if (eventProjectId !== projectId) return
      if (job.ownerType === 'entity-view' && job.state === 'succeeded') {
        refresh().catch((err: Error) => setError(err.message))
      }
    })
  }, [projectId, refresh])

  // Character-sheet builds bypass the generation queue (inline render+ingest),
  // so they announce themselves on their own event channel.
  useEffect(() => {
    if (!projectId) return
    return window.falmm.onCharacterSheetEvent(({ projectId: eventProjectId }) => {
      if (eventProjectId !== projectId) return
      refresh().catch((err: Error) => setError(err.message))
    })
  }, [projectId, refresh])

  const selected = useMemo(
    () => entities?.find((e) => e.entity.id === selectedId) ?? entities?.[0] ?? null,
    [entities, selectedId]
  )

  if (!projectId) return null

  const act = async (fn: () => Promise<unknown>) => {
    setError(null)
    try {
      await fn()
      await refresh()
      // Keep the shared entities resource (editor tints, pickers) in step
      // with Library edits — the generation feed can't see these mutations.
      invalidateProjectData(projectId)
    } catch (err) {
      if (err instanceof IpcError && err.code === 'CONFLICT') {
        setError(`Still referenced — remove references first. (${err.message})`)
      } else {
        setError((err as Error).message)
      }
    }
  }

  return (
    <div className="mx-auto w-full max-w-6xl p-6">
      <div className="mb-4 flex items-center gap-3">
        <h2 className="text-lg font-medium">{noun[type]}s</h2>
        <div className="ml-auto flex items-center gap-2">
          {type === 'character' && (
            <BuildMissingSheetsButton
              projectId={projectId}
              refreshToken={entities?.map(({ entity }) => entity.updatedAt).join('|')}
            />
          )}
          <button
            type="button"
            onClick={() => setDialog({ kind: 'create' })}
            className="glass-panel-raised flex items-center gap-2 px-4 py-1.5 text-sm transition-colors hover:bg-white/[0.08]"
          >
            <Plus size={15} aria-hidden />
            New {noun[type]}
          </button>
        </div>
      </div>

      {error && (
        <p className="mb-3 text-sm text-red-400" role="alert">
          {error}
        </p>
      )}

      {entities === null ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : entities.length === 0 ? (
        <p className="py-16 text-center text-sm text-neutral-500">
          No {noun[type].toLowerCase()}s yet. Create one, then add reference views — they become
          @-mentionable in prompts.
        </p>
      ) : (
        <>
          <div className="mb-6 flex gap-3 overflow-x-auto pb-2">
            {entities.map((e) => {
              const defaultView = e.views.find((v) => v.id === e.entity.defaultViewId) ?? e.views[0]
              const isSelected = selected?.entity.id === e.entity.id
              return (
                <button
                  key={e.entity.id}
                  type="button"
                  onClick={() => setSelectedId(e.entity.id)}
                  className={clsx(
                    'glass-panel w-40 shrink-0 overflow-hidden text-left transition-colors',
                    isSelected ? 'border-accent/60' : 'hover:border-white/20'
                  )}
                >
                  <div className="flex aspect-square items-center justify-center bg-black/40">
                    {defaultView?.activeRevisionId ? (
                      <img
                        src={thumbUrl(projectId, defaultView.activeRevisionId)}
                        alt=""
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                    ) : type === 'character' ? (
                      <User size={22} className="text-neutral-600" aria-hidden />
                    ) : type === 'location' ? (
                      <MapPin size={22} className="text-neutral-600" aria-hidden />
                    ) : (
                      <Package size={22} className="text-neutral-600" aria-hidden />
                    )}
                  </div>
                  <p className="truncate px-2.5 py-2 text-xs font-medium">{e.entity.name}</p>
                </button>
              )
            })}
          </div>

          {selected && (
            <EntityDetails
              projectId={projectId}
              entry={selected}
              noun={noun[type]}
              onRename={() => setDialog({ kind: 'rename', entity: selected })}
              onDelete={() => setDialog({ kind: 'delete', entity: selected })}
              onAddView={() => setDialog({ kind: 'addView', entity: selected })}
              onRenameView={(view) => setDialog({ kind: 'renameView', view })}
              onDeleteView={(view) => setDialog({ kind: 'deleteView', view })}
              onPickViewImage={(view) => setDialog({ kind: 'pickViewImage', view })}
              act={act}
            />
          )}
        </>
      )}

      {dialog?.kind === 'create' && (
        <PromptDialog
          title={`New ${noun[type]}`}
          label={`${noun[type]} name`}
          confirmLabel="Create"
          onCancel={() => setDialog(null)}
          onConfirm={(name) => {
            setDialog(null)
            void act(async () => {
              await ipc.createEntity({ projectId, type, name })
            })
          }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <PromptDialog
          title={`Rename ${noun[type]}`}
          label={`${noun[type]} name`}
          initialValue={dialog.entity.entity.name}
          confirmLabel="Rename"
          onCancel={() => setDialog(null)}
          onConfirm={(name) => {
            const id = dialog.entity.entity.id
            setDialog(null)
            void act(() => ipc.renameEntity({ projectId, entityId: id, name }))
          }}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title={`Delete "${dialog.entity.entity.name}"?`}
          body="Views are removed, but uploaded and generated images stay in Media. Entities still referenced by prompts or bindings cannot be deleted."
          confirmLabel={`Delete ${noun[type].toLowerCase()}`}
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const id = dialog.entity.entity.id
            setDialog(null)
            void act(() => ipc.deleteEntity({ projectId, entityId: id }))
          }}
        />
      )}
      {dialog?.kind === 'addView' && (
        <PromptDialog
          title="Add view"
          label="View label (e.g. left, back, night, interior)"
          confirmLabel="Add"
          onCancel={() => setDialog(null)}
          onConfirm={(label) => {
            const id = dialog.entity.entity.id
            setDialog(null)
            void act(() => ipc.addEntityView({ projectId, entityId: id, label }))
          }}
        />
      )}
      {dialog?.kind === 'renameView' && (
        <PromptDialog
          title="Rename view"
          label="View label"
          initialValue={dialog.view.label}
          confirmLabel="Rename"
          onCancel={() => setDialog(null)}
          onConfirm={(label) => {
            const id = dialog.view.id
            setDialog(null)
            void act(() => ipc.renameEntityView({ projectId, viewId: id, label }))
          }}
        />
      )}
      {dialog?.kind === 'pickViewImage' && (
        <MediaPicker
          projectId={projectId}
          kinds={['image']}
          title={`Pick an image for "${dialog.view.label}"`}
          onClose={() => setDialog(null)}
          onPick={(revisionId) => {
            const id = dialog.view.id
            setDialog(null)
            void act(() => ipc.setEntityViewImageFromMedia({ projectId, viewId: id, revisionId }))
          }}
        />
      )}
      {dialog?.kind === 'deleteView' && (
        <ConfirmDialog
          title={`Delete view "${dialog.view.label}"?`}
          body="Its images stay in Media. Views referenced by prompts or bindings cannot be deleted."
          confirmLabel="Delete view"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const id = dialog.view.id
            setDialog(null)
            void act(() => ipc.deleteEntityView({ projectId, viewId: id }))
          }}
        />
      )}
    </div>
  )
}

function EntityDetails({
  projectId,
  entry,
  noun,
  onRename,
  onDelete,
  onAddView,
  onRenameView,
  onDeleteView,
  onPickViewImage,
  act
}: {
  projectId: string
  entry: EntityWithViews
  noun: string
  onRename: () => void
  onDelete: () => void
  onAddView: () => void
  onRenameView: (view: EntityView) => void
  onDeleteView: (view: EntityView) => void
  onPickViewImage: (view: EntityView) => void
  act: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const { entity, views } = entry
  const [description, setDescription] = useState(entity.description)
  const [sheetBusy, setSheetBusy] = useState(false)

  useEffect(() => setDescription(entity.description), [entity.id, entity.description])

  // Subscribing to the jobs map keeps per-view Generate buttons live; the
  // TopBar already loads + subscribes the store for the open project.
  useQueueStore((s) => s.jobs)
  const jobForOwner = useQueueStore((s) => s.jobForOwner)
  const hasDescription = entity.description.trim().length > 0

  const portraitRevisionId = views.find(
    (view) => view.id === entity.defaultViewId
  )?.activeRevisionId

  // Portrait-first doctrine: the sheet derives from an existing view image
  // (the likeness anchor), so the button needs both a description and pixels.
  const buildCharacterSheet = async () => {
    if (sheetBusy) return
    setSheetBusy(true)
    try {
      const result = await ipc.buildCharacterSheet({
        projectId,
        entityId: entity.id,
        sheetType: 'production'
      })
      const identity = result.identityCheck
      toast({
        title: 'Character sheet built',
        detail: [
          result.judgementScore !== null ? `VLM ${result.judgementScore}/10` : 'unjudged',
          identity
            ? `${identity.facesDetected} faces · min cosine ${identity.minCosine.toFixed(2)}`
            : null,
          'Landed on the Character sheet view — rebuilds add revisions there.'
        ]
          .filter(Boolean)
          .join(' · '),
        tone: 'success'
      })
      await act(async () => {})
    } catch (err) {
      toast({ title: 'Sheet build failed', detail: (err as Error).message, tone: 'error' })
    } finally {
      setSheetBusy(false)
    }
  }

  const generateViewImage = async (view: EntityView) => {
    try {
      await ipc.generateEntityViewImage({ projectId, viewId: view.id })
    } catch (err) {
      if (err instanceof IpcError && err.code === 'CONFLICT') {
        toast({
          title: 'Already generating',
          detail: `“${view.label}” has a generation in flight.`,
          tone: 'info'
        })
      } else {
        toast({
          title: 'Generation failed to start',
          detail: (err as Error).message,
          tone: 'error'
        })
      }
    }
  }

  return (
    <section className="glass-panel p-5">
      <div className="mb-1 flex items-center gap-2">
        {entity.type === 'character' ? (
          <span
            className="h-3 w-3 shrink-0 rounded-full"
            style={{ backgroundColor: effectiveCharacterColor(entity) }}
            title="Timeline color"
          />
        ) : null}
        <h3 className="text-base font-medium">{entity.name}</h3>
        <span className="font-meta text-xs text-neutral-500">
          Updated {new Date(entity.updatedAt).toLocaleString()}
        </span>
        <div className="ml-auto flex gap-2">
          {entity.type === 'character' && (
            <SmallButton
              onClick={() => void buildCharacterSheet()}
              disabled={sheetBusy || !hasDescription || !portraitRevisionId}
              title={
                !hasDescription
                  ? 'Write a description first — it becomes the sheet prompt.'
                  : !portraitRevisionId
                    ? 'Give a view an image first — the sheet derives its likeness from it.'
                    : 'Build a multi-view turnaround sheet from the portrait (~1 min)'
              }
            >
              {sheetBusy ? (
                <>
                  <Loader2 size={11} className="mr-0.5 inline animate-spin" aria-hidden />
                  Building sheet…
                </>
              ) : (
                'Build character sheet'
              )}
            </SmallButton>
          )}
          <SmallButton onClick={onRename}>Rename</SmallButton>
          <SmallButton onClick={onDelete} danger>
            Delete
          </SmallButton>
        </div>
      </div>
      <textarea
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        onBlur={() => {
          if (description !== entity.description) {
            void act(() =>
              ipc.setEntityDescription({ projectId, entityId: entity.id, description })
            )
          }
        }}
        rows={2}
        placeholder={`Describe this ${noun.toLowerCase()} — the description feeds @-mention prompts.`}
        aria-label={`${noun} description`}
        className="mb-5 w-full resize-y rounded-md border border-white/[0.06] bg-black/30 px-3 py-2 text-sm placeholder:text-neutral-600"
      />

      {entity.type === 'character' ? (
        <div className="mb-5 flex items-center gap-2">
          <span className="text-[10px] uppercase tracking-wide text-neutral-500">
            Timeline color
          </span>
          {CHARACTER_COLOR_PALETTE.map((swatch) => (
            <button
              key={swatch}
              type="button"
              onClick={() =>
                void act(() =>
                  ipc.setEntityColor({ projectId, entityId: entity.id, color: swatch })
                )
              }
              className={clsx(
                'h-5 w-5 rounded-full transition-transform hover:scale-110',
                entity.color === swatch && 'ring-2 ring-white/80 ring-offset-1 ring-offset-black'
              )}
              style={{ backgroundColor: swatch }}
              title={swatch}
              aria-label={`Set color ${swatch}`}
            />
          ))}
          <button
            type="button"
            onClick={() =>
              void act(() => ipc.setEntityColor({ projectId, entityId: entity.id, color: null }))
            }
            className={clsx(
              'rounded-full border px-2 py-0.5 text-[10px]',
              entity.color === null
                ? 'border-white/60 text-neutral-200'
                : 'border-white/[0.08] text-neutral-500 hover:text-neutral-300'
            )}
            title={`Automatic (${autoCharacterColor(entity.id)})`}
          >
            Auto
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
        {views.map((view) => (
          <div key={view.id} className="glass-panel-raised overflow-hidden">
            <div className="relative flex aspect-square items-center justify-center bg-black/40">
              {view.activeRevisionId ? (
                <img
                  src={thumbUrl(projectId, view.activeRevisionId)}
                  alt={view.label}
                  className="h-full w-full object-cover"
                  loading="lazy"
                />
              ) : (
                <span className="text-xs text-neutral-600">No image</span>
              )}
              {entity.defaultViewId === view.id && (
                <span
                  className="absolute left-1.5 top-1.5 rounded bg-black/70 p-1 text-accent"
                  title="Default view"
                >
                  <Star size={12} fill="currentColor" aria-hidden />
                </span>
              )}
            </div>
            <div className="space-y-1.5 p-2.5">
              <p className="truncate text-xs font-medium">{view.label}</p>
              <div className="flex flex-wrap gap-1">
                <SmallButton
                  onClick={() =>
                    void act(async () => {
                      await ipc.uploadEntityViewImage({ projectId, viewId: view.id })
                    })
                  }
                >
                  {view.activeRevisionId ? 'Replace' : 'Upload'}
                </SmallButton>
                <SmallButton
                  title="Pick an image already in this project's Media library"
                  onClick={() => onPickViewImage(view)}
                >
                  <FolderOpen size={11} className="mr-0.5 inline" aria-hidden />
                  Browse
                </SmallButton>
                {(() => {
                  const generating = isJobActive(jobForOwner(view.id))
                  return (
                    <SmallButton
                      disabled={generating || !hasDescription}
                      title={
                        !hasDescription
                          ? 'Write a description first — it becomes the image prompt.'
                          : generating
                            ? 'A generation for this view is in flight'
                            : 'Generate an image from the description and project style'
                      }
                      onClick={() => void generateViewImage(view)}
                    >
                      {generating ? (
                        <Loader2 size={11} className="mr-0.5 inline animate-spin" aria-hidden />
                      ) : (
                        <Sparkles size={11} className="mr-0.5 inline" aria-hidden />
                      )}
                      {generating ? 'Generating…' : 'Generate'}
                    </SmallButton>
                  )
                })()}
                {view.activeRevisionId && (
                  <SmallButton
                    title="Save this image to disk for external editing — re-upload with Replace"
                    onClick={() =>
                      void ipc.exportRevisionDialog({
                        projectId,
                        revisionId: view.activeRevisionId as string,
                        suggestedName: `${entity.name} — ${view.label}`
                      })
                    }
                  >
                    Download
                  </SmallButton>
                )}
                <SmallButton onClick={() => onRenameView(view)}>Rename</SmallButton>
                {entity.defaultViewId !== view.id && (
                  <SmallButton
                    onClick={() =>
                      void act(() =>
                        ipc.setDefaultEntityView({
                          projectId,
                          entityId: entity.id,
                          viewId: view.id
                        })
                      )
                    }
                  >
                    Set default
                  </SmallButton>
                )}
                <SmallButton onClick={() => onDeleteView(view)} danger>
                  Delete
                </SmallButton>
              </div>
            </div>
          </div>
        ))}
        <button
          type="button"
          onClick={onAddView}
          className="flex aspect-square flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/15 text-neutral-500 transition-colors hover:border-white/30 hover:text-white"
        >
          <Plus size={18} aria-hidden />
          <span className="text-xs">Add view</span>
        </button>
      </div>
    </section>
  )
}

function SmallButton({
  children,
  onClick,
  danger = false,
  disabled = false,
  title
}: {
  children: React.ReactNode
  onClick?: () => void
  danger?: boolean
  disabled?: boolean
  title?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={clsx(
        'rounded border border-white/[0.08] bg-white/[0.04] px-2 py-1 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        danger ? 'text-neutral-400 hover:text-red-400' : 'text-neutral-300 hover:bg-white/[0.08]'
      )}
    >
      {children}
    </button>
  )
}
