/**
 * Placement preset catalog (spec §7). Local, versioned seed; campaigns pin the
 * version they chose. Every value was read from the linked primary page on
 * `verified`; fields a page did not state are omitted or marked in `note`.
 *
 * Not seeded: X/Twitter (help.x.com creative-spec pages returned 403/402 on
 * 2026-09-29, so no primary values could be read) and Facebook Reels (no
 * working primary page). Users add those as custom sizes, labelled as such.
 */
import type { PlacementPreset } from './deliverables'
import type { CampaignBrief } from './domain'

export const PLACEMENT_CATALOG_VERSION = 'placements-2026-09-29'

const V = '2026-09-29'
const META_IMG = 'https://www.facebook.com/business/ads-guide/update/image'
const META_VID = 'https://www.facebook.com/business/ads-guide/update/video'
const LI_IMG = 'https://www.linkedin.com/help/linkedin/answer/a426534/single-image-ads-advertising-specifications'
const LI_VID = 'https://www.linkedin.com/help/lms/answer/a424737'
const TT = 'https://ads.tiktok.com/help/article/tiktok-auction-in-feed-ads'
const GD = 'https://support.google.com/google-ads/answer/1722096'
const YT = 'https://support.google.com/youtube/answer/6375112'
const YT_SHORTS = 'https://support.google.com/youtube/answer/10059070'

/** Stories/Reels: ~14% top, 35% bottom, 6% sides free of key content. */
const STORY_SAFE: [number, number, number, number] = [0.14, 0.06, 0.35, 0.06]
/** Design margin where the platform states no safe zone (engineering default). */
const MARGIN: [number, number, number, number] = [0.05, 0.05, 0.05, 0.05]
const MARGIN_NOTE = 'No safe zone stated by the platform; 5% design margin is an engineering default.'

