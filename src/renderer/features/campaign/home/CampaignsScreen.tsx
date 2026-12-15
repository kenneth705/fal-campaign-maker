import { useCallback, useEffect, useState } from 'react'
import { Megaphone, Plus, RefreshCw } from 'lucide-react'
import { Button, EmptyState } from '../../../ui/kit'
import { ipc } from '../../../lib/ipc'
import { useAppStore } from '../../../app/store'
import { errorText } from '../lib/errors'
import { NewCampaignDialog } from './NewCampaignDialog'
import { CampaignCard, type CampaignSummary } from './CampaignCard'

export function CampaignsScreen() {
  const openCampaign = useAppStore((s) => s.openCampaign)
  const [campaigns, setCampaigns] = useState<CampaignSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    setError(null)
    try {
      const { campaigns } = await ipc.campaignList()
      setCampaigns([...campaigns].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
    } catch (e) {
      setError(errorText(e))
      setCampaigns((prev) => prev ?? [])
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="mx-auto w-full max-w-6xl p-6">
      <div className="mb-6 flex items-center gap-3">
        <div>
          <h1 className="text-xl font-semibold">Campaigns</h1>
          <p className="text-sm text-neutral-500">
            Plan, make and export ads by talking it through.
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="primary"
            icon={<Plus size={15} aria-hidden />}
            onClick={() => setCreating(true)}
          >
            New campaign
          </Button>
        </div>
      </div>

      {error && (
        <div
          className="glass-panel mb-4 flex items-center gap-3 px-4 py-3 text-sm text-red-300"
          role="alert"
        >
          <span className="flex-1">Campaigns could not be loaded: {error}</span>
          <Button size="sm" icon={<RefreshCw size={12} aria-hidden />} onClick={() => void load()}>
            Try again
          </Button>
        </div>
      )}

      {campaigns === null ? (
        <div
          className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4"
          aria-label="Loading campaigns"
        >
          {[0, 1, 2].map((i) => (
            <div key={i} className="glass-panel h-32 animate-pulse" />
          ))}
        </div>
      ) : campaigns.length === 0 ? (
        <div className="glass-panel">
          <EmptyState
            icon={<Megaphone size={32} aria-hidden />}
            title="No campaigns yet"
            description="Start one with a name and, if you have it, paste the brief. We'll ask a few questions, suggest concepts, and build every size you need."
            action={{ label: 'Start your first campaign', onClick: () => setCreating(true) }}
          />
        </div>
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
          {campaigns.map((c) => (
            <li key={c.projectId}>
              <CampaignCard campaign={c} onOpen={() => void openCampaign(c.projectId)} />
            </li>
          ))}
        </ul>
      )}

      {creating && (
        <NewCampaignDialog
          onClose={() => setCreating(false)}
          onCreated={(projectId) => {
            setCreating(false)
            void openCampaign(projectId)
          }}
        />
      )}
    </div>
  )
}
