import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Clapperboard,
  FolderOpen,
  Settings,
  Film,
  ArrowLeft,
  Loader2,
  Megaphone
} from 'lucide-react'
import { clsx } from 'clsx'
import { useAppStore, type AppScreen } from './store'
import { QueuePanel } from '../features/generation/QueuePanel'
import { useQueueStore } from '../features/generation/queueStore'
import { Button } from '../ui/kit'
import { FalLockup } from '../ui/FalLogo'
import { useCampaignStore } from '../features/campaign/campaignStore'

type MainView = Extract<AppScreen, 'project' | 'storyboard' | 'editor'>

const NAV_ITEMS: Array<{ view: MainView; label: string; icon: typeof FolderOpen }> = [
  { view: 'storyboard', label: 'Storyboard', icon: Clapperboard },
  { view: 'project', label: 'Library', icon: FolderOpen },
  { view: 'editor', label: 'Video Editor', icon: Film }
]

const noDrag = { WebkitAppRegion: 'no-drag' } as React.CSSProperties

/** Screens that belong to Campaign Maker (the main experience); the rest are film tools. */
const CAMPAIGN_SCREENS: ReadonlySet<AppScreen> = new Set<AppScreen>([
  'campaigns',
  'campaign',
  'settings'
])

const BACK_LINK =
  'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-neutral-400 transition-colors hover:bg-white/[0.06] hover:text-white'

export function TopBar() {
  const screen = useAppStore((s) => s.screen)
  const project = useAppStore((s) => s.project)
  const navigate = useAppStore((s) => s.navigate)
  const projectOpen = project !== null
  const subscribe = useQueueStore((s) => s.subscribe)
  const loadForProject = useQueueStore((s) => s.loadForProject)
  const jobs = useQueueStore((s) => s.jobs)
  const activeJobs = useQueueStore((s) => s.activeCount)()
  const kindCounts = useQueueStore((s) => s.activeCountsByKind)()
  const [activityOpen, setActivityOpen] = useState(false)
  const campaignProjectId = useAppStore((s) => s.campaignProjectId)
  const campaignName = useCampaignStore((s) => s.state?.campaign.name ?? null)
  const campaignMode = CAMPAIGN_SCREENS.has(screen)

  useEffect(() => subscribe(), [subscribe])
  // Seed from the DB so counts survive a reload; events keep them live after.
  // (StoryboardView also loads, but only once the user visits that tab.)
  const projectId = project?.id ?? null
  useEffect(() => {
    if (projectId) void loadForProject(projectId)
  }, [projectId, loadForProject])
  void jobs // re-render on job updates

  const kindLabel = [
    kindCounts.image > 0 ? `${kindCounts.image} img` : null,
    kindCounts.video > 0 ? `${kindCounts.video} vid` : null,
    kindCounts.audio > 0 ? `${kindCounts.audio} aud` : null
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <header
      className="flex h-14 shrink-0 items-center gap-4 border-b border-white/[0.06] bg-surface/50 pl-24 pr-4 backdrop-blur-glass"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <FalLockup product="Campaign Maker" />

      {campaignMode ? (
        <div className="mx-auto flex min-w-0 items-center gap-2" style={noDrag}>
          {screen === 'campaign' && (
            <>
              <button
                type="button"
                onClick={() => navigate('campaigns')}
                className={BACK_LINK}
                title="Back to all campaigns"
              >
                <ArrowLeft size={15} aria-hidden />
                Campaigns
              </button>
              <span className="text-neutral-600" aria-hidden>
                /
              </span>
              <span className="max-w-72 truncate text-sm font-medium text-neutral-100">
                {campaignName ?? 'Campaign'}
              </span>
            </>
          )}
          {screen === 'settings' && (
            <button
              type="button"
              onClick={() => navigate(campaignProjectId ? 'campaign' : 'campaigns')}
              className={BACK_LINK}
            >
              <ArrowLeft size={15} aria-hidden />
              {campaignProjectId ? 'Back to campaign' : 'Campaigns'}
            </button>
          )}
        </div>
      ) : (
        <nav
          className="mx-auto flex items-center gap-1"
          style={noDrag}
          aria-label="Main navigation"
        >
          {NAV_ITEMS.map(({ view, label, icon: Icon }) => (
            <button
              key={view}
              type="button"
              disabled={!projectOpen}
              onClick={() => navigate(view)}
              className={clsx(
                'flex items-center gap-2 rounded-md px-4 py-1.5 text-sm transition-colors',
                screen === view
                  ? 'glass-panel-raised text-white'
                  : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white',
                !projectOpen && 'cursor-not-allowed opacity-40'
              )}
            >
              <Icon size={15} aria-hidden />
              {label}
            </button>
          ))}
        </nav>
      )}

      <div className="flex items-center gap-3" style={noDrag}>
        {campaignMode ? (
          <button
            type="button"
            onClick={() => navigate('projects')}
            className="rounded-md px-2 py-1 text-xs text-neutral-500 transition-colors hover:bg-white/[0.06] hover:text-neutral-200"
            title="The original film tools (storyboard, library, video editor)"
          >
            Film tools
          </button>
        ) : (
          <>
            {projectOpen ? (
              <span className="max-w-48 truncate text-sm text-neutral-300">{project.name}</span>
            ) : (
              <span className="text-sm text-neutral-500">No project open</span>
            )}
            <Button
              variant={null}
              size={null}
              onClick={() => setActivityOpen((open) => !open)}
              aria-expanded={activityOpen}
              className={clsx(
                'rounded-full border px-2.5 py-0.5 text-xs',
                activeJobs > 0
                  ? 'border-accent/40 text-accent hover:bg-accent/10'
                  : 'border-white/[0.08] text-neutral-500 hover:bg-white/[0.06] hover:text-neutral-300'
              )}
              title={
                activeJobs > 0 ? `${activeJobs} generation(s) running` : 'Generation queue (idle)'
              }
            >
              {activeJobs > 0 && <Loader2 size={11} className="animate-spin" aria-hidden />}
              {activeJobs > 0 ? kindLabel : 'Queue 0'}
            </Button>
            {screen !== 'projects' && (
              <button
                type="button"
                onClick={() => navigate('projects')}
                className={BACK_LINK}
                title="Back to Projects"
              >
                <ArrowLeft size={15} aria-hidden />
                Projects
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate('campaigns')}
              className={BACK_LINK}
              title="Back to Campaign Maker"
            >
              <Megaphone size={15} aria-hidden />
              Campaigns
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => navigate('settings')}
          className={clsx(
            'rounded-md p-2 transition-colors',
            screen === 'settings'
              ? 'glass-panel-raised text-white'
              : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white'
          )}
          title="Settings"
          aria-label="Settings"
        >
          <Settings size={16} aria-hidden />
        </button>
      </div>

      {/* Portalled out of the header: its backdrop-filter would be the
          containing block for a fixed overlay (clipping the drawer to 56px),
          and -webkit-app-region: drag inherits into it. */}
      {activityOpen &&
        createPortal(<QueuePanel onClose={() => setActivityOpen(false)} />, document.body)}
    </header>
  )
}
