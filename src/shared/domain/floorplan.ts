import { z } from 'zod'

const coordinate = z.number().min(0).max(1)
export const floorplanItemSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['wall', 'character', 'prop', 'camera', 'axis']),
  label: z.string().max(100),
  x: coordinate,
  y: coordinate,
  x2: coordinate,
  y2: coordinate,
  angle: z.number().min(-360).max(360)
})
export const floorplanSchema = z.object({
  version: z.literal(1),
  items: z.array(floorplanItemSchema).max(100)
})
export type Floorplan = z.infer<typeof floorplanSchema>
export type FloorplanItem = z.infer<typeof floorplanItemSchema>

export function floorplanPrompt(layout: Floorplan | null | undefined): string {
  if (!layout?.items.length) return ''
  return `Floor-plan coordinates (0–1, x left to right, y top to bottom; camera angle clockwise from right):\n${layout.items
    .map(
      (item) =>
        `${item.kind} ${JSON.stringify(item.label)} at (${item.x.toFixed(2)},${item.y.toFixed(2)})` +
        (item.kind === 'wall' || item.kind === 'axis'
          ? ` to (${item.x2.toFixed(2)},${item.y2.toFixed(2)})`
          : '') +
        (item.kind === 'camera' ? ` facing ${item.angle} degrees` : '')
    )
    .join('\n')}`
}
