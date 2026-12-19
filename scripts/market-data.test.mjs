// Run with: node --test scripts/market-data.test.mjs
// Fixtures mimic the layout of the daily-aggregates API (results[] with t = start of the New York day in ms and c = close).
// They are generated in memory, never written to the repo and never shown on the site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { etToEpoch, etNow, parseAggs, mergeDaily, quoteFromSeries, buildQuote, run, tuning, SYMBOLS } from './market-data.mjs';

tuning.retryMs = 0;
tuning.paceMs = 0;
tuning.rateWaitMs = 0;
const silent = () => {};
const iso = (sec) => new Date(sec * 1000).toISOString();
const KEY = { MARKET_API_KEY: 'test-key-123' };
const DAY = 86_400_000;
const dayOf = (isoDate) => Math.floor(Date.parse(isoDate + 'T00:00:00Z') / DAY);
const isoOf = (day) => new Date(day * DAY).toISOString().slice(0, 10);

test('etToEpoch handles EDT, EST and both DST transition days', () => {
  assert.equal(iso(etToEpoch('2026-10-02T09:31:00')), '2026-10-02T13:31:00.000Z'); // EDT, UTC-4
  assert.equal(iso(etToEpoch('2026-12-15T16:00:00')), '2026-12-15T21:00:00.000Z'); // EST, UTC-5
  assert.equal(iso(etToEpoch('2026-03-08T09:31:00')), '2026-03-08T13:31:00.000Z'); // spring-forward day, already EDT
  assert.equal(iso(etToEpoch('2026-11-01T09:31:00')), '2026-11-01T14:31:00.000Z'); // fall-back day, already EST
  assert.throws(() => etToEpoch('nope'), /Bad ET/);
});

test('etNow reports the New York date and hour, not the UTC ones', () => {
  assert.deepEqual(etNow(new Date('2026-12-21T02:30:00Z')), { date: '2026-12-20', hour: 21 });
  assert.deepEqual(etNow(new Date('2026-07-01T20:59:00Z')), { date: '2026-07-01', hour: 16 });
});

/** weekday bars between two ISO dates; `t` is the start of the New York day, like the real API. */
function bars(from, to, { start = 100, volume = true } = {}) {
  const results = [];
  let v = start;
  for (let day = dayOf(from); day <= dayOf(to); day++) {
    const wd = new Date(day * DAY).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    v *= 1 + Math.sin(day / 7) * 0.004 + 0.0003;
    results.push({ ...(volume ? { v: 1e6, vw: v } : {}), o: v, h: v * 1.01, l: v * 0.99, c: Number(v.toFixed(4)), t: day * DAY + 5 * 3_600_000, n: 10 });
  }
  return results;
}
const aggs = (ticker, results) => ({ ticker, queryCount: results.length, resultsCount: results.length, adjusted: true, results, status: 'OK', request_id: 'x', count: results.length });

test('parseAggs reads closes, dates them by their New York day, skips bad or repeated rows, accepts an empty range', () => {
  const j = aggs('I:SPX', [
    { c: 6000.5, t: Date.parse('2026-12-17T05:00:00Z') }, // midnight EST stamp
    { c: 6010.25, t: Date.parse('2026-12-18T00:00:00Z') }, // midnight UTC stamp: same calendar day
    { c: 0, t: Date.parse('2026-12-19T05:00:00Z') },
    { c: 'x', t: Date.parse('2026-12-20T05:00:00Z') },
    { c: 6020, t: Date.parse('2026-12-18T05:00:00Z') }, // repeats a day already seen
    { c: 6030, t: Date.parse('2026-07-01T04:00:00Z') }, // older: ignored (out of order)
  ]);
  const p = parseAggs(j);
  assert.deepEqual(p.d.map(isoOf), ['2026-12-17', '2026-12-18']);
  assert.deepEqual(p.c, [6000.5, 6010.25]);
  assert.deepEqual(parseAggs({ status: 'OK', resultsCount: 0 }), { d: [], c: [] });
  assert.throws(() => parseAggs({ status: 'ERROR', message: 'Unknown API Key' }), /Unknown API Key/);
  assert.throws(() => parseAggs(null), /Empty/);
});

