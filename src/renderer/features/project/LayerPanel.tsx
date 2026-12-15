import { useCallback, useEffect, useState } from 'react'
import { Plus, X } from 'lucide-react'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { EntityWithViews } from '@shared/domain/entities'
import type { GenerationDefaults } from '@shared/domain/hierarchy'
import type { ReferenceBinding, ReferenceRole } from '@shared/domain/references'
import { ipc } from '../../lib/ipc'
import { thumbUrl } from '../../lib/mediaUrl'
import { MentionEditor, type MentionOption } from '../../ui/MentionEditor'
import { useProjectStore } from './projectStore'
import * as cmd from './commands'
import { DefaultsRow } from './DefaultsRow'

// ONE creative-direction layer (direction text + references + defaults) —
// project in the Film panel, act/scene inline on the board. Extracted from the
// retired OverviewTab; the writes are unchanged (cmd.setPromptDocument /
// addReference / setDefaults through the project undo stack).

/** Entities → @mention options, shared by every LayerPanel host. */
export function useLayerMentionOptions(projectId: string | null): MentionOption[] {
  const [entities, setEntities] = useState<EntityWithViews[]>([])
  const load = useCallback(async () => {
    if (!projectId) return
    const [chars, locs, props] = await Promise.all([
      ipc.listEntities({ projectId, type: 'character' }),
      ipc.listEntities({ projectId, type: 'location' }),
      ipc.listEntities({ projectId, type: 'prop' })
    ])
    setEntities([...chars.entities, ...locs.entities, ...props.entities])
  }, [projectId])
  useEffect(() => {
    void load()
  }, [load])
  return entities.flatMap((e) => [
    { entityType: e.entity.type, entityId: e.entity.id, entityName: e.entity.name },
    ...e.views.map((v) => ({
      entityType: e.entity.type,
      entityId: e.entity.id,
      entityName: e.entity.name,
      viewId: v.id,
      viewLabel: v.label
    }))
  ])
}

export function LayerPanel({
  title,
  subtitle,
  ownerType,
  ownerId,
  document,
  bindings,
  mentionOptions,
  defaults
}: {
  title: string | null
  subtitle: string
  ownerType: 'project' | 'act' | 'scene'
  ownerId: string
  document: MentionDocument
  bindings: ReferenceBinding[]
  mentionOptions: MentionOption[]
  defaults: GenerationDefaults
}) {
  const execute = useProjectStore((s) => s.execute)
  const projectId = useProjectStore((s) => s.projectId)
  const [picker, setPicker] = useState(false)

  // Returns the promise so a flush means "persisted", not merely dispatched. No
  // autoCommitMs here: these commits go through the project undo stack, so a
  // per-burst commit would mint an undo entry for every pause in typing.
  //
  // Resolves to whether the write actually landed: `execute` never rejects — the
  // store catches the IPC error and parks it in `error` (which it clears before
  // every run), so that flag is the only signal available. False makes the
  // editor keep the edit pending instead of treating it as saved.
  const commitDocument = async (next: MentionDocument): Promise<boolean> => {
    await execute(
      cmd.setPromptDocument(
        ownerType === 'project' ? 'project' : ownerType,
        ownerId,
        next,
        document
      )
    )
    return useProjectStore.getState().error === null
  }

  return (
    <section className="space-y-2">
      {title && <h3 className="text-base font-medium">{title}</h3>}
      <div className="glass-panel flex gap-4 p-4">
        <div className="min-w-0 flex-1">
          <MentionEditor
            value={document}
            onCommit={commitDocument}
            options={mentionOptions}
            placeholder="Creative direction… type @ to mention characters, locations, and props"
            ariaLabel={`${ownerType} prompt`}
          />
          <p className="mt-1 text-xs text-neutral-500">
            {subtitle}. Layers combine — lower levels add to this, never replace it.
          </p>
          <DefaultsRow ownerType={ownerType} ownerId={ownerId} defaults={defaults} />
        </div>
        <div className="flex max-w-56 shrink-0 flex-wrap items-start gap-2">
          {projectId &&
            bindings.map((binding) => (
              <div key={binding.id} className="group relative">
                <img
                  src={thumbUrl(projectId, binding.assetRevisionId)}
                  alt={`${binding.role} reference`}
                  title={`${binding.role} reference`}
                  className="h-16 w-16 rounded-md border border-white/10 object-cover"
                />
                <button
                  type="button"
                  aria-label="Remove reference"
                  onClick={() => void execute(cmd.removeReference(binding))}
                  className="absolute -right-1.5 -top-1.5 hidden rounded-full bg-black/80 p-0.5 text-neutral-300 hover:text-red-400 group-hover:block"
                >
                  <X size={12} aria-hidden />
                </button>
                <span className="absolute bottom-0 left-0 right-0 truncate rounded-b-md bg-black/70 px-1 text-center text-[9px] uppercase tracking-wide text-neutral-400">
                  {binding.role}
                </span>
              </div>
            ))}
          <button
            type="button"
            onClick={() => setPicker(true)}
            title="Add reference image"
            aria-label="Add reference image"
            className="flex h-16 w-16 items-center justify-center rounded-md border border-dashed border-white/10 text-neutral-600 transition-colors hover:border-white/30 hover:text-white"
          >
            <Plus size={16} aria-hidden />
          </button>
        </div>
      </div>
      {picker && projectId && (
        <LayerReferencePicker
          projectId={projectId}
          ownerType={ownerType}
          onClose={() => setPicker(false)}
          onPick={(revisionId, role) => {
            setPicker(false)
            void execute(
              cmd.addReference({
                ownerType: ownerType === 'project' ? 'project' : ownerType,
                ownerId,
                role,
                assetRevisionId: revisionId
              })
            )
          }}
        />
      )}
    </section>
  )
}

function LayerReferencePicker({
  projectId,
  ownerType,
  onClose,
  onPick
}: {
  projectId: string
  ownerType: 'project' | 'act' | 'scene'
  onClose: () => void
  onPick: (revisionId: string, role: ReferenceRole) => void
}) {
  const [images, setImages] = useState<Array<{ revisionId: string; name: string }>>([])
  const [role, setRole] = useState<ReferenceRole>('style')
  const roles: ReferenceRole[] = ['style', 'character', 'location', 'general']

  useEffect(() => {
    void ipc.listAssets({ projectId }).then(({ assets }) => {
      setImages(
        assets
          .filter((a) => a.asset.kind === 'image' && a.activeRevision)
          .map((a) => ({ revisionId: a.activeRevision!.id, name: a.asset.displayName }))
      )
    })
  }, [projectId])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="glass-panel-raised max-h-[70vh] w-[34rem] overflow-auto p-5">
        <div className="mb-3 flex items-center gap-2">
          <h3 className="text-base font-medium">Add {ownerType} reference</h3>
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as ReferenceRole)}
            aria-label="Reference role"
            className="ml-auto rounded-md border border-white/[0.08] bg-white/[0.06] px-2 py-1 text-sm [&>option]:bg-neutral-900"
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </div>
        {images.length === 0 ? (
          <p className="py-10 text-center text-sm text-neutral-500">
            No images in Media yet — import or generate some first.
          </p>
        ) : (
          <div className="grid grid-cols-4 gap-2">
            {images.map((img) => (
              <button
                key={img.revisionId}
                type="button"
                onClick={() => onPick(img.revisionId, role)}
                title={img.name}
                className="overflow-hidden rounded-md border border-white/[0.08] transition-colors hover:border-accent/60"
              >
                <img
                  src={thumbUrl(projectId, img.revisionId)}
                  alt={img.name}
                  className="aspect-square w-full object-cover"
                />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
