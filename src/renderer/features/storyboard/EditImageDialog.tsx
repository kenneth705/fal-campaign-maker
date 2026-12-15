import { useEffect, useRef, useState } from 'react'
import { clsx } from 'clsx'
import { Loader2, Wand2 } from 'lucide-react'
import type { StoryboardClip } from '@shared/domain/storyboard'
import { ipc } from '../../lib/ipc'
import { flushPendingEdits } from '../../lib/pendingEdits'
import { useModelFamilies } from '../../data/resources'
import { Button, Dialog } from '../../ui/kit'
import { thumbUrl } from '../../lib/mediaUrl'
import { useStoryboardStore } from './storyboardStore'

// "This image is almost right — remove the X": instruction + the clip's
// current image go through an image-edit endpoint. The result replaces the
// storyboard image (clip-image-updated refreshes the board); the current
// one stays in Media.

export function EditImageDialog({
  projectId,
  clip,
  onClose
}: {
  projectId: string
  clip: StoryboardClip
  onClose: () => void
}) {
  const boardImageFamilyId = useStoryboardStore((s) => s.imageFamilyId)
  const { data: families } = useModelFamilies()
  const [instruction, setInstruction] = useState('')
  const [familyId, setFamilyId] = useState<string | ''>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // Only families that can actually edit an image — a t2i-only family would
  // throw in main; don't offer it.
  const editFamilies = (families ?? []).filter(
    (family) =>
      family.mediaType === 'image' &&
      family.enabled &&
      family.endpoints.some(
        (endpoint) =>
          endpoint.capability === 'image-edit' && endpoint.status === 'active' && endpoint.hasMapping
      )
  )
  // The select's visible value and what submit sends must be the same thing.
  const defaultFamilyId =
    boardImageFamilyId && editFamilies.some((f) => f.id === boardImageFamilyId)
      ? boardImageFamilyId
      : (editFamilies[0]?.id ?? '')
  const chosenFamilyId = familyId || defaultFamilyId

  // Runs after the dialog's focus trap has focused the first control.
  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const submit = async () => {
    const trimmed = instruction.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    try {
      // An uncommitted image-prompt edit must not race the edit submission.
      await flushPendingEdits()
      await ipc.editStoryboardClipImage({
        projectId,
        clipId: clip.id,
        instruction: trimmed,
        ...(chosenFamilyId ? { familyId: chosenFamilyId } : {})
      })
      await useStoryboardStore.getState().refresh()
      onClose()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Edit this image"
      onClose={onClose}
      size="md"
      dismissable={!busy}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || !instruction.trim()} onClick={() => void submit()}>
            {busy ? (
              <Loader2 size={13} className="animate-spin" aria-hidden />
            ) : (
              <Wand2 size={13} aria-hidden />
            )}
            Edit image
          </Button>
        </div>
      }
    >
      <div className="flex gap-3">
        {clip.imageAssetRevisionId && (
          <img
            src={thumbUrl(projectId, clip.imageAssetRevisionId)}
            alt={clip.title}
            className="h-24 w-40 shrink-0 rounded-md border border-white/[0.08] object-cover"
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-xs text-neutral-400">
            Describe only the change — the current image is sent along as the source. The result
            replaces the storyboard image; this one stays in Media.
          </p>
        </div>
      </div>
      <textarea
        ref={textareaRef}
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            e.currentTarget.blur()
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit()
        }}
        rows={4}
        placeholder="Remove the second rabbit in the background…"
        aria-label="Edit instruction"
        className="mt-3 w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-2 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none"
      />
      <div className="mt-3">
        <p className="mb-1 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
          Edit model
        </p>
        {editFamilies.length === 0 ? (
          <p className="text-xs text-amber-400" role="alert">
            No enabled image family has an active image-edit endpoint — enable one in Settings →
            Models.
          </p>
        ) : (
          <select
            value={chosenFamilyId}
            onChange={(e) => setFamilyId(e.target.value)}
            className={clsx(
              'w-full rounded-md border border-white/[0.08] bg-white/[0.06] px-2.5 py-1.5 text-xs text-neutral-200 focus:border-accent/60 focus:outline-none',
              '[&>option]:bg-neutral-900'
            )}
          >
            {editFamilies.map((family) => (
              <option key={family.id} value={family.id}>
                {family.displayName}
              </option>
            ))}
          </select>
        )}
      </div>
      {error && (
        <p className="mt-2 rounded-md bg-red-950/50 px-2 py-1.5 text-[11px] leading-snug text-red-300" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  )
}