test('mergeDaily appends only newer days and refuses a unit mix-up', () => {
  const prev = { d: [10, 11, 12], c: [100, 101, 102] };
  const m = mergeDaily(prev, { d: [11, 12, 13, 14], c: [999, 999, 103, 104] }); // overlap is ignored, not overwritten
  assert.deepEqual(m.d, [10, 11, 12, 13, 14]);
  assert.deepEqual(m.c, [100, 101, 102, 103, 104]);
  assert.equal(m.added, 2);
  assert.deepEqual(prev.d, [10, 11, 12], 'input is not modified');
  assert.throws(() => mergeDaily(prev, { d: [13], c: [10_200] }), /ignoring this series/); // Dow x100
  assert.equal(mergeDaily(null, { d: [1, 2], c: [5, 6] }).added, 2);
});

test('quoteFromSeries / buildQuote: latest close vs the one before, stamped at the 16:00 ET bell', () => {
  const q = quoteFromSeries({ d: [dayOf('2026-12-17'), dayOf('2026-12-18')], c: [6000, 6060] });
  assert.equal(q.change, 60);
  assert.ok(Math.abs(q.pct - 1) < 1e-9);
  assert.equal(iso(q.time), '2026-12-18T21:00:00.000Z');
  const b = buildQuote(SYMBOLS[4], { ...q, price: 28.123, prev: 27.1, change: 1.023, pct: 3.775 }, [27, 28.123456]);
  assert.equal(b.symbol, '^VIX');
  assert.equal(b.invert, true);
  assert.deepEqual(b.spark, [27, 28.12]);
  assert.throws(() => quoteFromSeries({ d: [1], c: [1] }), /two closes/);
});

/* ---------- run() ---------- */

const NOW = new Date('2026-12-21T23:00:00Z'); // Monday 6 pm in New York: the day's bar may be used
const tickerOf = (url) => /\/ticker\/([^/]+)\/range\/1\/day\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})/.exec(url);

function mockFetch(handler) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => handler(String(url), init || {});
  return () => (globalThis.fetch = real);
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** serves bars up to `last` for every ticker; `fail` maps ticker -> HTTP status */
function api({ last = '2026-12-21', fail = {}, start = {} } = {}) {
  const seen = [];
  const handler = (url, init) => {
    const m = tickerOf(url);
    seen.push({ url, init });
    if (!m) return new Response('nope', { status: 404 });
    const [, ticker, from, to] = m;
    if (fail[ticker]) return json({ status: 'ERROR', message: 'not today' }, fail[ticker]);
    const end = to < last ? to : last;
    return json(aggs(ticker, bars(from, end, { start: start[ticker] ?? (ticker === 'I:DJI' ? 48000 : ticker === 'I:SPX' ? 6000 : 100), volume: !ticker.startsWith('I:') })));
  };
  handler.seen = seen;
  return handler;
}

