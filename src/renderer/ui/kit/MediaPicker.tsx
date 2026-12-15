import { useEffect, useMemo, useState } from 'react'
import { clsx } from 'clsx'
import { FileAudio, FileImage, FileVideo, Images } from 'lucide-react'
import type { AssetWithRevisions, MediaKind } from '@shared/domain/media'
import { useAssets } from '../../data'
import { thumbUrl } from '../../lib/mediaUrl'
import { Chip } from './Chip'
import { Dialog } from './Dialog'
import { EmptyState } from './EmptyState'

// The one "pick something out of the media library" modal. Hands back a
// revisionId + assetId; no caller ever sees a path.

const KIND_ICON = { video: FileVideo, image: FileImage, audio: FileAudio } as const

export interface MediaPickerItem {
  assetId: string
  revisionId: string
  name: string
  kind: MediaKind
  durationSeconds?: number
  hasThumbnail: boolean
}

/** Pure: kind filter + case-insensitive name search, source order preserved. */
export function mediaPickerItems(
  assets: AssetWithRevisions[],
  kinds: MediaKind[],
  query: string
): MediaPickerItem[] {
  const allowed = new Set(kinds)
  const needle = query.trim().toLowerCase()
  return assets
    .filter((entry) => allowed.has(entry.asset.kind))
    .filter((entry) => needle === '' || entry.asset.displayName.toLowerCase().includes(needle))
    .map((entry) => ({
      assetId: entry.asset.id,
      revisionId: entry.activeRevision.id,
      name: entry.asset.displayName,
      kind: entry.asset.kind,
      ...(entry.activeRevision.durationSeconds !== undefined
        ? { durationSeconds: entry.activeRevision.durationSeconds }
        : {}),
      hasThumbnail: entry.activeRevision.thumbnailRelativePath !== undefined
    }))
}

export function formatMediaDuration(seconds?: number): string | null {
  if (seconds === undefined || seconds <= 0) return null
  const m = Math.floor(seconds / 60)
  const s = Math.round(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export interface MediaPickerProps {
  projectId: string
  kinds: MediaKind[]
  onPick: (revisionId: string, assetId: string) => void
  onClose: () => void
  title?: string
}

export function MediaPicker({
  projectId,
  kinds,
  onPick,
  onClose,
  title = 'Pick media'
}: MediaPickerProps) {
  const { data, loading, error, refresh } = useAssets(projectId)
  const [kindFilter, setKindFilter] = useState<MediaKind | null>(null)
  const [query, setQuery] = useState('')

  // Opening the picker refetches: imports and deletes elsewhere in the app do
  // not invalidate the shared cache (only succeeded generations do), and a
  // freshly imported file missing from the grid is the whole bug class here.
  useEffect(() => {
    void refresh()
  }, [refresh])

  const active = useMemo(
    () => (kindFilter && kinds.includes(kindFilter) ? [kindFilter] : kinds),
    [kindFilter, kinds]
  )
  const items = useMemo(
    () => mediaPickerItems(data ?? [], active, query),
    [data, active, query]
  )

  return (
    <Dialog title={title} size="lg" showClose onClose={onClose}>
      <div className="mt-3 flex items-center gap-2">
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by name…"
          aria-label="Search media by name"
          className="hairline min-w-0 flex-1 rounded-md bg-white/[0.06] px-2 py-1.5 text-sm text-neutral-200 transition-colors focus:border-accent/60 focus:outline-none"
        />
        {kinds.length > 1 && (
          <div className="flex shrink-0 gap-1">
            <Chip
              tone={kindFilter === null ? 'accent' : 'neutral'}
              onClick={() => setKindFilter(null)}
            >
              All
            </Chip>
            {kinds.map((kind) => (
              <Chip
                key={kind}
                tone={kindFilter === kind ? 'accent' : 'neutral'}
                onClick={() => setKindFilter(kind)}
                className="capitalize"
              >
                {kind}
              </Chip>
            ))}
          </div>
        )}
      </div>

      <div className="mt-3 max-h-[55vh] min-h-[12rem] overflow-y-auto">
        {error ? (
          <EmptyState title="Could not load media" description={error.message} />
        ) : data === null && loading ? (
          <p className="py-16 text-center text-sm text-neutral-500">Loading…</p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Images size={22} aria-hidden />}
            title={query.trim() ? 'Nothing matches that name' : 'No media yet'}
            description={
              query.trim()
                ? undefined
                : 'Import files or generate something first — everything the project touches lands in Media.'
            }
          />
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
            {items.map((item) => {
              const Icon = KIND_ICON[item.kind]
              const duration = formatMediaDuration(item.durationSeconds)
              return (
                <button
                  key={item.assetId}
                  type="button"
                  onClick={() => onPick(item.revisionId, item.assetId)}
                  title={item.name}
                  className={clsx(
                    'hairline overflow-hidden rounded-md text-left transition-colors',
                    'hover:border-accent/60 focus:border-accent/60 focus:outline-none'
                  )}
                >
                  <div className="relative flex aspect-video items-center justify-center bg-black/40">
                    {item.hasThumbnail ? (
                      <img
                        src={thumbUrl(projectId, item.revisionId)}
                        alt=""
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <Icon size={20} className="text-neutral-600" aria-hidden />
                    )}
                    {duration && (
                      <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 font-meta text-[10px] text-neutral-200">
                        {duration}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 px-2 py-1.5">
                    <Icon size={12} className="shrink-0 text-neutral-500" aria-hidden />
                    <span className="truncate text-[11px]">{item.name}</span>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </Dialog>
  )
}
