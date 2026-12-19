#!/usr/bin/env node
// Market data fetcher for the Markets page of the site.
//
//   node scripts/market-data.mjs <outDir>        (needs MARKET_API_KEY and FRED_API_KEY in the environment)
//
// Sources: end-of-day prices through two documented REST APIs, each with a free API key kept as a
// GitHub Actions secret:
//   - Massive (formerly Polygon.io), MARKET_API_KEY: the Nasdaq-100 and the ETFs. Its free plan does
//     not include the S&P 500, Dow, Russell or VIX indices (HTTP 403 "not entitled").
//   - FRED, the Federal Reserve Bank of St. Louis, FRED_API_KEY: the S&P 500, Dow Jones and VIX.
// Cboe's public quote CDN, which this script used before, now answers 403 to every request from
// GitHub's servers. Prices are daily closes: the page says so, and its 1-day and 5-day views (which
// need intraday data) disappear on their own.
//
// Files written to <outDir>:
//
//   live.json      ticker quotes (latest close vs the one before) and which assets the chart can switch to
//   history.json   S&P 500 daily closes since 1975, plus 30-day sparklines for the ticker
//   hist-<id>.json daily closes for the other assets (chart switcher + compare mode)
//   sessions.json  empty: kept so that older copies of the page see "no intraday sessions"
//
// Older history (from Cboe, back to 1975) is kept as it is. Each run only appends the days that
// are newer than the last stored one, so a missed day is filled in by the next run.
//
// The GitHub Action in .github/workflows/market-data.yml runs this after each US close and
// publishes <outDir> to the `data` branch, which the site reads.
//
// Principles: never write fabricated data, never replace good data with worse data (a close that
// jumps more than 35% overnight is treated as a unit mix-up and ignored). If a request fails the
// previous value is kept and the page shows its real timestamp. A run that cannot reach any data,
// or whose S&P 500 data is more than a few days old, reports a problem so the workflow fails loudly.

import { mkdir, readFile, writeFile, appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = (process.env.MARKET_API_BASE || 'https://api.massive.com').replace(/\/+$/, '');
const FRED_BASE = (process.env.FRED_API_BASE || 'https://api.stlouisfed.org').replace(/\/+$/, '');
const SOURCE = 'massive+fred';
const START_DAYS = 70; // first fetch of a series that is only used for its quote and sparkline
const FIRST_HISTORY_DAYS = 700; // first fetch of a series that has no stored history: about two years, what Massive's free plan keeps
const OVERLAP_DAYS = 10; // re-read this many days before the last stored close
const MAX_JUMP = 0.35; // largest believable overnight change of a close
const STALE_AFTER_DAYS = 6; // S&P 500 data older than this is a problem, not a long weekend

export const SYMBOLS = [
  { id: 'spx', ticker: 'I:SPX', name: 'S&P 500', digits: 2, src: 'fred', series: 'SP500' },
  { id: 'ndx', ticker: 'I:NDX', name: 'Nasdaq-100', digits: 2, noHistory: true },
  { id: 'dji', ticker: 'I:DJI', name: 'Dow Jones', digits: 0, src: 'fred', series: 'DJIA' },
  { id: 'iwm', ticker: 'IWM', name: 'Russell 2000 · IWM', digits: 2 },
  { id: 'vix', ticker: 'I:VIX', name: 'VIX', digits: 2, invert: true, src: 'fred', series: 'VIXCLS' },
  { id: 'gld', ticker: 'GLD', name: 'Gold · GLD', digits: 2 },
  { id: 'tlt', ticker: 'TLT', name: '20Y Treasuries · TLT', digits: 2 },
  { id: 'ibit', ticker: 'IBIT', name: 'Bitcoin · IBIT', digits: 2 },
  { id: 'ezu', ticker: 'EZU', name: 'Eurozone · EZU', digits: 2 },
  { id: 'ewp', ticker: 'EWP', name: 'Spain · EWP', digits: 2 },
];

// files of assets that are no longer tracked (the Russell 2000 index is not on the free plan; its ETF replaced it): removed on the next run
const RETIRED_FILES = ['hist-rut.json'];

export const tuning = { retryMs: 1500, paceMs: 12_500, rateWaitMs: 20_000 }; // free plan: 5 requests a minute; tests set these to 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const round = (x, d = 2) => (isNum(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const DAY = 86_400_000;
const dayNum = (y, m, d) => Math.floor(Date.UTC(y, m - 1, d) / DAY);
const dayToIso = (n) => new Date(n * DAY).toISOString().slice(0, 10);
const isoToDay = (s) => dayNum(+s.slice(0, 4), +s.slice(5, 7), +s.slice(8, 10));

// ---------------------------------------------------------------- time (America/New_York)

const NY = 'America/New_York';
function tzOffsetMs(utcMs) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: NY, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs;
}

