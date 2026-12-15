import { useState } from 'react'
import { ipc } from '../../lib/ipc'
import { Button, Sheet } from '../../ui/kit'
import { mediaUrl } from '../../lib/mediaUrl'

type Result = Awaited<ReturnType<typeof ipc.reviewSceneQuality>>
export function SceneQualityButton({ projectId, sceneId }: { projectId: string; sceneId: string }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState<string | null>(null)
  const review = async () => {
    setBusy(true)
    setError(null)
    try {
      setResult(await ipc.reviewSceneQuality({ projectId, sceneIds: [sceneId] }))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        Review quality
      </Button>
      {open && (
        <Sheet title="Scene quality review" width="lg" onClose={() => setOpen(false)}>
          <p className="mb-3 text-sm text-neutral-400">
            Review identity, continuity and coverage against the scene brief and character
            references. Video takes use three sampled frames. Results are advisory and saved in
            Activity.
          </p>
          <Button size="sm" busy={busy} onClick={() => void review()}>
            Review scene media
          </Button>
          {busy && (
            <p className="mt-3 text-xs text-neutral-400">
              Reviewing… Closing this panel is safe; results remain in production history.
            </p>
          )}
          {error && (
            <p role="alert" className="mt-3 text-sm text-red-300">
              {error}
            </p>
          )}
          {result && (
            <div className="mt-4 space-y-3">
              {result.evidence.map((entry, index) => (
                <div
                  key={`${entry.clipId}:${index}`}
                  className="rounded border border-white/10 p-3"
                >
                  <img
                    src={mediaUrl(projectId, entry.judgement.candidateRevisionId)}
                    alt="Reviewed frame"
                    className="mb-2 max-h-44 object-contain"
                  />
                  <p className="text-xs text-neutral-300">
                    {entry.sampleSeconds === null
                      ? 'Storyboard image'
                      : `Frame at ${entry.sampleSeconds.toFixed(2)}s`}{' '}
                    ·{' '}
                    {entry.judgement.status === 'error'
                      ? 'Review failed'
                      : `Score ${entry.judgement.score}/10`}
                  </p>
                  <p className="mt-1 text-xs text-neutral-400">
                    {entry.judgement.issues.join(' · ') ||
                      entry.judgement.errorMessage ||
                      'No issues identified in this sample.'}
                  </p>
                </div>
              ))}
              {result.skipped.map((entry) => (
                <p key={entry.clipId} className="text-xs text-amber-300">
                  {entry.reason}
                </p>
              ))}
            </div>
          )}
        </Sheet>
      )}
    </>
  )
}
