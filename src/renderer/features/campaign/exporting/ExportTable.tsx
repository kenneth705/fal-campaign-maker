import { clsx } from 'clsx'
import type { DeliverableView } from '@shared/campaign/domain'
import { exportRowLabel, type ExportPreference } from '../lib/status-labels'

export interface ExportTableProps {
  rows: readonly DeliverableView[]
  excluded: ReadonlySet<string>
  prefer: ExportPreference
  onToggle: (id: string) => void
  disabled: boolean
}

export function ExportTable({ rows, excluded, prefer, onToggle, disabled }: ExportTableProps) {
  return (
    <div className="glass-panel overflow-hidden">
      <table className="w-full text-left text-xs">
        <thead className="border-b border-white/[0.06] text-neutral-500">
          <tr>
            <th scope="col" className="w-10 px-3 py-2">
              <span className="sr-only">Include</span>
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Deliverable
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Size
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Exports
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Approval
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => {
            const label = exportRowLabel(d, prefer)
            const included = !excluded.has(d.id)
            return (
              <tr
                key={d.id}
                className={clsx(
                  'border-b border-white/[0.04] last:border-0',
                  !included && 'opacity-50'
                )}
              >
                <td className="px-3 py-2">
                  <input
                    type="checkbox"
                    checked={included}
                    disabled={disabled}
                    onChange={() => onToggle(d.id)}
                    aria-label={`Include ${d.label}`}
                    className="accent-[rgb(var(--accent))]"
                  />
                </td>
                <td className="px-3 py-2 text-neutral-200">
                  {d.label}
                  <span className="text-neutral-500"> · Version {d.creativeVersion}</span>
                </td>
                <td className="px-3 py-2 text-neutral-400">
                  {d.width}×{d.height}
                  {d.kind === 'video' ? ` · ${d.duration.toFixed(1)}s` : ''}
                </td>
                <td className="px-3 py-2 font-medium text-neutral-200">r{label.revision}</td>
                <td
                  className={clsx(
                    'px-3 py-2',
                    label.tone === 'warn'
                      ? 'text-amber-300'
                      : label.tone === 'error'
                        ? 'text-red-300'
                        : 'text-neutral-300'
                  )}
                >
                  {label.text}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
