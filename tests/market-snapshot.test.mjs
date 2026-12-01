import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  marketState, settlementDateOf, freshness, parseMisIndices, mergeMarketMinute,
  parseMi5Rwd, parseMi5OpenApi, minuteRowsFrom5Sec, rowAt, turnoverComparison,
} from '../functions/market-data.js';
import {
  PRE_OPEN_CRON, EVENING_CRON, prepareMarketDaily, runPreOpen, fillMarketClose,
  readMarketSnapshot, readIndexTurnover, readTaiexTurnover, fetchMarketMinute,
} from '../functions/market-snapshot.js';
import { recordIntradayMinute, INTRADAY_CRON } from '../functions/intraday.js';
import { AUTO_DAILY_CRON } from '../functions/auto-daily.js';
import { handlePreparedAssetMcp, PREPARED_ASSET_TOOLS } from '../functions/ai-connector-prepared.js';

globalThis.caches = { default: { match: async () => null, put: async () => {} } };

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const MIS = fixture('mis-t00-o00-20261201.json');
const MI5_RWD = fixture('mi5mins-rwd-20261130-excerpt.json');
const MI5_OPENAPI = fixture('mi5mins-openapi-20261130-excerpt.json');
const MIS_SECTORS = fixture('mis-sectors-stocks-20261201-excerpt.json');
const MIS_FUTURES = fixture('mis-futures-side-20261201.json');
const MI_INDEX = fixture('mi-index-ind-20261130-excerpt.json');
const SHARES_TEXT = readFileSync(new URL('./fixtures/twse-t187ap03-L-excerpt.json', import.meta.url), 'utf8');
const DAY_ALL = fixture('twse-stock-day-all-20261130-excerpt.json');
const TPEX_CODES = fixture('tpex-daily-market-value-20261130-excerpt.json');
const TAIFEX_CLOSE = readFileSync(new URL('./fixtures/taifex-tx-20261130-regular-excerpt.html', import.meta.url), 'utf8');
const TAIFEX_INTRADAY = readFileSync(new URL('./fixtures/taifex-tx-20261201-intraday-excerpt.html', import.meta.url), 'utf8');
const NO_DATA = { stat: '很抱歉，沒有符合條件的資料!' };
const OPEN = { closed: false, reason: null, source: 'twse' };
const tpe = (s) => new Date(`${s}+08:00`);

function fakeKV(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const puts = [];
  const gets = [];
  return {
    data, puts, gets,
    get: async (k) => { gets.push(k); return data.get(k) ?? null; },
    put: async (k, v, opts) => { data.set(k, v); puts.push({ k, opts }); },
    json: (k) => JSON.parse(data.get(k)),
  };
}

const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...(init.headers || {}) }, ...init });

// 每分鐘一列的假 MI_5MINS：09:00 起每分鐘 perMinute 張，13:30 收盤集合競價再加 closeExtra。
function syntheticRwd(perMinute, closeExtra = 0) {
  const data = [];
  let lots = 0;
  for (let m = 9 * 60; m <= 13 * 60 + 30; m++) {
    const time = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
    if (m > 9 * 60) lots += perMinute;
    if (m === 13 * 60 + 30) lots += closeExtra;
    data.push([time, '0', '0', '0', '0', m > 9 * 60 ? String(lots / 4) : '', m > 9 * 60 ? lots.toLocaleString('en-US') : '', m > 9 * 60 ? String(lots / 10) : '']);
  }
  return { stat: 'OK', fields: MI5_RWD.fields, data };
}

// ── 市場狀態 ─────────────────────────────────────────────

test('marketState: every session boundary on a trading day', () => {
  const at = (hm) => marketState(tpe(`2026-12-01T${hm}:00`), OPEN).session;
  assert.equal(at('08:29'), 'closed');
  assert.equal(at('08:30'), 'pre_open');
  assert.equal(at('08:59'), 'pre_open');
  assert.equal(at('09:00'), 'open');
  assert.equal(at('13:29'), 'open');
  assert.equal(at('13:30'), 'closed');
  assert.equal(at('14:00'), 'after_hours_fixed');
  assert.equal(at('14:29'), 'after_hours_fixed');
  assert.equal(at('14:30'), 'closed');
  const s = marketState(tpe('2026-12-01T10:00:00'), OPEN);
  assert.equal(s.marketDay, true);
  assert.equal(s.halfDay, false);
});

