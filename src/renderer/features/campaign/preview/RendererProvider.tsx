/**
 * One CampaignRenderer per open campaign. The compositor is a global
 * singleton, so the provider owns the only renderer (and its lease) and
 * disposes it on unmount.
 */
import { renderSheet } from '../chat/render-sheet'
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { useCampaignStore } from '../campaignStore'
import { CampaignRenderer } from '../render/campaign-renderer'
import { registerBrandFonts } from '../render/campaign-fonts'
import { ThumbnailService } from './thumbnail-service'
import { errorText } from '../lib/errors'
import { useQcRunner } from '../qc/qc-runner'

export type RendererStatus =
  | { kind: 'starting' }
  | { kind: 'ready'; renderer: CampaignRenderer; thumbnails: ThumbnailService }
  | { kind: 'unavailable'; reason: string }

const RendererContext = createContext<RendererStatus>({ kind: 'starting' })

export function useCampaignRenderer(): RendererStatus {
  return useContext(RendererContext)
}

function webGpuMissing(): string | null {
  return typeof navigator !== 'undefined' && 'gpu' in navigator
    ? null
    : 'this computer’s graphics (WebGPU) are not available'
}

export function RendererProvider({
  projectId,
  children
}: {
  projectId: string
  children: ReactNode
}) {
  const [status, setStatus] = useState<RendererStatus>({ kind: 'starting' })
  const fonts = useCampaignStore((s) => s.state?.fonts)

  useEffect(() => {
    const missing = webGpuMissing()
    if (missing) {
      setStatus({ kind: 'unavailable', reason: missing })
      return
    }
    // Brand fonts must be known before the first capture measures text.
    registerBrandFonts(useCampaignStore.getState().state?.fonts ?? [])
    let cancelled = false
    const renderer = new CampaignRenderer((rev) => `falmm-media://media/${projectId}/${rev}`)
    const thumbnails = new ThumbnailService(projectId, renderer)
    setStatus({ kind: 'starting' })
    renderer.attach().then(
      () => {
        if (cancelled) return
        setStatus({ kind: 'ready', renderer, thumbnails })
        // Read-only QA diagnostics (like window.__compositorEngine): exactly the
        // renders the agent is shown. No privileged access — renderer-only pixels.
        {
          ;(window as unknown as { __campaignQa?: unknown }).__campaignQa = {
            sheet: async (documentId: string) => {
              const view = useCampaignStore.getState().state?.deliverables.find((d) => d.documentId === documentId)
              if (!view) throw new Error('unknown document')
              const img = await renderSheet(renderer, projectId, view)
              URL.revokeObjectURL(img.previewUrl)
              return Array.from(img.bytes)
            }
          }
        }
      },
      (error: unknown) => {
        if (!cancelled) setStatus({ kind: 'unavailable', reason: errorText(error) })
      }
    )
    return () => {
      cancelled = true
      thumbnails.dispose()
      renderer.dispose()
    }
  }, [projectId])

  useEffect(() => {
    if (fonts?.length) registerBrandFonts(fonts)
  }, [fonts])

  // Advisory legibility QC of every unchecked head revision (this window only).
  useQcRunner(projectId, status.kind === 'ready' ? status.renderer : null)

  return <RendererContext.Provider value={status}>{children}</RendererContext.Provider>
}
