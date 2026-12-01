import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  countBreadth, breadthSlot, breadthBatches, breadthCodesFrom, mergeBreadth, parseTwseBreadthClose, parseTpexBreadthClose,
} from '../functions/market-data.js';
import { fetchMarketMinute, mergeMarket, prepareMarketDaily, runPreOpen, fillMarketClose, readMarketSnapshot } from '../functions/market-snapshot.js';
import { recordIntradayMinute } from '../functions/intraday.js';
import { parseRows, onRequestGet as marketBreadthGet } from '../functions/market-breadth.js';
import { handlePreparedAssetMcp } from '../functions/ai-connector-prepared.js';

globalThis.caches = { default: { match: async () => null, put: async () => {} } };

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
// 12/1 11:22 真實回應節錄：1101 只有 trade.z（z 是 "-"）、1418 整天沒成交、1452 平盤
const MIS_TSE = fixture('mis-breadth-tse-20261201-excerpt.json');
const MIS = fixture('mis-t00-o00-20261201.json');
const FUTURES = fixture('mis-futures-side-20261201.json');
// 11/30「漲跌證券數合計」真實內容，依 rwd 版 MI_INDEX 的 tables 格式排（www.twse.com.tw 對 box 封鎖，拿不到原檔）
const MS = fixture('mi-index-ms-20261130.json');
const TPEX_HIGHLIGHT = fixture('tpex-highlight-20261130.json');
const TPEX_CODES = fixture('tpex-daily-market-value-20261130-excerpt.json');
const DAY_ALL = fixture('twse-stock-day-all-20261130-excerpt.json');
const SHARES_TEXT = readFileSync(new URL('./fixtures/twse-t187ap03-L-excerpt.json', import.meta.url), 'utf8');
const MIS_BLOCKED = '<html><body>因為安全性考量，您所執行的頁面無法呈現。<BR>FOR SECURITY REASONS, THIS PAGE CAN NOT BE ACCESSED.</body></html>';
const OPEN = { closed: false, reason: null, source: 'twse' };
const TODAY = '2026-12-01';
const tpe = (s) => new Date(`${s}+08:00`);
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const html = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });

function fakeKV(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const puts = [];
  return {
    data, puts,
    get: async (k) => data.get(k) ?? null,
    put: async (k, v, opts) => { data.set(k, v); puts.push({ k, opts }); },
    json: (k) => JSON.parse(data.get(k)),
  };
}

// 上市 1,092 檔（11 批）、上櫃 897 檔（9 批），跟 12/1 的清單一樣大
const range = (from, n) => Array.from({ length: n }, (_, i) => String(from + i));
const CODES = {
  twse: { source: 'twse-openapi-stock-day-all', basisDay: '2026-11-30', codes: range(1000, 1092) },
  tpex: { source: 'tpex-openapi-daily-market-value', basisDay: '2026-11-30', codes: range(3000, 897) },
};
const daily = (extra = {}) => ({ v: 1, day: TODAY, calendar: { closed: false, source: 'twse', checkedAt: '2026-12-01T00:00:05.000Z' }, breadthCodes: CODES, ...extra });

// 合成的個股列：代號尾數決定漲跌，跌停用 trade.z（z 是 "-"）
function syntheticRow(code, tlong = 1796095317000) {
  const k = Number(code) % 10;
  const base = { c: code, d: '20261201', y: '100.0000', u: '110.0000', w: '90.0000', tlong: String(tlong) };
  if (k === 0) return { ...base, z: '110.0000' };
  if (k <= 4) return { ...base, z: '101.0000' };
  if (k === 5) return { ...base, z: '-', trade: { t: '10:00:00', z: '90.0000' } };
  if (k <= 7) return { ...base, z: '99.0000' };
  if (k === 8) return { ...base, z: '100.0000' };
  return { ...base, z: '-', trade: null, pz: '-' };
}
function expectedCounts(codes) {
  const c = { up: 0, down: 0, flat: 0, noTrade: 0, limitUp: 0, limitDown: 0, covered: codes.length };
  for (const code of codes) {
    const k = Number(code) % 10;
    if (k === 0) { c.up++; c.limitUp++; } else if (k <= 4) c.up++;
    else if (k === 5) { c.down++; c.limitDown++; } else if (k <= 7) c.down++;
    else if (k === 8) c.flat++; else c.noTrade++;
  }
  return c;
}

// MIS 列的 tlong 跟著 server.now（minuteRunner 每分鐘設成那一分鐘的時鐘）。
function misServer({ breadth = () => null, main = () => json(MIS) } = {}) {
  const calls = [];
  const server = { calls, now: null };
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers.referer, 'https://mis.twse.com.tw/stock/index.jsp');
    if (url.includes('futures_side.txt')) { calls.push({ kind: 'futures' }); return json(FUTURES); }
    const channels = decodeURIComponent(/ex_ch=([^&]+)/.exec(url)[1]).split('|');
    if (channels.includes('tse_t00.tw')) { calls.push({ kind: 'main' }); return main(); }
    calls.push({ kind: 'breadth', channels });
    return breadth(channels) || json({ msgArray: channels.map((ch) => syntheticRow(ch.slice(4, 8), server.now?.getTime())) });
  };
  server.fetchImpl = fetchImpl;
  return server;
}

function minuteRunner(env, server) {
  const sleeps = [];
  const run = (hms) => {
    const clock = () => tpe(`${TODAY}T${hms}`);
    server.now = clock();
    return recordIntradayMinute(env, {
      // 盤中補建（行事曆／前 5 日／權重）另有測試；這裡不連外。
      now: clock, marketClosed: async () => false, scanSymbols: async () => [], prepareMarket: async () => ({ ok: true, skipped: 'test' }),
      fetchQuotes: async () => ({ quotes: { '0050': { price: 70, isStale: false, asOfDate: clock().toISOString(), priceSource: 'last' } } }),
      fetchMarket: (day) => fetchMarketMinute(env, day, { fetchImpl: server.fetchImpl, now: clock, sleep: async (ms) => { sleeps.push(ms); } }),
    });
  };
  return { run, sleeps };
}

const breadthOf = (kv) => kv.json(`intraday:${TODAY}`).market.breadth;

// ── 解析 ─────────────────────────────────────────────

test('countBreadth: real MIS rows — z, trade.z fallback, no trade at all, flat', () => {
  assert.deepEqual(countBreadth(MIS_TSE, TODAY), { up: 2, down: 1, flat: 1, noTrade: 1, limitUp: 0, limitDown: 0, covered: 5, sourceAt: '2026-12-01T03:21:59.000Z' });
  assert.deepEqual(countBreadth(MIS_TSE, '2026-12-02'), { error: 'mis_not_today', sourceDay: '2026-12-01' });
  assert.deepEqual(countBreadth({ msgArray: [] }, TODAY), { error: 'mis_missing_row' });
});

test('countBreadth: limit up is price ≥ u, limit down is price ≤ w (incl. trade.z with z "-"); "-" everywhere is no trade', () => {
  const row = (extra) => ({ c: '2330', d: '20261201', y: '100.0000', u: '110.0000', w: '90.0000', tlong: '1796095317000', ...extra });
  const out = countBreadth({ msgArray: [
    row({ z: '110.0000' }),
    row({ z: '-', trade: { t: '10:01:00', z: '110.0000' } }),
    row({ z: '-', trade: { t: '10:01:00', z: '90.0000' } }),
    row({ z: '109.5000' }),
    row({ z: '-', trade: null, pz: '-' }),
    row({ z: '-', trade: { z: '-' }, pz: '-' }),
    row({ z: '101.0000', d: '20261130' }),
  ] }, TODAY);
  assert.deepEqual(out, { up: 3, down: 1, flat: 0, noTrade: 2, limitUp: 2, limitDown: 1, covered: 6, sourceAt: '2026-12-01T03:21:57.000Z' });
});