test('marketState: weekend and calendar holiday are holiday; missing calendar is unknown, not guessed', () => {
  const sat = marketState(tpe('2026-12-05T10:00:00'), OPEN);
  assert.deepEqual([sat.session, sat.marketDay, sat.holiday], ['holiday', false, '週六休市']);
  const hol = marketState(tpe('2026-10-09T10:00:00'), { closed: true, reason: '國慶日補假', source: 'twse' });
  assert.deepEqual([hol.session, hol.marketDay, hol.holiday], ['holiday', false, '國慶日補假']);
  const unk = marketState(tpe('2026-12-01T10:00:00'), { closed: null });
  assert.deepEqual([unk.session, unk.marketDay], ['unknown', null]);
});

test('settlementDay: TX monthly settlement is the third Wednesday', () => {
  assert.equal(settlementDateOf(2026, 12), '2026-12-16');
  assert.equal(settlementDateOf(2026, 7), '2026-07-15'); // 7/1 本身是週三
  assert.equal(settlementDateOf(2026, 9), '2026-09-16');
  assert.equal(marketState(tpe('2026-12-16T10:00:00'), OPEN).settlementDay, true);
  assert.equal(marketState(tpe('2026-12-09T10:00:00'), OPEN).settlementDay, false);
  assert.equal(marketState(tpe('2026-12-16T10:00:00'), OPEN).settlementDate, '2026-12-16');
});

// ── 解析 ─────────────────────────────────────────────

test('parseMisIndices: real t00/o00 response → index fields and cumulative lots/trades', () => {
  const out = parseMisIndices(MIS, '2026-12-01');
  assert.deepEqual(out.twse, {
    asOf: '2026-12-01T02:30:15.000Z', time: '10:30', price: 41965.84, prevClose: 41119.55, change: 846.29, changePct: 2.06,
    open: 41118.57, high: 42041.72, low: 41118.57, lots: 6541954, trades: 1628075,
  });
  assert.equal(out.tpex.price, 319.21);
  assert.equal(out.tpex.lots, 918710);
  assert.deepEqual(parseMisIndices(MIS, '2026-12-02').twse, { error: 'mis_not_today', sourceDay: '2026-12-01' });
  assert.deepEqual(parseMisIndices({ msgArray: [] }, '2026-12-01').tpex, { error: 'mis_missing_row' });
  const dash = { msgArray: [{ ...MIS.msgArray[0], z: '-' }] };
  assert.deepEqual(parseMisIndices(dash, '2026-12-01').twse, { error: 'mis_missing_fields' });
});

test('MI_5MINS: last 5-second row of each minute, labelled as cumulative up to HH:MM:00', () => {
  const { minutes } = parseMi5Rwd(MI5_RWD);
  // 09:00:00 那列還沒有成交 → 略過；10:20 = 10:20:00 那列（對照官方 5,173,957 張、1,191,499 筆）
  assert.deepEqual(minutes[0], ['09:01', 236997, 80939, 34131]);
  assert.deepEqual(rowAt(minutes, '10:20'), ['10:20', 5173957, 1191499, 357963]);
  assert.deepEqual(minutes[minutes.length - 1], ['13:30', 12121392, 2574853, 995597]);
  assert.deepEqual(parseMi5OpenApi(MI5_OPENAPI).minutes, minutes);
  assert.deepEqual(minuteRowsFrom5Sec([
    { time: '10:00:55', lots: 1, trades: 1, value: 1 }, { time: '10:01:00', lots: 2, trades: 2, value: 2 }, { time: '10:01:05', lots: 3, trades: 3, value: 3 },
  ]), [['10:01', 2, 2, 2], ['10:02', 3, 3, 3]]);
  assert.deepEqual(parseMi5Rwd(NO_DATA), { noData: true });
  assert.match(parseMi5Rwd({ stat: '查詢日期大於今日' }).error, /mi5_stat/);
  assert.deepEqual(parseMi5Rwd(null), { error: 'mi5_not_json' });
});

