import { useMemo, useRef, useState } from 'react'
import { AlertTriangle, FolderOpen, PackageCheck } from 'lucide-react'
import type { DeliverableView } from '@shared/campaign/domain'
import { Button, EmptyState } from '../../../ui/kit'
import { ipc } from '../../../lib/ipc'
import { useCampaignStore } from '../campaignStore'
import { useCampaignRenderer } from '../preview/RendererProvider'
import { exportRowLabel, type ExportPreference } from '../lib/status-labels'
import { errorText, reportFailure } from '../lib/errors'
import {
  runCampaignExport,
  type CampaignExportResult,
  type ExportProgress
} from '../export/run-export'
import { ExportTable } from './ExportTable'

const EMPTY: DeliverableView[] = []

type Run =
  | { kind: 'idle' }
  | { kind: 'running'; progress: ExportProgress }
  | { kind: 'done'; result: CampaignExportResult }
  | { kind: 'failed'; message: string }

export function ExportPane({ projectId }: { projectId: string }) {
  const all = useCampaignStore((s) => s.state?.deliverables ?? EMPTY)
  const renderer = useCampaignRenderer()
  // Masters export too (HyperFrames masters render via main); they start
  // unticked when placement deliverables exist.
  const rows = useMemo(() => [...all.filter((d) => d.isMaster), ...all.filter((d) => !d.isMaster)], [all])
  const [prefer, setPrefer] = useState<ExportPreference>('approved')
  const [excluded, setExcluded] = useState<Set<string>>(() =>
    all.some((d) => !d.isMaster) ? new Set(all.filter((d) => d.isMaster).map((d) => d.id)) : new Set()
  )
  const [run, setRun] = useState<Run>({ kind: 'idle' })
  const abortRef = useRef<AbortController | null>(null)

  const chosen = rows.filter((d) => !excluded.has(d.id))
  const draftCount = chosen.filter((d) => exportRowLabel(d, prefer).isDraft).length

  const toggle = (id: string) =>
    setExcluded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const start = async () => {
    if (renderer.kind !== 'ready' || chosen.length === 0) return
    const controller = new AbortController()
    abortRef.current = controller
    setRun({ kind: 'running', progress: { message: 'Preparing…', fraction: 0 } })
    try {
      const result = await runCampaignExport({
        projectId,
        deliverableIds: chosen.map((d) => d.id),
        prefer,
        renderer: renderer.renderer,
        onProgress: (progress) => setRun({ kind: 'running', progress }),
        signal: controller.signal
      })
      setRun({ kind: 'done', result })
    } catch (error) {
      setRun({ kind: 'failed', message: errorText(error) })
    } finally {
      abortRef.current = null
    }
  }

  const reveal = async (path: string) => {
    try {
      await ipc.campaignRevealExport({ path })
    } catch (error) {
      reportFailure('Finder could not show the export', error)
    }
  }

  if (rows.length === 0) {
    return (
      <div className="p-5">
        <div className="glass-panel">
          <EmptyState
            icon={<PackageCheck size={28} aria-hidden />}
            title="Nothing to export yet"
            description="Build your deliverables first."
          />
        </div>
      </div>
    )
  }

  const running = run.kind === 'running'

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4 p-5">
      <div>
        <h2 className="text-sm font-medium text-white">Export</h2>
        <p className="text-xs text-neutral-500">
          One folder with PNG/JPEG stills, layered Photoshop files, MP4 videos, an After Effects
          build script, separate audio stems, captions and a manifest of exactly which versions went
          in. HyperFrames masters export PNG/JPEG, PSD and MP4 (rendered by the HyperFrames CLI);
          they have no After Effects script.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div
          className="hairline flex rounded-full p-0.5"
          role="radiogroup"
          aria-label="Which versions to export"
        >
          {(
            [
              ['approved', 'Prefer approved versions'],
              ['latest', 'Latest drafts']
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={prefer === value}
              disabled={running}
              onClick={() => setPrefer(value)}
              className={
                prefer === value
                  ? 'rounded-full bg-white/15 px-3 py-1 text-xs text-white'
                  : 'rounded-full px-3 py-1 text-xs text-neutral-400 hover:text-white'
              }
            >
              {label}
            </button>
          ))}
        </div>
        {draftCount > 0 && (
          <span className="flex items-center gap-1 text-xs text-amber-300">
            <AlertTriangle size={12} aria-hidden />
            {draftCount} will export as unapproved drafts
          </span>
        )}
      </div>

      <ExportTable
        rows={rows}
        excluded={excluded}
        prefer={prefer}
        onToggle={toggle}
        disabled={running}
      />

      <div className="glass-panel flex flex-col gap-3 p-4">
        <div className="flex items-center gap-3">
          <Button
            variant="primary"
            icon={<PackageCheck size={14} aria-hidden />}
            busy={running}
            disabled={chosen.length === 0 || renderer.kind !== 'ready'}
            onClick={() => void start()}
          >
            Export bundle ({chosen.length})
          </Button>
          {running && (
            <Button variant="ghost" onClick={() => abortRef.current?.abort()}>
              Stop
            </Button>
          )}
          {renderer.kind === 'unavailable' && (
            <span className="text-xs text-amber-300">
              Export needs the preview engine: {renderer.reason}
            </span>
          )}
        </div>

        {run.kind === 'running' && (
          <div role="status" aria-live="polite">
            <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-accent transition-[width]"
                style={{ width: `${Math.round(run.progress.fraction * 100)}%` }}
              />
            </div>
            <p className="mt-1 text-xs text-neutral-400">
              {run.progress.message} · {Math.round(run.progress.fraction * 100)}%
            </p>
          </div>
        )}

        {run.kind === 'failed' && (
          <p className="text-xs text-red-300" role="alert">
            The export did not finish: {run.message}
          </p>
        )}

        {run.kind === 'done' && (
          <div className="flex flex-col gap-2 text-xs">
            <p className="text-neutral-200">
              Exported {run.result.files} files to{' '}
              <span className="font-meta break-all text-neutral-400">{run.result.path}</span>
            </p>
            <Button
              size="sm"
              className="self-start"
              icon={<FolderOpen size={12} aria-hidden />}
              onClick={() => void reveal(run.result.path)}
            >
              Reveal in Finder
            </Button>
            {run.result.warnings.length > 0 && (
              <ul className="flex flex-col gap-1">
                {run.result.warnings.map((w, i) => (
                  <li key={i} className="flex items-start gap-1.5 text-amber-200">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
                    {w}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