/** 'YYYY-MM-DDTHH:MM:SS' wall-clock time in New York -> epoch seconds (DST-aware). */
export function etToEpoch(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s));
  if (!m) throw new Error(`Bad ET timestamp: ${s}`);
  const [Y, M, D, h, mi] = m.slice(1, 6).map(Number);
  const sec = Number(m[6] || 0);
  const wall = Date.UTC(Y, M - 1, D, h, mi, sec);
  let guess = wall - tzOffsetMs(wall);
  guess = wall - tzOffsetMs(guess); // second pass settles the DST edge cases
  return Math.floor(guess / 1000);
}

/** Today's date and hour in New York. */
export function etNow(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: NY, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }).formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour };
}

// ---------------------------------------------------------------- HTTP

/**
 * One GET with retries. A refused request (400/401/403) is final and reports the provider's own message; 429 waits and retries.
 * Neither the URL nor the key is ever put in an error message or a log line.
 */
async function http(url, headers, parse, { tries = 3 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'julen-beltran-site-data/2.0 (+https://github.com/xulenn/Julen-Beltran)', ...headers }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 429) { lastErr = new Error('HTTP 429 (rate limit)'); await sleep(tuning.rateWaitMs); continue; }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        const body = await res.json().catch(() => ({}));
        throw Object.assign(new Error(`HTTP ${res.status}: ${body.message || body.error_message || body.error || 'the key was refused or the plan does not include this series'}`), { fatal: true });
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parse(await res.json());
    } catch (err) {
      lastErr = err;
      if (err.fatal) break;
      await sleep(tuning.retryMs * (i + 1));
    }
  }
  throw lastErr;
}

/** Daily bars for one asset between two ISO dates (inclusive), from the provider that carries it. The key travels in a header (Massive) or in FRED's documented api_key parameter, never in a log. */
function getDaily(def, from, to, env) {
  if (def.src === 'fred') {
    if (!env.FRED_API_KEY) throw new Error('FRED_API_KEY is not set (repository secret FRED_API_KEY)');
    const q = new URLSearchParams({ series_id: def.series, api_key: env.FRED_API_KEY, file_type: 'json', observation_start: from, observation_end: to, sort_order: 'asc' });
    return http(`${FRED_BASE}/fred/series/observations?${q}`, {}, parseFred);
  }
  if (!env.MARKET_API_KEY) throw new Error('MARKET_API_KEY is not set (repository secret MARKET_API_KEY)');
  return http(`${BASE}/v2/aggs/ticker/${def.ticker}/range/1/day/${from}/${to}?adjusted=true&sort=asc&limit=5000`, { authorization: `Bearer ${env.MARKET_API_KEY}` }, parseAggs);
}

// ---------------------------------------------------------------- parsers (pure, unit-tested)

/** Aggregates response -> { d: day numbers[], c: closes[] } (ascending, positive closes only). An empty range is fine. */
export function parseAggs(json) {
  if (!json || typeof json !== 'object') throw new Error('Empty response');
  if (json.status === 'ERROR' || json.status === 'NOT_AUTHORIZED') throw new Error(String(json.message || json.error || `status ${json.status}`));
  const rows = Array.isArray(json.results) ? json.results : [];
  const d = [];
  const c = [];
  for (const r of rows) {
    const t = Number(r?.t);
    const close = Number(r?.c);
    if (!Number.isFinite(t) || !Number.isFinite(close) || close <= 0) continue;
    // a daily bar is stamped at the start of its New York day; +12 h lands on the right calendar date whichever way it is stamped
    const day = Math.floor((t + 12 * 3_600_000) / DAY);
    if (d.length && day <= d[d.length - 1]) continue;
    d.push(day);
    c.push(close);
  }
  return { d, c };
}

/** FRED observations -> { d, c }. Holidays come as "." (no value) and are skipped. An empty range is fine. */
export function parseFred(json) {
  if (!json || typeof json !== 'object') throw new Error('Empty response');
  if (json.error_message) throw new Error(String(json.error_message));
  const rows = Array.isArray(json.observations) ? json.observations : [];
  const d = [];
  const c = [];
  for (const r of rows) {
    const close = Number(r?.value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r?.date)) || !Number.isFinite(close) || close <= 0 || r.value === '.') continue;
    const day = isoToDay(r.date);
    if (d.length && day <= d[d.length - 1]) continue;
    d.push(day);
    c.push(close);
  }
  return { d, c };
}

