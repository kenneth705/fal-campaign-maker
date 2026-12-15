import { useState } from 'react'
import { Button, Dialog, Field } from '../../../ui/kit'
import { ipc } from '../../../lib/ipc'
import { errorText } from '../lib/errors'

const INPUT =
  'hairline w-full rounded-md bg-white/[0.06] px-2.5 py-1.5 text-sm text-neutral-100 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none'

export function NewCampaignDialog({
  onClose,
  onCreated
}: {
  onClose: () => void
  onCreated: (projectId: string) => void
}) {
  const [name, setName] = useState('')
  const [brand, setBrand] = useState('fal')
  const [product, setProduct] = useState('')
  const [brief, setBrief] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canCreate = name.trim().length > 0 && brand.trim().length > 0 && !saving

  const create = async () => {
    if (!canCreate) return
    setSaving(true)
    setError(null)
    try {
      const { projectId } = await ipc.campaignCreate({
        name: name.trim(),
        brand: brand.trim(),
        ...(product.trim() ? { product: product.trim() } : {}),
        ...(brief.trim() ? { briefText: brief.trim() } : {})
      })
      onCreated(projectId)
    } catch (e) {
      setError(errorText(e))
      setSaving(false)
    }
  }

  return (
    <Dialog
      title="New campaign"
      onClose={onClose}
      size="lg"
      dismissable={!saving}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void create()}
            disabled={!canCreate}
            busy={saving}
          >
            Create campaign
          </Button>
        </>
      }
    >
      <form
        className="mt-4 flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <Field label="Campaign name">
          <input
            className={INPUT}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. H3 Max launch"
            maxLength={120}
            autoFocus
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Brand">
            <input
              className={INPUT}
              value={brand}
              onChange={(e) => setBrand(e.target.value)}
              maxLength={120}
            />
          </Field>
          <Field label="Product (optional)">
            <input
              className={INPUT}
              value={product}
              onChange={(e) => setProduct(e.target.value)}
              placeholder="e.g. H3 Max"
              maxLength={120}
            />
          </Field>
        </div>
        <Field
          label="Paste your brief (optional)"
          hint="Anything you already know: goals, audience, key message, where it will run. We'll only ask about what's missing."
        >
          <textarea
            className={`${INPUT} min-h-40 resize-y`}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            maxLength={40_000}
          />
        </Field>
        {error && (
          <p className="text-xs text-red-400" role="alert">
            The campaign was not created: {error}
          </p>
        )}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  )
}
