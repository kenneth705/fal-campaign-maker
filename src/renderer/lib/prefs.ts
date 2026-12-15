const PREF_KEYS = {
  storyboardModel: 'falmm.storyboard.model'
} as const

const PROJECT_PREF_KEY_PREFIXES = {
  storyboardImageFamily: 'falmm.storyboard.imageFamily',
  storyboardVideoFamily: 'falmm.storyboard.videoFamily',
  storyboardBridgeFamily: 'falmm.storyboard.bridgeFamily',
  storyboardTargetRuntimeMin: 'falmm.storyboard.targetRuntimeMin',
  monologueFamily: 'falmm.monologue.family',
  /** `voice:<id>` or `preset:<name>` — the narrator fallback for inner voice. */
  monologueFallback: 'falmm.monologue.fallback',
  editorAiEditFamily: 'falmm.editor.aiEditFamily',
  editorActiveDocument: 'falmm.editor.activeDocument',
  // Guided onboarding — renderer-only affordances (the session itself is in main).
  onboardingDismissed: 'falmm.onboarding.dismissed',
  onboardingBibleEdits: 'falmm.onboarding.bibleEdits',
  onboardingSkippedStages: 'falmm.onboarding.skippedStages',
  onboardingAutoCharacterSheet: 'falmm.onboarding.autoCharacterSheet'
} as const

export type PrefName = keyof typeof PREF_KEYS
export type ProjectPrefName = keyof typeof PROJECT_PREF_KEY_PREFIXES

export function getPref(name: PrefName): string | null {
  try {
    return window.localStorage.getItem(PREF_KEYS[name])
  } catch {
    return null
  }
}

export function setPref(name: PrefName, value: string): void {
  try {
    window.localStorage.setItem(PREF_KEYS[name], value)
  } catch {
    // Preferences are best-effort when storage is unavailable.
  }
}

export function removePref(name: PrefName): void {
  try {
    window.localStorage.removeItem(PREF_KEYS[name])
  } catch {
    // Preferences are best-effort when storage is unavailable.
  }
}

function projectPrefKey(name: ProjectPrefName, projectId: string): string {
  return `${PROJECT_PREF_KEY_PREFIXES[name]}.${projectId}`
}

export function getProjectPref(name: ProjectPrefName, projectId: string): string | null {
  try {
    return window.localStorage.getItem(projectPrefKey(name, projectId))
  } catch {
    return null
  }
}

export function setProjectPref(name: ProjectPrefName, projectId: string, value: string): void {
  try {
    window.localStorage.setItem(projectPrefKey(name, projectId), value)
  } catch {
    // Preferences are best-effort when storage is unavailable.
  }
}

export function removeProjectPref(name: ProjectPrefName, projectId: string): void {
  try {
    window.localStorage.removeItem(projectPrefKey(name, projectId))
  } catch {
    // Preferences are best-effort when storage is unavailable.
  }
}