test('volume ratio and full-day projection from previous days at the same minute', () => {
  const day = (lotsAt1020, full) => ({ minutes: [['10:20', lotsAt1020, 1, 100], ['13:30', full, 2, 900]] });
  const days = [{ day: '2026-11-30', ...day(5000, 10000) }, { day: '2026-11-27', ...day(4000, 12000) }];
  const out = turnoverComparison(6000, '10:21', days);
  // 量比 = 6000 / avg(5000, 4000)；預估 = 6000 × avg(10000/5000, 12000/4000)
  assert.equal(out.volumeRatio, 1.33);
  assert.equal(out.projectedLots, 15000);
  assert.equal(out.comparisonDays, 2);
  assert.deepEqual(out.prev5, [{ day: '2026-11-30', cumLots: 5000, cumValueMillion: 100 }, { day: '2026-11-27', cumLots: 4000, cumValueMillion: 100 }]);
  assert.deepEqual(turnoverComparison(6000, '09:00', days), { prev5: [], volumeRatio: null, projectedLots: null, comparisonDays: 0 });
});

// ── 狀態 ─────────────────────────────────────────────

test('failed fetch keeps the previous values, marks stale with error; decreasing volume is suspect', () => {
  const t1 = tpe('2026-12-01T10:30:20');
  const parsed = parseMisIndices(MIS, '2026-12-01');
  const ok = mergeMarketMinute(null, parsed.twse, t1);
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.turnover, [['10:30', 6541954, 1628075]]);
  const failed = mergeMarketMinute(ok, { error: 'http_503' }, tpe('2026-12-01T10:31:05'));
  assert.equal(failed.status, 'stale');
  assert.equal(failed.error, 'http_503');
  assert.equal(failed.price, 41965.84);
  assert.equal(failed.asOf, ok.asOf);
  assert.deepEqual(failed.turnover, ok.turnover);
  const down = mergeMarketMinute(ok, { ...parsed.twse, time: '10:31', lots: 6000000 }, tpe('2026-12-01T10:31:05'));
  assert.equal(down.status, 'suspect');
  assert.deepEqual(down.turnover, ok.turnover);
  const recovered = mergeMarketMinute(failed, { ...parsed.twse, time: '10:32', lots: 6600000 }, tpe('2026-12-01T10:32:05'));
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.error, undefined);
});

test('freshness: stale only during the session by age; closed after the close', () => {
  const block = { asOf: tpe('2026-12-01T10:30:00').toISOString(), status: 'ok' };
  const open = (hm) => [marketState(tpe(`2026-12-01T${hm}`), OPEN), tpe(`2026-12-01T${hm}`)];
  assert.equal(freshness(block, ...open('10:32:00')), 'ok');
  assert.equal(freshness(block, ...open('10:34:00')), 'stale');
  assert.equal(freshness({ ...block, error: 'timeout' }, ...open('10:31:00')), 'stale');
  assert.equal(freshness(block, ...open('15:00:00')), 'closed');
  assert.equal(freshness(block, marketState(tpe('2026-12-05T10:00:00'), OPEN), tpe('2026-12-05T10:00:00')), 'closed');
});

// ── 盤中收集：同一次 KV 寫入 ─────────────────────────────────

const quoteAt = (iso) => async () => ({ quotes: { '0050': { price: 70, isStale: false, asOfDate: iso, priceSource: 'last' } } });

test('intraday cron: market block rides on the single per-minute put; MIS called once per run', async () => {
  const kv = fakeKV();
  let misCalls = 0;
  const run = (hms, parsed) => recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, {
    now: () => tpe(`2026-12-01T${hms}`), marketClosed: async () => false, scanSymbols: async () => [],
    fetchQuotes: quoteAt(tpe(`2026-12-01T${hms}`).toISOString()),
    fetchMarket: async (day) => { misCalls++; assert.equal(day, '2026-12-01'); return parsed; },
  });
  const parsed = parseMisIndices(MIS, '2026-12-01');
  const minuteWrites = () => kv.puts.filter((p) => p.k === 'intraday:2026-12-01').length;
  await run('10:30:20', parsed);
  assert.equal(minuteWrites(), 1);
  assert.equal(misCalls, 1);
  await run('10:31:05', { twse: { error: 'timeout' }, tpex: { error: 'timeout' } });
  assert.equal(minuteWrites(), 2, 'still one write per minute');
  assert.equal(misCalls, 2);
  assert.ok(kv.puts.every((p) => p.k === 'intraday:2026-12-01' || p.k === 'intraday-symbols'));
  const doc = kv.json('intraday:2026-12-01');
  assert.deepEqual(doc.bars['0050'].map((b) => b[0]), ['10:30', '10:31']);
  assert.equal(doc.market.twse.status, 'stale');
  assert.equal(doc.market.twse.error, 'timeout');
  assert.equal(doc.market.twse.price, 41965.84);
  assert.equal(doc.market.tpex.price, 319.21);
});

