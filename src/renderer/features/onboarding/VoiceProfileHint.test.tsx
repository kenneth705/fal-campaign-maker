import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { VoiceProfileHint, voiceProfileHintText } from './VoiceProfileHint'

afterEach(cleanup)

describe('VoiceProfileHint', () => {
  it('renders the structured casting hint as a read-only chip', () => {
    const profile = {
      gender: 'female' as const,
      ageRange: 'elderly' as const,
      quality: 'gravelly, weary'
    }

    expect(voiceProfileHintText(profile)).toBe('female · elderly · gravelly, weary')
    render(<VoiceProfileHint profile={profile} />)
    expect(screen.getByText('female · elderly · gravelly, weary')).toBeTruthy()
  })

  it('renders nothing when no hint was extracted', () => {
    const { container } = render(<VoiceProfileHint profile={null} />)
    expect(container.innerHTML).toBe('')
  })
})