export const PLACEMENT_PRESETS: PlacementPreset[] = [
  // --- Meta -----------------------------------------------------------------
  {
    id: 'meta-fb-feed-image', platform: 'Facebook', placement: 'Feed', label: 'Facebook Feed image 4:5',
    kinds: ['static'], width: 1440, height: 1800, minWidth: 600, minHeight: 750, formats: ['jpg', 'png'],
    maxFileSizeMB: 30, safeArea: MARGIN, status: 'verified',
    source: { url: `${META_IMG}/facebook-feed`, verified: V, note: MARGIN_NOTE }
  },
  {
    id: 'meta-fb-feed-video', platform: 'Facebook', placement: 'Feed', label: 'Facebook Feed video 4:5',
    kinds: ['video'], width: 1440, height: 1800, minWidth: 120, minHeight: 120, formats: ['mp4', 'mov'],
    maxFileSizeMB: 4096, minDurationSec: 1, maxDurationSec: 241 * 60, safeArea: MARGIN, status: 'verified',
    source: { url: `${META_VID}/facebook-feed`, verified: V, note: MARGIN_NOTE }
  },
  {
    id: 'meta-ig-feed-image', platform: 'Instagram', placement: 'Feed', label: 'Instagram Feed image 4:5',
    kinds: ['static'], width: 1440, height: 1800, minWidth: 500, formats: ['jpg', 'png'],
    maxFileSizeMB: 30, safeArea: MARGIN, status: 'verified',
    source: { url: `${META_IMG}/instagram-feed`, verified: V, note: `Ratio range 4:5 to 1.91:1 (1% tolerance). ${MARGIN_NOTE}` }
  },
  {
    id: 'meta-ig-feed-square', platform: 'Instagram', placement: 'Feed', label: 'Instagram Feed image 1:1',
    kinds: ['static'], width: 1440, height: 1440, minWidth: 500, formats: ['jpg', 'png'],
    maxFileSizeMB: 30, safeArea: MARGIN, status: 'verified',
    source: { url: `${META_IMG}/instagram-feed`, verified: '2026-10-01', note: `1:1 sits inside Meta's stated 4:5 to 1.91:1 range. ${MARGIN_NOTE}` }
  },
  {
    id: 'meta-ig-feed-video', platform: 'Instagram', placement: 'Feed', label: 'Instagram Feed video 9:16',
    kinds: ['video'], width: 1080, height: 1920, minWidth: 250, formats: ['mp4', 'mov'],
    maxFileSizeMB: 4096, minDurationSec: 1, maxDurationSec: 3600, safeArea: MARGIN, status: 'verified',
    source: { url: `${META_VID}/instagram-feed`, verified: V, note: MARGIN_NOTE }
  },
  {
    id: 'meta-ig-stories-image', platform: 'Instagram', placement: 'Stories', label: 'Instagram Stories image 9:16',
    kinds: ['static'], width: 1440, height: 2560, minWidth: 500, formats: ['jpg', 'png'],
    maxFileSizeMB: 30, safeArea: STORY_SAFE, status: 'verified',
    source: { url: `${META_IMG}/instagram-story`, verified: V }
  },
  {
    id: 'meta-ig-stories-video', platform: 'Instagram', placement: 'Stories', label: 'Instagram Stories video 9:16',
    kinds: ['video'], width: 1440, height: 2560, minWidth: 250, formats: ['mp4', 'mov'],
    maxFileSizeMB: 4096, minDurationSec: 1, maxDurationSec: 3600, safeArea: STORY_SAFE, status: 'verified',
    source: { url: `${META_VID}/instagram-story`, verified: V }
  },
  {
    id: 'meta-ig-reels-image', platform: 'Instagram', placement: 'Reels', label: 'Instagram Reels image 9:16',
    kinds: ['static'], width: 1440, height: 2560, minWidth: 500, formats: ['jpg', 'png'],
    maxFileSizeMB: 30, safeArea: STORY_SAFE, status: 'verified',
    source: { url: `${META_IMG}/instagram-reels`, verified: V }
  },
  {
    id: 'meta-ig-reels-video', platform: 'Instagram', placement: 'Reels', label: 'Instagram Reels video 9:16',
    kinds: ['video'], width: 1440, height: 2560, minWidth: 250, formats: ['mp4', 'mov'],
    maxFileSizeMB: 4096, maxDurationSec: 15 * 60, safeArea: STORY_SAFE, status: 'verified',
    source: { url: `${META_VID}/instagram-reels`, verified: V, note: 'Min width 500px for ads ≥30s.' }
  },
  {
    id: 'meta-fb-stories-image', platform: 'Facebook', placement: 'Stories', label: 'Facebook Stories image 9:16',
    kinds: ['static'], width: 1440, height: 2560, minWidth: 500, formats: ['jpg', 'png'],
    maxFileSizeMB: 30, safeArea: STORY_SAFE, status: 'verified',
    source: { url: `${META_IMG}/facebook-story`, verified: V }
  },
  {
    id: 'meta-fb-stories-video', platform: 'Facebook', placement: 'Stories', label: 'Facebook Stories video 9:16',
    kinds: ['video'], width: 1440, height: 2560, minWidth: 250, formats: ['mp4', 'mov'],
    maxFileSizeMB: 4096, minDurationSec: 1, maxDurationSec: 180, safeArea: [0.14, 0.06, 0.2, 0.06], status: 'verified',
    source: {
      url: `${META_VID}/facebook-story`, verified: V,
      note: 'This page states 20% bottom; Instagram Stories/Reels pages state 35%. Kept as published. ≤15s plays whole.'
    }
  },
  // --- LinkedIn ---------------------------------------------------------------
  {
    id: 'li-image-square', platform: 'LinkedIn', placement: 'Single image', label: 'LinkedIn image 1:1',
    kinds: ['static'], width: 1200, height: 1200, formats: ['jpg', 'png'], safeArea: MARGIN, status: 'verified',
    source: { url: LI_IMG, verified: V, note: MARGIN_NOTE }
  },
  {
    id: 'li-image-landscape', platform: 'LinkedIn', placement: 'Single image', label: 'LinkedIn image 1.91:1',
    kinds: ['static'], width: 1200, height: 628, formats: ['jpg', 'png'], safeArea: MARGIN, status: 'verified',
    source: { url: LI_IMG, verified: V, note: MARGIN_NOTE }
  },
  {
    id: 'li-image-portrait', platform: 'LinkedIn', placement: 'Single image', label: 'LinkedIn image 4:5',
    kinds: ['static'], width: 720, height: 900, formats: ['jpg', 'png'], safeArea: MARGIN, status: 'verified',
    source: { url: LI_IMG, verified: V, note: MARGIN_NOTE }
  },
  {
    id: 'li-video-landscape', platform: 'LinkedIn', placement: 'Video', label: 'LinkedIn video 16:9',
    kinds: ['video'], width: 1920, height: 1080, minWidth: 640, minHeight: 360, formats: ['mp4'],
    maxFileSizeMB: 500, minDurationSec: 3, maxDurationSec: 1800, safeArea: MARGIN, status: 'verified',
    source: { url: LI_VID, verified: V, note: `Frame rate below 30fps; 15–30s recommended. ${MARGIN_NOTE}` }
  },
  {
    id: 'li-video-vertical', platform: 'LinkedIn', placement: 'Video', label: 'LinkedIn video 9:16',
    kinds: ['video'], width: 720, height: 1280, minWidth: 360, minHeight: 640, formats: ['mp4'],
    maxFileSizeMB: 500, minDurationSec: 3, maxDurationSec: 1800, safeArea: MARGIN, status: 'verified',
    source: { url: LI_VID, verified: V, note: `Max 1080×1920. ${MARGIN_NOTE}` }
  },
  // --- YouTube (added 2026-10-01: briefs name YouTube and it had no preset) ----
  {
    id: 'yt-video-landscape', platform: 'YouTube', placement: 'Video', label: 'YouTube video 16:9',
    kinds: ['video'], width: 1920, height: 1080, minWidth: 1280, minHeight: 720, formats: ['mp4'],
    maxDurationSec: 180, safeArea: MARGIN, status: 'partial',
    source: { url: YT, verified: '2026-10-01', note: `YouTube's recommended 16:9 upload size; ad length limits depend on the ad format (check in Google Ads). ${MARGIN_NOTE}` }
  },
  {
    id: 'yt-shorts-vertical', platform: 'YouTube', placement: 'Shorts', label: 'YouTube Shorts 9:16',
    kinds: ['video'], width: 1080, height: 1920, minWidth: 540, minHeight: 960, formats: ['mp4'],
    maxDurationSec: 60, safeArea: STORY_SAFE, status: 'partial',
    source: { url: YT_SHORTS, verified: '2026-10-01', note: 'Vertical 9:16; Shorts UI insets are an engineering default (same as Stories).' }
  },
  // --- TikTok -----------------------------------------------------------------
  {
    id: 'tt-infeed-vertical', platform: 'TikTok', placement: 'In-feed', label: 'TikTok in-feed 9:16',
    kinds: ['video'], width: 1080, height: 1920, minWidth: 540, minHeight: 960,
    formats: ['mp4', 'mov'], maxFileSizeMB: 500, maxDurationSec: 600,
    safeArea: [0.14, 0.12, 0.3, 0.06], status: 'partial',
    source: {
      url: TT, verified: V,
      note: 'TikTok states 9:16 recommended and ≥540×960 minimum; 1080×1920 is our production size. Safe zone "varies" (no number published) — insets are an engineering default; verify with TikTok templates.'
    }
  },
  {
    id: 'tt-infeed-square', platform: 'TikTok', placement: 'In-feed', label: 'TikTok in-feed 1:1',
    kinds: ['video'], width: 1080, height: 1080, minWidth: 640, minHeight: 640,
    formats: ['mp4', 'mov'], maxFileSizeMB: 500, maxDurationSec: 600, safeArea: MARGIN, status: 'partial',
    source: { url: TT, verified: V, note: 'Minimum 640×640 stated; 1080×1080 is our production size.' }
  },
  // --- Google Display (uploaded image ads) -----------------------------------
  ...(
    [
      [300, 250, 'Medium rectangle'],
      [336, 280, 'Large rectangle'],
      [728, 90, 'Leaderboard'],
      [970, 250, 'Billboard'],
      [320, 50, 'Mobile banner'],
      [160, 600, 'Wide skyscraper'],
      [300, 600, 'Half page']
    ] as const
  ).map(([w, h, name]): PlacementPreset => ({
    id: `gd-${w}x${h}`, platform: 'Google Display', placement: name, label: `${name} ${w}×${h}`,
    kinds: ['static'], width: w, height: h, formats: ['jpg', 'png', 'gif'], maxFileSizeMB: 0.15,
    safeArea: [0.06, 0.04, 0.06, 0.04], status: 'verified',
    source: { url: GD, verified: V, note: '150 KB maximum per file. Margins are an engineering default.' }
  }))
]