test('fetchMarketMinute: one batched MIS request with Referer; 429, timeout-ish errors and non-JSON become per-market errors', async () => {
  const seen = [];
  const route = (body) => async (url, init) => { seen.push([url, init.headers]); return url.includes('futures_side') ? json({ msgArray: [] }) : body(); };
  const ok = await fetchMarketMinute({}, '2026-12-01', { fetchImpl: route(() => json(MIS)) });
  const stockInfo = seen.filter(([u]) => u.includes('getStockInfo'));
  assert.equal(stockInfo.length, 1);
  assert.match(stockInfo[0][0], /ex_ch=tse_t00\.tw\|otc_o00\.tw\|tse_t01\.tw/);
  assert.equal(stockInfo[0][1].referer, 'https://mis.twse.com.tw/stock/index.jsp');
  assert.equal(ok.twse.lots, 6541954);
  const only = (r) => fetchMarketMinute({}, '2026-12-01', { fetchImpl: route(r) }).then(({ twse, tpex }) => ({ twse, tpex }));
  assert.deepEqual(await only(() => new Response('busy', { status: 429 })), { twse: { error: 'http_429' }, tpex: { error: 'http_429' } });
  assert.deepEqual(await only(() => new Response('<html>')), { twse: { error: 'not_json' }, tpex: { error: 'not_json' } });
  assert.deepEqual(await only(() => { throw new Error('network down'); }), { twse: { error: 'network down' }, tpex: { error: 'network down' } });
});

// ── 每日：前 5 日 ────────────────────────────────────────

function mi5Server({ perDay = {}, openapi = null, lastModified = null } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    if (url === SHARES_URL) return new Response(SHARES_TEXT);
    if (url === DAY_ALL_URL) return json(DAY_ALL);
    if (url === TPEX_CODES_URL) return json(TPEX_CODES);
    calls.push(url);
    if (url.startsWith('https://openapi.twse.com.tw/')) {
      return openapi ? json(openapi, { headers: lastModified ? { 'last-modified': lastModified } : {} }) : new Response('down', { status: 503 });
    }
    const ymd = /date=(\d{8})/.exec(url)?.[1];
    const body = perDay[ymd];
    if (body instanceof Response) return body;
    return json(body ?? NO_DATA);
  };
  return { calls, fetchImpl };
}
const SHARES_URL = 'https://openapi.twse.com.tw/v1/opendata/t187ap03_L';
const DAY_ALL_URL = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';
const TPEX_CODES_URL = 'https://www.tpex.org.tw/openapi/v1/tpex_daily_market_value';
const calendar = (closedDays = {}) => async (day) => (day in closedDays ? { closed: true, reason: closedDays[day], source: 'twse' } : OPEN);

test('daily prep: walks back 5 trading days (holiday skipped via calendar), sequential with gaps, one KV write', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server({ perDay: {
    20261130: syntheticRwd(100), 20261127: syntheticRwd(100), 20261126: syntheticRwd(100), 20261124: syntheticRwd(100), 20261123: syntheticRwd(100),
  } });
  const sleeps = [];
  const res = await prepareMarketDaily({ health_kv: kv }, {
    now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async (ms) => { sleeps.push(ms); },
    marketClosedStatus: calendar({ '2026-11-25': '測試休市' }),
  });
  assert.equal(res.comparisonDays, 5);
  assert.equal(calls.length, 5);
  assert.ok(!calls.some((u) => u.includes('20261125')), 'closed day is not fetched');
  assert.deepEqual(sleeps, [2500, 2500, 2500, 2500]);
  assert.equal(kv.puts.length, 1);
  assert.equal(kv.puts[0].k, 'market-daily:2026-12-01');
  const doc = kv.json('market-daily:2026-12-01');
  assert.deepEqual(doc.prev5.twse.days.map((d) => d.day), ['2026-11-30', '2026-11-27', '2026-11-26', '2026-11-24', '2026-11-23']);
  assert.equal(doc.prev5.twse.status, 'ok');
  assert.equal(doc.prev5.tpex.status, 'partial');
  assert.match(doc.prev5.tpex.reason, /櫃買/);
  assert.equal(doc.calendar.closed, false);

  const again = await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:30:00'), fetchImpl, marketClosedStatus: calendar() });
  assert.equal(again.skipped, 'already_prepared');
  assert.equal(calls.length, 5);
  assert.equal(kv.puts.length, 1);
});