test('run(): first run builds every file; the key travels in a header, not in the URL', async () => {
  const handler = api();
  const restore = mockFetch(handler);
  try {
    const dir = await mkdtemp(join(tmpdir(), 'md-'));
    const r = await run(dir, silent, KEY, NOW);
    assert.equal(r.problem, '');
    assert.equal(r.ok, SYMBOLS.length);
    const live = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'));
    assert.equal(live.source, 'massive');
    assert.equal(live.delay, 'eod');
    assert.equal(live.spx, null);
    assert.equal(live.quotes.length, SYMBOLS.length);
    assert.deepEqual(live.quotes.map((q) => q.id), SYMBOLS.map((s) => s.id));
    assert.equal(live.quotes[0].symbol, '^SPX');
    assert.equal(live.quotes[0].spark.length, 30);
    assert.equal(live.quotes.find((q) => q.id === 'ndx').spark.length, 30, 'Nasdaq-100 has no history file but still gets a sparkline');
    assert.equal(live.quotes.find((q) => q.id === 'vix').invert, true);
    assert.ok(live.quotes.find((q) => q.id === 'dji').price > 40000, 'Dow arrives as the real index level');
    assert.deepEqual([...live.histories].sort(), SYMBOLS.filter((s) => !s.noHistory).map((s) => s.id).sort());
    const hist = JSON.parse(await readFile(join(dir, 'history.json'), 'utf8'));
    assert.equal(hist.symbol, '^SPX');
    assert.equal(hist.d.length, hist.c.length);
    assert.equal(isoOf(hist.d[hist.d.length - 1]), '2026-12-21');
    const gld = JSON.parse(await readFile(join(dir, 'hist-gld.json'), 'utf8'));
    assert.equal(gld.id, 'gld');
    await assert.rejects(readFile(join(dir, 'hist-ndx.json'), 'utf8'), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'sessions.json'), 'utf8')).sessions, {});
    for (const { url, init } of handler.seen) {
      assert.ok(!url.includes('test-key-123'), 'key must not appear in a URL');
      assert.equal(init.headers.authorization, 'Bearer test-key-123');
    }
  } finally { restore(); }
});

test('run(): a gap is filled and older history is left exactly as it was', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'md-'));
  const old = bars('1975-01-02', '2026-11-18', { start: 90 }).map((b) => ({ d: Math.floor((b.t + 12 * 3_600_000) / DAY), c: Number(b.c.toFixed(2)) })); // stored files hold 2 decimals
  await writeFile(join(dir, 'history.json'), JSON.stringify({ v: 1, symbol: '^SPX', name: 'S&P 500', source: 'cboe', generated: '2026-11-19T21:00:00Z', d: old.map((x) => x.d), c: old.map((x) => x.c), sparks: {} }));
  const restore = mockFetch(api({ start: { 'I:SPX': old[old.length - 1].c } }));
  try {
    await run(dir, silent, KEY, NOW);
    const hist = JSON.parse(await readFile(join(dir, 'history.json'), 'utf8'));
    assert.equal(hist.d.length, old.length + 23); // 19 Nov .. 21 Dec = 23 weekdays
    assert.deepEqual(hist.d.slice(0, old.length), old.map((x) => x.d));
    assert.deepEqual(hist.c.slice(0, 500), old.slice(0, 500).map((x) => x.c));
    assert.equal(isoOf(hist.d[old.length]), '2026-11-19');
    assert.ok(hist.d.every((x, i) => i === 0 || x > hist.d[i - 1]));
    // running again with nothing new adds nothing
    await run(dir, silent, KEY, NOW);
    assert.equal(JSON.parse(await readFile(join(dir, 'history.json'), 'utf8')).d.length, hist.d.length);
  } finally { restore(); }
});

test('run(): a bar for a session that has not finished is ignored until 5 pm New York time', async () => {
  const restore = mockFetch(api());
  try {
    const dir = await mkdtemp(join(tmpdir(), 'md-'));
    await run(dir, silent, KEY, new Date('2026-12-21T15:00:00Z')); // Monday 10 am
    const hist = JSON.parse(await readFile(join(dir, 'history.json'), 'utf8'));
    assert.equal(isoOf(hist.d[hist.d.length - 1]), '2026-12-18', 'Monday morning shows Friday as the last close');
  } finally { restore(); }
});