test('code lists: only 4-digit codes not starting with 0, basis day from the openapi Date', () => {
  assert.deepEqual(breadthCodesFrom(DAY_ALL, 'Code'), { basisDay: '2026-11-30', codes: ['1101', '2308', '2317', '2330', '2382', '2454', '9103'] });
  const tpex = breadthCodesFrom(TPEX_CODES, 'SecuritiesCompanyCode');
  assert.deepEqual(tpex, { basisDay: '2026-11-30', codes: ['5274', '6223', '6488', '8299'] }, '8349A (preferred share) excluded');
  assert.deepEqual(breadthCodesFrom({}, 'Code'), { error: 'codes_not_array' });
});

test('batches and slots: 100 per batch, 4 per minute, 20 batches = one round every 5 minutes from 09:00', () => {
  const batches = breadthBatches(CODES);
  assert.equal(batches.length, 20);
  assert.deepEqual(batches.map((b) => b.channels.length).slice(9, 12), [100, 92, 100]);
  assert.equal(batches[0].channels[0], 'tse_1000.tw');
  assert.equal(batches[11].channels[0], 'otc_3000.tw');
  const at = (hm) => breadthSlot(Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)), 20);
  assert.equal(at('08:59'), null);
  assert.deepEqual(at('09:00'), { round: '09:00', from: 0, to: 4, last: false });
  assert.deepEqual(at('09:04'), { round: '09:00', from: 16, to: 20, last: true });
  assert.deepEqual(at('10:32'), { round: '10:30', from: 8, to: 12, last: false });
  assert.deepEqual(at('13:44'), { round: '13:40', from: 16, to: 20, last: true });
  assert.equal(at('13:45'), null, 'a round that cannot finish before the cron stops is not started');
  assert.deepEqual(breadthSlot(9 * 60 + 5, 22), { round: '09:00', from: 20, to: 22, last: true }, 'more batches → longer round');
});

// ── 盤中：每分鐘最多 4 批、5 分鐘一輪、同一次 KV 寫入 ─────────────────

test('intraday: at most 4 batches per minute after the main batch, spaced out; one round in 5 minutes; still one put per minute', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: daily() });
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  const server = misServer();
  const { run, sleeps } = minuteRunner(env, server);
  for (const [i, hms] of ['09:00:02', '09:01:02', '09:02:02', '09:03:02'].entries()) {
    await run(hms);
    assert.equal(server.calls.filter((c) => c.kind === 'main').length, i + 1, 'main MIS batch still once a minute');
    assert.ok(!breadthOf(kv).twse, 'no totals before the round is complete');
  }
  const snapMid = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T09:03:30`));
  assert.deepEqual([snapMid.breadth.twse.status, snapMid.breadth.twse.reason], ['unavailable', 'first_round_in_progress']);
  await run('09:04:02');

  const breadthCalls = server.calls.filter((c) => c.kind === 'breadth');
  assert.equal(breadthCalls.length, 20);
  assert.ok(breadthCalls.every((c) => c.channels.length <= 100));
  assert.deepEqual(sleeps, Array(20).fill(2500), 'a gap before every breadth batch, never 15 s sleeps');
  const perMinute = [];
  let n = 0;
  for (const c of server.calls) { if (c.kind === 'main') { perMinute.push(0); n++; } if (c.kind === 'breadth') perMinute[n - 1]++; }
  assert.deepEqual(perMinute, [4, 4, 4, 4, 4]);
  assert.equal(kv.puts.filter((p) => p.k === `intraday:${TODAY}`).length, 5, 'one intraday write per minute');
  assert.ok(!kv.puts.some((p) => p.k.startsWith('market-daily:')));

  const b = breadthOf(kv);
  const want = { twse: expectedCounts(CODES.twse.codes), tpex: expectedCounts(CODES.tpex.codes) };
  for (const m of ['twse', 'tpex']) {
    const { up, down, flat, noTrade, limitUp, limitDown, covered } = b[m];
    assert.deepEqual({ up, down, flat, noTrade, limitUp, limitDown, covered }, want[m], m);
    assert.equal(b[m].status, 'ok');
    assert.equal(b[m].expected, CODES[m].codes.length);
  }
  assert.equal(b.twse.windowStart, tpe(`${TODAY}T09:00:02`).toISOString());
  assert.equal(b.twse.windowEnd, tpe(`${TODAY}T09:02:02`).toISOString(), 'twse batches 0–10 end in the third minute');
  assert.equal(b.tpex.windowStart, tpe(`${TODAY}T09:02:02`).toISOString());
  assert.equal(b.tpex.windowEnd, tpe(`${TODAY}T09:04:02`).toISOString());

  const snap = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth', 'state'] }, tpe(`${TODAY}T09:05:00`));
  assert.equal(snap.breadth.twse.status, 'ok');
  assert.equal(snap.breadth.twse.covered, 1092);
  assert.match(snap.breadth.note, /5 分鐘一輪/);
});

test('intraday: MIS security page (HTTP 200 HTML) mid-round → stop that minute, keep previous-round values, mark partial with failedBatches', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: daily() });
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  let blockFrom = Infinity;
  const server = misServer({ breadth: () => (server.calls.filter((c) => c.kind === 'breadth').length >= blockFrom ? html(MIS_BLOCKED) : null) });
  const { run } = minuteRunner(env, server);
  for (const m of [0, 1, 2, 3, 4]) await run(`09:0${m}:02`);
  const first = structuredClone(breadthOf(kv));

  // 第二輪 09:06 第 2 批開始被擋：那一分鐘只送到被擋的那批，下一分鐘每分鐘那一批也被擋就不送
  blockFrom = 20 + 4 + 2;
  await run('09:05:02');
  await run('09:06:02');
  assert.equal(server.calls.filter((c) => c.kind === 'breadth').length, 26, 'stops right after the blocked batch');
  const mainBlocked = server.calls.length;
  const blockedMain = misServer({ main: () => html(MIS_BLOCKED) });
  await minuteRunner(env, blockedMain).run('09:07:02');
  assert.deepEqual(blockedMain.calls.map((c) => c.kind).sort(), ['futures', 'main'], 'main batch blocked → no breadth requests');
  assert.equal(server.calls.length, mainBlocked);
  blockFrom = Infinity;
  await run('09:08:02');
  await run('09:09:02');

  const b = breadthOf(kv);
  assert.equal(b.twse.status, 'partial');
  assert.deepEqual(b.twse.failedBatches.map((f) => f.batch), ['twse:5', 'twse:6', 'twse:7', 'twse:8', 'twse:9', 'twse:10']);
  assert.ok(b.twse.failedBatches.every((f) => f.error === 'intraday_source_blocked'));
  assert.deepEqual(b.twse.errors.map((e) => [e.source, e.error]), [['mis', 'intraday_source_blocked']], 'the failure goes into the same errors[] list as sectors/weights/futures');
  assert.equal(b.twse.up, first.twse.up, 'blocked batches reuse their previous-round counts');
  assert.equal(b.twse.covered, 1092);
  assert.equal(b.twse.windowStart, tpe(`${TODAY}T09:01:02`).toISOString(), 'window reaches back to the reused batches (twse:5–7)');
  assert.equal(b.twse.windowEnd, tpe(`${TODAY}T09:06:02`).toISOString());
  assert.equal(b.tpex.status, 'partial', 'tpex:0 was due in the blocked minute');
  assert.deepEqual(b.tpex.failedBatches.map((f) => f.batch), ['tpex:0']);
  assert.equal(kv.puts.filter((p) => p.k === `intraday:${TODAY}`).length, 10);

  const snap = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T09:10:00`));
  assert.equal(snap.breadth.twse.status, 'partial');
  assert.equal(snap.breadth.twse.failedBatches.length, 6);
});