test('daily prep: reuses yesterday\'s prev5 + close fill from KV, so a normal day fetches nothing new', async () => {
  const prevDays = ['2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23'].map((day) => ({ day, minutes: parseMi5Rwd(syntheticRwd(100)).minutes }));
  const kv = fakeKV({
    'market-daily:2026-11-30': { v: 1, day: '2026-11-30', prev5: { twse: { comparisonDays: 5, days: prevDays } }, final: { twse: { minutes: parseMi5Rwd(syntheticRwd(200)).minutes } } },
  });
  const { calls, fetchImpl } = mi5Server();
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.equal(res.comparisonDays, 5);
  assert.equal(calls.length, 0);
  const days = kv.json('market-daily:2026-12-01').prev5.twse.days;
  assert.deepEqual(days.map((d) => d.day), ['2026-11-30', '2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24']);
  assert.equal(days[0].minutes.at(-1)[1], 200 * 270);
});

test('daily prep: a 429 stops further requests, keeps what it has and marks partial; pre-open retries only every 10 minutes', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261130: syntheticRwd(100), 20261127: new Response('slow down', { status: 429 }) } });
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.equal(res.comparisonDays, 1);
  assert.match(res.error, /2026-11-27 http_429/);
  assert.equal(calls.length, 2);
  const prev = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.equal(prev.status, 'partial');
  assert.equal(prev.comparisonDays, 1);

  assert.equal((await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:31:00'), fetchImpl })).skipped, 'not_retry_minute');
  assert.equal(calls.length, 2);
  const still = await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:40:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.equal(still.wrote, false, 'no improvement → no write');
  assert.equal(kv.puts.length, 1);
});

test('daily prep: OpenAPI MI_5MINS is used for the latest day only when Last-Modified proves which day it is', async () => {
  const run = async (lastModified) => {
    const kv = fakeKV();
    const { fetchImpl } = mi5Server({ perDay: { 20261130: new Response('reset', { status: 503 }) }, openapi: MI5_OPENAPI, lastModified });
    await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
    return kv.json('market-daily:2026-12-01').prev5.twse;
  };
  const good = await run('Mon, 30 Nov 2026 21:22:43 GMT'); // 台北 12/1 05:22
  assert.equal(good.days[0].day, '2026-11-30');
  assert.equal(good.days[0].source, 'twse-mi5mins-openapi');
  const tooOld = await run('Mon, 30 Nov 2026 04:00:00 GMT'); // 台北 11/30 12:00，還是前一天的資料
  assert.equal(tooOld.days.length, 0);
  assert.match(tooOld.error, /2026-11-30 http_503/);
});

test('daily prep: weekday holiday only records the calendar; weekend does nothing', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server();
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-10-09T08:00:00'), fetchImpl, marketClosedStatus: calendar({ '2026-10-09': '國慶日補假' }) });
  assert.equal(res.skipped, 'holiday');
  assert.equal(calls.length, 0);
  assert.deepEqual(kv.json('market-daily:2026-10-09').calendar.closed, true);
  assert.equal((await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-10-10T08:00:00') })).skipped, 'weekend');
  assert.equal(kv.puts.length, 1);
});

// ── 收盤後 ─────────────────────────────────────────────

test('close fill: retries until today\'s MI_5MINS is published, then writes once with the trade value', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  let published = false;
  const fetchImpl = async (url) => {
    if (url.includes('taifex')) return new Response(TAIFEX_CLOSE);
    assert.match(url, /date=20261130/);
    if (url.includes('MI_INDEX')) return json(MI_INDEX);
    return json(published ? MI5_RWD : NO_DATA);
  };
  const env = { health_kv: kv };
  const sleep = async () => {};
  assert.equal((await fillMarketClose(env, { now: () => tpe('2026-11-30T13:00:00'), fetchImpl })).skipped, 'before_close');
  assert.equal((await fillMarketClose(env, { now: () => tpe('2026-11-30T14:00:00'), fetchImpl })).skipped, 'not_published_yet');
  assert.equal(kv.puts.length, 0);
  published = true;
  const res = await fillMarketClose(env, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl, sleep });
  assert.equal(res.cumValueMillion, 995597);
  assert.equal(kv.puts.length, 1);
  const final = kv.json('market-daily:2026-11-30').final.twse;
  assert.deepEqual([final.cumLots, final.cumTrades, final.cumValueMillion, final.asOf], [12121392, 2574853, 995597, '2026-11-30T05:30:00.000Z']);
  assert.equal((await fillMarketClose(env, { now: () => tpe('2026-11-30T15:30:00'), fetchImpl, sleep })).skipped, 'already_filled');
  assert.equal(kv.puts.length, 1);
  const broken = await fillMarketClose({ health_kv: fakeKV() }, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl: async () => new Response('x', { status: 502 }) });
  assert.deepEqual(broken, { ok: false, error: 'http_502' });
});

