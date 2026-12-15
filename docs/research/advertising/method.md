# Advertising research corpus — 30 September 2026

[corpus.json](corpus.json) contains **150 distinct campaign records** extracted from public Ads of the World indexes and individual campaign pages. **148** have full publisher metadata; **2** retain index evidence only because subsequent page reads timed out. **148** are explicitly labeled professional by the publisher; the remaining two are unclassified. Five observed student entries were excluded. There are 142 distinct known brand labels; unknown brands, agencies, countries and dates remain empty rather than inferred.

The medium counts overlap because campaigns can contain several formats: **71 Film, 54 Print, 58 Digital, 23 OOH Outdoor**, plus Content, Design, Integrated, Experiential, Static Images, 360° and Audio. These are campaign classifications, not counts of downloaded or reviewed creative assets. The corpus collector visually inspected **zero** images and watched **zero** films; close-reading evidence is maintained separately.

## Source choices

| Source | Recommended use | What was accessible in this run |
| --- | --- | --- |
| [Ads of the World: Print](https://www.adsoftheworld.com/medium_types/print), [Film](https://www.adsoftheworld.com/medium_types/film), [Outdoor](https://www.adsoftheworld.com/medium_types/outdoor), [Digital](https://www.adsoftheworld.com/medium_types/digital) | Broad campaign discovery with brand, creator, medium and publication context | Public indexes and 148 full campaign metadata reads through the web reader. Direct HTTP routes returned 405/403; normal public browser/web access was used without access bypass. |
| [Bestads: Print selections](https://www.bestadsontv.com/best/print), [TV selections](https://www.bestadsontv.com/best/tv) | Curated shortlist before studying individual ads; useful counterweight to latest-submission feeds | Public selections and [submission/judging method](https://bestadsontv.com/submit/form.php) were readable. A guest judge selects weekly work. The site advertises membership for full archive and downloads; those were not used. |
| [D&AD: Follow the Arches](https://www.dandad.org/work/d-ad-awards-archive/follow-the-arches), [Gorilla](https://www.dandad.org/work/d-ad-awards-archive/gorilla-3) | Award context and deliberate craft study, including older campaigns | Public award metadata was readable. The Gorilla award-page player asks users to log in; no attempt was made to bypass that requirement. |
| [D&AD: Cadbury Gorilla case study](https://www.dandad.org/insights/awards/cadbury-gorilla-case-study-insights) | Brief-to-concept reasoning: creating the feeling associated with a product rather than listing its attributes | Public article read; a useful historical study route outside the 150-record recent sample. Source-reported results are not independently verified performance evidence. |
| [ADCC: Follow the Arches](https://theadcc.ca/archive/follow-the-arches-next-exit-on-your-right-just-missed-us_2018_silver_posters-campaign) | Independent credit/category cross-check for the cropped-logo wayfinding campaign | Public award entry found, with Cossette and McDonald's Restaurants of Canada credits. |

## Collection and evidence

1. Read first-page medium indexes and record public campaign links. Index membership determines discovery context, not quality or performance.
2. Open campaign pages in small, bounded batches, with a 1.2-second pause between calls. Initial batches of eight were reduced to four or three because the reader sometimes truncated later pages.
3. Extract the publisher's metadata statement: campaign title, brand, agency, professional/student classification, country label, publication month/date, medium and asset count. Do not save the article body. Retain the publisher's date precision; publication and retrieval dates are separate.
4. Deduplicate by canonical campaign URL. Reopen partial results when possible. Track failures, recovered fetches and excluded student work in [access-manifest.json](access-manifest.json).
5. Keep media viewing, video watching, performance verification and human approval separate. A page read supplies none of these. Public media URLs were not exposed by this collector's text route, so `mediaUrls` stays empty. The source page remains the discovery link.

This is a **breadth sample with recency and archive-selection bias**, not a ranked list of the world's best ads. The professional label is the publisher's classification, not independent verification that a brand approved or ran the work. Some pages include artist, production or speculative AI work; verify the actual execution before using it as a benchmark. Award-winning work also reflects the award's criteria, which may differ from the campaign objective or a small mobile placement.

## Candidate study routes

These links identify material worth inspecting next; the collector makes no visual-quality judgment from metadata alone.

| Format | Campaign / source route | Useful research question |
| --- | --- | --- |
| Print / OOH | [Alimiau — Unpaid Cats](https://www.adsoftheworld.com/campaigns/unpaid-cats-bc97a40c-9804-4ded-acb6-0ba16d4af33c) | How does the same conceptual device form a coherent series? |
| Print / Digital | [Gatorade — Sweat is the formula](https://www.adsoftheworld.com/campaigns/sweat-is-the-formula) | How is a benefit translated into an ownable visual relationship? |
| Print / Digital / OOH | [UNHCR — Dignity Without Delay](https://www.adsoftheworld.com/campaigns/dignity-without-delay-be8d0be3-c4fe-44e1-8144-30145a2558e0) | What changes across placements while preserving one proposition? |
| Print | [HSBC — Proud to Support Small Businesses](https://www.adsoftheworld.com/campaigns/proud-to-support-small-businesses) | Can a corporate brand establish specificity and human scale? |
| Film | [DuckDuckGo — Prying Eyes](https://www.adsoftheworld.com/campaigns/campaign-spotlights-the-tension-between-private-ai-conversations-and-the-ever-watchful-eye-of-online-tracking) | How does an invisible product concern become visible drama? |
| Film | [Hornbach — A Movie Camera made with HORNBACH](https://www.adsoftheworld.com/campaigns/a-movie-camera-made-with-hornbach) | Can making or demonstration itself carry the product argument? |
| Film | [HOKA — One Day I Started to See Birds](https://www.adsoftheworld.com/campaigns/one-day-i-started-to-see-birds) | How do film imagery and brand promise connect without feature-list copy? |
| Film / Integrated / OOH | [London Philharmonic Orchestra — The Power of Listening](https://www.adsoftheworld.com/campaigns/the-power-of-listening) | What is lost when a sound-dependent idea moves to a static or muted placement? |
| Historical film | [Official ANDY Awards entry — The Epic Split](https://vimeo.com/93528620) | How does a product demonstration become the central spectacle? Metadata found; film not watched by this collector. |

## Reproduction and verification

Use [the collector instructions](../../../scripts/advertising-research/README.md). `node scripts/advertising-research/collect.mjs` validates IDs, unique URLs, provenance, evidence levels and required page metadata without network access. The shipped 150-record corpus passes. The public-text importer was verified with an actual Cargo cap metadata paragraph plus a missing-metadata rejection. A two-seed direct-network run correctly stopped at the host's robots.txt HTTP 403 and wrote skipped-request failures. It did not overwrite the corpus.

No third-party image/video binaries, raw articles, credentials or tracking URLs are committed by this research work. The collector's cache is ignored. The data can support source discovery and scoped reference selection; visual design rules must be grounded in separate actual creative inspection and the project's intended audience, message and placements.
