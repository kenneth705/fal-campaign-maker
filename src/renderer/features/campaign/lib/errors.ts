import { toast } from '../../../ui/kit'

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Plain-language failure toast; the technical message goes in the detail line. */
export function reportFailure(title: string, error: unknown): void {
  toast({ title, detail: errorText(error), tone: 'error' })
}
