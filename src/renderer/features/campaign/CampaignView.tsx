import { useEffect } from 'react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { Loader2, RefreshCw } from 'lucide-react'
import { Button } from '../../ui/kit'
import { useAppStore } from '../../app/store'
import { useCampaignStore } from './campaignStore'
import { RendererProvider } from './preview/RendererProvider'
import { ChatPanel } from './chat/ChatPanel'
import { ProgressRail } from './board/ProgressRail'
import { ActivityStrip } from './board/ActivityStrip'
import { StagePane } from './board/StagePane'

export function CampaignView() {
  const projectId = useAppStore((s) => s.campaignProjectId)
  const open = useCampaignStore((s) => s.open)
  const close = useCampaignStore((s) => s.close)
  const loaded = useCampaignStore((s) => s.state !== null)
  const loading = useCampaignStore((s) => s.loading)
  const error = useCampaignStore((s) => s.error)

  useEffect(() => {
    if (!projectId) return
    void open(projectId)
    return () => close()
  }, [projectId, open, close])

  if (!projectId) {
    return <p className="p-6 text-sm text-neutral-400">No campaign is open.</p>
  }
  if (!loaded) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-neutral-400">
        {error && !loading ? (
          <div
            className="glass-panel flex flex-col items-center gap-3 p-6 text-center"
            role="alert"
          >
            <p>This campaign could not be opened.</p>
            <p className="text-xs text-neutral-500">{error}</p>
            <Button
              size="sm"
              icon={<RefreshCw size={12} aria-hidden />}
              onClick={() => void open(projectId)}
            >
              Try again
            </Button>
          </div>
        ) : (
          <span className="flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" aria-hidden /> Opening campaign…
          </span>
        )}
      </div>
    )
  }

  return (
    <RendererProvider projectId={projectId}>
      <Group orientation="horizontal" className="h-full min-h-0">
        <Panel id="campaign-chat" defaultSize={380} minSize={300} maxSize={640} className="min-w-0">
          <ChatPanel />
        </Panel>
        <Separator className="w-px bg-white/[0.06] transition-colors hover:bg-accent/40 data-[resizing]:bg-accent/60" />
        <Panel id="campaign-main" minSize="40" className="min-w-0">
          <div className="flex h-full min-h-0 flex-col">
            <ProgressRail />
            <div className="min-h-0 flex-1 overflow-y-auto">
              <StagePane projectId={projectId} />
            </div>
            <ActivityStrip />
          </div>
        </Panel>
      </Group>
    </RendererProvider>
  )
}
