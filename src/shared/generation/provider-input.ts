import { requiredInputsFor } from '../catalog/endpoint-extras'
import type { ControlMapping } from '../catalog/mapping'
import { AppError } from '../ipc/envelope'

export type MappingControl = Pick<ControlMapping, 'path'> &
  { control: string } &
  Partial<
    Pick<
      ControlMapping,
      'required' | 'maxItems' | 'schemaType' | 'enumValues' | 'minimum' | 'maximum'
    >
  >

export interface ProviderInputBuilder {
  input: Record<string, unknown>
  uploads: Array<{ payloadPath: string; revisionId: string }>
  /** Coerce + enum-snap + nested-path set; silently skips unknown/undefined. */
  setControl(control: string, value: unknown): boolean
  /** Raw nested set for values outside the control model (clone artifacts etc.). */
  setPath(path: string, value: unknown): void
  /** Upload for a control; array controls append `${path}[]`. */
  pushUpload(control: string, revisionId: string): boolean
  controlFor(control: string): MappingControl | undefined
}

function setNestedValue(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.').filter(Boolean)
  if (parts.length === 0) throw new AppError('INVALID_INPUT', 'Catalog control path is empty')
  let cursor = target
  for (const part of parts.slice(0, -1)) {
    const existing = cursor[part]
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) cursor[part] = {}
    cursor = cursor[part] as Record<string, unknown>
  }
  cursor[parts.at(-1)!] = value
}

export function createProviderInput(
  controls: MappingControl[],
  endpointId: string,
  /** Per-request extras merged AFTER the static registry (custom LoRA weights
   *  ride here — they come from the family's DB config, which shared code
   *  cannot read). A mapped control still wins over both. */
  extraInputs?: Record<string, unknown>
): ProviderInputBuilder {
  // Deep clone: extras can hold object values (`loras` weight arrays) and a
  // shallow spread would share them across requests — a later nested write
  // would mutate the registry itself.
  const input: Record<string, unknown> = structuredClone({
    ...requiredInputsFor(endpointId),
    ...(extraInputs ?? {})
  }) as Record<string, unknown>
  const uploads: ProviderInputBuilder['uploads'] = []
  const controlFor = (control: string) => controls.find((item) => item.control === control)

  const setControl = (control: string, originalValue: unknown): boolean => {
    const mapped = controlFor(control)
    if (!mapped || originalValue === undefined) return false

    let value = originalValue
    if (control === 'referenceImages' && mapped.schemaType === 'string' && Array.isArray(value)) {
      value = value[0]
    }
    // Duration is an estimate (usually the LLM's), not a picked enum member:
    // fit it to the endpoint's range instead of letting the out-of-enum drop
    // below discard it — a dropped duration silently falls back to the
    // endpoint default (Minimax h3: 5s), which shrinks every clip.
    const numericDuration =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() !== ''
          ? Number(value)
          : Number.NaN
    if (control === 'durationSeconds' && Number.isFinite(numericDuration)) {
      let fitted = numericDuration
      if (mapped.minimum !== undefined && fitted < mapped.minimum) fitted = mapped.minimum
      if (mapped.maximum !== undefined && fitted > mapped.maximum) fitted = mapped.maximum
      const enumNumbers = (mapped.enumValues ?? []).map(Number)
      if (enumNumbers.length > 0 && enumNumbers.every(Number.isFinite)) {
        let nearest = 0
        for (let index = 1; index < enumNumbers.length; index += 1) {
          if (Math.abs(enumNumbers[index]! - fitted) < Math.abs(enumNumbers[nearest]! - fitted)) {
            nearest = index
          }
        }
        value = mapped.enumValues![nearest]!
      } else {
        value = fitted
      }
    }
    if (value === undefined) return false
    if (mapped.schemaType === 'string') value = String(value)
    else if (mapped.schemaType === 'integer') value = Math.round(Number(value))
    else if (mapped.schemaType === 'number') value = Number(value)

    if (mapped.enumValues?.length && !mapped.enumValues.includes(value as never)) {
      const match = mapped.enumValues.find((item) => String(item) === String(originalValue))
      if (match === undefined) return false
      value = match
    }
    setNestedValue(input, mapped.path, value)
    return true
  }

  const pushUpload = (control: string, revisionId: string): boolean => {
    const mapped = controlFor(control)
    if (!mapped) return false
    uploads.push({
      payloadPath: mapped.schemaType === 'array' ? `${mapped.path}[]` : mapped.path,
      revisionId
    })
    return true
  }

  return {
    input,
    uploads,
    setControl,
    setPath: (path, value) => setNestedValue(input, path, value),
    pushUpload,
    controlFor
  }
}