test('mergeBreadth: nothing ever collected → unavailable with the reason; a round with nothing new → stale; a missed last minute is finalized by the next round', () => {
  const now = (hm) => tpe(`${TODAY}T${hm}:02`);
  const blocked = (keys) => Object.fromEntries(keys.map((k) => [k, { error: 'intraday_source_blocked' }]));
  const plan = { batchCount: { twse: 2, tpex: 1 }, expected: { twse: 150, tpex: 80 } };
  const ok = (n, hm = '09:00') => ({ up: n, down: 0, flat: 0, noTrade: 0, limitUp: 0, limitDown: 0, covered: n, size: n, sourceAt: now(hm).toISOString(), fetchedAt: now(hm).toISOString() });

  const never = mergeBreadth(null, { ...plan, round: '09:00', last: true, results: blocked(['twse:0', 'twse:1', 'tpex:0']) }, now('09:00'));
  assert.deepEqual([never.twse.status, never.twse.reason, never.twse.failedBatches.length], ['unavailable', 'intraday_source_blocked', 2]);

  const got = mergeBreadth(null, { ...plan, round: '09:00', last: true, results: { 'twse:0': ok(100), 'twse:1': ok(50), 'tpex:0': ok(80) } }, now('09:00'));
  assert.equal(got.twse.status, 'ok');
  const stale = mergeBreadth(got, { ...plan, round: '09:01', last: true, results: blocked(['twse:0', 'twse:1', 'tpex:0']) }, now('09:01'));
  assert.deepEqual([stale.twse.status, stale.twse.up, stale.twse.round], ['stale', 150, '09:01']);

  // 09:02 這輪最後一分鐘沒跑：09:03 新一輪第一分鐘先把 09:02 結算
  const partialRound = mergeBreadth(got, { ...plan, round: '09:02', last: false, results: { 'twse:0': ok(90, '09:02') } }, now('09:02'));
  assert.equal(partialRound.twse.round, '09:00', 'not finalized mid-round');
  const next = mergeBreadth(partialRound, { ...plan, round: '09:03', last: false, results: { 'twse:0': ok(70, '09:03') } }, now('09:03'));
  assert.equal(next.twse.round, '09:02');
  assert.equal(next.twse.status, 'partial');
  assert.equal(next.twse.up, 140);
  assert.deepEqual(next.twse.failedBatches, [{ batch: 'twse:1', error: 'not_attempted' }]);

  // 代號清單這一分鐘讀不到（KV 暫時失敗）：已有的批次與家數留著，只標 stale 附原因
  const noCodes = mergeBreadth(got, { reason: 'codes_not_prepared' }, now('09:04'));
  assert.deepEqual([noCodes.twse.status, noCodes.twse.up, noCodes.tpex.up], ['stale', 150, 80]);
  assert.deepEqual(noCodes.twse.errors, [{ source: 'mis', error: 'codes_not_prepared', at: now('09:04').toISOString() }]);
  assert.deepEqual(noCodes.batches, got.batches);
  const kvDown = mergeBreadth(got, { reason: 'codes_not_prepared', basisError: 'kv_read_failed' }, now('09:04'));
  assert.deepEqual(kvDown.twse.errors.map((e) => [e.source, e.error]), [['kv', 'kv_read_failed']], 'a KV read failure is recorded as kv, like the weights basis');
  const none = mergeBreadth(null, { reason: 'codes_not_prepared' }, now('09:04'));
  assert.deepEqual([none.twse.status, none.twse.reason, none.tpex.reason], ['unavailable', 'codes_not_prepared', 'codes_not_prepared']);
  assert.equal(mergeBreadth(got, { idle: true }, now('13:45')), got);
  assert.equal(mergeBreadth(got, undefined, now('09:05')), got, 'a failed minute without a breadth result keeps the state');
});

// 假時鐘：主批與每批 MIS 各花固定時間、間隔 sleep 也推進時鐘，看每分鐘的時間預算送得出幾批。
function timedMinutes(env, { mainMs, batchMs, server = misServer() }) {
  let clockMs = 0;
  const now = () => new Date(clockMs);
  const fetchImpl = async (url, init) => {
    if (url.includes('tse_t00.tw')) clockMs += mainMs;
    else if (url.includes('getStockInfo')) clockMs += batchMs;
    server.now = now();
    return server.fetchImpl(url, init);
  };
  let market = null;
  const run = async (hms) => {
    clockMs = tpe(`${TODAY}T${hms}`).getTime();
    const out = await fetchMarketMinute(env, TODAY, { fetchImpl, now, sleep: async (ms) => { clockMs += ms; } });
    market = mergeMarket(market, out, now());
    return { out, elapsedMs: clockMs - tpe(`${TODAY}T${hms}`).getTime() };
  };
  return { run, server, breadth: () => market.breadth };
}

test('intraday time budget: main batch 3 s + 1.5 s per batch still sends all 4 batches every minute — a 5-minute round completes 20/20', async () => {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: daily() }) };
  const t = timedMinutes(env, { mainMs: 3000, batchMs: 1500 });
  for (const m of [0, 1, 2, 3, 4]) {
    const { out, elapsedMs } = await t.run(`09:0${m}:02`);
    assert.equal(Object.values(out.breadth.results).filter((r) => !r.error).length, 4, `minute ${m}`);
    assert.ok(elapsedMs <= 24000, `done within the deadline (${elapsedMs} ms)`);
  }
  const b = t.breadth();
  assert.deepEqual([b.twse.status, b.tpex.status, b.twse.covered + b.tpex.covered], ['ok', 'ok', 1989]);
});

test('intraday time budget: a batch that could not finish before the deadline is not sent and is reported as time_budget', async () => {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: daily() }) };
  const t = timedMinutes(env, { mainMs: 5000, batchMs: 4000 });
  const { out, elapsedMs } = await t.run('09:00:02');
  // 5 秒開始送第 1 批、11.5 秒第 2 批；18 秒時再送一批最慢要到 25.5 秒，超過 24 秒就不送
  assert.deepEqual(Object.values(out.breadth.results).map((r) => r.error || 'ok'), ['ok', 'ok', 'time_budget', 'time_budget']);
  assert.ok(elapsedMs <= 24000);
});

test('intraday: which breadth batches go out follows the scheduled minute, not when the run actually started', async () => {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: daily() }) };
  const server = misServer();
  // 09:00 的排程晚了 40 秒才跑：照時鐘會變成 09:01 那一格（twse:4–7），照排程是 09:00 那一格（twse:0–3）
  const now = () => tpe(`${TODAY}T09:00:40`);
  server.now = now();
  const out = await fetchMarketMinute(env, TODAY, { fetchImpl: server.fetchImpl, now, sleep: async () => {}, scheduledTime: tpe(`${TODAY}T09:00:00`).getTime() });
  assert.deepEqual([out.breadth.round, Object.keys(out.breadth.results)], ['09:00', ['twse:0', 'twse:1', 'twse:2', 'twse:3']]);
});

test('intraday: the quote fetch already hit the MIS security page (tap carries the JSON parse error) → no breadth batches this minute', async () => {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: daily() }) };
  const server = misServer();
  const tap = { channels: [], codes: [], basis: null, breadthCodes: CODES, error: 'Unexpected token \'<\', "<html><bod"... is not valid JSON' };
  const now = () => tpe(`${TODAY}T09:00:02`);
  const out = await fetchMarketMinute(env, TODAY, { fetchImpl: server.fetchImpl, tap, futures: Promise.resolve({ error: 'skipped' }), now, sleep: async () => {} });
  assert.ok(!server.calls.some((c) => c.kind === 'breadth'));
  assert.ok(Object.values(out.breadth.results).every((r) => r.error === 'intraday_source_blocked'));
});