/** Append the days of `fresh` that come after the last day of `prev`. Refuses a series whose first new close is a wild jump. */
export function mergeDaily(prev, fresh) {
  const d = prev ? prev.d.slice() : [];
  const c = prev ? prev.c.slice() : [];
  const last = d.length ? d[d.length - 1] : -Infinity;
  let added = 0;
  for (let i = 0; i < fresh.d.length; i++) {
    if (fresh.d[i] <= last) continue;
    if (c.length && Math.abs(fresh.c[i] / c[c.length - 1] - 1) > MAX_JUMP) throw new Error(`close ${fresh.c[i]} on ${dayToIso(fresh.d[i])} is more than ${MAX_JUMP * 100}% away from ${c[c.length - 1]}; ignoring this series`);
    d.push(fresh.d[i]);
    c.push(fresh.c[i]);
    added++;
  }
  return { d, c, added };
}

/** Latest close against the one before it. Time is the 16:00 ET bell of that day. */
export function quoteFromSeries(s) {
  const n = s.c.length;
  if (n < 2) throw new Error('Need two closes for a quote');
  const price = s.c[n - 1];
  const prev = s.c[n - 2];
  const change = price - prev;
  return { price, prev, change, pct: (change / prev) * 100, time: etToEpoch(`${dayToIso(s.d[n - 1])}T16:00:00`) };
}

export function buildQuote(def, q, spark) {
  const digits = def.digits ?? 2;
  return {
    id: def.id,
    symbol: def.ticker.replace(/^I:/, '^'),
    name: def.name,
    price: round(q.price, digits),
    prev: round(q.prev, digits),
    change: round(q.change, digits),
    pct: round(q.pct, 3),
    time: q.time,
    digits,
    ...(def.invert ? { invert: true } : {}),
    spark: (spark || []).map((x) => round(x, digits)),
  };
}

// ---------------------------------------------------------------- main

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}
const stable = (o) => JSON.stringify(o, (key, v) => (key === 'generated' ? undefined : v));
const histFile = (def) => (def.id === 'spx' ? 'history.json' : `hist-${def.id}.json`);

