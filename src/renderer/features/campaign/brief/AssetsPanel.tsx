import { useEffect, useRef, useState, type DragEvent } from 'react'
import { AlertTriangle, FileText, Film, FolderUp, Music, Type, Upload, X } from 'lucide-react'
import { ASSIGNABLE_ASSET_ROLES, type AssignableAssetRole, type CampaignAsset } from '@shared/ipc/schema/campaign'
import { ipc } from '../../../lib/ipc'
import { Button } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { reportFailure } from '../lib/errors'
import { thumbUrl } from '../../../lib/mediaUrl'

type ImportRole = 'logo' | 'product' | 'background' | 'footage' | 'character' | 'font' | 'guide' | 'brief'

const IMPORTS: Array<{
  role: ImportRole
  label: string
  scope: 'brand' | 'product' | 'campaign'
  hint: string
}> = [
  {
    role: 'logo',
    label: 'Logo',
    scope: 'brand',
    hint: 'Saved to the brand library so other campaigns can reuse it.'
  },
  { role: 'product', label: 'Product art', scope: 'product', hint: 'Saved with this product.' },
  {
    role: 'background',
    label: 'Background',
    scope: 'campaign',
    hint: 'Used in this campaign only.'
  },
  { role: 'footage', label: 'Footage', scope: 'campaign', hint: 'Your own clips (gameplay, b-roll, demos) — videos are cut from these instead of generated.' },
  { role: 'character', label: 'Character', scope: 'campaign', hint: 'Character or mascot art (transparent PNG) to place over the ads.' },
  { role: 'font', label: 'Font', scope: 'brand', hint: 'Brand typeface files (OTF/TTF/WOFF).' },
  {
    role: 'guide',
    label: 'Brand guide (PDF)',
    scope: 'brand',
    hint: 'Kept as a reference; never shipped in exports.'
  },
  { role: 'brief', label: 'Brief document', scope: 'campaign', hint: 'Text, Markdown or PDF.' }
]

const ROLE_LABELS: Record<AssignableAssetRole, string> = {
  logo: 'Logo',
  product: 'Product',
  background: 'Background',
  footage: 'Footage',
  character: 'Character',
  reference: 'Reference'
}

/** Roles that make sense for a media kind (footage is video; characters/logos are images). */
function rolesFor(kind: CampaignAsset['mediaKind']): AssignableAssetRole[] {
  if (kind === 'video') return ['footage', 'background', 'reference']
  if (kind === 'audio') return ['reference']
  return ['logo', 'product', 'background', 'character', 'reference']
}

const EMPTY_ASSETS: CampaignAsset[] = []
const EMPTY_STRINGS: string[] = []

function AssetThumb({ asset, projectId }: { asset: CampaignAsset; projectId: string }) {
  const [broken, setBroken] = useState(false)
  if ((asset.mediaKind === 'image' || asset.mediaKind === 'video') && !broken) {
    return (
      <img
        src={asset.mediaKind === 'video' ? thumbUrl(projectId, asset.revisionId) : asset.url}
        alt=""
        className="h-full w-full object-contain"
        onError={() => setBroken(true)}
        draggable={false}
      />
    )
  }
  const Icon = asset.mediaKind === 'audio' ? Music : asset.mediaKind === 'video' ? Film : FileText
  return <Icon size={20} className="text-neutral-500" aria-hidden />
}

