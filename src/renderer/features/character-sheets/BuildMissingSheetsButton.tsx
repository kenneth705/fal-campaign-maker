import { useCallback, useEffect, useState } from 'react'
import { LayoutGrid } from 'lucide-react'
import type { MissingCharacterSheets } from '@shared/domain/character-sheet'
import { ipc } from '../../lib/ipc'
import { ConfirmDialog } from '../../ui/Dialog'
import { Button, toast } from '../../ui/kit'

const REASON_LABELS = {
  'no-description': 'no description',
  'no-portrait': 'no approved portrait'
} as const

export function BuildMissingSheetsButton({
  projectId,
  refreshToken,
  buildCharacterSheet
}: {
  projectId: string
  refreshToken?: string
  buildCharacterSheet?: (entityId: string) => Promise<boolean>
}) {
  const [listing, setListing] = useState<MissingCharacterSheets | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null)

  const refresh = useCallback(async () => {
    setListing(await ipc.listMissingCharacterSheets({ projectId }))
  }, [projectId])

  useEffect(() => {
    let active = true
    void ipc
      .listMissingCharacterSheets({ projectId })
      .then((next) => {
        if (active) setListing(next)
      })
      .catch(() => {
        if (active) setListing(null)
      })
    return () => {
      active = false
    }
  }, [projectId, refreshToken])

  if (!listing || (listing.candidates.length === 0 && listing.skipped.length === 0)) return null

  const buildAll = async () => {
    const batch = listing.candidates
    setConfirmOpen(false)
    setProgress({ completed: 0, total: batch.length })
    const succeeded: string[] = []
    const failed: string[] = []
    for (const candidate of batch) {
      try {
        const ok = buildCharacterSheet
          ? await buildCharacterSheet(candidate.entityId)
          : await ipc
              .buildCharacterSheet({
                projectId,
                entityId: candidate.entityId,
                sheetType: 'production'
              })
              .then(() => true)
        if (ok) succeeded.push(candidate.name)
        else failed.push(candidate.name)
      } catch {
        failed.push(candidate.name)
      } finally {
        setProgress((current) =>
          current ? { ...current, completed: current.completed + 1 } : current
        )
      }
    }
    toast({
      title: `${succeeded.length} character sheet${succeeded.length === 1 ? '' : 's'} built${failed.length ? `, ${failed.length} failed` : ''}`,
      detail: [
        succeeded.length ? `Built: ${succeeded.join(', ')}` : null,
        failed.length ? `Failed: ${failed.join(', ')}` : null
      ]
        .filter(Boolean)
        .join('. '),
      tone: failed.length > 0 ? 'error' : 'success'
    })
    setProgress(null)
    await refresh().catch(() => undefined)
  }

  return (
    <>
      <Button
        size="sm"
        busy={progress !== null}
        disabled={listing.candidates.length === 0}
        icon={<LayoutGrid size={13} aria-hidden />}
        onClick={() => setConfirmOpen(true)}
      >
        {progress
          ? `Building missing sheets (${progress.completed}/${progress.total})…`
          : `Build missing sheets (${listing.candidates.length})`}
      </Button>

      {listing.skipped.length > 0 && (
        <p className="text-xs text-amber-300">
          Skipped:{' '}
          {listing.skipped
            .map(
              (item) =>
                `${item.name} (${item.reasons.map((reason) => REASON_LABELS[reason]).join(', ')})`
            )
            .join('; ')}
        </p>
      )}
      {confirmOpen && (
        <ConfirmDialog
          title={`Build ${listing.candidates.length} missing character sheet${listing.candidates.length === 1 ? '' : 's'}?`}
          body={
            <div className="space-y-3">
              <div>
                <p className="mb-1 text-neutral-300">Will build</p>
                <ul className="list-disc pl-5">
                  {listing.candidates.map((candidate) => (
                    <li key={candidate.entityId}>{candidate.name}</li>
                  ))}
                </ul>
              </div>
              {listing.skipped.length > 0 && (
                <div>
                  <p className="mb-1 text-amber-300">Skipped</p>
                  <ul className="list-disc pl-5">
                    {listing.skipped.map((skip) => (
                      <li key={skip.entityId}>
                        {skip.name} —{' '}
                        {skip.reasons.map((reason) => REASON_LABELS[reason]).join(', ')}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          }
          confirmLabel={`Build ${listing.candidates.length}`}
          onCancel={() => setConfirmOpen(false)}
          onConfirm={() => void buildAll()}
        />
      )}
    </>
  )
}
