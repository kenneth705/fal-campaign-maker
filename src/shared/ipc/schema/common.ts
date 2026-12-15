import { z } from 'zod'

export function jsonString(maxLength: number, invalidJsonMessage: string) {
  return z
    .string()
    .max(maxLength)
    .transform((raw, ctx): unknown => {
      try {
        return JSON.parse(raw) as unknown
      } catch {
        ctx.addIssue({ code: 'custom', message: invalidJsonMessage })
        return z.NEVER
      }
    })
}
