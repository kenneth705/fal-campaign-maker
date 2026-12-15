import type { CampaignJob } from '@shared/ipc/schema/campaign'

const FINISHED = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'completed', 'done'])

export function isJobActive(job: CampaignJob): boolean {
  return !FINISHED.has(job.state)
}

export function isJobFailed(job: CampaignJob): boolean {
  return job.state === 'failed'
}

const STATE_WORDS: Record<string, string> = {
  draft: 'Preparing',
  'uploading-inputs': 'Sending files',
  submitting: 'Starting',
  queued: 'Waiting',
  running: 'Working',
  'downloading-result': 'Downloading',
  'ingesting-result': 'Saving',
  succeeded: 'Done',
  failed: 'Failed',
  cancelling: 'Stopping',
  cancelled: 'Stopped'
}

export function jobStateLabel(state: string): string {
  return STATE_WORDS[state] ?? state.replace(/-/g, ' ')
}
