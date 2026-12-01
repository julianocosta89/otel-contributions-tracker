#!/usr/bin/env node
// Fetches GitHub profile company for contributors not covered by gitdm.
// Uses GITHUB_TOKEN or `gh auth token` for authentication.
// Saves incrementally to data/github-companies.json — safe to resume.
//
// Covers contributors from ALL time periods (not just 1y) so that
// contributors active only in 2y/3y/all views also get company data.
// Null entries are re-checked each run so recently-updated profiles are
// picked up on the next weekly refresh.
//
// Lookups are batched through the GraphQL API: one query resolves up to
// BATCH_SIZE logins via aliased `user(login:)` fields and costs ~1 rate-limit
// point, so a full refresh of several thousand handles is ~100 requests
// instead of one REST call per handle.
//
// The script never sleeps past its time budget (MAX_RUNTIME_MIN, default 40):
// if rate limited with a reset beyond the deadline, it saves what it has and
// exits 0 so the workflow can still commit partial progress.

import { execSync } from 'child_process';
import { writeFileSync, readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname  = dirname(fileURLToPath(import.meta.url));
const CACHE_PATH = join(__dirname, '../data/cache.json');
const GITDM_PATH = join(__dirname, '../data/affiliations.json');
const OUT_PATH   = join(__dirname, '../data/github-companies.json');

const BATCH_SIZE  = 100;  // logins per GraphQL query
const DELAY_MS    = 500;  // between queries — keeps us clear of secondary limits
const MAX_RETRIES = 5;
const DEADLINE    = Date.now() + Number(process.env.MAX_RUNTIME_MIN || 40) * 60_000;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function getToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try { return execSync('gh auth token', { encoding: 'utf8' }).trim(); }
  catch { throw new Error('No GitHub token found — set GITHUB_TOKEN or run: gh auth login'); }
}

class OutOfTime extends Error {}

// Wait `ms` unless that would cross the deadline.
async function waitOrBail(ms, why) {
  if (Date.now() + ms > DEADLINE) {
    throw new OutOfTime(`${why} — next attempt in ${Math.ceil(ms / 1000)}s is past the time budget`);
  }
  console.log(`  ${why} — waiting ${Math.ceil(ms / 1000)}s…`);
  await sleep(ms);
}

function normalizeCompany(raw) {
  const s = (raw || '').trim().replace(/^@/, '').trim();
  return s || null;
}

// Returns Map<login, company|null> for every login that resolved definitively
// (found, or NOT_FOUND). Logins that failed for other reasons are omitted so
// they are retried on the next run.
async function fetchBatch(logins, token, attempt = 0) {
  const vars  = Object.fromEntries(logins.map((l, i) => [`l${i}`, l]));
  const decls = logins.map((_, i) => `$l${i}: String!`).join(', ');
  const body  = logins.map((_, i) => `u${i}: user(login: $l${i}) { company }`).join('\n');
  const query = `query(${decls}) {\n${body}\nrateLimit { remaining resetAt }\n}`;

  let res;
  try {
    res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: vars }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    if (attempt >= MAX_RETRIES) throw e;
    await waitOrBail(2 ** attempt * 2000, `Network error (${e.message})`);
    return fetchBatch(logins, token, attempt + 1);
  }

  const json = res.ok ? await res.json().catch(() => null) : null;
  const rateLimited =
    res.status === 403 || res.status === 429 ||
    json?.errors?.some(e => e.type === 'RATE_LIMITED');

  if (rateLimited) {
    if (attempt >= MAX_RETRIES) throw new Error('Rate limited — giving up after retries');
    const retryAfter = Number(res.headers.get('retry-after'));
    const reset      = Number(res.headers.get('x-ratelimit-reset'));
    const wait = retryAfter ? retryAfter * 1000
               : reset      ? reset * 1000 - Date.now() + 2000
               : 60_000;
    await waitOrBail(Math.max(wait, 1000), 'Rate limited');
    return fetchBatch(logins, token, attempt + 1);
  }

  if (!json?.data) {
    if (attempt >= MAX_RETRIES) throw new Error(`GraphQL request failed: HTTP ${res.status}`);
    await waitOrBail(2 ** attempt * 2000, `HTTP ${res.status}`);
    return fetchBatch(logins, token, attempt + 1);
  }

  const notFound = new Set(
    (json.errors || []).filter(e => e.type === 'NOT_FOUND').map(e => e.path?.[0])
  );
  const out = new Map();
  logins.forEach((login, i) => {
    const node = json.data[`u${i}`];
    if (node) out.set(login, normalizeCompany(node.company));
    else if (notFound.has(`u${i}`)) out.set(login, null);
    // else: transient per-field error — leave unset so it is retried next run
  });

  const rl = json.data.rateLimit;
  if (rl && rl.remaining < 10) {
    await waitOrBail(new Date(rl.resetAt).getTime() - Date.now() + 2000, 'Rate limit nearly exhausted');
  }
  return out;
}