export function AssetsPanel() {
  const assets = useCampaignStore((s) => s.state?.assets ?? EMPTY_ASSETS)
  const fonts = useCampaignStore((s) => s.state?.fonts)
  const issues = useCampaignStore((s) => s.state?.issues ?? EMPTY_STRINGS)
  const importAssets = useCampaignStore((s) => s.importAssets)
  const importPaths = useCampaignStore((s) => s.importPaths)
  const sources = useCampaignStore((s) => s.state?.sources)
  const projectId = useCampaignStore((s) => s.projectId)
  const removeAssets = useCampaignStore((s) => s.removeAssets)
  const setAssetRole = useCampaignStore((s) => s.setAssetRole)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [removing, setRemoving] = useState(false)
  const [importing, setImporting] = useState<ImportRole | null>(null)
  const [importingPaths, setImportingPaths] = useState(false)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const removable = assets.filter((asset) => asset.source !== 'generated')
  const selectedVisible = selected.filter((id) => removable.some((asset) => asset.assetId === id))
  const roles = [...new Set(removable.map((asset) => asset.role))]

  useEffect(() => {
    if (!selecting) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setSelecting(false); setSelected([]) }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selecting])

  const remove = async (items: Array<{ kind: 'asset' | 'source'; id: string }>) => {
    if (items.length > 5 && !window.confirm(`Remove ${items.length} assets from this campaign? The files will stay in the project folder.`)) return
    setRemoving(true)
    try {
      if (await removeAssets(items)) setSelected([])
    } finally { setRemoving(false) }
  }

  const runImport = async (role: ImportRole, scope: 'brand' | 'product' | 'campaign') => {
    setImporting(role)
    try {
      await importAssets(role, scope)
    } finally {
      setImporting(null)
    }
  }

  const runPathImport = async (paths?: string[]) => {
    setImportingPaths(true)
    try {
      if (paths) await ipc.registerDroppedPaths({ paths })
      await importPaths(paths)
    } catch (error) {
      reportFailure('Import did not finish', error)
    } finally {
      setImportingPaths(false)
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    if (importingPaths || importing) return
    const paths = [...event.dataTransfer.files]
      .map((file) => window.falmm.pathForFile(file))
      .filter((path) => path !== '')
    if (paths.length > 0) void runPathImport([...new Set(paths)])
  }

  return (
    <section className="glass-panel p-4" aria-labelledby="assets-heading">
      <h2 id="assets-heading" className="mb-1 text-sm font-medium text-white">
        Assets
      </h2>
      <p className="mb-3 text-xs text-neutral-500">
        Add what you already have. Originals are kept exactly as supplied.
      </p>

      <div
        className={`mb-4 rounded-lg border border-dashed px-4 py-5 text-center transition-colors ${dragging ? 'border-accent/70 bg-accent/10' : 'border-white/20 bg-white/[0.03]'}`}
        onDragEnter={(event) => {
          event.preventDefault()
          dragDepth.current += 1
          setDragging(true)
        }}
        onDragOver={(event) => {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
        }}
        onDragLeave={(event) => {
          event.preventDefault()
          dragDepth.current = Math.max(0, dragDepth.current - 1)
          if (dragDepth.current === 0) setDragging(false)
        }}
        onDrop={onDrop}
      >
        <FolderUp size={24} className="mx-auto mb-2 text-accent" aria-hidden />
        <p className="text-sm font-medium text-white">Drop files or whole folders here</p>
        <p className="mt-1 text-xs text-neutral-400">We’ll sort them into the right asset types.</p>
        <Button
          size="sm"
          icon={<Upload size={12} aria-hidden />}
          busy={importingPaths}
          disabled={importing !== null}
          onClick={() => void runPathImport()}
          className="mt-3"
        >
          Add files or folders…
        </Button>
      </div>

      <p className="mb-2 text-xs text-neutral-500">Or add a specific kind:</p>
      <div className="mb-4 flex flex-wrap gap-2">
        {IMPORTS.map((imp) => (
          <Button
            key={imp.role}
            size="sm"
            title={imp.hint}
            icon={<Upload size={12} aria-hidden />}
            busy={importing === imp.role}
            disabled={importingPaths || (importing !== null && importing !== imp.role)}
            onClick={() => void runImport(imp.role, imp.scope)}
            className="rounded-full"
          >
            {imp.label}
          </Button>
        ))}
      </div>

      {issues.length > 0 && (
        <ul className="mb-4 flex flex-col gap-1.5" aria-label="Warnings">
          {issues.map((issue) => (
            <li
              key={issue}
              className="flex items-start gap-2 rounded-md border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200"
            >
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
              {issue}
            </li>
          ))}
        </ul>
      )}

      {removable.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
          <button type="button" className="text-neutral-300 hover:text-white" onClick={() => { setSelecting(!selecting); setSelected([]) }}>
            {selecting ? 'Done' : 'Select'}
          </button>
          {selecting && <>
            <button type="button" className="text-neutral-400 hover:text-white" onClick={() => setSelected(removable.map((asset) => asset.assetId))}>Select all</button>
            <label className="text-neutral-400">Select all:
              <select className="ml-1 rounded bg-neutral-800 text-neutral-200" value="" onChange={(event) => { setSelected(removable.filter((asset) => asset.role === event.target.value).map((asset) => asset.assetId)); event.target.value = '' }}>
                <option value="" disabled>Role…</option>
                {roles.map((role) => <option key={role} value={role}>{role.charAt(0).toUpperCase() + role.slice(1)}</option>)}
              </select>
            </label>
            <span className="text-neutral-500">{selectedVisible.length} selected</span>
            <button type="button" disabled={!selectedVisible.length || removing} className="rounded bg-red-500/20 px-2 py-1 text-red-200 disabled:opacity-40" onClick={() => void remove(selectedVisible.map((id) => ({ kind: 'asset', id })))}>
              Remove selected ({selectedVisible.length})
            </button>
          </>}
        </div>
      )}
      {assets.length === 0 ? (
        <p className="text-xs text-neutral-600">
          {sources && sources.length > 0 ? 'No previewable assets yet.' : 'Nothing imported yet.'}
        </p>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2">
          {assets.map((a) => (
            <li
              key={a.revisionId}
              className="group hairline relative flex flex-col overflow-hidden rounded-md bg-white/[0.03]"
              title={a.provenance}
            >
              <div className="flex aspect-square items-center justify-center bg-black/30 p-1.5">
                <AssetThumb asset={a} projectId={projectId ?? ''} />
              </div>
              {a.source !== 'generated' && (selecting ? (
                <input type="checkbox" aria-label={`Select ${a.name}`} checked={selectedVisible.includes(a.assetId)} onChange={(event) => setSelected((ids) => event.target.checked ? [...ids, a.assetId] : ids.filter((id) => id !== a.assetId))} className="absolute right-1.5 top-1.5" />
              ) : (
                <button type="button" aria-label={`Remove ${a.name}`} disabled={removing} onClick={() => void remove([{ kind: 'asset', id: a.assetId }])} className="absolute right-1 top-1 rounded bg-black/70 p-1 text-neutral-200 opacity-0 hover:text-white focus:opacity-100 group-hover:opacity-100 disabled:opacity-40"><X size={13} aria-hidden /></button>
              ))}
              <div className="px-2 py-1.5">
                <p className="truncate text-[11px] text-neutral-200">{a.name}</p>
                {a.source === 'generated' || a.mediaKind === 'audio' || !(ASSIGNABLE_ASSET_ROLES as readonly string[]).includes(a.role) ? (
                  <p className="truncate text-[10px] capitalize text-neutral-500">
                    {a.role}
                    {a.libraryRevisionId ? ' · from brand library' : ''}
                  </p>
                ) : (
                  <select
                    aria-label={`Role of ${a.name}`}
                    title={a.libraryRevisionId ? 'From the brand library' : 'What production uses this for'}
                    value={a.role}
                    onChange={(event) => void setAssetRole(a.assetId, event.target.value as AssignableAssetRole)}
                    className="-ml-0.5 mt-0.5 w-full rounded bg-transparent text-[10px] text-neutral-400 hover:bg-white/5 focus:bg-neutral-800 focus:outline-none"
                  >
                    {[...new Set([...rolesFor(a.mediaKind), a.role as AssignableAssetRole])].map((role) => (
                      <option key={role} value={role}>{ROLE_LABELS[role]}</option>
                    ))}
                  </select>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {sources && sources.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-1.5 text-xs font-medium text-neutral-400">Source files</h3>
          <ul className="space-y-1">
            {sources.map((source) => (
              <li
                key={source.id}
                className="hairline flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-neutral-300"
                title={source.mime}
              >
                <FileText size={12} className="shrink-0 text-neutral-500" aria-hidden />
                <span className="min-w-0 truncate">{source.originalName}</span>
                <button type="button" aria-label={`Remove ${source.originalName}`} disabled={removing} onClick={() => void remove([{ kind: 'source', id: source.id }])} className="ml-auto rounded p-0.5 text-neutral-500 hover:text-white focus:text-white"><X size={13} aria-hidden /></button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-4">
        <h3 className="mb-1.5 text-xs font-medium text-neutral-400">Fonts</h3>
        {fonts && fonts.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5">
            {fonts.map((f) => (
              <li
                key={`${f.family}-${f.weight}-${f.style}-${f.libraryRevisionId}`}
                className="hairline flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-neutral-200"
              >
                <Type size={11} aria-hidden className="text-neutral-500" />
                {f.family}
                <span className="text-neutral-500">
                  {f.weight}
                  {f.style === 'italic' ? ' italic' : ''}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-neutral-600">
            No brand fonts yet — previews will use a stand-in typeface.
          </p>
        )}
      </div>
    </section>
  )
}
