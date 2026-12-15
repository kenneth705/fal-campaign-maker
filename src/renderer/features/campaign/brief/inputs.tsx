import type { InputHTMLAttributes, TextareaHTMLAttributes } from 'react'
import { clsx } from 'clsx'
import { Select } from '../../../ui/kit'

export const INPUT_CLASS =
  'hairline w-full rounded-md bg-white/[0.06] px-2.5 py-1.5 text-sm text-neutral-100 placeholder:text-neutral-600 focus:border-accent/60 focus:outline-none disabled:opacity-50'

export function TextInput({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={clsx(INPUT_CLASS, className)} />
}

export function TextArea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...rest} className={clsx(INPUT_CLASS, 'min-h-16 resize-y', className)} />
}

/** Yes / No / Not decided — the brief keeps "unknown" distinct from "no". */
export function TriSelect({
  value,
  onChange,
  label
}: {
  value: boolean | null
  onChange: (v: boolean | null) => void
  label: string
}) {
  return (
    <Select
      aria-label={label}
      value={value === null ? 'unset' : value ? 'yes' : 'no'}
      onChange={(e) => onChange(e.target.value === 'unset' ? null : e.target.value === 'yes')}
    >
      <option value="unset">Not decided</option>
      <option value="yes">Yes</option>
      <option value="no">No</option>
    </Select>
  )
}