test('run(): a failing ticker keeps its previous quote and series, and is counted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'md-'));
  let restore = mockFetch(api({ last: '2026-12-18' }));
  try { await run(dir, silent, KEY, new Date('2026-12-19T15:00:00Z')); } finally { restore(); }
  const before = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8')).quotes.find((q) => q.id === 'gld');
  restore = mockFetch(api({ fail: { GLD: 500, 'I:RUT': 500 } }));
  try {
    const r = await run(dir, silent, KEY, NOW);
    assert.equal(r.failures, 2);
    assert.equal(r.problem, '', 'a day or two behind is not yet a problem');
    const live = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'));
    assert.equal(live.quotes.length, SYMBOLS.length);
    const gld = live.quotes.find((q) => q.id === 'gld');
    assert.equal(gld.price, before.price, 'GLD keeps the last known quote');
    assert.equal(gld.time, before.time);
    assert.ok(live.histories.includes('gld'));
    assert.equal(live.quotes.find((q) => q.id === 'spx').time > before.time, true, 'the other tickers moved on');
  } finally { restore(); }
});

test('run(): data that stops arriving is reported as a problem so the workflow can fail loudly', async () => {
  const restore = mockFetch(api({ last: '2026-12-09' })); // twelve days behind NOW
  try {
    const dir = await mkdtemp(join(tmpdir(), 'md-'));
    const r = await run(dir, silent, KEY, NOW);
    assert.match(r.problem, /stale data/);
    assert.match(r.problem, /I:SPX \(12 days old\)/);
  } finally { restore(); }
});

test('run(): no key, a refused key and a dead source all fail clearly, without leaking the key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'md-'));
  await assert.rejects(run(dir, silent, {}, NOW), /MARKET_API_KEY is not set/);
  let restore = mockFetch(() => json({ status: 'NOT_AUTHORIZED', message: 'Your plan does not include this data.' }, 403));
  try {
    const logs = [];
    await assert.rejects(run(dir, (m) => logs.push(m), KEY, NOW), /No market data/);
    assert.ok(logs.some((l) => /HTTP 403: Your plan does not include this data/.test(l)));
    assert.ok(!logs.join('\n').includes('test-key-123'));
  } finally { restore(); }
  restore = mockFetch(() => new Response('down', { status: 503 }));
  try { await assert.rejects(run(await mkdtemp(join(tmpdir(), 'md-')), silent, KEY, NOW), /No market data/); } finally { restore(); }
});

test('run(): a rate-limit answer (429) is waited out and retried', async () => {
  let calls = 0;
  const inner = api();
  const restore = mockFetch((url, init) => (calls++ === 0 ? new Response('slow down', { status: 429 }) : inner(url, init)));
  try {
    const r = await run(await mkdtemp(join(tmpdir(), 'md-')), silent, KEY, NOW);
    assert.equal(r.failures, 0);
    assert.equal(r.ok, SYMBOLS.length);
  } finally { restore(); }
});

test('run(): an old sessions.json with intraday days is replaced by an empty one so no stale 5-day view survives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'md-'));
  await writeFile(join(dir, 'sessions.json'), JSON.stringify({ v: 1, generated: 'x', sessions: { '2026-11-17': { t: [1], c: [1] }, '2026-11-18': { t: [1], c: [1] } } }));
  const restore = mockFetch(api());
  try {
    await run(dir, silent, KEY, NOW);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'sessions.json'), 'utf8')).sessions, {});
  } finally { restore(); }
});

test('run(): a series that suddenly changes units is ignored, not published', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'md-'));
  let restore = mockFetch(api({ last: '2026-12-18' }));
  try { await run(dir, silent, KEY, new Date('2026-12-19T15:00:00Z')); } finally { restore(); }
  const before = JSON.parse(await readFile(join(dir, 'hist-dji.json'), 'utf8'));
  restore = mockFetch(api({ start: { 'I:DJI': 480 } })); // the Dow suddenly 100x smaller
  try {
    const r = await run(dir, silent, KEY, NOW);
    assert.equal(r.failures, 1);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'hist-dji.json'), 'utf8')).c, before.c);
  } finally { restore(); }
});
