/**
 * Pick a campaign asset (image or audio) for the design editor, or import a
 * new one through the normal campaign import (native dialog → asset ingest).
 */
import { useMemo, useState } from 'react'
import { clsx } from 'clsx'
import { FileAudio, Upload } from 'lucide-react'
import type { CampaignAsset } from '@shared/ipc/schema/campaign'
import { Button, Dialog, EmptyState } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'

const EMPTY: CampaignAsset[] = []

function duration(sec: number | null): string | null {
  if (!sec || sec <= 0) return null
  return `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`
}

export interface AssetPickerDialogProps {
  kind: 'image' | 'audio'
  title: string
  onPick: (asset: CampaignAsset) => void
  onClose: () => void
}

export function AssetPickerDialog({ kind, title, onPick, onClose }: AssetPickerDialogProps) {
  const assets = useCampaignStore((s) => s.state?.assets ?? EMPTY)
  const importAssets = useCampaignStore((s) => s.importAssets)
  const [importing, setImporting] = useState(false)
  // Image slots also take video (a talking character clip: transparent WebM or green screen, keyed on placement).
  const items = useMemo(() => assets.filter((a) => a.mediaKind === kind || (kind === 'image' && a.mediaKind === 'video')), [assets, kind])

  const doImport = async (role: 'audio' | 'product' | 'character' = kind === 'audio' ? 'audio' : 'product') => {
    setImporting(true)
    await importAssets(role, 'campaign')
    setImporting(false)
  }

  return (
    <Dialog
      title={title}
      size="lg"
      showClose
      onClose={onClose}
      footer={
        <>
          {kind === 'image' && (
            <Button icon={<Upload size={14} aria-hidden />} busy={importing} onClick={() => void doImport('character')}>
              Import video…
            </Button>
          )}
          <Button icon={<Upload size={14} aria-hidden />} busy={importing} onClick={() => void doImport()}>
            {kind === 'audio' ? 'Import audio…' : 'Import image…'}
          </Button>
        </>
      }
    >
      <div className="mt-3 max-h-[55vh] min-h-[10rem] overflow-y-auto" data-testid="asset-picker">
        {items.length === 0 ? (
          <EmptyState
            title={kind === 'audio' ? 'No audio in this campaign yet' : 'No images in this campaign yet'}
            description="Import a file from your computer — it is added to the campaign's media."
          />
        ) : kind === 'image' ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
            {items.map((a) => (
              <button
                key={a.revisionId}
                type="button"
                onClick={() => onPick(a)}
                className="group flex flex-col gap-1.5 rounded-md p-1.5 text-left transition-colors hover:bg-white/[0.06] focus-visible:bg-white/[0.06]"
                data-asset-name={a.name}
              >
                <span className="flex aspect-square items-center justify-center overflow-hidden rounded bg-[repeating-conic-gradient(#1c1c22_0%_25%,#141418_0%_50%)] bg-[length:16px_16px]">
                  {a.mediaKind === 'video' ? (
                    <video src={a.url} muted loop autoPlay playsInline className="max-h-full max-w-full object-contain" />
                  ) : (
                    <img src={a.url} alt="" className="max-h-full max-w-full object-contain" draggable={false} />
                  )}
                </span>
                <span className="truncate text-xs text-neutral-200">{a.name}</span>
                <span className="text-[10px] capitalize text-neutral-500">{a.role}</span>
              </button>
            ))}
          </div>
        ) : (
          <ul className="flex flex-col gap-1">
            {items.map((a) => (
              <li key={a.revisionId}>
                <button
                  type="button"
                  onClick={() => onPick(a)}
                  className={clsx(
                    'flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors',
                    'hover:bg-white/[0.06] focus-visible:bg-white/[0.06]'
                  )}
                  data-asset-name={a.name}
                >
                  <FileAudio size={16} className="shrink-0 text-neutral-500" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-sm text-neutral-200">{a.name}</span>
                  <span className="text-[11px] capitalize text-neutral-500">{a.role}</span>
                  {duration(a.durationSec) && (
                    <span className="font-meta text-[11px] tabular-nums text-neutral-500">{duration(a.durationSec)}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  )
}
