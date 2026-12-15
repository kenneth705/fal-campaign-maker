#!/usr/bin/env node
// Facts-only AOTW collector. Node 20+, no dependencies, no login or block evasion.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const corpusPath = path.resolve(arg('--corpus', path.join(root, 'docs/research/advertising/corpus.json')));
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const writeJson = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n'); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const UA = 'CampaignMakerResearch/1.0 (public campaign metadata; no media downloads)';
const allowedHost = 'www.adsoftheworld.com';

export function extractPage(url, raw, retrievedAt = new Date().toISOString()) {
  const text = raw.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ')
    .replace(/L\d+:\s?/g, '').replace(/cite\d+†([^]+)/g, '$1').split('## Related Campaigns')[0];
  const s = text.match(/This (?:NSFW )?(professional|student|self-promo|spec) campaign titled ['‘]([\s\S]*?)['’] was published (?:in ([\s\S]*?) in ([A-Za-z]+), (\d{4})|on ([A-Za-z]+ \d{1,2}, \d{4}))\./);
  if (!s) throw new Error('Campaign metadata statement absent; do not infer metadata from navigation or related campaigns.');
  const metadata = text.slice(s.index).split(/Credits|Categories|Related Campaigns/)[0];
  const brand = metadata.match(/It was created for the brands?: ([\s\S]*?)(?:, by (?:ad agenc|school)|\. This)/)?.[1]?.trim() ?? null;
  const agency = metadata.match(/, by ad agenc(?:y|ies): ([\s\S]*?)\. This/)?.[1]?.trim();
  const mediums = metadata.match(/This ([^.]+?) medi(?:a|um) campaign (?:is related|contains)/)?.[1]?.split(/, and | and |, /) ?? [];
  return { id: `aotw-${new URL(url).pathname.split('/').pop()}`, title: s[2].trim(), brand,
    agencies: agency ? [agency] : [], school: null, sourceUrl: url, source: 'Ads of the World',
    sourceClass: s[1], country: s[3] ?? null, publishedAt: s[6] ?? `${s[4]} ${s[5]}`,
    mediums, assetCount: Number(metadata.match(/contains (\d+) media assets?/)?.[1]) || null,
    evidenceLevel: 'page-read', mediaViewed: false, videoWatched: false, performanceVerified: false,
    mediaUrls: [], retrievedAt, provenance: { method: 'public page metadata extraction', sourceUrl: url, retrievedAt },
    selection: 'breadth-sample; not an endorsement or performance ranking' };
}

function validate(corpus) {
  const errors = [], seen = new Set();
  for (const r of corpus.records) {
    if (seen.has(r.sourceUrl)) errors.push(`Duplicate source URL: ${r.sourceUrl}`);
    seen.add(r.sourceUrl);
    if (!r.id || !r.title || !r.retrievedAt || !r.provenance?.sourceUrl) errors.push(`Missing provenance: ${r.id}`);
    if (new URL(r.sourceUrl).hostname !== allowedHost) errors.push(`Unexpected source: ${r.id}`);
    if (!['page-read', 'index-only'].includes(r.evidenceLevel)) errors.push(`Unknown evidence level: ${r.id}`);
    if (r.videoWatched || r.mediaViewed || r.performanceVerified) errors.push(`Collector must not infer media review/performance: ${r.id}`);
    if (r.evidenceLevel === 'page-read' && (!r.publishedAt || !r.sourceClass || !r.mediums.length)) errors.push(`Incomplete campaign metadata: ${r.id}`);
  }
  if (corpus.counts.campaigns !== corpus.records.length) errors.push('Campaign count mismatch');
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(JSON.stringify({ valid: true, records: corpus.records.length, evidenceLevels: corpus.records.reduce((a, r) => ({ ...a, [r.evidenceLevel]: (a[r.evidenceLevel] ?? 0) + 1 }), {}) }));
}