test('intraday: truncated MIS response (1 of 100 rows) or rows with a wrong date do not overwrite the previous counts → partial with batch_incomplete', async () => {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: daily() }) };
  let mode = 'full';
  const server = misServer({ breadth: (channels) => {
    if (mode === 'full' || !channels.includes('tse_1000.tw')) return null;
    const rows = channels.map((ch) => syntheticRow(ch.slice(4, 8), server.now.getTime()));
    if (mode === 'truncated') return json({ msgArray: rows.slice(0, 1) });
    return json({ msgArray: rows.map((r, i) => (i < 20 ? { ...r, d: '20261130' } : r)) });
  } });
  const t = timedMinutes(env, { mainMs: 1000, batchMs: 1000, server });
  for (const m of [0, 1, 2, 3, 4]) await t.run(`09:0${m}:02`);
  const first = structuredClone(t.breadth().twse);

  mode = 'truncated';
  for (const m of [5, 6, 7, 8, 9]) await t.run(`09:0${m}:02`);
  let b = t.breadth().twse;
  assert.equal(b.status, 'partial');
  assert.deepEqual(b.failedBatches, [{ batch: 'twse:0', error: 'batch_incomplete:1/100' }]);
  assert.deepEqual([b.up, b.covered], [first.up, 1092], 'twse:0 keeps its previous 100-stock counts');

  mode = 'wrong_date';
  for (const m of [10, 11, 12, 13, 14]) await t.run(`09:${m}:02`);
  b = t.breadth().twse;
  assert.deepEqual(b.failedBatches, [{ batch: 'twse:0', error: 'batch_incomplete:80/100' }]);
  assert.equal(b.covered, 1092);

  // 沒有舊值可退時，截斷的批次先用，但仍標 partial
  const fresh = mergeBreadth(null, { batchCount: { twse: 1, tpex: 0 }, expected: { twse: 100, tpex: 0 }, round: '09:00', last: true,
    results: { 'twse:0': { up: 1, down: 0, flat: 0, noTrade: 0, limitUp: 0, limitDown: 0, covered: 1, size: 100, sourceAt: '2026-12-01T01:00:01.000Z', fetchedAt: '2026-12-01T01:00:02.000Z' } } }, tpe(`${TODAY}T09:00:02`));
  assert.deepEqual([fresh.twse.status, fresh.twse.covered, fresh.twse.failedBatches], ['partial', 1, [{ batch: 'twse:0', error: 'batch_incomplete:1/100' }]]);
});

test('intraday: MIS repeating an old same-day JSON keeps the source time — asOf is not refreshed, the batch is partial, the snapshot goes stale', async () => {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: daily() }) };
  let frozenAt = null;
  const server = misServer({ breadth: (channels) => (frozenAt ? json({ msgArray: channels.map((ch) => syntheticRow(ch.slice(4, 8), frozenAt)) }) : null) });
  const t = timedMinutes(env, { mainMs: 1000, batchMs: 1000, server });
  for (const m of [0, 1, 2, 3, 4]) await t.run(`09:0${m}:02`);
  const first = structuredClone(t.breadth().twse);
  assert.equal(first.status, 'ok');

  // 09:05 起 MIS 一直回 09:04 那份
  frozenAt = Date.parse(first.windowEnd);
  for (const m of [5, 6, 7, 8, 9, 10, 11, 12, 13, 14]) await t.run(`09:${String(m).padStart(2, '0')}:02`);
  const b = t.breadth().twse;
  assert.equal(b.asOf, first.asOf, 'source time is kept, not the fetch time');
  assert.ok(Date.parse(b.fetchedAt) < tpe(`${TODAY}T09:15:00`).getTime());
  assert.notEqual(b.status, 'ok');
  assert.ok(b.failedBatches.some((f) => f.error === 'source_not_updated'));

  const kv = fakeKV({ [`market-daily:${TODAY}`]: daily(), [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { twse: { source: 'twse-mis', asOf: '2026-12-01T01:14:00.000Z' }, breadth: t.breadth() } } });
  const snap = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T09:17:00`));
  assert.equal(snap.breadth.twse.status, 'stale', 'freshness follows the MIS source time');
});

test('intraday: today\'s market-daily unreadable for a minute (KV hiccup) → previous breadth batches and counts kept, marked stale with the reason', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: daily() });
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  const { run } = minuteRunner(env, misServer());
  for (const m of [0, 1, 2, 3, 4]) await run(`09:0${m}:02`);
  const before = breadthOf(kv);
  const get = kv.get;
  kv.get = async (k) => { if (k.startsWith('market-daily:')) throw new Error('kv unavailable'); return get(k); };
  await run('09:05:02');
  kv.get = get;
  const b = breadthOf(kv);
  assert.deepEqual(b.batches, before.batches);
  assert.deepEqual([b.twse.status, b.twse.up, b.tpex.up], ['stale', before.twse.up, before.tpex.up]);
  assert.deepEqual(b.twse.errors.map((e) => [e.source, e.error]), [['kv', 'kv_read_failed']], 'a KV hiccup is recorded as kv, not as a missing code list');
  await run('09:06:02');
  assert.ok(!breadthOf(kv).reason);
});

test('intraday: no code list for today → no breadth requests, snapshot says unavailable with the reason', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: daily({ breadthCodes: undefined }) });
  const server = misServer();
  await minuteRunner({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, server).run('10:00:02');
  assert.ok(!server.calls.some((c) => c.kind === 'breadth'));
  const snap = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T10:01:00`));
  assert.deepEqual([snap.breadth.twse.status, snap.breadth.twse.reason], ['unavailable', 'codes_not_prepared']);
});

// ── 每日代號清單：跟權重同一次 STOCK_DAY_ALL、同一次寫入 ─────────────────

test('daily prep: code lists reuse the weights STOCK_DAY_ALL response, TPEx list from the small openapi, one write', async () => {
  const minutes = [['13:30', 12000000, 2, 900000]];
  // 前 5 日已在（例如前一天就補齊），08:00 這次只記行事曆、權重與代號清單，仍是一次寫入。
  const kv = fakeKV({ [`market-daily:${TODAY}`]: { v: 1, day: TODAY, prev5: { twse: { comparisonDays: 5, days: [{ day: '2026-11-30', minutes }] } } } });
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/opendata/t187ap03_L')) return new Response(SHARES_TEXT);
    if (url.endsWith('/exchangeReport/STOCK_DAY_ALL')) return json(DAY_ALL);
    if (url === 'https://www.tpex.org.tw/openapi/v1/tpex_daily_market_value') return json(TPEX_CODES);
    throw new Error(`unexpected ${url}`);
  };
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe(`${TODAY}T08:00:00`), fetchImpl, marketClosedStatus: async () => OPEN });
  assert.equal(calls.filter((u) => u.endsWith('STOCK_DAY_ALL')).length, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(res.breadthCodes, { twse: { basisDay: '2026-11-30', count: 7 }, tpex: { basisDay: '2026-11-30', count: 4 } });
  assert.equal(kv.puts.length, 1);
  const doc = kv.json(`market-daily:${TODAY}`);
  assert.deepEqual(doc.breadthCodes.tpex.codes, ['5274', '6223', '6488', '8299']);
  assert.equal(doc.breadthCodes.twse.source, 'twse-openapi-stock-day-all');
  assert.equal(doc.weights.basisDay, '2026-11-30');

  // 權重已有、只缺上櫃清單：08:40 盤前只抓上櫃、不再抓 STOCK_DAY_ALL，搭盤前試撮那一次寫入。
  const kv2 = fakeKV({ [`market-daily:${TODAY}`]: { ...doc, breadthCodes: { twse: doc.breadthCodes.twse } } });
  calls.length = 0;
  const trial = async () => ({ twse: { asOf: '2026-12-01T00:40:00.000Z', status: 'ok', price: 41200, prevClose: 41119.55 }, tpex: { asOf: '2026-12-01T00:40:00.000Z', status: 'ok', price: 304, prevClose: 303.09 } });
  await runPreOpen({ health_kv: kv2 }, { now: () => tpe(`${TODAY}T08:40:00`), fetchImpl, fetchPreOpen: trial, marketClosedStatus: async () => OPEN });
  assert.deepEqual(calls, ['https://www.tpex.org.tw/openapi/v1/tpex_daily_market_value']);
  assert.equal(kv2.puts.length, 1);
  assert.deepEqual(kv2.json(`market-daily:${TODAY}`).breadthCodes.tpex.codes, ['5274', '6223', '6488', '8299']);
});

// ── 收盤：證交所 MS、櫃買 highlight，併進 MI_5MINS 那一次寫入 ─────────────

test('close parse: MS 股票 column with limit counts in parentheses; TPEx highlight; dates checked', () => {
  assert.deepEqual(parseTwseBreadthClose(MS, '2026-11-30'), { up: 788, down: 235, flat: 59, noTrade: 5, limitUp: 84, limitDown: 1, covered: 1087 });
  assert.deepEqual(parseTwseBreadthClose(MS, '2026-12-01'), { error: 'mi_index_date:20261130' });
  assert.deepEqual(parseTwseBreadthClose({ stat: '很抱歉，沒有符合條件的資料!' }, '2026-11-30'), { noData: true });
  assert.deepEqual(parseTpexBreadthClose(TPEX_HIGHLIGHT, '2026-11-30'), { up: 693, limitUp: 85, down: 138, limitDown: 0, flat: 45, noTrade: 23, covered: 899 });
  assert.deepEqual(parseTpexBreadthClose({ date: '20261201', stat: '查無資料，請重新輸入日期查詢。' }, '2026-12-01'), { noData: true });
  assert.deepEqual(parseTpexBreadthClose(TPEX_HIGHLIGHT, '2026-12-01'), { error: 'tpex_date:20261130' });
});

