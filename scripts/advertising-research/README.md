# Advertising research collector

The checked-in corpus was extracted from public Ads of the World indexes and campaign pages through the available web reader. This dependency-free Node collector supports later, bounded refreshes and import of accessible public-page text. It never downloads media or stores full articles.

```sh
# Validate the delivered facts and evidence labels; no network.
node scripts/advertising-research/collect.mjs

# Try at most 12 source pages, at least 1.5 seconds apart; no mutation of shipped corpus.
node scripts/advertising-research/collect.mjs --collect --max-pages 12

# Import a local JSON array of {url, text, retrievedAt} from allowed public-page reads.
node scripts/advertising-research/collect.mjs --import-web /absolute/path/pages.json --max-pages 150
```

Default output/cache is `scripts/advertising-research/.cache/` (gitignored). `--output`, `--cache`, `--corpus`, and `--urls` (JSON array of URLs) override paths. Only HTTPS on `www.adsoftheworld.com` is fetched. Direct fetches respect robots rules and stop the host on 401/403/405/429; redirects require manual review. A failed robots read stops collection. Cached success/failure records make repeated runs resumable without repeated page requests. The current host returned 403 for robots, so direct collection was correctly halted; no browser disguise, proxy, CAPTCHA handling, or access bypass was attempted. Use authorized public web/browser reads if available and import their text.

The importer needs the publisher's campaign-metadata paragraph. It fails closed when absent rather than reading metadata from related campaigns. It preserves date precision and can represent multiple agencies as one source credit string. A collector record always starts with `mediaViewed: false`, `videoWatched: false`, and `performanceVerified: false`; close-reading evidence belongs in a separate reviewed-exemplar record.

Raw input text, any reference media, and downloaded/cache files stay uncommitted. The script does not automatically replace the checked-in corpus: review output, deduplicate by source URL, and recompute counts before promoting facts. See [method](../../docs/research/advertising/method.md) for the delivered sample's limitations.
