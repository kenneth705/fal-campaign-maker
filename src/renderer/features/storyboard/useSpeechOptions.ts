import { useEffect, useState } from 'react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { voicePresetsFor } from '@shared/catalog/voice-presets'
import { cloneToSpeechFor } from '@shared/catalog/voice-cloning'
import type { VoiceWithRevisions } from '@shared/domain/voices'
import { ipc } from '../../lib/ipc'

/** A speech model plus how it can be told who is speaking. */
export interface SpeechOption {
  family: FamilyWithEndpoints
  /** Accepts an uploadable sample — can clone a Voice Library voice. */
  sample: boolean
  /** Its own stock voice names, when it has them. */
  presets: string[]
}

export async function loadSpeechOptions(projectId: string): Promise<{
  voices: VoiceWithRevisions[]
  options: SpeechOption[]
}> {
  const [{ voices }, { families }] = await Promise.all([
    ipc.listVoices({ projectId }),
    ipc.listModelFamilies()
  ])
  const candidates = families.filter(
    (f) =>
      f.enabled &&
      f.endpoints.some((e) => e.capability === 'text-to-speech' && e.status === 'active')
  )
  const options = (
    await Promise.all(
      candidates.map(async (family) => {
        const endpoint = family.endpoints.find(
          (e) => e.capability === 'text-to-speech' && e.status === 'active'
        )
        if (!endpoint) return null
        try {
          const { controls } = await ipc.getEndpointControls({ endpointId: endpoint.endpointId })
          if (!controls.some((c) => c.control === 'text' || c.control === 'prompt')) return null
          const sample =
            controls.some((c) => c.control === 'voiceSample') ||
            Boolean(cloneToSpeechFor(endpoint.endpointId))
          const presetControl = controls.find((c) => c.control === 'voicePreset')
          const presets = presetControl
            ? (presetControl.enumValues?.map(String) ?? [...voicePresetsFor(endpoint.endpointId)])
            : []
          if (!sample && presets.length === 0) return null
          return { family, sample, presets }
        } catch {
          return null
        }
      })
    )
  ).filter((entry): entry is SpeechOption => entry !== null)
  return { voices, options }
}

/**
 * The Voice Library plus every TTS family that can be told WHO is speaking:
 * either an uploadable sample (clones a Library voice) or its own stock
 * voices. Sending a sample to a stock-voice field is what broke every model
 * before, so which one it supports decides the voice picker.
 *
 * Shared by the Narration and Inner-voice panels — one filtering rule, not two.
 */
export function useSpeechOptions(projectId: string): {
  voices: VoiceWithRevisions[]
  options: SpeechOption[]
  loaded: boolean
  error: string | null
} {
  const [voices, setVoices] = useState<VoiceWithRevisions[]>([])
  const [options, setOptions] = useState<SpeechOption[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { voices, options: usable } = await loadSpeechOptions(projectId)
        if (cancelled) return
        setVoices(voices)
        setOptions(usable)
        setLoaded(true)
      } catch (err) {
        if (!cancelled) {
          setError((err as Error).message)
          setLoaded(true)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId])

  return { voices, options, loaded, error }
}