test('/market-breadth: parseRows keeps up/down/flat/breadth unchanged and only adds limit and no-trade counts', async () => {
  const p = parseRows(MS);
  assert.deepEqual({ up: p.up, down: p.down, flat: p.flat }, { up: 788, down: 235, flat: 59 });
  assert.equal(p.breadth, 788 / (788 + 235 + 59));
  assert.deepEqual([p.limitUp, p.limitDown, p.noTrade], [84, 1, 5]);
  assert.deepEqual(parseRows({ data: [['上漲', '10'], ['下跌', '5']] }), { up: 10, down: 5, flat: 0, breadth: 10 / 15, noTrade: null, limitUp: null, limitDown: null });

  const real = globalThis.fetch;
  const realNow = Date.now;
  globalThis.fetch = async () => json(MS);
  Date.now = () => tpe('2026-11-30T16:00:00').getTime();
  try {
    const out = await (await marketBreadthGet({ request: new Request('https://x.test/market-breadth') })).json();
    assert.deepEqual([out.ok, out.available, out.day, out.source, out.up, out.down, out.flat], [true, true, '2026-11-30', 'TWSE MI_INDEX', 788, 235, 59]);
  } finally {
    globalThis.fetch = real;
    Date.now = realNow;
  }
});

function closeServer({ highlight = () => json(TPEX_HIGHLIGHT) } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('MI_5MINS')) return json(fixture('mi5mins-rwd-20261130-excerpt.json'));
    if (url.includes('type=MS')) return json(MS);
    if (url.includes('type=IND')) return json(fixture('mi-index-ind-20261130-excerpt.json'));
    if (url.includes('tpex.org.tw/www/zh-tw/afterTrading/highlight')) {
      assert.match(url, /date=2026%2F11%2F30/);
      return highlight();
    }
    if (url.includes('taifex.com.tw')) return new Response(readFileSync(new URL('./fixtures/taifex-tx-20261130-regular-excerpt.html', import.meta.url), 'utf8'));
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

test('close fill: official breadth joins the single MI_5MINS write; snapshot shows closed + finalized', async () => {
  const intraday = { v: 1, day: '2026-11-30', bars: {}, market: { twse: { source: 'twse-mis', asOf: '2026-11-30T05:30:00.000Z', price: 1 }, breadth: {
    source: 'twse-mis',
    twse: { source: 'twse-mis', status: 'ok', fetchedAt: '2026-11-30T05:44:02.000Z', up: 700, down: 300, flat: 60, noTrade: 4, limitUp: 70, limitDown: 1, covered: 1064, expected: 1092 },
    tpex: { source: 'twse-mis', status: 'ok', fetchedAt: '2026-11-30T05:44:02.000Z', up: 690, down: 140, flat: 44, noTrade: 20, limitUp: 84, limitDown: 0, covered: 894, expected: 897 },
  } } };
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } }, 'intraday:2026-11-30': intraday });
  const { calls, fetchImpl } = closeServer();
  const res = await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl, sleep: async () => {} });
  assert.equal(res.wrote, true);
  assert.equal(kv.puts.length, 1);
  assert.equal(calls.filter((u) => u.includes('type=MS')).length, 1);
  const final = kv.json('market-daily:2026-11-30').final.breadth;
  assert.deepEqual([final.twse.source, final.twse.up, final.twse.limitUp, final.twse.asOf], ['twse-mi-index-ms', 788, 84, '2026-11-30T05:30:00.000Z']);
  assert.deepEqual([final.tpex.source, final.tpex.up, final.tpex.limitUp], ['tpex-highlight', 693, 85]);

  const snap = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe('2026-11-30T16:00:00'));
  assert.deepEqual([snap.breadth.twse.status, snap.breadth.twse.finalized, snap.breadth.twse.up, snap.breadth.twse.expected], ['closed', true, 788, 1092]);
  assert.deepEqual([snap.breadth.tpex.status, snap.breadth.tpex.finalized, snap.breadth.tpex.down], ['closed', true, 138]);
});

test('close fill: MI_5MINS in but breadth 502 at 14:00 → later run still fetches the official counts (not blocked by already_filled)', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  let breadthUp = false;
  const base = closeServer();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (!breadthUp && (url.includes('type=MS') || url.includes('afterTrading/highlight'))) return new Response('Bad Gateway', { status: 502 });
    return base.fetchImpl(url, init);
  };
  const run = (hm) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-11-30T${hm}:00`), fetchImpl, sleep: async () => {} });
  const r1400 = await run('14:00');
  assert.deepEqual([r1400.filled, r1400.errors], [['twse', 'sectors', 'futures'], { breadthTwse: 'http_502', breadthTpex: 'http_502' }]);
  const failed = kv.json('market-daily:2026-11-30').final.breadth.twse;
  assert.deepEqual([failed.errors.map((e) => [e.source, e.error]), failed.up], [[['closeFill', 'http_502']], undefined], 'the failure is recorded, no counts');
  breadthUp = true;
  calls.length = 0;
  const r1500 = await run('15:00');
  assert.deepEqual([r1500.filled, r1500.wrote], [['breadthTwse', 'breadthTpex'], true]);
  assert.ok(calls.every((u) => u.includes('type=MS') || u.includes('highlight')), 'only the breadth sources are retried');
  assert.equal(kv.puts.length, 2);
  const final = kv.json('market-daily:2026-11-30').final;
  assert.deepEqual([final.twse.cumValueMillion, final.breadth.twse.up, final.breadth.tpex.up, final.breadth.twse.status], [995597, 788, 693, 'ok']);
  assert.deepEqual(final.breadth.twse.errors.map((e) => e.error), ['http_502'], 'a later success does not erase the 14:00 failure');
  assert.equal((await run('15:30')).skipped, 'already_filled');
});

test('close fill: TPEx not published → only TWSE stored; snapshot keeps the last intraday round for TPEx as partial with the reason', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } }, 'intraday:2026-11-30': {
    v: 1, day: '2026-11-30', bars: {}, market: { twse: { source: 'twse-mis', price: 1 }, breadth: { source: 'twse-mis',
      tpex: { source: 'twse-mis', status: 'ok', asOf: '2026-11-30T05:29:58.000Z', fetchedAt: '2026-11-30T05:31:02.000Z', windowStart: '2026-11-30T05:26:01.000Z', windowEnd: '2026-11-30T05:29:58.000Z', up: 690, down: 140, flat: 44, noTrade: 20, limitUp: 84, limitDown: 0, covered: 894, expected: 897 } } },
  } });
  const { fetchImpl } = closeServer({ highlight: () => json({ date: '20261130', stat: '查無資料，請重新輸入日期查詢。' }) });
  const res = await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl, sleep: async () => {} });
  assert.deepEqual([res.pending, res.errors], [['breadthTpex'], undefined]);
  const final = kv.json('market-daily:2026-11-30').final.breadth;
  assert.ok(final.twse && !final.tpex);
  const snap = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe('2026-11-30T16:00:00'));
  assert.deepEqual([snap.breadth.tpex.status, snap.breadth.tpex.finalized, snap.breadth.tpex.up], ['partial', false, 690]);
  assert.match(snap.breadth.tpex.finalReason, /櫃買/);
});

test('market_snapshot breadth: stale when no round finished for two rounds during the session', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: daily(), [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { twse: { source: 'twse-mis', asOf: '2026-12-01T02:00:00.000Z' }, breadth: { source: 'twse-mis',
    twse: { source: 'twse-mis', status: 'ok', asOf: '2026-12-01T02:04:01.000Z', fetchedAt: '2026-12-01T02:04:02.000Z', up: 1 },
    tpex: { source: 'twse-mis', status: 'partial', asOf: '2026-12-01T02:04:01.000Z', fetchedAt: '2026-12-01T02:04:02.000Z', up: 1 } } } } });
  const at = async (hm) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T${hm}:00`))).breadth;
  assert.deepEqual([(await at('10:10')).twse.status, (await at('10:10')).tpex.status], ['ok', 'partial']);
  assert.deepEqual([(await at('10:17')).twse.status, (await at('10:17')).tpex.status], ['stale', 'stale']);
});

