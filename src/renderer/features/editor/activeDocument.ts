import { getProjectPref, removeProjectPref, setProjectPref } from '../../lib/prefs'

export function getActiveDocumentId(projectId: string): string | null {
  return getProjectPref('editorActiveDocument', projectId)
}

export function setActiveDocumentId(projectId: string, id: string | null): void {
  if (id === null) removeProjectPref('editorActiveDocument', projectId)
  else setProjectPref('editorActiveDocument', projectId, id)
}