async function main() {
  const token     = getToken();
  const cache     = JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
  const gitdm     = JSON.parse(readFileSync(GITDM_PATH, 'utf8'));
  const existing  = existsSync(OUT_PATH) ? JSON.parse(readFileSync(OUT_PATH, 'utf8')) : {};

  // Collect unique contributors across ALL periods so that contributors
  // active only in 2y/3y/all views also get company data.
  const contribMap = new Map(); // primary handle (lowercase) → contributor
  for (const period of Object.values(cache.periods || {})) {
    for (const c of period.contributors?.data ?? []) {
      const primary = (c.githubHandleArray || [])[0]?.toLowerCase();
      if (primary && !contribMap.has(primary)) contribMap.set(primary, c);
    }
  }

  // Fetch: handles never seen, plus previously-null handles (re-check in case
  // the profile now has a company). Nulls stay in the file until overwritten,
  // so an interrupted run never loses data.
  const toFetch = [];
  for (const c of contribMap.values()) {
    const handles = (c.githubHandleArray || []).map(h => h.toLowerCase());
    if (handles.some(h => gitdm[h])) continue;
    if (handles.some(h => existing[h])) continue; // already have a company

    const handle = handles.find(h => !(h in existing)) ?? handles.find(h => existing[h] === null);
    if (handle) toFetch.push(handle);
  }

  const batches = Math.ceil(toFetch.length / BATCH_SIZE);
  console.log(`${toFetch.length} handles to fetch in ${batches} GraphQL batches ` +
              `(${Object.keys(existing).length} already cached, from ${contribMap.size} unique contributors across all periods)`);

  let fetched = 0, found = 0, incomplete = false;
  try {
    for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
      const batch  = toFetch.slice(i, i + BATCH_SIZE);
      const result = await fetchBatch(batch, token);
      for (const [handle, company] of result) {
        if (company && !existing[handle]) {
          found++;
          console.log(`  ${handle} -> ${company}`);
        }
        existing[handle] = company;
      }
      fetched += batch.length;
      writeFileSync(OUT_PATH, JSON.stringify(existing, null, 2));
      console.log(`[${fetched}/${toFetch.length}] saved — ${found} new companies so far`);
      await sleep(DELAY_MS);
    }
  } catch (e) {
    if (!(e instanceof OutOfTime)) throw e;
    incomplete = true;
    console.warn(`::warning::Stopping early: ${e.message}. Remaining handles will be fetched next run.`);
  }

  writeFileSync(OUT_PATH, JSON.stringify(existing, null, 2));
  console.log(`\n${incomplete ? 'Partial run' : 'Done'}. ${found} new companies across ${fetched} handles checked.`);
  console.log(`Saved to ${OUT_PATH}`);
}

main().catch(e => { console.error(e); process.exit(1); });
