import { z } from 'zod'

export const CAMERA_MOVES = [
  {
    id: 'push-in',
    label: 'Push In',
    description: 'Move toward the subject',
    phrase: 'The camera pushes in, physically moving closer to the subject.'
  },
  {
    id: 'pull-out',
    label: 'Pull Out',
    description: 'Move away, revealing more',
    phrase:
      'The camera pulls out, physically moving away from the subject to reveal more of the scene.'
  },
  {
    id: 'zoom-in',
    label: 'Zoom In',
    description: 'Tighten framing, lens only',
    phrase:
      'The lens zooms in, tightening the framing on the subject without the camera moving.'
  },
  {
    id: 'zoom-out',
    label: 'Zoom Out',
    description: 'Widen framing, lens only',
    phrase: 'The lens zooms out, widening the framing without the camera moving.'
  },
  {
    id: 'pan-left',
    label: 'Pan Left',
    description: 'Rotate left in place',
    phrase: 'The camera pans left, rotating horizontally from a fixed position.'
  },
  {
    id: 'pan-right',
    label: 'Pan Right',
    description: 'Rotate right in place',
    phrase: 'The camera pans right, rotating horizontally from a fixed position.'
  },
  {
    id: 'truck-left',
    label: 'Truck Left',
    description: 'Slide left, level',
    phrase:
      'The camera trucks left, sliding laterally to the left while the framing stays level.'
  },
  {
    id: 'truck-right',
    label: 'Truck Right',
    description: 'Slide right, level',
    phrase:
      'The camera trucks right, sliding laterally to the right while the framing stays level.'
  },
  {
    id: 'tilt-up',
    label: 'Tilt Up',
    description: 'Rotate upward in place',
    phrase: 'The camera tilts up, rotating vertically from a fixed position.'
  },
  {
    id: 'tilt-down',
    label: 'Tilt Down',
    description: 'Rotate downward in place',
    phrase: 'The camera tilts down, rotating vertically from a fixed position.'
  },
  {
    id: 'pedestal-up',
    label: 'Pedestal Up',
    description: 'Rise straight up',
    phrase:
      'The camera pedestals up, rising straight up while staying level with the subject.'
  },
  {
    id: 'pedestal-down',
    label: 'Pedestal Down',
    description: 'Lower straight down',
    phrase:
      'The camera pedestals down, lowering straight down while staying level with the subject.'
  },
  {
    id: 'arc',
    label: 'Arc Shot',
    description: 'Orbit around the subject',
    phrase: 'The camera arcs around the subject in a smooth semicircular orbit.'
  },
  {
    id: 'tracking',
    label: 'Tracking Shot',
    description: "Follow the subject's motion",
    phrase: 'The camera tracks alongside the subject, matching its movement.'
  },
  {
    id: 'static',
    label: 'Static Shot',
    description: 'No camera movement',
    phrase: 'A locked-off static shot; the camera does not move at all.'
  },
  {
    id: 'pov',
    label: 'POV',
    description: 'First-person view',
    phrase: "A first-person point-of-view shot, seen through the subject's eyes."
  },
  {
    id: 'roll',
    label: 'Roll',
    description: 'Rotate around the lens axis',
    phrase: 'The camera rolls, rotating around the lens axis so the horizon tilts.'
  }
] as const

export const cameraMoveIdSchema = z.enum(CAMERA_MOVES.map(({ id }) => id) as [
  (typeof CAMERA_MOVES)[number]['id'],
  ...(typeof CAMERA_MOVES)[number]['id'][]
])

export type CameraMoveId = z.infer<typeof cameraMoveIdSchema>

export function cameraMoveLabel(id: CameraMoveId): string {
  return CAMERA_MOVES.find((move) => move.id === id)?.label ?? id
}

export function transitionPrompt(id: CameraMoveId): string {
  const phrase = CAMERA_MOVES.find((move) => move.id === id)?.phrase ?? ''
  return `${phrase} One continuous take bridging two shots: begin exactly on the provided first frame and end exactly on the provided last frame. Keep the lighting, setting, and subjects consistent throughout. No cuts, no fades.`
}
