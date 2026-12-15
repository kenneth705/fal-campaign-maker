import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, Loader2, XCircle } from 'lucide-react'
import { ipc } from '../../lib/ipc'

type KeySource = 'environment' | 'keychain' | 'missing'

const SOURCE_LABEL: Record<KeySource, string> = {
  environment: 'Using FAL_KEY from the environment (overrides the keychain)',
  keychain: 'A key is stored in the system keychain',
  missing: 'No key configured'
}

export function CredentialsSection() {
  const [source, setSource] = useState<KeySource | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const status = await ipc.getFalKeyStatus()
    setSource(status.source)
  }, [])

  useEffect(() => {
    void refresh().catch((err: Error) => setError(err.message))
  }, [refresh])

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setTestResult(null)
    try {
      await action()
      await refresh()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby="credentials-heading" className="space-y-4">
      <h2 id="credentials-heading" className="text-lg font-medium">
        fal Account
      </h2>
      <p className="text-sm text-neutral-400">
        Your fal API key is stored encrypted via the system keychain and never leaves this
        machine. The
        <code className="mx-1 rounded bg-white/[0.06] px-1 py-0.5 text-xs">FAL_KEY</code>
        environment variable takes precedence when set.
      </p>

      {source !== null && <p className="text-sm text-neutral-300">{SOURCE_LABEL[source]}</p>}

      <div className="flex items-center gap-2">
        <input
          type="password"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={busy}
          placeholder={source === 'keychain' ? 'Replace stored key…' : 'Paste your fal API key'}
          aria-label="fal API key"
          className="w-80 rounded-md border border-white/[0.08] bg-white/[0.06] px-3 py-2 text-sm placeholder:text-neutral-600 disabled:opacity-50"
        />
        <button
          type="button"
          disabled={busy || draft.trim().length === 0}
          onClick={() =>
            run(async () => {
              await ipc.setFalKey({ value: draft.trim() })
              setDraft('')
            })
          }
          className="glass-panel-raised px-4 py-2 text-sm transition-colors hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Save
        </button>
        <button
          type="button"
          disabled={busy || source === 'missing' || source === null}
          onClick={() =>
            run(async () => {
              setTestResult(await ipc.testFalKey())
            })
          }
          className="glass-panel px-4 py-2 text-sm text-neutral-300 transition-colors hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : 'Test connection'}
        </button>
        {source === 'keychain' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => ipc.deleteFalKey())}
            className="px-3 py-2 text-sm text-neutral-500 transition-colors hover:text-red-400 disabled:opacity-50"
          >
            Remove
          </button>
        )}
      </div>

      {testResult && (
        <p
          className={`flex items-center gap-1.5 text-sm ${testResult.ok ? 'text-emerald-400' : 'text-red-400'}`}
          role="status"
        >
          {testResult.ok ? (
            <CheckCircle2 size={15} aria-hidden />
          ) : (
            <XCircle size={15} aria-hidden />
          )}
          {testResult.message}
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
