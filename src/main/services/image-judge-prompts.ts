import { JUDGE_PASS_THRESHOLD, type JudgeRubricKind } from '@shared/domain/image-judgement'

export function judgeSystemPrompt(priorCritiques?: string[]): string {
  const priorAddendum =
    priorCritiques && priorCritiques.length > 0
      ? `\n\nEarlier attempts failed for: ${priorCritiques.join('; ')}. Verify those specific fixes; do not invent new global objections.`
      : ''

  return `You are an automated art director reviewing a generated image against its production brief.

Return STRICT JSON only, matching exactly {"pass": boolean, "score": number, "issues": string[], "fix_instructions": string}. Do not include prose outside the JSON. A markdown fence is unnecessary.

Keep the complete response under 450 words: at most 6 issues, each under 40 words, and fix_instructions under 120 words. Prioritize the largest defects. Always close the JSON object; incomplete JSON cannot be used for review.

Every issue must be a CONCRETE observation about THIS image (e.g. "the monitor screens are off"), never a restatement of the brief or rubric.

Compare tonal character, contrast, and palette TO THE REFERENCE IMAGES, not an absolute ideal — do not fail an image merely for being dark if it matches the references.

Apply brief requirements only to the panel/region the brief scopes them to. Judge single-frame and grid images according to what the brief actually describes; do not apply a single-character requirement across an entire multi-panel grid when it names one panel.

Score 9-10 for ship-ready work, 7-8 for work with only minor nits, 5-6 for real divergence, and 4 or below for the wrong style, location, or character. The pass threshold is score >= ${JUDGE_PASS_THRESHOLD}.${priorAddendum}`
}

const clipContinuityAxes = [
  'The candidate must show the SAME physical room as the approved scene master; call out matching or mismatching architectural features and fixtures. When no approved scene master exists, assess prompt adherence and available character/prop continuity only.',
  'Furniture and props must remain in the SAME POSITION AND ORIENTATION as the master/setup still: desks, chairs, monitors, and computers must not move, rotate, multiply, or vanish.',
  'Preserve the SAME equipment: computer and monitor models, screen count, and screens on/off as specified in the brief.',
  'Each character must be recognizably THAT character from their portrait reference, with IDENTICAL wardrobe: colors, garments, and accessories.',
  'Check prompt adherence: the described action, framing, and subject must actually occur.'
]

const rubricAxes: Record<JudgeRubricKind, string[]> = {
  'character-sheet': [
    'Match the written character description: concrete features, wardrobe, and named props.',
    'Confirm the layout matches what the brief specifies.',
    'Compare style and tonal character to the style anchor reference.',
    'Check accent-color law compliance.',
    'Fail content copied from the anchor reference itself, including its props or setting leaking into the candidate.'
  ],
  'character-turnaround': [
    'Match the approved portrait identity and the written character description in every visible face.',
    'SIDE CHECK — the documented failure mode is a MIRROR FLIP, and presence is not the measurement: ' +
      'the turnaround rotates toward the character’s left, so from the description list every side-specific ' +
      'feature (a scar, an asymmetric accessory, an eye patch, an off-center prop) and the panels whose facing ' +
      'should show it; record WHICH SIDE it appears on in each of those panels, and fail the sheet when any ' +
      'panel shows the feature present but mirrored to the wrong side — one wrong-side panel is not the same character.',
    'Audit the back-view panel separately: hair colour, length, and texture are most often re-invented there, ' +
      'because the face that anchors the model is hidden.',
    'Confirm the requested turnaround angles and expression panels are present in the specified order and layout.',
    'Keep wardrobe (including colour), proportions, and rendering style consistent across every panel.',
    'Fail merged, duplicated, missing, or mislabeled panels and any captions, labels, numbers, or other text; ' +
      'a legible brand mark on a garment is also a defect.',
    'Use the approved portrait only as an identity reference; do not copy its background or framing into the sheet.'
  ],
  'location-master': [
    'Match the location description and its story function.',
    'Compare style and exposure to the anchor reference.',
    'Confirm geography is readable and internally consistent.',
    'No people may be present unless the brief explicitly excepts that rule.',
    "Allow one accent color at most, covering about 5% of the image, on the brief's named hero object."
  ],
  'coverage-view': [
    'It must be the SAME physical location as the master reference; name specific architectural features, fixtures, and props that match or mismatch.',
    'The camera angle must be a meaningfully different, briefed angle, not a near-identical re-render of the master.',
    'Maintain style continuity with the master.',
    'Fail invented major set pieces that are not present in the master.'
  ],
  'clip-still': clipContinuityAxes,
  'clip-video': [
    ...clipContinuityAxes,
    'Judge consistency ACROSS the candidate frames: props, wardrobe, and layout must not drift between frames. Cite only visible evidence; never claim unseen motion or audio.'
  ],
  'setup-still': [
    "The location must be recognizably the master's location, supported by feature-level visual evidence rather than vibes.",
    'Each character present must be recognizably THAT named character from their character sheet: face, wardrobe, and signature props.',
    'Framing and blocking must match the setup brief: shot size, character arrangement, and geometry.',
    'Maintain style continuity.',
    'The number of characters in frame must exactly match what the brief specifies.'
  ]
}

export function judgeUserPrompt(
  kind: JudgeRubricKind,
  args: {
    brief: string
    referenceRoles: Array<{ revisionId: string; role: string }>
    candidateFrameLabels?: string[]
  }
): string {
  const frameCount = args.candidateFrameLabels?.length ?? 0
  const referenceLines = args.referenceRoles.map(
    ({ revisionId, role }, index) =>
      `- Image ${index + (frameCount || 1) + 1}: ${role} (revision ${revisionId})`
  )
  let imageList =
    referenceLines.length > 0
      ? `Image 1 is the CANDIDATE under review; Images 2..N are APPROVED references.\n${referenceLines.join('\n')}`
      : 'Image 1 is the CANDIDATE under review; there are no approved reference images for this review.'
  if (frameCount > 0) {
    const frames = args
      .candidateFrameLabels!.map((label, index) => `Image ${index + 1} = ${label}`)
      .join(', ')
    imageList = `Images 1..${frameCount} are frames sampled from the CANDIDATE VIDEO, in time order: ${frames}.`
    imageList += referenceLines.length
      ? ` Images ${frameCount + 1}..N are APPROVED references:\n${referenceLines.join('\n')}`
      : ' There are no approved reference images for this review.'
  }

  return `## Brief
${args.brief}

## Image ordering
${imageList}

## ${kind} review axes
${rubricAxes[kind].map((axis) => `- ${axis}`).join('\n')}`
}
