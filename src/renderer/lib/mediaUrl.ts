/** falmm-media:// URL minting for renderer media. Range support in the protocol
 *  handler is what makes seeking work — never bypass these with file paths. */

export function mediaUrl(projectId: string, revisionId: string): string {
  return `falmm-media://media/${projectId}/${revisionId}`
}

export function thumbUrl(projectId: string, revisionId: string): string {
  return `falmm-media://thumb/${projectId}/${revisionId}`
}
