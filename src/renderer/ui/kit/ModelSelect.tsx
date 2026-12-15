import { forwardRef } from 'react'
import { Select, type SelectProps } from './Field'

export interface ModelSelectOption {
  id: string
  name: string
  favorite?: boolean
}

/** Favourites first, then alphabetical. The one ordering every model picker uses. */
export function sortModelOptions<T extends ModelSelectOption>(families: readonly T[]): T[] {
  return [...families].sort((a, b) => {
    if (Boolean(a.favorite) !== Boolean(b.favorite)) return a.favorite ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

export interface ModelSelectProps
  extends Omit<SelectProps, 'value' | 'onChange' | 'children' | 'multiple'> {
  families: readonly ModelSelectOption[]
  value: string | null
  onChange: (id: string | null) => void
  /**
   * Label for the null option — the caller composes the whole string, e.g.
   * `Inherit — Kling 3 (from Act 2)`. Defaults to the neutral inherit wording.
   */
  inheritLabel?: string
}

/**
 * Model-family picker. Deliberately fetches nothing: callers pass families from
 * the shared data layer (`useModelFamilies`) so one request serves the screen.
 */
export const ModelSelect = forwardRef<HTMLSelectElement, ModelSelectProps>(function ModelSelect(
  { families, value, onChange, inheritLabel, ...rest },
  ref
) {
  const sorted = sortModelOptions(families)
  return (
    <Select
      ref={ref}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      {...rest}
    >
      <option value="">{inheritLabel ?? 'Project default'}</option>
      {sorted.map((f) => (
        <option key={f.id} value={f.id}>
          {f.name}
        </option>
      ))}
    </Select>
  )
})
