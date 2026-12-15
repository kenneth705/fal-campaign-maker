import { clsx } from 'clsx'
import { Check, ChevronRight } from 'lucide-react'
import { Fragment } from 'react'
import { useCampaignStore } from '../campaignStore'
import { STAGES, STAGE_LABELS } from '../lib/stages'

export function ProgressRail() {
  const stage = useCampaignStore((s) => s.state?.campaign.stage ?? 'brief')
  const active = useCampaignStore((s) => s.activeStage)
  const setActiveStage = useCampaignStore((s) => s.setActiveStage)
  const reached = STAGES.indexOf(stage)

  return (
    <nav
      aria-label="Campaign progress"
      className="flex shrink-0 items-center gap-1 border-b border-white/[0.06] px-4 py-2"
    >
      {STAGES.map((s, i) => {
        const done = i < reached
        const current = i === reached
        return (
          <Fragment key={s}>
            {i > 0 && <ChevronRight size={13} className="text-neutral-600" aria-hidden />}
            <button
              type="button"
              onClick={() => setActiveStage(s)}
              aria-current={active === s ? 'page' : undefined}
              className={clsx(
                'flex items-center gap-1.5 rounded-full px-3 py-1 text-xs transition-colors',
                active === s
                  ? 'glass-panel-raised text-white'
                  : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white'
              )}
              title={current ? 'Where the campaign is now' : done ? 'Done' : 'Not reached yet'}
            >
              <span
                className={clsx(
                  'flex h-4 w-4 items-center justify-center rounded-full text-[9px]',
                  done && 'bg-white/15 text-white',
                  current && 'bg-accent text-white',
                  !done && !current && 'border border-white/15 text-neutral-500'
                )}
                aria-hidden
              >
                {done ? <Check size={9} /> : i + 1}
              </span>
              {STAGE_LABELS[s]}
            </button>
          </Fragment>
        )
      })}
    </nav>
  )
}