// ── 讀取（工具只讀 KV）────────────────────────────────────

function cachedEnv({ marketBlock, daily, day = '2026-12-01' } = {}) {
  const prevDays = ['2026-11-30', '2026-11-27', '2026-11-26'].map((d) => ({ day: d, minutes: [['10:30', 5000000, 1, 300000], ['13:30', 12000000, 2, 900000]] }));
  return fakeKV({
    [`intraday:${day}`]: { v: 1, day, bars: {}, market: marketBlock ?? {
      v: 1,
      twse: mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').twse, tpe('2026-12-01T10:30:20')),
      tpex: mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').tpex, tpe('2026-12-01T10:30:20')),
    } },
    [`market-daily:${day}`]: daily ?? { v: 1, day, calendar: { closed: false, source: 'twse', checkedAt: '2026-12-01T00:00:05.000Z' }, prev5: { twse: { comparisonDays: 3, status: 'partial', days: prevDays } } },
  });
}

test('market_snapshot: state + index shape; cumValueMillion null intraday with a reason; partial with comparisonDays', async () => {
  const kv = cachedEnv();
  const out = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:31:00'));
  assert.deepEqual(out.sections, ['state', 'index', 'sectors', 'weights', 'futures', 'breadth']);
  assert.equal(out.state.session, 'open');
  assert.equal(out.state.status, 'ok');
  assert.equal(out.state.source, 'calendar-twse');
  for (const k of ['source', 'asOf', 'fetchedAt', 'status', 'halfDay', 'settlementDay']) assert.ok(k in out.state, k);
  const twse = out.index.twse;
  assert.deepEqual([twse.source, twse.status, twse.price, twse.changePct], ['twse-mis', 'ok', 41965.84, 2.06]);
  const t = twse.turnover;
  assert.deepEqual(Object.keys(t).sort(), ['asOf', 'comparisonDays', 'comparisonMinute', 'comparisonReason', 'cumLots', 'cumTrades', 'cumValueMillion', 'fetchedAt', 'prev5', 'projectedLots', 'source', 'status', 'valueUnavailableReason', 'volumeRatio'].sort());
  assert.equal(t.cumLots, 6541954);
  assert.equal(t.cumValueMillion, null);
  assert.match(t.valueUnavailableReason, /MIS/);
  assert.equal(t.comparisonDays, 3);
  assert.equal(t.status, 'partial');
  assert.equal(t.volumeRatio, 1.31);
  assert.equal(t.projectedLots, Math.round(6541954 * 2.4));
  assert.equal(out.index.tpex.turnover.status, 'partial');
  assert.equal(out.index.tpex.turnover.volumeRatio, null);
  assert.match(out.index.tpex.turnover.comparisonReason, /櫃買/);

  const onlyState = await readMarketSnapshot({ health_kv: kv }, { sections: ['state', 'flows'] }, tpe('2026-12-01T10:31:00'));
  assert.deepEqual(onlyState.sections, ['state']);
  assert.equal(onlyState.index, undefined);
  assert.deepEqual(onlyState.unsupportedSections, ['flows']);
});