test('MCP market_snapshot: breadth is a default section, read from KV only — no upstream request', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: daily(), [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { twse: { source: 'twse-mis', asOf: '2026-12-01T02:00:00.000Z' }, breadth: { source: 'twse-mis',
    twse: { source: 'twse-mis', status: 'ok', fetchedAt: '2026-12-01T02:04:02.000Z', up: 521, down: 185, limitUp: 41, limitDown: 2 } } } } });
  const real = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response('no', { status: 503 }); };
  try {
    const call = async (method, params) => {
      const res = await handlePreparedAssetMcp(new Request('https://x.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { health_kv: kv }, { syncToken: 'a'.repeat(32) });
      return (await res.json()).result;
    };
    const init = await call('initialize', {});
    assert.match(init.instructions, /breadth/);
    const tool = (await call('tools/list', {})).tools.find((t) => t.name === 'market_snapshot');
    assert.match(tool.description, /`breadth`/);
    const snap = await call('tools/call', { name: 'market_snapshot', arguments: {} });
    assert.equal(snap.isError, false);
    assert.ok(snap.structuredContent.sections.includes('breadth'));
    assert.equal(snap.structuredContent.breadth.twse.up, 521);
    assert.equal(fetched.length, 0, 'tools never call upstream sources');
  } finally {
    globalThis.fetch = real;
  }
});

test('intraday: main batch timed out or 502 → breadth batches are still sent (only a block stops them); a slow timeout is cut by the time budget', async () => {
  for (const main of [() => { throw new Error('timeout'); }, () => new Response('<html>502 Bad Gateway</html>', { status: 502 })]) {
    const kv = fakeKV({ [`market-daily:${TODAY}`]: daily() });
    const server = misServer({ main });
    await minuteRunner({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, server).run('09:00:02');
    assert.equal(server.calls.filter((c) => c.kind === 'breadth').length, 4);
    assert.deepEqual(breadthOf(kv).round.failed, {});
    assert.deepEqual(Object.keys(breadthOf(kv).batches), ['twse:0', 'twse:1', 'twse:2', 'twse:3']);
  }

  // 主批等到 15 秒才逾時：只剩一批的時間，其餘記 time_budget
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: daily() }) };
  const t = timedMinutes(env, { mainMs: 15000, batchMs: 1500, server: misServer({ main: () => { throw new Error('timeout'); } }) });
  const { out, elapsedMs } = await t.run('09:00:02');
  assert.deepEqual(Object.values(out.breadth.results).map((r) => r.error || 'ok'), ['ok', 'time_budget', 'time_budget', 'time_budget']);
  assert.ok(elapsedMs <= 24000, `${elapsedMs} ms`);
});

// ── 不變式：A 市場各自獨立、B 先時間後完整度、C freshness 照 isLiveSession ─────────

const counts = (up, covered, sourceAt, fetchedAt = sourceAt) => ({ up, down: 0, flat: 0, noTrade: 0, limitUp: 0, limitDown: 0, covered, size: 100, sourceAt, fetchedAt });
const oneBatch = (round, results, batchCount = { twse: 1, tpex: 0 }) => ({ batchCount, expected: { twse: 100, tpex: batchCount.tpex ? 100 : 0 }, round, last: true, results });
const at = (hms) => tpe(`${TODAY}T${hms}`).toISOString();

test('invariant B: truncated batches are checked for source time first — an older 1/100 never replaces a newer 50/100, nor a later but shorter one', () => {
  let s = mergeBreadth(null, oneBatch('09:00', { 'twse:0': counts(50, 50, at('09:00:30')) }), tpe(`${TODAY}T09:00:40`));
  assert.deepEqual([s.batches['twse:0'].covered, s.batches['twse:0'].incomplete], [50, true], 'no earlier value: the truncated batch is used, marked incomplete');

  // 較舊的 1/100（例如邊緣快取回了舊的截斷回應）
  s = mergeBreadth(s, oneBatch('09:01', { 'twse:0': counts(1, 1, at('09:00:10'), at('09:01:20')) }), tpe(`${TODAY}T09:01:30`));
  assert.deepEqual([s.batches['twse:0'].covered, s.round.failed['twse:0']], [50, 'source_time_regressed']);
  // 較新但截得更多
  s = mergeBreadth(s, oneBatch('09:02', { 'twse:0': counts(1, 1, at('09:02:10'), at('09:02:20')) }), tpe(`${TODAY}T09:02:30`));
  assert.deepEqual([s.batches['twse:0'].covered, s.round.failed['twse:0']], [50, 'batch_incomplete:1/100']);
  assert.equal(s.twse.up, 50);
  // 較舊但完整：時間先擋
  s = mergeBreadth(s, oneBatch('09:03', { 'twse:0': counts(100, 100, at('09:00:05'), at('09:03:20')) }), tpe(`${TODAY}T09:03:30`));
  assert.deepEqual([s.batches['twse:0'].covered, s.round.failed['twse:0']], [50, 'source_time_regressed']);
  // 較新且截得較少：採用，仍標 incomplete
  s = mergeBreadth(s, oneBatch('09:04', { 'twse:0': counts(60, 60, at('09:04:10'), at('09:04:20')) }), tpe(`${TODAY}T09:04:30`));
  assert.deepEqual([s.batches['twse:0'].covered, s.batches['twse:0'].incomplete, s.twse.status], [60, true, 'partial']);
  // 完整的新值
  s = mergeBreadth(s, oneBatch('09:05', { 'twse:0': counts(100, 100, at('09:05:10'), at('09:05:20')) }), tpe(`${TODAY}T09:05:30`));
  assert.deepEqual([s.batches['twse:0'].covered, s.batches['twse:0'].incomplete, s.twse.status], [100, undefined, 'ok']);
  // 之後再來截斷的：舊值完整就不採用
  s = mergeBreadth(s, oneBatch('09:06', { 'twse:0': counts(80, 80, at('09:06:10'), at('09:06:20')) }), tpe(`${TODAY}T09:06:30`));
  assert.deepEqual([s.batches['twse:0'].covered, s.round.failed['twse:0'], s.twse.up], [100, 'batch_incomplete:80/100', 100]);
  // 舊 JSON（來源時間落後抓取超過 3 分鐘）就算列數完整也不採用
  s = mergeBreadth(s, oneBatch('09:10', { 'twse:0': counts(100, 100, at('09:06:00'), at('09:10:20')) }), tpe(`${TODAY}T09:10:30`));
  assert.deepEqual([s.batches['twse:0'].sourceAt, s.round.failed['twse:0']], [at('09:05:10'), 'source_not_updated']);
});

test('invariant A: one market without a code list this minute → only that market goes stale with its counts kept; the other keeps updating', () => {
  const both = { twse: 1, tpex: 1 };
  let s = mergeBreadth(null, oneBatch('09:00', { 'twse:0': counts(50, 100, at('09:00:30')), 'tpex:0': counts(40, 100, at('09:00:31')) }, both), tpe(`${TODAY}T09:00:40`));
  assert.deepEqual([s.twse.status, s.tpex.status], ['ok', 'ok']);
  s = mergeBreadth(s, oneBatch('09:05', { 'twse:0': counts(55, 100, at('09:05:30')) }, { twse: 1, tpex: 0 }), tpe(`${TODAY}T09:05:40`));
  assert.deepEqual([s.twse.status, s.twse.up], ['ok', 55]);
  assert.deepEqual([s.tpex.status, s.tpex.up, s.tpex.errors.at(-1).error, s.tpex.expected], ['stale', 40, 'codes_not_prepared', 100]);
  assert.deepEqual(s.twse.errors, [], 'the other market records nothing');
  assert.deepEqual(s.batches['tpex:0'].up, 40);
});

