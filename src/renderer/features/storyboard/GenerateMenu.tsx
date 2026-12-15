import { useState } from 'react'
import { ChevronDown, ImagePlus, Play, RefreshCw, RotateCcw, XCircle, Zap } from 'lucide-react'
import type { StoryboardClip } from '@shared/domain/storyboard'
import type { ClipSlot } from '@shared/domain/hierarchy'
import { ipc } from '../../lib/ipc'
import { ConfirmDialog } from '../../ui/Dialog'
import { Button, Popover, toast } from '../../ui/kit'
import { isJobActive, useQueueStore } from '../generation/queueStore'

export interface GenerateMenuProps {
  /** The clips this menu operates on (whole board, or one act). */
  clips: StoryboardClip[]
  scopeLabel?: string
  liveSlotFor: (clip: StoryboardClip) => ClipSlot | undefined
  busy: boolean
  size?: 'sm' | 'md'
  onGenerateImages: (clipIds: string[]) => void
  onGenerateVideos: (clipIds: string[]) => void
}

/**
 * The spec §8.3 batch menu — ONE Generate ▾ split-button, identical on the
 * toolbar and on every act header. Counts are computed live so each entry
 * says exactly what it will queue; entries with nothing to do stay visible
 * but disabled (an absent action is indistinguishable from a missing feature).
 */
export function GenerateMenu({
  clips,
  scopeLabel,
  liveSlotFor,
  busy,
  size = 'md',
  onGenerateImages,
  onGenerateVideos
}: GenerateMenuProps) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [confirmRegenerate, setConfirmRegenerate] = useState(false)
  const jobs = useQueueStore((s) => s.jobs)
  const jobForOwner = useQueueStore((s) => s.jobForOwner)
  void jobs // live counts

  const imagesMissing = clips.filter((c) => c.imageStatus !== 'ready')
  const slots = clips.flatMap((c) => {
    const slot = liveSlotFor(c)
    return slot ? [{ clip: c, slot }] : []
  })
  const videosMissing = slots.filter(({ slot }) => !slot.activeVideoTakeId)
  const videosAll = slots
  const failedJobs = slots
    .map(({ slot }) => jobForOwner(slot.id))
    .filter((job) => job?.state === 'failed')
  const queuedJobs = slots
    .map(({ slot }) => jobForOwner(slot.id))
    .filter((job) => isJobActive(job) && job?.state !== 'running')

  const close = () => setAnchor(null)
  const run = async (mode: 'retry' | 'cancel', jobIds: string[]) => {
    close()
    const failures: string[] = []
    for (const jobId of jobIds) {
      try {
        if (mode === 'retry') await ipc.retryGeneration({ jobId })
        else await ipc.cancelGeneration({ jobId })
      } catch (err) {
        failures.push((err as Error).message)
      }
    }
    if (failures.length) {
      toast({
        title: `${failures.length} job(s) could not be ${mode === 'retry' ? 'retried' : 'cancelled'}`,
        detail: failures[0],
        tone: 'error'
      })
    }
  }

  return (
    <>
      <Button
        size={size === 'sm' ? 'sm' : 'md'}
        variant="primary"
        busy={busy}
        icon={<Zap size={size === 'sm' ? 12 : 14} aria-hidden />}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        Generate
        <ChevronDown size={12} aria-hidden />
      </Button>
      {anchor && (
        <Popover anchorEl={anchor} onClose={close} role="menu" autoFocus align="end">
          <div className="flex min-w-60 flex-col py-0.5">
            <Entry
              icon={<ImagePlus size={13} aria-hidden />}
              disabled={imagesMissing.length === 0}
              onClick={() => {
                close()
                onGenerateImages(imagesMissing.map((c) => c.id))
              }}
            >
              Images: all missing ({imagesMissing.length})
            </Entry>
            <Entry
              icon={<Play size={13} aria-hidden />}
              disabled={busy || videosMissing.length === 0}
              onClick={() => {
                close()
                onGenerateVideos(videosMissing.map(({ clip }) => clip.id))
              }}
            >
              Videos: all missing ({videosMissing.length})
            </Entry>
            <Entry
              icon={<RefreshCw size={13} aria-hidden />}
              disabled={busy || videosAll.length === 0}
              onClick={() => {
                close()
                setConfirmRegenerate(true)
              }}
            >
              Regenerate videos: all ({videosAll.length})
            </Entry>
            <div className="mx-2 my-1 border-t border-white/[0.06]" />
            <Entry
              icon={<RotateCcw size={13} aria-hidden />}
              disabled={failedJobs.length === 0}
              onClick={() => void run('retry', failedJobs.map((j) => j!.id))}
            >
              Retry failed ({failedJobs.length})
            </Entry>
            <Entry
              icon={<XCircle size={13} aria-hidden />}
              disabled={queuedJobs.length === 0}
              onClick={() => void run('cancel', queuedJobs.map((j) => j!.id))}
            >
              Cancel queued ({queuedJobs.length})
            </Entry>
          </div>
        </Popover>
      )}
      {confirmRegenerate && (
        <ConfirmDialog
          title={`Regenerate ${scopeLabel ? `“${scopeLabel}”` : 'all'} videos?`}
          body={
            `Queues video generation for all ${videosAll.length} clip(s) with the current prompts and references. ` +
            `${videosAll.filter(({ slot }) => slot.activeVideoTakeId).length} clip(s) already have a video — those stay available as earlier takes.`
          }
          confirmLabel="Regenerate"
          onConfirm={() => {
            setConfirmRegenerate(false)
            onGenerateVideos(videosAll.map(({ clip }) => clip.id))
          }}
          onCancel={() => setConfirmRegenerate(false)}
        />
      )}
    </>
  )
}

function Entry({
  icon,
  disabled,
  onClick,
  children
}: {
  icon: React.ReactNode
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className="flex items-center gap-2 rounded px-2.5 py-1.5 text-left text-xs text-neutral-200 hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
    >
      {icon}
      {children}
    </button>
  )
}
