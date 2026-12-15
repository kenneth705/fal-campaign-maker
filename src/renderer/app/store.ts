import { create } from 'zustand'
import type { ProjectSummary } from '@shared/domain/project'
import { flushAllDocuments } from '../features/editor/store/documentCoordinator'
import { toast } from '../ui/kit'

export type AppScreen =
  'campaigns' | 'campaign' | 'projects' | 'project' | 'storyboard' | 'editor' | 'settings'

interface AppState {
  screen: AppScreen
  project: ProjectSummary | null
  /** Project id of the open campaign (Campaign Maker's main experience). */
  campaignProjectId: string | null
  navigate: (screen: AppScreen) => Promise<boolean>
  setOpenProject: (project: ProjectSummary) => void
  closeProject: () => void
  openCampaign: (projectId: string) => Promise<boolean>
  closeCampaign: () => Promise<boolean>
}

let navigationEpoch = 0
export const useAppStore = create<AppState>((set, get) => ({
  screen: 'campaigns',
  project: null,
  campaignProjectId: null,
  navigate: async (screen) => {
    const epoch = ++navigationEpoch
    if (screen === get().screen) return true
    try {
      await flushAllDocuments()
      if (epoch !== navigationEpoch) return false
      set({ screen })
      return true
    } catch (error) {
      if (epoch === navigationEpoch)
        toast({
          title: 'Your latest edits are not saved yet',
          detail: error instanceof Error ? error.message : String(error),
          tone: 'warning',
          sticky: true
        })
      return false
    }
  },
  setOpenProject: (project) => set({ project, screen: 'storyboard' }),
  closeProject: () => set({ project: null, screen: 'projects' }),
  openCampaign: async (projectId) => {
    if (get().screen === 'campaign' && get().campaignProjectId === projectId) return true
    // Leave the current screen through the save barrier first, then switch.
    if (get().screen === 'campaign') set({ screen: 'campaigns' })
    const left = get().screen === 'campaigns' || (await get().navigate('campaigns'))
    if (!left) return false
    set({ campaignProjectId: projectId, screen: 'campaign' })
    return true
  },
  closeCampaign: async () => {
    if (get().screen === 'campaign') set({ screen: 'campaigns' })
    set({ campaignProjectId: null })
    return get().screen === 'campaigns' || get().navigate('campaigns')
  }
}))