const breadthIntraday = (day, breadth, extra = {}) => ({ v: 1, day, bars: {}, market: { twse: { source: 'twse-mis', asOf: `${day}T02:00:00.000Z` }, breadth, ...extra } });
const summary = (up, asOf, extra = {}) => ({ source: 'twse-mis', status: 'ok', asOf, fetchedAt: asOf, windowStart: asOf, windowEnd: asOf, up, down: 1, flat: 1, noTrade: 1, limitUp: 0, limitDown: 0, covered: 103, expected: 103, ...extra });
// 收盤定案要七欄齊全；只有 up 的舊資料不算定案。
const closeCounts = (up) => ({ up, down: 235, flat: 59, noTrade: 5, limitUp: 84, limitDown: 1, covered: up + 299 });

test('invariant A (read): TPEx failed all day today while TWSE is fine → TPEx falls back to its own last value (stale, with the reason), TWSE stays today', async () => {
  const yesterday = '2026-11-30';
  const kv = fakeKV({
    [`market-daily:${TODAY}`]: daily(),
    [`intraday:${TODAY}`]: breadthIntraday(TODAY, { source: 'twse-mis',
      twse: summary(520, '2026-12-01T02:04:01.000Z'),
      tpex: { source: 'twse-mis', status: 'unavailable', reason: 'http_502', fetchedAt: '2026-12-01T02:04:02.000Z', failedBatches: [{ batch: 'tpex:0', error: 'http_502' }],
        errors: [{ source: 'mis', error: 'http_502', at: '2026-12-01T02:04:02.000Z' }] } }),
    [`market-daily:${yesterday}`]: { v: 1, day: yesterday, calendar: { closed: false }, final: { breadth: {
      twse: { source: 'twse-mi-index-ms', asOf: '2026-11-30T05:30:00.000Z', status: 'ok', ...closeCounts(788) },
      tpex: { source: 'tpex-highlight', asOf: '2026-11-30T05:30:00.000Z', status: 'ok', ...closeCounts(693) } } } },
  });
  const read = async (hm) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T${hm}:00`))).breadth;
  const live = await read('10:06');
  assert.deepEqual([live.twse.day, live.twse.status, live.twse.up], [TODAY, 'ok', 520]);
  assert.deepEqual([live.tpex.day, live.tpex.status, live.tpex.up, live.tpex.reason, live.tpex.finalized], [yesterday, 'stale', 693, 'no_data_today', true]);
  assert.deepEqual(live.tpex.errors.map((e) => [e.source, e.error]), [['mis', 'http_502']], 'today\'s failure is carried with the fallback');
  assert.deepEqual(live.twse.errors, []);
  // 收盤後照其他區的規則：盤外是 closed，但 day 是昨天、reason no_data_today、errors 帶今天的失敗，不能當今天正常收盤
  const after = await read('16:00');
  assert.deepEqual([after.tpex.day, after.tpex.status, after.tpex.reason, after.tpex.errors.map((e) => e.error)], [yesterday, 'closed', 'no_data_today', ['http_502']]);
});

test('invariant A (read): neither market has today\'s counts and nothing older is cached → each says unavailable with its own reason', async () => {
  const kv = fakeKV({
    [`market-daily:${TODAY}`]: daily(),
    [`intraday:${TODAY}`]: breadthIntraday(TODAY, { source: 'twse-mis',
      twse: { source: 'twse-mis', status: 'unavailable', reason: 'intraday_source_blocked', fetchedAt: '2026-12-01T02:04:02.000Z', failedBatches: [{ batch: 'twse:0', error: 'intraday_source_blocked' }] },
      tpex: { source: 'twse-mis', status: 'unavailable', reason: 'http_502', fetchedAt: '2026-12-01T02:04:02.000Z' } }),
  });
  const b = (await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T10:06:00`))).breadth;
  assert.deepEqual([b.twse.status, b.twse.reason, b.twse.failedBatches.length], ['unavailable', 'intraday_source_blocked', 1]);
  assert.deepEqual([b.tpex.status, b.tpex.reason], ['unavailable', 'http_502']);
});

test('invariant C: calendar unknown — freshness still follows the session clock: stale when the source stopped mid-session, never "waiting for the close"', async () => {
  const unknownDaily = { v: 1, day: TODAY, breadthCodes: CODES };
  const kvWith = (asOf) => fakeKV({ [`market-daily:${TODAY}`]: unknownDaily, [`intraday:${TODAY}`]: breadthIntraday(TODAY, { source: 'twse-mis', twse: summary(520, asOf), tpex: summary(400, asOf) }) });
  const read = async (kv, hm) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['state', 'breadth'] }, tpe(`${TODAY}T${hm}:00`)));

  const stopped = kvWith('2026-12-01T01:30:00.000Z'); // 09:30
  const mid = await read(stopped, '10:30');
  assert.equal(mid.state.session, 'unknown');
  assert.deepEqual([mid.breadth.twse.status, mid.breadth.twse.finalReason, mid.breadth.tpex.status], ['stale', undefined, 'stale']);

  const fresh = await read(kvWith('2026-12-01T02:25:00.000Z'), '10:30'); // 10:25
  assert.deepEqual([fresh.breadth.twse.status, fresh.breadth.twse.finalized], ['ok', undefined]);

  // 13:30 後：stale 只在盤中，盤外沒有官方家數一律 partial 等官方值（最後一輪停在 12:30 也一樣，盤中那段已經是 stale）
  const nearClose = await read(kvWith('2026-12-01T05:28:00.000Z'), '14:10');
  assert.deepEqual([nearClose.breadth.twse.status, nearClose.breadth.twse.finalized], ['partial', false]);
  assert.match(nearClose.breadth.twse.finalReason, /證交所/);
  const stoppedAt1230 = kvWith('2026-12-01T04:30:00.000Z');
  const early = await read(stoppedAt1230, '14:10');
  assert.deepEqual([early.breadth.twse.status, early.breadth.twse.finalized], ['partial', false]);
  assert.equal((await read(stoppedAt1230, '13:20')).breadth.twse.status, 'stale', 'the 12-minute rule applies during the session');
});

