import { useState } from 'react'
import { clsx } from 'clsx'
import { CredentialsSection } from './CredentialsSection'
import { WorkspaceSection } from './WorkspaceSection'
import { ModelsSection } from './ModelsSection'
import { StoryboardSection } from './StoryboardSection'

// Only sections that EXIST — a settings page that says "…arrives with its
// feature" is worse than absence. New sections join when they ship.
const SECTIONS = [
  { id: 'credentials', label: 'fal Account' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'models', label: 'Models' },
  { id: 'storyboard', label: 'Storyboard' }
] as const

type SectionId = (typeof SECTIONS)[number]['id']

export function SettingsView() {
  const [section, setSection] = useState<SectionId>('credentials')

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl gap-6 p-6">
      <nav className="w-48 shrink-0" aria-label="Settings sections">
        <ul className="space-y-1">
          {SECTIONS.map(({ id, label }) => (
            <li key={id}>
              <button
                type="button"
                onClick={() => setSection(id)}
                className={clsx(
                  'w-full rounded-md px-3 py-2 text-left text-sm transition-colors',
                  section === id
                    ? 'glass-panel-raised text-white'
                    : 'text-neutral-400 hover:bg-white/[0.06] hover:text-white'
                )}
              >
                {label}
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <div className="glass-panel min-h-0 flex-1 overflow-auto p-6">
        {section === 'credentials' && <CredentialsSection />}
        {section === 'workspace' && <WorkspaceSection />}
        {section === 'models' && <ModelsSection />}
        {section === 'storyboard' && <StoryboardSection />}
      </div>
    </div>
  )
}
