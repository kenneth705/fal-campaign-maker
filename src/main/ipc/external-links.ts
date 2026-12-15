export const EXTERNAL_LINK_ALLOWLIST = ['https://fal.ai', 'https://github.com']

export function isAllowedExternalUrl(url: string): boolean {
  return EXTERNAL_LINK_ALLOWLIST.some((prefix) => url === prefix || url.startsWith(`${prefix}/`))
}