test('invariant C: open session with a known calendar behaves the same; after the close with official counts it is closed', async () => {
  const kv = fakeKV({
    [`market-daily:${TODAY}`]: { ...daily(), final: { breadth: { twse: { source: 'twse-mi-index-ms', asOf: '2026-12-01T05:30:00.000Z', status: 'ok', ...closeCounts(600) } } } },
    [`intraday:${TODAY}`]: breadthIntraday(TODAY, { source: 'twse-mis', twse: summary(520, '2026-12-01T01:30:00.000Z'), tpex: summary(400, '2026-12-01T05:28:00.000Z') }),
  });
  const read = async (hm) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T${hm}:00`))).breadth;
  assert.equal((await read('10:30')).twse.status, 'stale');
  const after = await read('14:10');
  assert.deepEqual([after.twse.status, after.twse.finalized, after.twse.up], ['closed', true, 600]);
  assert.deepEqual([after.tpex.status, after.tpex.finalized, after.tpex.up], ['partial', false, 400]);
});

// ── 缺列、缺欄不補 0 ─────────────────────────────────────────────

const msWith = (edit) => {
  const t = MS.tables[0];
  return { ...MS, tables: [{ ...t, ...edit(t) }] };
};
const withoutRow = (label) => msWith((t) => ({ data: t.data.filter((r) => !r[0].startsWith(label)) }));
const withCell = (label, cell) => msWith((t) => ({ data: t.data.map((r) => (r[0].startsWith(label) ? [r[0], r[1], cell] : r)) }));

test('close parse: MS missing a row, an empty or non-numeric cell, or a count without the limit in parentheses → error naming the field, never 0', () => {
  assert.deepEqual(parseTwseBreadthClose(withoutRow('持平'), '2026-11-30'), { error: 'mi_index_ms_missing:flat' });
  assert.deepEqual(parseTwseBreadthClose(withoutRow('未成交'), '2026-11-30'), { error: 'mi_index_ms_missing:noTrade' });
  assert.deepEqual(parseTwseBreadthClose(withoutRow('上漲'), '2026-11-30'), { error: 'mi_index_ms_missing:up,limitUp' });
  assert.deepEqual(parseTwseBreadthClose(withCell('持平', ''), '2026-11-30'), { error: 'mi_index_ms_missing:flat' });
  assert.deepEqual(parseTwseBreadthClose(withCell('持平', '-'), '2026-11-30'), { error: 'mi_index_ms_missing:flat' });
  assert.deepEqual(parseTwseBreadthClose(withCell('下跌', '235'), '2026-11-30'), { error: 'mi_index_ms_missing:down,limitDown' });
  // 列被截成兩欄：不拿「整體市場」那一欄頂替
  assert.deepEqual(parseTwseBreadthClose(msWith((t) => ({ data: t.data.map((r) => (r[0] === '持平' ? r.slice(0, 2) : r)) })), '2026-11-30'), { error: 'mi_index_ms_missing:flat' });
  assert.deepEqual(parseTwseBreadthClose(msWith(() => ({ fields: ['類型', '整體市場'] })), '2026-11-30'), { error: 'mi_index_ms_no_stock_column' });
  assert.deepEqual(parseTwseBreadthClose({ ...MS, tables: [] }, '2026-11-30'), { error: 'mi_index_ms_no_table' });
});

test('close parse: TPEx highlight with a missing column, "-" or an empty cell → error naming the fields', () => {
  const t = TPEX_HIGHLIGHT.tables[0];
  const edit = (name, v) => ({ ...TPEX_HIGHLIGHT, tables: [{ ...t, data: [t.data[0].map((x, i) => (t.fields[i] === name ? v : x))] }] });
  assert.deepEqual(parseTpexBreadthClose(edit('平盤家數', '-'), '2026-11-30'), { error: 'tpex_missing_fields:flat' });
  assert.deepEqual(parseTpexBreadthClose(edit('跌停家數', ''), '2026-11-30'), { error: 'tpex_missing_fields:limitDown' });
  const noFlatColumn = { ...TPEX_HIGHLIGHT, tables: [{ ...t, fields: t.fields.map((f) => (f === '平盤家數' ? '平盤' : f)) }] };
  assert.deepEqual(parseTpexBreadthClose(noFlatColumn, '2026-11-30'), { error: 'tpex_missing_fields:flat' });
});

test('close fill: MS without the 持平 row is not finalized — the earlier value is kept, the reason recorded, and a later run completes it', async () => {
  // 舊版留下只有 up 的收盤值：欄位不齊，不算定案
  const legacy = { source: 'twse-mi-index-ms', status: 'ok', asOf: '2026-11-30T05:30:00.000Z', up: 788 };
  const lastRound = { source: 'twse-mis', status: 'ok', asOf: '2026-11-30T05:29:58.000Z', fetchedAt: '2026-11-30T05:31:02.000Z', up: 700, down: 300, flat: 60, noTrade: 4, limitUp: 70, limitDown: 1, covered: 1064, expected: 1092 };
  const kv = fakeKV({
    'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false }, final: { breadth: { twse: legacy } } },
    'intraday:2026-11-30': { v: 1, day: '2026-11-30', bars: {}, market: { twse: { source: 'twse-mis', price: 1 }, breadth: { source: 'twse-mis', twse: lastRound } } },
  });
  let ms = withoutRow('持平');
  const base = closeServer();
  const fetchImpl = async (url, init) => (url.includes('type=MS') ? json(ms) : base.fetchImpl(url, init));
  const run = (hm) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-11-30T${hm}:00`), fetchImpl, sleep: async () => {} });

  const r1400 = await run('14:00');
  assert.deepEqual(r1400.errors, { breadthTwse: 'mi_index_ms_missing:flat' });
  assert.ok(!r1400.filled.includes('breadthTwse'));
  const kept = kv.json('market-daily:2026-11-30').final.breadth.twse;
  assert.deepEqual([kept.up, kept.flat, kept.errors.map((e) => e.error)], [788, undefined, ['mi_index_ms_missing:flat']], 'old value kept, no 0 filled in');
  const snap = await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe('2026-11-30T16:00:00'));
  // 讀取端不當定案：沿用盤中最後一輪，partial 並附收盤報表缺什麼
  assert.deepEqual([snap.breadth.twse.status, snap.breadth.twse.finalized, snap.breadth.twse.up], ['partial', false, 700]);
  assert.deepEqual(snap.breadth.twse.errors.map((e) => [e.source, e.error]), [['closeFill', 'mi_index_ms_missing:flat']]);

  ms = MS;
  const r1500 = await run('15:00');
  assert.deepEqual(r1500.filled, ['breadthTwse']);
  const done = kv.json('market-daily:2026-11-30').final.breadth.twse;
  assert.deepEqual([done.up, done.flat, done.noTrade, done.status], [788, 59, 5, 'ok']);
  assert.equal((await run('15:30')).skipped, 'already_filled');
});

test('countBreadth: a traded row without u/w is not a valid row — never counted as "not at the limit"', () => {
  const row = (extra) => ({ c: '2330', d: '20261201', y: '100.0000', u: '110.0000', w: '90.0000', tlong: '1796095317000', ...extra });
  const out = countBreadth({ msgArray: [row({ z: '110.0000', u: '-' }), row({ z: '95.0000', w: '' }), row({ z: '101.0000' }), row({ z: '-', u: '-' })] }, TODAY);
  assert.deepEqual(out, { up: 1, down: 0, flat: 0, noTrade: 1, limitUp: 0, limitDown: 0, covered: 2, sourceAt: '2026-12-01T03:21:57.000Z' });
});

test('mergeBreadth: a stored batch missing a count leaves that total null and the market partial, not summed as 0', () => {
  const { limitUp, ...noLimit } = counts(100, 100, at('09:00:30'));
  const s = mergeBreadth(null, oneBatch('09:00', { 'twse:0': noLimit }), tpe(`${TODAY}T09:00:40`));
  assert.deepEqual([s.twse.up, s.twse.limitUp, s.twse.status, s.twse.missing, s.twse.errors.map((e) => e.error)], [100, null, 'partial', ['limitUp'], ['batch_missing_fields:limitUp']]);
});

test('after the close: a complete 13:30 round followed by an all-502 13:35 round stays partial (failure only in errors) until the official counts arrive, then closed', async () => {
  const failed = { source: 'mis', error: 'http_502', at: '2026-12-01T05:35:02.000Z' };
  // 寫入端在 13:35 全部失敗時把區塊標 stale、沿用 13:30 的完整家數
  const lastRound = (up) => summary(up, '2026-12-01T05:30:00.000Z', { status: 'stale', errors: [failed] });
  const kv = fakeKV({
    [`market-daily:${TODAY}`]: daily(),
    [`intraday:${TODAY}`]: breadthIntraday(TODAY, { source: 'twse-mis', twse: lastRound(520), tpex: lastRound(400) }),
  });
  const read = async (hm) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['breadth'] }, tpe(`${TODAY}T${hm}:00`))).breadth;
  const pending = await read('13:40');
  for (const m of ['twse', 'tpex']) {
    assert.deepEqual([pending[m].status, pending[m].finalized, pending[m].day], ['partial', false, TODAY], m);
    assert.deepEqual(pending[m].errors.map((e) => e.error), ['http_502'], `${m}: the failure stays in errors`);
  }
  assert.equal((await read('15:30')).twse.status, 'partial', 'still waiting, never stale after the close');

  kv.data.set(`market-daily:${TODAY}`, JSON.stringify(daily({ final: { breadth: {
    twse: { source: 'twse-mi-index-ms', asOf: '2026-12-01T05:30:00.000Z', status: 'ok', ...closeCounts(600) },
    tpex: { source: 'tpex-highlight', asOf: '2026-12-01T05:30:00.000Z', status: 'ok', ...closeCounts(450) } } } })));
  const settled = await read('15:30');
  assert.deepEqual([settled.twse.status, settled.twse.finalized, settled.twse.up], ['closed', true, 600]);
  assert.deepEqual([settled.tpex.status, settled.tpex.finalized, settled.tpex.up], ['closed', true, 450]);
});
