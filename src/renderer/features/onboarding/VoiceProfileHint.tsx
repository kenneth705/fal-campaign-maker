import type { VoiceProfileHint as VoiceProfileHintValue } from '@shared/domain/onboarding'

export function voiceProfileHintText(profile: VoiceProfileHintValue): string {
  return `${profile.gender} · ${profile.ageRange} · ${profile.quality}`
}

export function VoiceProfileHint({ profile }: { profile: VoiceProfileHintValue | null }) {
  if (!profile) return null

  return (
    <span
      className="inline-flex max-w-full self-start truncate rounded-full border border-violet-400/20 bg-violet-400/[0.08] px-2 py-0.5 font-meta text-[10px] text-violet-200/80"
      title="Voice-casting hint extracted from the story"
    >
      {voiceProfileHintText(profile)}
    </span>
  )
}