export function findPreset(id: string): PlacementPreset | undefined {
  return PLACEMENT_PRESETS.find((p) => p.id === id)
}

/** Fill named placements only when extraction has not already selected sizes. */
export function fillPlacementPresetIds(brief: CampaignBrief): CampaignBrief {
  const kinds = [brief.wantsStatic === true ? 'static' : null, brief.wantsVideo === true ? 'video' : null]
    .filter((kind): kind is 'static' | 'video' => kind !== null)
  if (!kinds.length) return brief

  const normalize = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const looselyMatches = (provided: string, catalog: string): boolean => {
    const a = normalize(provided)
    const b = normalize(catalog)
    return !!a && !!b && (a.includes(b) || b.includes(a))
  }

  return {
    ...brief,
    channels: brief.channels.map((channel) => {
      if (channel.presetIds.length) return channel
      const name = `${channel.platform} ${channel.placement ?? ''}`
      const presetIds = PLACEMENT_PRESETS.filter((preset) =>
        looselyMatches(channel.platform, preset.platform) &&
        looselyMatches(channel.placement || name, preset.placement) &&
        preset.kinds.some((kind) => kinds.includes(kind))
      ).map((preset) => preset.id)
      if (!presetIds.length && !channel.placement?.trim()) {
        // Platform only ("YouTube"): its primary preset per wanted kind.
        const primary = kinds.flatMap((kind) => PLACEMENT_PRESETS.find((p) => looselyMatches(channel.platform, p.platform) && p.kinds.includes(kind))?.id ?? [])
        return primary.length ? { ...channel, presetIds: [...new Set(primary)] } : channel
      }
      return presetIds.length ? { ...channel, presetIds } : channel
    })
  }
}

/** Custom user size — labelled as such, never passed off as a platform spec. */
export function customPreset(opts: {
  platform: string
  placement: string
  kind: 'static' | 'video'
  width: number
  height: number
}): PlacementPreset {
  return {
    id: `custom-${opts.kind}-${opts.width}x${opts.height}`,
    platform: opts.platform,
    placement: opts.placement,
    label: `${opts.platform} ${opts.placement} ${opts.width}×${opts.height} (custom)`,
    kinds: [opts.kind],
    width: opts.width,
    height: opts.height,
    formats: opts.kind === 'static' ? ['png', 'jpg'] : ['mp4'],
    safeArea: MARGIN,
    status: 'custom',
    source: { url: '', verified: '', note: 'User-entered custom size; not from a platform specification.' }
  }
}
