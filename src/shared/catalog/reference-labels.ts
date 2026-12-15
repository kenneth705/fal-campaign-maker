// How a family wants reference images addressed INSIDE the prompt.
//
// Reference-to-video endpoints take every image in one array and have no
// dedicated first-frame input, so the prompt is the only way to say "this image
// is the rabbit" or "open on this frame". The token syntax is provider-specific
// and getting it wrong silently degrades the generation — the model simply
// doesn't bind the reference:
//
//   • Seedance documents `@ImageN` but only `#ImageN` works (field-verified
//     2026-08-11), so that stays the default.
//   • MiniMax H3's schema is explicit: reference_image_urls are "referenced in
//     the prompt as Image 1, Image 2, and so on".

export interface ReferenceLabelStyle {
  /** In-prompt token for the Nth image in the upload array (1-based). */
  token: (index: number) => string
  /** In-prompt token for the Nth reference AUDIO clip (1-based). Each family
   *  addresses audio the same way it addresses images: h3's schema says
   *  "Image 1", Seedance's says `@AudioN` alongside the `@ImageN` we know is
   *  really `#ImageN` — so Seedance gets `#AudioN`. UNVERIFIED on audio; the
   *  trailer from voiceReferenceInstruction also names the character outright,
   *  so a mis-bound token degrades rather than breaks. */
  audioToken: (index: number) => string
  /** Appended when a clip's first-frame still is demoted into the array. */
  firstFrameInstruction: (index: number) => string
}

const HASH_IMAGE: ReferenceLabelStyle = {
  token: (index) => `#Image${index}`,
  audioToken: (index) => `#Audio${index}`,
  firstFrameInstruction: (index) => `Start the video on #Image${index} as the exact opening frame.`
}

const ORDINAL_IMAGE: ReferenceLabelStyle = {
  token: (index) => `Image ${index}`,
  audioToken: (index) => `Audio ${index}`,
  firstFrameInstruction: (index) => `Start the video on Image ${index} as the exact opening frame.`
}

const BY_FAMILY_KEY: Record<string, ReferenceLabelStyle> = {
  'minimax-h3': ORDINAL_IMAGE,
  'minimax-h3-lora': ORDINAL_IMAGE,
  'minimax-h3-max': ORDINAL_IMAGE,
  'minimax-h3-max-lora': ORDINAL_IMAGE
}

export function referenceLabelStyle(familyKey: string): ReferenceLabelStyle {
  return BY_FAMILY_KEY[familyKey] ?? HASH_IMAGE
}