test('market_snapshot: stale during the session when the cache stops updating; closed after the close with the official value', async () => {
  const kv = cachedEnv();
  const late = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:40:00'));
  assert.equal(late.index.twse.status, 'stale');
  assert.equal(late.index.twse.turnover.status, 'stale');

  const daily = JSON.parse(kv.data.get('market-daily:2026-12-01'));
  daily.final = { twse: { source: 'twse-mi5mins', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', cumLots: 12000000, cumTrades: 3000000, cumValueMillion: 990000, minutes: [['13:30', 12000000, 3000000, 990000]] } };
  daily.prev5.twse.days.push(...['2026-11-25', '2026-11-24'].map((d) => ({ day: d, minutes: [['13:30', 12000000, 2, 900000]] })));
  kv.data.set('market-daily:2026-12-01', JSON.stringify(daily));
  const after = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T15:10:00'));
  assert.equal(after.state.session, 'closed');
  assert.equal(after.index.twse.status, 'closed');
  const t = after.index.twse.turnover;
  assert.deepEqual([t.status, t.source, t.cumValueMillion, t.valueUnavailableReason, t.comparisonDays, t.volumeRatio], ['closed', 'twse-mi5mins', 990000, null, 5, 1]);
});

test('market_snapshot: before the open shows the last trading day as closed; nothing cached is explicit, not invented', async () => {
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' } });
  const pre = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T08:40:00'));
  assert.equal(pre.state.session, 'unknown', 'today\'s calendar not cached yet → unknown');
  assert.equal(pre.index.twse.day, '2026-11-30');
  assert.equal(pre.index.twse.status, 'closed');
  const empty = await readMarketSnapshot({ health_kv: fakeKV() }, {}, tpe('2026-12-01T10:00:00'));
  assert.equal(empty.index.twse.price, undefined);
  assert.equal(empty.index.twse.reason, 'no_cached_data');
  assert.equal(empty.index.twse.turnover, null);
});

test('index_turnover: per-minute series with same-time comparison; interval 5; tpex partial; bad args rejected', async () => {
  const series = [['09:01', 100000, 1000], ['09:05', 600000, 5000], ['09:07', 800000, 7000], ['10:30', 6541954, 1628075]];
  const twse = { ...mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').twse, tpe('2026-12-01T10:30:20')), turnover: series };
  const kv = cachedEnv({ marketBlock: { v: 1, twse, tpex: { ...twse, source: 'twse-mis' } } });
  const out = await readIndexTurnover({ health_kv: kv }, {}, tpe('2026-12-01T10:31:00'));
  assert.equal(out.found, true);
  assert.deepEqual(out.columns, ['time', 'cumLots', 'cumTrades', 'prev5AvgLots', 'volumeRatio']);
  assert.deepEqual(out.series.at(-1), ['10:30', 6541954, 1628075, 5000000, 1.31]);
  assert.deepEqual(out.series[0], ['09:01', 100000, 1000, null, null]);
  assert.equal(out.status, 'partial');
  assert.deepEqual(out.prev5[0], { day: '2026-11-30', fullDayLots: 12000000, fullDayValueMillion: 900000 });
  const five = await readIndexTurnover({ health_kv: kv }, { interval: 5 }, tpe('2026-12-01T10:31:00'));
  assert.deepEqual(five.series.map((r) => r[0]), ['09:05', '10:30']);
  const tpex = await readIndexTurnover({ health_kv: kv }, { market: 'tpex' }, tpe('2026-12-01T10:31:00'));
  assert.equal(tpex.comparisonDays, 0);
  assert.equal(tpex.status, 'partial');
  assert.match(tpex.comparisonReason, /櫃買/);
  assert.equal((await readIndexTurnover({ health_kv: kv }, { interval: 10 })).ok, false);
  assert.equal((await readIndexTurnover({ health_kv: kv }, { market: 'nyse' })).ok, false);
  const none = await readIndexTurnover({ health_kv: kv }, { date: '2026-11-02' }, tpe('2026-12-01T10:31:00'));
  assert.equal(none.found, false);
  assert.ok(none.reason);
});

test('readTaiexTurnover: summary from cache, null + reason when nothing is cached', async () => {
  const hit = await readTaiexTurnover({ health_kv: cachedEnv() }, tpe('2026-12-01T10:31:00'));
  assert.equal(hit.turnover.cumLots, 6541954);
  assert.deepEqual(await readTaiexTurnover({ health_kv: fakeKV() }, tpe('2026-12-01T10:31:00')), { turnover: null, reason: 'no_cached_turnover' });
});

// ── MCP 與排程分派 ─────────────────────────────────────────

const TOKEN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const mcp = async (env, method, params) => {
  const req = new Request('https://assets.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return (await (await handlePreparedAssetMcp(req, env, { syncToken: TOKEN })).json()).result;
};

test('MCP: new tools are read-only, read KV only (no upstream fetch), and instructions explain status and redistribution', async () => {
  for (const name of ['market_snapshot', 'index_turnover']) {
    const t = PREPARED_ASSET_TOOLS.find((x) => x.name === name);
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
  }
  const init = await mcp({ health_kv: fakeKV() }, 'initialize', {});
  assert.equal(init.serverInfo.version, '1.6.0');
  assert.match(init.instructions, /market_snapshot/);
  assert.match(init.instructions, /index_turnover/);
  assert.match(init.instructions, /stale/);
  assert.match(init.instructions, /不得轉散布/);

  const real = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response('no', { status: 503 }); };
  try {
    const env = { health_kv: cachedEnv() };
    const snap = await mcp(env, 'tools/call', { name: 'market_snapshot', arguments: { sections: ['index'] } });
    assert.equal(snap.isError, false);
    assert.ok(snap.structuredContent.index.twse.turnover);
    const series = await mcp(env, 'tools/call', { name: 'index_turnover', arguments: { market: 'twse' } });
    assert.equal(series.isError, false);
    assert.equal(fetched.length, 0, 'tools never call upstream sources');
  } finally {
    globalThis.fetch = real;
  }
});

test('stock_quote TAIEX: index object keeps its fields and gains a cached turnover summary', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('no', { status: 503 });
  try {
    const out = await mcp({ health_kv: fakeKV() }, 'tools/call', { name: 'stock_quote', arguments: { symbols: ['TAIEX'] } });
    const index = out.structuredContent.index;
    assert.equal(index.symbol, 'TAIEX');
    assert.ok('available' in index && 'price' in index && 'session' in index);
    assert.equal(index.turnover, null);
    assert.equal(index.turnoverReason, 'no_cached_turnover');
  } finally {
    globalThis.fetch = real;
  }
});

test('cron strings: defined once, present in both wrangler trigger lists, dispatched before the daily fallthrough', () => {
  assert.equal(PRE_OPEN_CRON, '30-59 0 * * MON-FRI');
  assert.equal(EVENING_CRON, '*/30 7-11 * * MON-FRI');
  const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const lists = [...wrangler.matchAll(/"crons": \[([^\]]*)\]/g)].map((m) => m[1]).filter((s) => s.trim());
  assert.equal(lists.length, 2);
  for (const list of lists) {
    for (const cron of ['0 0 * * *', INTRADAY_CRON, AUTO_DAILY_CRON, PRE_OPEN_CRON, EVENING_CRON]) assert.ok(list.includes(`"${cron}"`), cron);
  }
  const worker = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const scheduled = worker.slice(worker.indexOf('async scheduled'));
  const daily = scheduled.indexOf('runHealthCheck(env)');
  for (const name of ['PRE_OPEN_CRON', 'EVENING_CRON']) {
    const at = scheduled.indexOf(`event.cron === ${name}`);
    assert.ok(at > 0 && at < daily, name);
  }
});

for (const cron of [PRE_OPEN_CRON, EVENING_CRON]) {
  test(`worker.scheduled("${cron}") never runs the daily health check, archive or proactive scan`, async () => {
    const { default: worker } = await import('../worker.js');
    const kv = fakeKV();
    let aiCalls = 0;
    const env = { health_kv: kv, AI: { run: async () => { aiCalls++; return {}; } } };
    const pending = [];
    const real = globalThis.fetch;
    globalThis.fetch = async () => new Response('offline', { status: 503 });
    try {
      await worker.scheduled({ cron }, env, { waitUntil: (p) => pending.push(p) });
      await Promise.all(pending);
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(pending.length, 1);
    assert.equal(aiCalls, 0, 'runHealthCheck pings Workers AI; must not run');
    assert.ok(!kv.gets.some((k) => k.startsWith('intraday5:') || k.startsWith('health')), kv.gets.join(','));
    assert.ok(kv.puts.every((p) => p.k.startsWith('market-daily:')));
  });
}
