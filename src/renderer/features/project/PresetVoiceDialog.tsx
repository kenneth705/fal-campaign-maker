import { useState } from 'react'
import { defaultVoiceSampleText, MAX_VOICE_SAMPLE_TEXT_CHARS } from '@shared/domain/voices'
import { ipc } from '../../lib/ipc'
import { Dialog } from '../../ui/kit'
import { useSpeechOptions } from '../storyboard/useSpeechOptions'

/** A deliberate paid sample request; opening or choosing a preset never generates. */
export function PresetVoiceDialog({
  projectId,
  voiceId,
  voiceName,
  onClose
}: {
  projectId: string
  voiceId: string
  voiceName: string
  onClose: () => void
}) {
  const { options, loaded, error: loadError } = useSpeechOptions(projectId)
  const presets = options.filter((option) => option.presets.length > 0)
  const [familyId, setFamilyId] = useState('')
  const family = presets.find((option) => option.family.id === familyId) ?? presets[0]
  const [presetVoice, setPresetVoice] = useState('')
  const selectedPreset = family?.presets.includes(presetVoice)
    ? presetVoice
    : (family?.presets[0] ?? '')
  const [sampleText, setSampleText] = useState(defaultVoiceSampleText(voiceName))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <Dialog
      title="Create stock voice sample"
      onClose={() => {
        if (!busy) onClose()
      }}
      showClose={!busy}
    >
      <div className="space-y-3">
        <p className="text-sm text-neutral-400">
          Generate a short audio sample for this voice library entry. This uses the selected speech
          model and counts toward generation spending.
        </p>
        {!loaded ? (
          <p>Loading speech models…</p>
        ) : !family ? (
          <p>No enabled speech model offers stock voices.</p>
        ) : (
          <>
            <label className="block text-sm">
              Speech model
              <select
                aria-label="Stock sample model"
                className="mt-1 block w-full rounded bg-neutral-900 p-2"
                value={family.family.id}
                disabled={busy}
                onChange={(event) => setFamilyId(event.target.value)}
              >
                {presets.map((option) => (
                  <option key={option.family.id} value={option.family.id}>
                    {option.family.displayName}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              Stock voice
              <select
                aria-label="Stock voice"
                className="mt-1 block w-full rounded bg-neutral-900 p-2"
                value={selectedPreset}
                disabled={busy}
                onChange={(event) => setPresetVoice(event.target.value)}
              >
                {family.presets.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              Sample words
              <textarea
                aria-label="Stock sample words"
                className="mt-1 block w-full rounded bg-neutral-900 p-2"
                value={sampleText}
                maxLength={MAX_VOICE_SAMPLE_TEXT_CHARS}
                disabled={busy}
                onChange={(event) => setSampleText(event.target.value)}
              />
            </label>
          </>
        )}
        {(error || loadError) && (
          <p role="alert" className="text-sm text-red-400">
            {error ?? loadError}
          </p>
        )}
        <button
          className="rounded bg-accent px-3 py-2 text-sm disabled:opacity-50"
          disabled={busy || !family || !selectedPreset || !sampleText.trim()}
          onClick={() => {
            if (!family) return
            setBusy(true)
            setError(null)
            void (async () => {
              try {
                const { request } = await ipc.prepareVoicePresetJob({
                  projectId,
                  voiceId,
                  familyId: family.family.id,
                  presetVoice: selectedPreset,
                  sampleText
                })
                await ipc.submitGeneration({ request })
                onClose()
              } catch (failure) {
                setError((failure as Error).message)
              } finally {
                setBusy(false)
              }
            })()
          }}
        >
          {busy ? 'Queueing…' : 'Generate sample'}
        </button>
      </div>
    </Dialog>
  )
}