export async function run(outDir, log = console.log, env = process.env, now = new Date()) {
  if (!env.MARKET_API_KEY && !env.FRED_API_KEY) throw new Error('Neither MARKET_API_KEY nor FRED_API_KEY is set. Add them as repository secrets: Settings -> Secrets and variables -> Actions.');
  await mkdir(outDir, { recursive: true });
  for (const f of RETIRED_FILES) await rm(join(outDir, f), { force: true });
  const prevLive = await readJson(join(outDir, 'live.json'));
  const prevHist = await readJson(join(outDir, 'history.json'));
  const prevSess = await readJson(join(outDir, 'sessions.json'));
  const { date: today, hour } = etNow(now);
  const todayDay = isoToDay(today);
  let changed = false;
  let failures = 0;
  let ok = 0;

  const sparks = { ...(prevHist?.sparks || {}) };
  const series = {}; // id -> { d, c } after merging
  const quotes = [];
  const files = [];

  let massiveCalls = 0;
  for (const def of SYMBOLS) {
    if (def.src !== 'fred' && massiveCalls++) await sleep(tuning.paceMs); // Massive's free plan allows 5 requests a minute; FRED allows 120
    const prev = def.noHistory ? null : def.id === 'spx' ? (prevHist ? { d: prevHist.d, c: prevHist.c } : null) : await readJson(join(outDir, histFile(def))).then((j) => (j ? { d: j.d, c: j.c } : null));
    const lastDay = prev?.d?.length ? prev.d[prev.d.length - 1] : null;
    const from = dayToIso(lastDay != null ? lastDay - OVERLAP_DAYS : todayDay - (def.noHistory ? START_DAYS : FIRST_HISTORY_DAYS));
    try {
      const fresh = await getDaily(def, from, today, env);
      // free plans serve end-of-day data: never trust a bar for a session that has not finished
      while (fresh.d.length && fresh.d[fresh.d.length - 1] === todayDay && hour < 17) { fresh.d.pop(); fresh.c.pop(); }
      const merged = mergeDaily(def.noHistory ? null : prev, fresh);
      ok++;
      const s = def.noHistory ? { d: fresh.d, c: fresh.c } : merged;
      if (s.c.length < 2) throw new Error('fewer than two closes available');
      series[def.id] = s;
      sparks[def.id] = s.c.slice(-30).map((x) => round(x, 4));
      if (!def.noHistory && (merged.added > 0 || !prev)) {
        files.push([def, merged]);
        log(`${def.ticker}: +${merged.added} day${merged.added === 1 ? '' : 's'} → ${dayToIso(merged.d[merged.d.length - 1])} ${round(merged.c[merged.c.length - 1])}`);
      } else {
        log(`${def.ticker}: up to date (${dayToIso(s.d[s.d.length - 1])})`);
      }
    } catch (err) {
      failures++;
      log(`${def.ticker}: failed — ${err.message}`);
      if (prev && !def.noHistory) series[def.id] = prev; // keep serving what we have
    }
  }

  // ---- history files (only where something new arrived)
  const generated = now.toISOString();
  for (const [def, m] of files) {
    if (def.id === 'spx') {
      await writeFile(join(outDir, 'history.json'), JSON.stringify({ v: 1, symbol: '^SPX', name: 'S&P 500', source: SOURCE, generated, upstream: dayToIso(m.d[m.d.length - 1]), d: m.d, c: m.c.map((x) => round(x, 2)), sparks }));
    } else {
      await writeFile(join(outDir, histFile(def)), JSON.stringify({ v: 1, id: def.id, symbol: def.ticker.replace(/^I:/, '^'), name: def.name, source: SOURCE, generated, d: m.d, c: m.c.map((x) => round(x, 2)) }));
    }
    changed = true;
  }
  // the S&P 500 file also carries the sparklines: rewrite it when only they changed
  if (prevHist && !files.some(([def]) => def.id === 'spx') && stable(prevHist.sparks) !== stable(sparks) && series.spx) {
    await writeFile(join(outDir, 'history.json'), JSON.stringify({ ...prevHist, generated, sparks }));
    changed = true;
  }

  // ---- quotes, from the series we ended up with
  for (const def of SYMBOLS) {
    const s = series[def.id];
    try {
      if (!s) throw new Error('no data');
      quotes.push(buildQuote(def, quoteFromSeries(s), sparks[def.id]));
    } catch {
      const old = prevLive?.quotes?.find((x) => x.id === def.id);
      if (old) quotes.push(old);
    }
  }
  log(`quotes: ${quotes.length}/${SYMBOLS.length}${quotes.find((x) => x.id === 'spx') ? `, S&P 500 ${quotes.find((x) => x.id === 'spx').price}` : ''}`);

  // which assets can the chart switch to? (ids with a history file)
  const histories = SYMBOLS.filter((d) => !d.noHistory && (series[d.id] || prevLive?.histories?.includes(d.id))).map((d) => d.id);

  // ---- no intraday sessions any more: say so explicitly so an older sessions.json cannot keep a stale 5-day view alive
  if (!prevSess || Object.keys(prevSess.sessions || {}).length) {
    await writeFile(join(outDir, 'sessions.json'), JSON.stringify({ v: 1, generated, sessions: {} }));
    changed = true;
  }

  if (!ok) {
    if (!prevLive) throw new Error('No market data could be fetched');
    return { changed, failures, ok, problem: `none of the ${SYMBOLS.length} requests succeeded` };
  }

  const live = { v: 1, generated, source: SOURCE, delay: 'eod', quotes, spx: null, histories };
  await writeFile(join(outDir, 'live.json'), JSON.stringify(live)); // the stamp shows the pipeline is alive
  changed = true;

  // a series that stopped moving is a problem, not a long weekend: say so, so that the workflow fails and GitHub emails the owner
  const lagOf = (id) => (series[id]?.d?.length ? todayDay - series[id].d[series[id].d.length - 1] : Infinity);
  const stale = SYMBOLS.filter((d) => lagOf(d.id) > STALE_AFTER_DAYS).map((d) => `${d.ticker} (${Number.isFinite(lagOf(d.id)) ? `${lagOf(d.id)} days old` : 'no data'})`);
  const problem = stale.length ? `stale data: ${stale.join(', ')}` : '';
  log(`result: ${ok} ok, ${failures} failed${problem ? ` — PROBLEM: ${problem}` : ''}`);
  return { changed, failures, ok, problem };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv[2] || 'out')
    .then(async ({ changed, problem }) => {
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\nproblem=${problem || ''}\n`);
    })
    .catch((err) => {
      console.error(err.message || err);
      process.exit(1);
    });
}
