import type { SpeechPreferences } from '@shared/domain/speech-preferences'
import type { VoiceWithRevisions } from '@shared/domain/voices'
import { ipc } from '../../lib/ipc'
import { getProjectPref } from '../../lib/prefs'
import type { SpeechOption } from './useSpeechOptions'

export async function loadSpeechPreferences(projectId: string): Promise<SpeechPreferences> {
  const { preferences } = await ipc.getSpeechPreferences({ projectId })
  // Import older renderer preferences once; project storage is authoritative.
  const family = getProjectPref('monologueFamily', projectId)
  const fallback = getProjectPref('monologueFallback', projectId)
  if (preferences.monologueFamilyId || !family) return preferences
  return (
    await ipc.setSpeechPreferences({
      projectId,
      patch: {
        monologueFamilyId: family,
        monologueFallback: fallback
      }
    })
  ).preferences
}

export function voiceHasSample(entry: VoiceWithRevisions): boolean {
  const revision = entry.revisions.find((item) => item.id === entry.voice.activeRevisionId)
  return Boolean(revision && (revision.previewAssetId || revision.sourceAudioRevisionIds.length))
}

export function resolveNarrator(
  options: SpeechOption[],
  voices: VoiceWithRevisions[],
  preferences: SpeechPreferences
): { option: SpeechOption; voiceId?: string; presetVoice?: string } | null {
  const ordered = preferences.narrationFamilyId
    ? options.filter((option) => option.family.id === preferences.narrationFamilyId)
    : options
  const selectedVoiceId = preferences.narrator?.startsWith('voice:')
    ? preferences.narrator.slice(6)
    : null
  const selectedPreset = preferences.narrator?.startsWith('preset:')
    ? preferences.narrator.slice(7)
    : null
  const narrator = selectedVoiceId
    ? voices.find((entry) => entry.voice.id === selectedVoiceId && voiceHasSample(entry))
    : voices.find(
        (entry) => /^(auto[ -]?)?narrator$/i.test(entry.voice.name.trim()) && voiceHasSample(entry)
      )
  for (const option of ordered) {
    if (selectedVoiceId && option.sample && narrator) return { option, voiceId: narrator.voice.id }
    if (selectedPreset && option.presets.includes(selectedPreset))
      return { option, presetVoice: selectedPreset }
    if (preferences.narrator) continue // Never silently replace a manual choice.
    if (option.sample && narrator) return { option, voiceId: narrator.voice.id }
    if (option.presets.length) return { option, presetVoice: option.presets[0]! }
  }
  return null
}
