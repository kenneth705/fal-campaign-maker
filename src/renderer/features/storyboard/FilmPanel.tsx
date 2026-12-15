import { Sheet } from '../../ui/kit'
import { useProjectStore } from '../project/projectStore'
import { LayerPanel, useLayerMentionOptions } from '../project/LayerPanel'

/**
 * The Film panel: the project's creative direction, reference images, and
 * generation defaults — the retired Overview tab's project layer, reachable
 * from the point of use (the Storyboard toolbar's Film button). Same writes
 * as before (cmd.* through the project undo stack).
 */
export function FilmPanel({ onClose }: { onClose: () => void }) {
  const snapshot = useProjectStore((s) => s.snapshot)
  const projectId = useProjectStore((s) => s.projectId)
  const mentionOptions = useLayerMentionOptions(projectId)

  if (!snapshot) return null
  return (
    <Sheet title={`Film — ${snapshot.project.name}`} onClose={onClose} width="lg">
      <LayerPanel
        title={null}
        subtitle="Applies to every clip in the project"
        ownerType="project"
        ownerId={snapshot.project.id}
        document={snapshot.project.promptDocument}
        bindings={snapshot.referenceBindings.filter((b) => b.ownerId === snapshot.project.id)}
        mentionOptions={mentionOptions}
        defaults={snapshot.project.defaultSettings ?? {}}
      />
    </Sheet>
  )
}