// RFC-style wildcard path matching for rules in robots.txt's public '*' group.
function robotsAllows(robots, url) {
  let agents = [], rules = [], seenRules = false;
  const all = [];
  for (const line of robots.split(/\r?\n/)) {
    const clean = line.split('#')[0].trim(), split = clean.indexOf(':');
    if (split < 0) continue;
    const key = clean.slice(0, split).trim().toLowerCase(), value = clean.slice(split + 1).trim();
    if (key === 'user-agent') {
      if (seenRules) { all.push({ agents, rules }); agents = []; rules = []; seenRules = false; }
      agents.push(value.toLowerCase());
    } else if (key === 'allow' || key === 'disallow') { rules.push({ allow: key === 'allow', value }); seenRules = true; }
  }
  all.push({ agents, rules });
  const matching = all.filter(g => g.agents.some(a => a !== '*' && UA.toLowerCase().startsWith(a)));
  const groups = matching.length ? matching : all.filter(g => g.agents.includes('*'));
  const target = new URL(url).pathname + new URL(url).search;
  const applicable = groups.flatMap(g => g.rules).filter(r => r.value && new RegExp('^' + r.value.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$')).test(target));
  applicable.sort((a, b) => b.value.length - a.value.length || Number(b.allow) - Number(a.allow));
  return !applicable.length || applicable[0].allow;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,text/plain' }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
  if (res.status >= 300 && res.status < 400) throw new Error(`HTTP ${res.status}: redirects require manual review`);
  if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
  if (Number(res.headers.get('content-length')) > 2_000_000) throw new Error('Page exceeds 2 MB limit');
  const reader = res.body.getReader(); let total = 0; const chunks = [];
  while (true) { const { value, done } = await reader.read(); if (done) break; total += value.byteLength; if (total > 2_000_000) { await reader.cancel(); throw new Error('Page exceeds 2 MB limit'); } chunks.push(value); }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const corpus = await readJson(corpusPath);
  if (!args.includes('--collect') && !args.includes('--import-web')) { validate(corpus); return; }
  const output = path.resolve(arg('--output', path.join(here, '.cache', 'collected.json')));
  const failures = [], records = [], maxPages = Math.min(150, Math.max(1, Number(arg('--max-pages', '12'))));
  if (args.includes('--import-web')) {
    // Input is a local JSON array of {url,text,retrievedAt}; raw text stays uncommitted.
    const pages = await readJson(path.resolve(arg('--import-web')));
    for (const p of pages.slice(0, maxPages)) {
      try { if (new URL(p.url).hostname !== allowedHost) throw new Error('Source not allowlisted'); records.push(extractPage(p.url, p.text, p.retrievedAt)); }
      catch (e) { failures.push({ url: p.url, error: e.message }); }
    }
  } else {
    const wait = Math.max(1500, Number(arg('--delay-ms', '1500')));
    const cache = path.resolve(arg('--cache', path.join(here, '.cache', 'pages')));
    let robots = null, stopped = null;
    try { robots = await fetchText(`https://${allowedHost}/robots.txt`); }
    catch (e) { if (e.status === 404) robots = ''; else stopped = `Robots access unavailable: ${e.message}`; }
    const seeds = args.includes('--urls') ? await readJson(path.resolve(arg('--urls'))) : corpus.records.map(r => r.sourceUrl);
    for (const url of [...new Set(seeds)].slice(0, maxPages)) {
      const key = crypto.createHash('sha256').update(url).digest('hex');
      const file = path.join(cache, key + '.json');
      try {
        const old = await readJson(file); if (old.record) records.push(old.record); else failures.push(old.failure); continue;
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (stopped) { failures.push({ url, error: stopped, skipped: true }); continue; }
      if (new URL(url).hostname !== allowedHost || new URL(url).protocol !== 'https:') { failures.push({ url, error: 'Source not allowlisted' }); continue; }
      if (!robotsAllows(robots, url)) { failures.push({ url, error: 'robots.txt disallows this path' }); continue; }
      await delay(wait);
      try { const record = extractPage(url, await fetchText(url)); records.push(record); await writeJson(file, { record }); }
      catch (e) {
        const failure = { url, error: e.message, retrievedAt: new Date().toISOString() }; failures.push(failure); await writeJson(file, { failure });
        if ([401, 403, 405, 429].includes(e.status)) stopped = `Host access stopped after ${e.message}; no evasion/retries`;
      }
    }
  }
  await writeJson(output, { schemaVersion: 'campaign-maker.advertising-collection.v1', records, failures });
  console.log(JSON.stringify({ output, records: records.length, failures: failures.length }));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
