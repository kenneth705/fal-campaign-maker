import { useEffect, useState } from 'react'
import { ipc } from '../../lib/ipc'

export function WorkspaceSection() {
  const [root, setRoot] = useState<string | null>(null)
  const [isOverride, setIsOverride] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    ipc
      .getWorkspaceInfo()
      .then((info) => {
        setRoot(info.root)
        setIsOverride(info.isOverride)
      })
      .catch((err: Error) => setError(err.message))
  }, [])

  const choose = async () => {
    setError(null)
    setNotice(null)
    try {
      const result = await ipc.chooseWorkspaceRoot()
      if (result.root) {
        setRoot(result.root)
        setIsOverride(true)
        setNotice(
          'Workspace changed. New and discovered projects use this location; existing projects stay where they are. Restart to fully apply.'
        )
      }
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <section aria-labelledby="workspace-heading" className="space-y-4">
      <h2 id="workspace-heading" className="text-lg font-medium">
        Workspace
      </h2>
      <p className="text-sm text-neutral-400">
        Projects live in the workspace folder. Changing it affects newly created and discovered
        projects; existing projects are never moved automatically.
      </p>
      <div className="flex items-center gap-2">
        <input
          type="text"
          readOnly
          value={root ?? 'Loading…'}
          aria-label="Workspace root"
          className="w-96 rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm text-neutral-300"
        />
        <button
          type="button"
          onClick={() => void choose()}
          className="glass-panel px-4 py-2 text-sm text-neutral-300 transition-colors hover:bg-white/[0.08]"
        >
          Change…
        </button>
        <button
          type="button"
          onClick={() => void ipc.revealWorkspace().catch((err: Error) => setError(err.message))}
          className="glass-panel px-4 py-2 text-sm text-neutral-300 transition-colors hover:bg-white/[0.08]"
        >
          Reveal in Finder
        </button>
      </div>
      {isOverride && (
        <p className="text-xs text-neutral-500">Custom location (default is overridden).</p>
      )}
      {notice && (
        <p className="text-sm text-amber-300/90" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
