import { TopBar } from './TopBar'
import { ProjectsScreen } from '../features/projects/ProjectsScreen'
import { ProjectView } from '../features/project/ProjectView'
import { StoryboardView } from '../features/storyboard/StoryboardView'
import { EditorV2View } from '../features/editor/EditorV2View'
import { SettingsView } from '../features/settings/SettingsView'
import { CampaignsScreen } from '../features/campaign/home/CampaignsScreen'
import { CampaignView } from '../features/campaign/CampaignView'
import { Toaster } from '../ui/kit'
import { useAppStore } from './store'
import { useCloseRequest } from './useCloseRequest'

export function App() {
  const screen = useAppStore((s) => s.screen)
  const closing = useCloseRequest()

  return (
    <div className="flex h-full flex-col">
      {closing && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Saving before closing"
          className="fixed inset-0 z-[999] flex items-center justify-center bg-black/70 text-sm text-white"
        >
          Saving and finishing active work…
        </div>
      )}
      <div className="contents" {...(closing ? { inert: '' } : {})}>
        <TopBar />
        <main
          className={
            screen === 'campaign'
              ? 'min-h-0 flex-1 overflow-hidden'
              : 'min-h-0 flex-1 overflow-auto'
          }
        >
          {screen === 'campaigns' && <CampaignsScreen />}
          {screen === 'campaign' && <CampaignView />}
          {screen === 'projects' && <ProjectsScreen />}
          {screen === 'project' && <ProjectView />}
          {screen === 'storyboard' && <StoryboardView />}
          {screen === 'editor' && <EditorV2View />}
          {screen === 'settings' && <SettingsView />}
        </main>
        <Toaster />
      </div>
    </div>
  )
}
