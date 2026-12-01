import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  marketState, settlementDateOf, freshness, parseMisIndices, parsePreOpenMis, mergeMarketMinute,
  parseMi5Rwd, parseMi5OpenApi, minuteRowsFrom5Sec, rowAt, turnoverComparison, mi5Missing, taipeiParts, SECTOR_CODES,
} from '../functions/market-data.js';
import {
  PRE_OPEN_CRON, EVENING_CRON, prepareMarketDaily, ensureMarketDaily, runPreOpen, fillMarketClose,
  readMarketSnapshot, readIndexTurnover, readTaiexTurnover, fetchMarketMinute, mergeMarket, SUBREQUEST_BUDGET,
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
  assert.deepEqual(parseMisIndices(dash, '2026-12-01').twse, { error: 'mis_missing_fields:price', missing: ['price'] });
});

test('MI_5MINS: last 5-second row of each minute, labelled as cumulative up to HH:MM:00', () => {
  const { minutes } = parseMi5Rwd(MI5_RWD);
  // 09:00:00 那列還沒有成交 → 略過；10:20 = 10:20:00 那列（對照官方 5,173,957 張、1,191,499 筆）
  assert.deepEqual(minutes[0], ['09:01', 236997, 80939, 34131, '09:01:00']);
  assert.deepEqual(rowAt(minutes, '10:20'), ['10:20', 5173957, 1191499, 357963, '10:20:00']);
  assert.deepEqual(minutes[minutes.length - 1], ['13:30', 12121392, 2574853, 995597, '13:30:00']);
  assert.deepEqual(parseMi5OpenApi(MI5_OPENAPI).minutes, minutes);
  assert.deepEqual(minuteRowsFrom5Sec([
    { time: '10:00:55', lots: 1, trades: 1, value: 1 }, { time: '10:01:00', lots: 2, trades: 2, value: 2 }, { time: '10:01:05', lots: 3, trades: 3, value: 3 },
  ]), [['10:01', 2, 2, 2, '10:01:00'], ['10:02', 3, 3, 3, '10:01:05']]);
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

test('freshness: unknown calendar during trading hours is judged by age, never declared closed', () => {
  const block = { asOf: tpe('2026-12-01T10:30:00').toISOString(), status: 'ok' };
  const unknown = (hm) => [marketState(tpe(`2026-12-01T${hm}`), { closed: null }), tpe(`2026-12-01T${hm}`)];
  assert.equal(freshness(block, ...unknown('10:31:00')), 'ok');
  assert.equal(freshness(block, ...unknown('10:40:00')), 'stale');
  assert.equal(freshness(block, ...unknown('15:00:00')), 'closed', 'outside trading hours nothing trades either way');
});

test('mergeMarketMinute: an older-minute response is rejected — newer price, asOf and series are kept, error noted', () => {
  const parsed = parseMisIndices(MIS, '2026-12-01').twse;
  const cur = mergeMarketMinute(null, parsed, tpe('2026-12-01T10:30:20'));
  const older = { ...parsed, time: '10:29', asOf: tpe('2026-12-01T10:29:50').toISOString(), price: 41900, lots: 6600000 };
  const got = mergeMarketMinute(cur, older, tpe('2026-12-01T10:31:05'));
  assert.deepEqual([got.price, got.asOf, got.error, got.status], [cur.price, cur.asOf, 'source_time_regressed', 'stale']);
  assert.deepEqual(got.turnover, cur.turnover);
});

// ── 盤中收集：同一次 KV 寫入 ─────────────────────────────────

const quoteAt = (iso) => async () => ({ quotes: { '0050': { price: 70, isStale: false, asOfDate: iso, priceSource: 'last' } } });

test('intraday cron: market block rides on the single per-minute put; MIS called once per run', async () => {
  const kv = fakeKV();
  let misCalls = 0;
  const run = (hms, parsed) => recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, {
    now: () => tpe(`2026-12-01T${hms}`), marketClosed: async () => false, scanSymbols: async () => [],
    fetchQuotes: quoteAt(tpe(`2026-12-01T${hms}`).toISOString()), prepareMarket: async () => null,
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

test('intraday cron: before 09:05 / after 13:25 a minute without stock quotes still stores MIS or its failure', async () => {
  const kv = fakeKV();
  const run = (hms, parsed) => recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, {
    now: () => tpe(`2026-12-01T${hms}`), marketClosed: async () => false, scanSymbols: async () => [],
    fetchQuotes: async () => ({ quotes: {} }), fetchMarket: async () => parsed, prepareMarket: async () => null,
  });
  const writes = () => kv.puts.filter((p) => p.k === 'intraday:2026-12-01').length;
  const down = { twse: { error: 'http_502' }, tpex: { error: 'http_502' } };
  assert.deepEqual(await run('09:00:05', down), { ok: true, skipped: 'no_fresh_quotes', marketError: 'http_502' });
  assert.equal(writes(), 1, 'nothing cached yet, the failure is still recorded');
  assert.equal(kv.json('intraday:2026-12-01').market.twse.error, 'http_502');

  await run('09:01:05', parseMisIndices(MIS, '2026-12-01'));
  assert.equal(writes(), 2);
  assert.equal(kv.json('intraday:2026-12-01').market.twse.price, 41965.84);

  assert.deepEqual(await run('09:02:05', down), { ok: true, skipped: 'no_fresh_quotes', marketError: 'http_502' });
  assert.equal(writes(), 3, 'one write for this minute');
  const kept = kv.json('intraday:2026-12-01').market.twse;
  assert.deepEqual([kept.status, kept.error, kept.price, kept.fetchedAt], ['stale', 'http_502', 41965.84, tpe('2026-12-01T09:02:05').toISOString()]);

  await run('13:27:05', { twse: { error: 'timeout' }, tpex: { error: 'timeout' } });
  assert.equal(writes(), 4);
  assert.equal(kv.json('intraday:2026-12-01').market.tpex.error, 'timeout');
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
    // 櫃買收盤家數（日期是 YYYY/MM/DD）：這裡一律還沒公布。
    if (url.includes('tpex.org.tw/www/')) return json({ stat: '查無資料，請重新輸入日期查詢。' });
    const ymd = /date=(\d{8})/.exec(url)?.[1];
    const body = perDay[ymd];
    if (body instanceof Response) return body;
    return json(body ?? NO_DATA);
  };
  return { calls, fetchImpl };
}
// 收盤漲跌家數已定案：只測其他收盤來源的測試先放這個，免得還要模擬證交所 MS 與櫃買 highlight。
const BREADTH_DONE = {
  twse: { source: 'twse-mi-index-ms', status: 'ok', asOf: '2026-11-30T05:30:00.000Z', up: 788, down: 235, flat: 59, noTrade: 5, limitUp: 84, limitDown: 1, covered: 1087 },
  tpex: { source: 'tpex-highlight', status: 'ok', asOf: '2026-11-30T05:30:00.000Z', up: 693, down: 138, flat: 45, noTrade: 23, limitUp: 85, limitDown: 0, covered: 899 },
};
const SHARES_URL = 'https://openapi.twse.com.tw/v1/opendata/t187ap03_L';
const DAY_ALL_URL = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';
const TPEX_CODES_URL = 'https://www.tpex.org.tw/openapi/v1/tpex_daily_market_value';
// 沒有要測外部來源的地方一律離線：權重（證交所 openapi）等步驟不能真的連網。
const offline = async () => new Response('offline', { status: 503 });
const calendar = (closedDays = {}) => async (day) => (day in closedDays ? { closed: true, reason: closedDays[day], source: 'twse' } : OPEN);

test('daily prep: cold start walks back 5 trading days (holiday skipped via calendar), sequential with gaps, at most 2 reports per run', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server({ perDay: {
    20261130: syntheticRwd(100), 20261127: syntheticRwd(100), 20261126: syntheticRwd(100), 20261124: syntheticRwd(100), 20261123: syntheticRwd(100),
  } });
  const sleeps = [];
  const deps = { fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, marketClosedStatus: calendar({ '2026-11-25': '測試休市' }) };
  const res = await prepareMarketDaily({ health_kv: kv }, { ...deps, now: () => tpe('2026-12-01T08:00:00') });
  assert.equal(res.comparisonDays, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [2500]);
  assert.equal(kv.puts.length, 1);
  assert.equal(kv.puts[0].k, 'market-daily:2026-12-01');
  assert.equal(kv.json('market-daily:2026-12-01').prev5.twse.status, 'partial');

  // 盤前每 10 分鐘的補抓接著做完，各自併在那一次的寫入裡
  const fetchPreOpen = async () => ({ twse: { error: 'timeout' }, tpex: { error: 'timeout' } });
  assert.equal((await runPreOpen({ health_kv: kv }, { ...deps, fetchPreOpen, now: () => tpe('2026-12-01T08:30:00') })).comparisonDays, 4);
  assert.equal((await runPreOpen({ health_kv: kv }, { ...deps, fetchPreOpen, now: () => tpe('2026-12-01T08:40:00') })).comparisonDays, 5);
  assert.equal(calls.length, 5);
  assert.ok(!calls.some((u) => u.includes('20261125')), 'closed day is not fetched');
  assert.deepEqual(sleeps, [2500, 2500]);
  assert.equal(kv.puts.length, 3);
  const doc = kv.json('market-daily:2026-12-01');
  assert.deepEqual(doc.prev5.twse.days.map((d) => d.day), ['2026-11-30', '2026-11-27', '2026-11-26', '2026-11-24', '2026-11-23']);
  assert.equal(doc.prev5.twse.status, 'ok');
  assert.equal(doc.prev5.tpex.status, 'partial');
  assert.match(doc.prev5.tpex.reason, /櫃買/);
  assert.equal(doc.calendar.closed, false);

  await runPreOpen({ health_kv: kv }, { ...deps, fetchPreOpen, now: () => tpe('2026-12-01T08:50:00') });
  assert.equal(calls.filter((u) => u.includes('MI_5MINS')).length, 5, 'already prepared → no MI_5MINS');
});

test('daily prep: a confirmed trading day without MI_5MINS data stays a gap; no sixth day is pulled in', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server({ perDay: {
    20261130: syntheticRwd(100), 20261126: syntheticRwd(100), 20261125: syntheticRwd(100), 20261124: syntheticRwd(100), 20261123: syntheticRwd(100),
  } });
  const deps = { fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() };
  for (const hm of ['08:00', '08:30', '08:40']) await prepareMarketDaily({ health_kv: kv }, { ...deps, now: () => tpe(`2026-12-01T${hm}:00`) });
  const prev = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual(prev.days.map((d) => d.day), ['2026-11-30', '2026-11-26', '2026-11-25', '2026-11-24']);
  assert.deepEqual(prev.missingDays, ['2026-11-27']);
  assert.deepEqual([prev.status, prev.comparisonDays], ['partial', 4]);
  assert.ok(!calls.some((u) => u.includes('20261123')), 'the sixth trading day is never fetched');

  const kvSnap = cachedEnv({ daily: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: prev } } });
  const t = (await readMarketSnapshot({ health_kv: kvSnap }, {}, tpe('2026-12-01T10:31:00'))).index.twse.turnover;
  assert.equal(t.status, 'partial');
  assert.match(t.comparisonReason, /2026-11-27 證交所沒有資料/);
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

  const fetchPreOpen = async () => ({ twse: { error: 'timeout' }, tpex: { error: 'timeout' } });
  await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:35:00'), fetchImpl, fetchPreOpen });
  assert.equal(calls.length, 2, 'not a retry minute → no MI_5MINS');
  assert.equal(kv.puts.length, 2, 'first pre-open status is written');
  const still = await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:40:00'), fetchImpl, fetchPreOpen, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.equal(calls.length, 3, 'retry minute → MI_5MINS again');
  assert.equal(still.wrote, false, 'no improvement and same pre-open status → no write');
  assert.equal(kv.puts.length, 2);
});

test('daily prep: after Lunar New Year it keeps walking back until 5 trading days, not a fixed 14 days', async () => {
  const kv = fakeKV();
  const lny = Object.fromEntries(['2026-02-12', '2026-02-13', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20'].map((d) => [d, '春節']));
  const { calls, fetchImpl } = mi5Server({ perDay: Object.fromEntries(['20260211', '20260210', '20260209', '20260206', '20260205', '20260204'].map((d) => [d, syntheticRwd(100)])) });
  let res;
  for (const hm of ['08:00', '08:30', '08:40', '08:50']) {
    res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe(`2026-02-23T${hm}:00`), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar(lny) });
  }
  assert.equal(res.skipped, 'already_prepared');
  assert.equal(calls.length, 5, 'stops once 5 days are in hand');
  assert.deepEqual(kv.json('market-daily:2026-02-23').prev5.twse.days.map((d) => d.day), ['2026-02-11', '2026-02-10', '2026-02-09', '2026-02-06', '2026-02-05']);
});

test('daily prep: a failed calendar lookup does not overwrite a known calendar (and costs no write)', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { comparisonDays: 5 } } } });
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl: offline, marketClosedStatus: async () => { throw new Error('down'); } });
  assert.equal(res.wrote, false);
  assert.equal(kv.json('market-daily:2026-12-01').calendar.closed, false);
});

const label = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
// main 既有的持股代號清單一天第一分鐘刷新一次（6 小時有效），不是 PR-1 的寫入；先放好，其餘所有 key 都計入。
const trackedToday = (iso) => ({ v: 1, day: iso.slice(0, 10), at: tpe(iso).toISOString(), symbols: [] });

test('invariant A: cold start 09:00–13:30 — every minute writes exactly once across all KV keys; prep rides in intraday and lands after the close', async () => {
  const kv = fakeKV({ 'intraday-symbols': trackedToday('2026-12-01T08:59:00') });
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261130: syntheticRwd(100), 20261127: syntheticRwd(100), 20261126: syntheticRwd(100), 20261125: syntheticRwd(100), 20261124: syntheticRwd(100) } });
  const prepDeps = { fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() };
  const perMinute = [];
  for (let m = 9 * 60; m <= 13 * 60 + 30; m++) {
    const now = tpe(`2026-12-01T${label(m)}:05`);
    const before = kv.puts.length;
    await recordIntradayMinute(env, {
      now: () => now, marketClosed: async () => false, scanSymbols: async () => [], priceCard: async () => {},
      fetchQuotes: m < 9 * 60 + 5 ? async () => ({ quotes: {} }) : quoteAt(now.toISOString()),
      fetchMarket: async (day) => (m % 7 ? parseMisIndices(MIS, day) : { twse: { error: 'timeout' }, tpex: { error: 'timeout' } }),
      prepareMarket: () => ensureMarketDaily(env, { ...prepDeps, now: () => now }),
    });
    perMinute.push(kv.puts.length - before);
  }
  assert.equal(perMinute.length, 271);
  assert.ok(perMinute.every((n) => n === 1), `writes per minute: ${perMinute.join('')}`);
  assert.deepEqual([...new Set(kv.puts.map((p) => p.k))], ['intraday:2026-12-01']);
  assert.equal(calls.length, 5, 'MI_5MINS spread over 09:00 / 09:10 / 09:20, then done');
  const prep = kv.json('intraday:2026-12-01').market.prep;
  assert.deepEqual([prep.calendar.closed, prep.prev5.twse.comparisonDays, prep.weights.pool.length > 0], [false, 5, true]);

  const snap = await readMarketSnapshot(env, {}, tpe('2026-12-01T10:31:00'));
  assert.equal(snap.state.session, 'open');
  assert.equal(snap.index.twse.turnover.comparisonDays, 5);

  // 收盤來源都還沒發布：補建資料不單獨用掉一次寫入，19:30 收尾時落地。
  const close = await fillMarketClose(env, { now: () => tpe('2026-12-01T14:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([close.pending, close.wrote, close.deferred], [['twse', 'sectors', 'futures', 'breadthTwse', 'breadthTpex'], false, true]);
  assert.ok(!kv.puts.some((p) => p.k === 'market-daily:2026-12-01'));
  assert.equal((await fillMarketClose(env, { now: () => tpe('2026-12-01T19:30:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() })).wrote, true);
  const landed = kv.json('market-daily:2026-12-01');
  assert.deepEqual([landed.prev5.twse.comparisonDays, landed.weights.basisDay, landed.closeWrites], [5, prep.weights.basisDay, undefined], 'intraday prep (weights included) lands after the close; no write counter in KV');
});

test('ensureMarketDaily: never writes KV; an unknown calendar is retried every 10 minutes and only a definite answer is returned', async () => {
  const prevDays = ['2026-11-30', '2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24'].map((day) => ({ day, minutes: [['13:30', 1, 1, 1]] }));
  const weights = { basisDay: '2026-11-30', pool: [{ code: '2330', name: '台積電', weight: 0.4, close: 1000 }] };
  const breadthCodes = { twse: { basisDay: '2026-11-30', codes: ['2330'] }, tpex: { basisDay: '2026-11-30', codes: ['6488'] } };
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: null, reason: null, source: null }, prev5: { twse: { comparisonDays: 5, days: prevDays } }, weights, breadthCodes } });
  let lookups = 0;
  let answer = { closed: null, reason: null, source: null };
  const deps = (hm) => ({ now: () => tpe(`2026-12-01T${hm}:00`), marketClosedStatus: async () => { lookups++; return answer; } });
  assert.equal((await ensureMarketDaily({ health_kv: kv }, deps('09:05'))).skipped, 'retry_later');
  assert.equal(lookups, 0);
  assert.equal((await ensureMarketDaily({ health_kv: kv }, deps('09:10'))).prep, null, 'still unknown → nothing to carry');
  answer = OPEN;
  const res = await ensureMarketDaily({ health_kv: kv }, deps('09:20'));
  assert.equal(res.prep.calendar.closed, false);
  kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: { v: 1, prep: res.prep } }));
  assert.equal((await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T09:21:00'))).state.session, 'open');
  assert.equal((await ensureMarketDaily({ health_kv: kv }, deps('09:30'))).skipped, 'already_prepared');
  assert.equal(kv.puts.length, 0);
});

test('invariant B: prev5 retry that fails differently keeps the days it has and carries the new error', async () => {
  const kv = fakeKV();
  const { fetchImpl } = mi5Server({ perDay: { 20261130: syntheticRwd(100), 20261127: new Response('slow down', { status: 429 }) } });
  await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  const down = async () => new Response('bad gateway', { status: 502 });
  const res = await ensureMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T09:10:00'), fetchImpl: down, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([res.prep.prev5.twse.comparisonDays, res.prep.prev5.twse.days[0].day], [1, '2026-11-30']);
  assert.match(res.prep.prev5.twse.error, /2026-11-27 http_502/);
  assert.equal(kv.puts.length, 1, 'only the 08:00 write');
});

test('invariant B: 09:01 with nothing cached today — stocks and MIS both fail; the http_502 goes into that minute\'s one write and the tools show yesterday with it', async () => {
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' } });
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));
  kv.data.set('intraday-symbols', JSON.stringify(trackedToday('2026-12-01T09:00:05')));
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  const res = await recordIntradayMinute(env, {
    now: () => tpe('2026-12-01T09:01:05'), marketClosed: async () => false, scanSymbols: async () => [], prepareMarket: async () => null,
    fetchQuotes: async () => { throw new Error('http_502'); },
    fetchMarket: async () => ({ twse: { error: 'http_502' }, tpex: { error: 'http_502' } }),
  });
  assert.deepEqual(res, { ok: true, skipped: 'no_fresh_quotes', marketError: 'http_502' });
  assert.deepEqual(kv.puts.map((p) => p.k), ['intraday:2026-12-01']);
  const { twse, tpex } = (await readMarketSnapshot(env, {}, tpe('2026-12-01T09:01:30'))).index;
  assert.deepEqual([twse.day, twse.price, twse.status, twse.error], ['2026-11-30', 41965.84, 'stale', 'http_502']);
  assert.deepEqual([twse.turnover.status, twse.turnover.error], ['stale', 'http_502']);
  assert.deepEqual([tpex.day, tpex.status, tpex.error], ['2026-11-30', 'stale', 'http_502']);
  const taiex = await readTaiexTurnover(env, tpe('2026-12-01T09:01:30'));
  assert.equal(taiex.turnover.error, 'http_502');
  const series = await readIndexTurnover(env, {}, tpe('2026-12-01T09:01:30'));
  assert.deepEqual([series.found, series.error], [false, 'http_502']);
});

test('invariant B: a MIS minute missing prevClose / open / high / low keeps the last values, partial with the missing list', () => {
  const good = parseMisIndices(MIS, '2026-12-01').twse;
  const first = mergeMarketMinute(null, good, tpe('2026-12-01T10:30:20'));
  const later = { ...good, asOf: tpe('2026-12-01T10:31:00').toISOString(), time: '10:31', lots: good.lots + 1000, prevClose: null, open: null, high: null, low: null };
  const next = mergeMarketMinute(first, later, tpe('2026-12-01T10:31:05'));
  assert.equal(next.status, 'partial');
  assert.deepEqual(next.missing, ['prevClose', 'open', 'high', 'low']);
  assert.deepEqual([next.prevClose, next.open, next.high, next.low, next.change], [first.prevClose, first.open, first.high, first.low, first.change]);
  assert.equal(next.turnover.at(-1)[0], '10:31');
  assert.equal(freshness(next, marketState(tpe('2026-12-01T10:31:30'), OPEN), tpe('2026-12-01T10:31:30')), 'partial');
});

// ── 盤前試撮 ─────────────────────────────────────────────

const misRow = (code, { d = '20261201', t = '08:45:00', z = '-', y = '41119.55' } = {}) => ({
  c: code, d, t, tlong: String(tpe(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t}`).getTime()), z, y, o: '-', h: '-', l: '-', m: '-', r: '-',
});
const misPre = (twse, tpex = twse) => ({ msgArray: [misRow('t00', twse), misRow('o00', { y: '303.09', ...tpex })] });

test('parsePreOpenMis: only a same-day value stamped 08:30–09:00 counts as trial; prev close alone is partial, not a price', () => {
  const trial = parsePreOpenMis(misPre({ z: '41200.00' }), '2026-12-01');
  assert.deepEqual([trial.twse.status, trial.twse.price, trial.twse.prevClose, trial.twse.change], ['ok', 41200, 41119.55, 80.45]);
  const onlyPrev = parsePreOpenMis(misPre({}), '2026-12-01').twse;
  assert.deepEqual([onlyPrev.status, onlyPrev.reason, onlyPrev.price, onlyPrev.prevClose], ['partial', 'no_trial_price', null, 41119.55]);
  const yesterday = parsePreOpenMis(misPre({ d: '20261130', t: '13:33:00', z: '41119.55' }), '2026-12-01').twse;
  assert.deepEqual([yesterday.status, yesterday.reason, yesterday.sourceDay, yesterday.price, yesterday.prevClose], ['partial', 'mis_not_today', '2026-11-30', null, null]);
  const stamped = parsePreOpenMis(misPre({ t: '08:10:00', z: '41200.00' }), '2026-12-01').twse;
  assert.deepEqual([stamped.status, stamped.reason], ['partial', 'not_pre_open_time']);
  assert.equal(parsePreOpenMis({ msgArray: [] }, '2026-12-01').tpex.error, 'mis_missing_row');
});

test('pre-open cron: only scheduled minutes :30/:35/…/:55 fetch MIS and write (≤6/day); unchanged values not written', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { comparisonDays: 5, days: [] } } } });
  let misCalls = 0;
  for (let m = 30; m <= 59; m++) {
    const hm = `08:${m}`;
    await runPreOpen({ health_kv: kv }, {
      now: () => tpe(`2026-12-01T${hm}:10`), marketClosedStatus: calendar(), fetchImpl: offline,
      fetchPreOpen: async (day) => { misCalls++; assert.equal(day, '2026-12-01'); return parsePreOpenMis(misPre({ t: `${hm}:05`, z: String(41100 + m) }), day); },
    });
  }
  assert.equal(misCalls, 6, 'the other 24 minutes could not write anyway, so they do not fetch');
  // 08:45 起的台指期（這裡離線、一直失敗）寫在 intraday:<day>，失敗原因沒變就不再寫。
  assert.deepEqual(kv.puts.map((p) => p.k).filter((k) => k.startsWith('market-daily:')), Array(6).fill('market-daily:2026-12-01'));
  assert.deepEqual(kv.puts.map((p) => p.k).filter((k) => !k.startsWith('market-daily:')), ['intraday:2026-12-01']);
  const pre = kv.json('market-daily:2026-12-01').preOpen;
  assert.equal(pre.slot, undefined, 'no throttle bookkeeping in KV');
  assert.equal(pre.twse.price, 41155);

  const same = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false } } });
  const flat = async (day) => parsePreOpenMis(misPre({ t: '08:30:00' }), day);
  for (const hm of ['08:35', '08:45', '08:55']) await runPreOpen({ health_kv: same }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: offline, fetchPreOpen: flat });
  assert.equal(same.puts.filter((p) => p.k.startsWith('market-daily:')).length, 1, 'only prev close, never changing → written once');
  assert.equal(same.json('market-daily:2026-12-01').preOpen.twse.status, 'partial');
});

test('pre-open cron: a response older than the kept trial (e.g. yesterday\'s) never replaces it; kept value goes stale with an error', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { comparisonDays: 5, days: [] } } } });
  const run = (hm, mis) => runPreOpen({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:10`), marketClosedStatus: calendar(), fetchImpl: offline, fetchPreOpen: async (day) => parsePreOpenMis(mis, day) });
  await run('08:45', misPre({ t: '08:45:05', z: '41200.00' }));
  assert.equal(kv.json('market-daily:2026-12-01').preOpen.twse.price, 41200);
  const res = await run('08:50', misPre({ d: '20261130', t: '13:33:00', z: '41119.55' }));
  assert.equal(res.wrote, true);
  const twse = kv.json('market-daily:2026-12-01').preOpen.twse;
  assert.deepEqual([twse.status, twse.error, twse.price, twse.asOf], ['stale', 'source_time_regressed', 41200, tpe('2026-12-01T08:45:05').toISOString()]);
  const snap = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T08:51:00'));
  assert.deepEqual([snap.index.twse.preOpen.status, snap.index.twse.preOpen.price, snap.index.twse.preOpen.error], ['stale', 41200, 'source_time_regressed']);
  await run('08:55', misPre({ t: '08:55:05', z: '41250.00' }));
  const back = kv.json('market-daily:2026-12-01').preOpen.twse;
  assert.deepEqual([back.status, back.price, back.error], ['ok', 41250, undefined]);
});

test('pre-open cron: a newer response without z keeps the last trial price and its asOf, stale with the reason', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { comparisonDays: 5, days: [] } } } });
  const run = (hm, mis) => runPreOpen({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:10`), marketClosedStatus: calendar(), fetchImpl: offline, fetchPreOpen: async (day) => parsePreOpenMis(mis, day) });
  await run('08:45', misPre({ t: '08:45:05', z: '41200.00' }));
  assert.equal((await run('08:50', misPre({ t: '08:50:05' }))).wrote, true);
  const twse = kv.json('market-daily:2026-12-01').preOpen.twse;
  assert.deepEqual([twse.status, twse.error, twse.price, twse.change, twse.asOf], ['stale', 'no_trial_price', 41200, 80.45, tpe('2026-12-01T08:45:05').toISOString()]);
  const pre = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T08:51:00'))).index.twse.preOpen;
  assert.deepEqual([pre.status, pre.price, pre.error], ['stale', 41200, 'no_trial_price']);
});

test('pre-open cron: without the 08:00 prep, calendar + prev5 + trial go out in the same write; holiday writes once and skips MIS', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261130: syntheticRwd(100), 20261127: syntheticRwd(100), 20261126: syntheticRwd(100), 20261125: syntheticRwd(100), 20261124: syntheticRwd(100) } });
  const res = await runPreOpen({ health_kv: kv }, {
    now: () => tpe('2026-12-01T08:35:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar(),
    fetchPreOpen: async (day) => parsePreOpenMis(misPre({ t: '08:32:55', z: '41200.00' }), day),
  });
  assert.equal(res.wrote, true);
  assert.equal(calls.length, 2);
  assert.equal(kv.puts.length, 1);
  const doc = kv.json('market-daily:2026-12-01');
  assert.deepEqual([doc.calendar.closed, doc.prev5.twse.comparisonDays, doc.preOpen.twse.status], [false, 2, 'ok']);

  const hol = fakeKV();
  let misCalls = 0;
  const holRes = await runPreOpen({ health_kv: hol }, { now: () => tpe('2026-10-09T08:35:00'), marketClosedStatus: calendar({ '2026-10-09': '國慶日補假' }), fetchPreOpen: async () => { misCalls++; return {}; } });
  assert.equal(holRes.skipped, 'holiday');
  assert.equal(misCalls, 0);
  assert.equal(hol.puts.length, 1);
});

test('market_snapshot: pre-open trial shows under index.*.preOpen; stale after two write minutes; closed once the session starts', async () => {
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' } });
  const pre = parsePreOpenMis(misPre({ t: '08:45:00', z: '41200.00' }, {}), '2026-12-01');
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, preOpen: { twse: { source: 'twse-mis', fetchedAt: '2026-12-01T00:45:10.000Z', ...pre.twse }, tpex: { source: 'twse-mis', fetchedAt: '2026-12-01T00:45:10.000Z', ...pre.tpex } } }));
  const at = (hm) => readMarketSnapshot({ health_kv: kv }, {}, tpe(`2026-12-01T${hm}:00`));
  const s1 = await at('08:47');
  assert.equal(s1.state.session, 'pre_open');
  assert.deepEqual([s1.index.twse.preOpen.status, s1.index.twse.preOpen.price], ['ok', 41200]);
  assert.deepEqual([s1.index.tpex.preOpen.status, s1.index.tpex.preOpen.reason, s1.index.tpex.preOpen.price], ['partial', 'no_trial_price', null]);
  assert.equal((await at('08:53')).index.twse.preOpen.status, 'stale');
  assert.equal((await at('09:10')).index.twse.preOpen.status, 'closed');
  assert.equal((await at('09:10')).index.twse.day, '2026-11-30');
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

test('close fill: retries until today\'s MI_5MINS is published; sources already in are kept and not fetched again', async () => {
  // 漲跌家數已定案（另有測試），這裡只看 MI_5MINS。
  const final0 = { breadth: BREADTH_DONE };
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false }, final: final0 } });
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
  const early = await fillMarketClose(env, { now: () => tpe('2026-11-30T14:00:00'), fetchImpl, sleep });
  assert.deepEqual([early.wrote, early.filled, early.pending, early.errors], [true, ['sectors', 'futures'], ['twse'], undefined]);
  assert.equal(kv.puts.length, 1);
  published = true;
  const res = await fillMarketClose(env, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl, sleep });
  assert.deepEqual([res.filled, res.cumValueMillion], [['twse'], 995597]);
  assert.equal(kv.puts.length, 2);
  const doc = kv.json('market-daily:2026-11-30');
  const final = doc.final.twse;
  assert.deepEqual([final.cumLots, final.cumTrades, final.cumValueMillion, final.asOf], [12121392, 2574853, 995597, '2026-11-30T05:30:00.000Z']);
  assert.ok(doc.final.sectors && doc.final.futures, '14:00 results survive the 15:00 write');
  assert.equal((await fillMarketClose(env, { now: () => tpe('2026-11-30T15:30:00'), fetchImpl, sleep })).skipped, 'already_filled');
  assert.equal(kv.puts.length, 2);
  const brokenKv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const down = { now: () => tpe('2026-11-30T15:00:00'), sleep, fetchImpl: async () => new Response('x', { status: 502 }) };
  // 只有失敗原因：不單獨寫，19:30 收尾時記下。
  const broken = await fillMarketClose({ health_kv: brokenKv }, down);
  assert.deepEqual([broken.ok, broken.wrote, broken.deferred, broken.errors], [false, false, true, { twse: 'http_502', sectors: 'http_502', futures: 'TAIFEX HTTP 502', breadthTwse: 'http_502', breadthTpex: 'http_502' }]);
  assert.equal(brokenKv.puts.length, 0);
  assert.equal((await fillMarketClose({ health_kv: brokenKv }, { ...down, now: () => tpe('2026-11-30T19:30:00') })).wrote, true);
  const failed = brokenKv.json('market-daily:2026-11-30').final;
  assert.deepEqual([failed.twse.error, failed.sectors.errors[0].error, failed.futures.errors[0].error, failed.breadth.tpex.errors[0].error], ['http_502', 'http_502', 'TAIFEX HTTP 502', 'http_502']);
  assert.equal((await fillMarketClose({ health_kv: brokenKv }, { ...down, now: () => tpe('2026-11-30T19:30:00') })).wrote, false, 'same failure → no extra write');
});

test('invariant C: a close report without the trade value is kept as partial, not finished; a later run completes it', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, final: { breadth: BREADTH_DONE } } });
  const env = { health_kv: kv };
  const full = syntheticRwd(100);
  const noValue = { ...full, data: full.data.map((r) => [...r.slice(0, 7), '']) };
  let body = noValue;
  let fetched = 0;
  const fetchImpl = async (url) => {
    if (url.includes('taifex')) return new Response('<html></html>');
    if (url.includes('MI_INDEX')) return json(NO_DATA);
    fetched++;
    return json(body);
  };
  const at = (hm) => fillMarketClose(env, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl, sleep: async () => {} });
  assert.deepEqual(await at('15:00'), { ok: true, partial: { twse: ['cumValueMillion'] }, pending: ['sectors', 'futures'], wrote: true });
  const kept = kv.json('market-daily:2026-12-01').final.twse;
  assert.deepEqual([kept.status, kept.cumLots, kept.cumValueMillion, kept.error], ['partial', 27000, null, 'mi5_incomplete:cumValueMillion']);
  const t = (await readMarketSnapshot(env, {}, tpe('2026-12-01T15:01:00'))).index.twse.turnover;
  assert.deepEqual([t.status, t.error, t.cumLots, t.cumValueMillion], ['partial', 'mi5_incomplete:cumValueMillion', 27000, null]);
  const series = await readIndexTurnover(env, {}, tpe('2026-12-01T15:01:00'));
  assert.deepEqual([series.status, series.error], ['partial', 'mi5_incomplete:cumValueMillion']);

  assert.equal((await at('15:30')).wrote, false, 'same incomplete report → no extra write');
  body = full;
  assert.deepEqual(await at('16:00'), { ok: true, filled: ['twse'], pending: ['sectors', 'futures'], cumValueMillion: 2700, wrote: true });
  const done = kv.json('market-daily:2026-12-01').final.twse;
  assert.deepEqual([done.status, done.cumValueMillion, done.error], ['ok', 2700, undefined]);
  assert.deepEqual((await at('16:30')).pending, ['sectors', 'futures'], 'MI_5MINS is final; only the other two are retried');
  assert.equal(fetched, 3);
  assert.equal(kv.puts.length, 2);
  const closed = (await readMarketSnapshot(env, {}, tpe('2026-12-01T16:31:00'))).index.twse.turnover;
  assert.deepEqual([closed.status, closed.cumValueMillion, 'error' in closed], ['closed', 2700, false]);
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
  assert.deepEqual(Object.keys(t).sort(), ['asOf', 'comparisonDays', 'comparisonMinute', 'comparisonReason', 'cumLots', 'cumTrades', 'cumValueMillion', 'day', 'fetchedAt', 'prev5', 'projectedLots', 'source', 'status', 'valueUnavailableReason', 'volumeRatio'].sort());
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

test('market_snapshot: on a trading day a fallback to the previous day is stale only during the session; after the close it is closed with no_data_today and the previous day\'s date', async () => {
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' } });
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));
  const open = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:00:00'));
  assert.equal(open.state.session, 'open');
  assert.deepEqual([open.index.twse.day, open.index.twse.status, open.index.twse.turnover.status], ['2026-11-30', 'stale', 'stale']);
  assert.equal((await readTaiexTurnover({ health_kv: kv }, tpe('2026-12-01T10:00:00'))).turnover.status, 'stale');
  // 收盤後沒更新是正常的 → closed；但今天開市只有前一日，要靠 error 與 day 讓人看得出不是今天的收盤
  const after = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T15:00:00'));
  const at = after.index.twse;
  assert.deepEqual([at.day, at.status, at.error, at.turnover.day, at.turnover.status, at.turnover.error], ['2026-11-30', 'closed', 'no_data_today', '2026-11-30', 'closed', 'no_data_today']);
  const afterTaiex = (await readTaiexTurnover({ health_kv: kv }, tpe('2026-12-01T15:00:00'))).turnover;
  assert.deepEqual([afterTaiex.day, afterTaiex.status, afterTaiex.error], ['2026-11-30', 'closed', 'no_data_today']);
  // 開盤前前一日本來就是最新的
  const early = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T08:10:00'));
  assert.deepEqual([early.index.twse.status, early.index.twse.error, early.index.twse.turnover.status], ['closed', undefined, 'closed']);

  const expired = fakeKV({
    'market-daily:2026-11-30': { v: 1, day: '2026-11-30', final: { twse: { source: 'twse-mi5mins', asOf: '2026-11-30T05:30:00.000Z', fetchedAt: '2026-11-30T07:00:00.000Z', status: 'ok', cumLots: 12000000, cumTrades: 3000000, cumValueMillion: 990000, minutes: [['13:30', 12000000, 3000000, 990000]] } } },
    'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } },
  });
  const fin = await readMarketSnapshot({ health_kv: expired }, {}, tpe('2026-12-01T10:00:00'));
  assert.deepEqual([fin.index.twse.status, fin.index.twse.turnover.status, fin.index.twse.turnover.cumValueMillion], ['stale', 'stale', 990000]);
});

test('turnover: a failed MIS fetch keeps the last values and carries the error into market_snapshot, readTaiexTurnover and index_turnover', async () => {
  const good = parseMisIndices(MIS, '2026-12-01');
  const t1 = tpe('2026-12-01T10:30:20');
  const t2 = tpe('2026-12-01T10:31:05');
  const market = mergeMarket(mergeMarket(null, good, t1), { twse: { error: 'http_502' }, tpex: { error: 'http_502' } }, t2);
  const kv = cachedEnv({ marketBlock: market });
  const now = tpe('2026-12-01T10:31:30');
  const snap = await readMarketSnapshot({ health_kv: kv }, {}, now);
  const t = snap.index.twse.turnover;
  assert.deepEqual([t.status, t.error, t.cumLots, t.fetchedAt], ['stale', 'http_502', 6541954, t2.toISOString()]);
  assert.equal(snap.index.tpex.turnover.error, 'http_502');
  const taiex = await readTaiexTurnover({ health_kv: kv }, now);
  assert.deepEqual([taiex.turnover.status, taiex.turnover.error, taiex.turnover.cumLots], ['stale', 'http_502', 6541954]);
  const series = await readIndexTurnover({ health_kv: kv }, {}, now);
  assert.deepEqual([series.status, series.error, series.series.at(-1)[1]], ['stale', 'http_502', 6541954]);
  const healthy = await readMarketSnapshot({ health_kv: cachedEnv() }, {}, now);
  assert.equal('error' in healthy.index.twse.turnover, false);
});

test('market_snapshot: when today\'s first MIS fetch fails, the previous day\'s values are kept per market with today\'s error — stale in session, closed after', async () => {
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' } });
  const failed = mergeMarket(null, { twse: { error: 'http_502' }, tpex: { error: 'timeout' } }, tpe('2026-12-01T09:00:20'));
  kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: failed }));
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));
  for (const [hm, want] of [['09:01', 'stale'], ['15:00', 'closed']]) {
    const snap = await readMarketSnapshot({ health_kv: kv }, {}, tpe(`2026-12-01T${hm}:00`));
    const { twse, tpex } = snap.index;
    assert.deepEqual([twse.day, twse.price, twse.status, twse.error, twse.fetchedAt], ['2026-11-30', 41965.84, want, 'http_502', tpe('2026-12-01T09:00:20').toISOString()], hm);
    assert.deepEqual([twse.turnover.day, twse.turnover.cumLots, twse.turnover.status, twse.turnover.error], ['2026-11-30', 6541954, want, 'http_502'], hm);
    assert.deepEqual([tpex.day, tpex.status, tpex.error], ['2026-11-30', want, 'timeout'], hm);
    assert.ok(tpex.price != null, hm);
  }
  const taiex = await readTaiexTurnover({ health_kv: kv }, tpe('2026-12-01T09:01:00'));
  assert.deepEqual([taiex.turnover.cumLots, taiex.turnover.status, taiex.turnover.error], [6541954, 'stale', 'http_502']);

  // 同樣的失敗紀錄，但今天後來確認休市：前一交易日就是最新值 → closed，失敗原因照附
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: true, reason: '颱風休市', source: 'twse' } }));
  for (const hm of ['10:00', '15:00']) {
    const { twse, tpex } = (await readMarketSnapshot({ health_kv: kv }, {}, tpe(`2026-12-01T${hm}:00`))).index;
    assert.deepEqual([twse.day, twse.status, twse.error, twse.turnover.status, twse.turnover.error], ['2026-11-30', 'closed', 'http_502', 'closed', 'http_502'], hm);
    assert.deepEqual([tpex.status, tpex.error], ['closed', 'timeout'], hm);
  }
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));

  // 今天後來抓到了就回到今天的值
  const good = mergeMarket(failed, parseMisIndices({ msgArray: MIS.msgArray }, '2026-12-01'), tpe('2026-12-01T10:30:20'));
  kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: good }));
  const back = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:31:00'));
  assert.deepEqual([back.index.twse.day, back.index.twse.status, back.index.twse.error], ['2026-12-01', 'ok', undefined]);
});

test('MI_5MINS: a full 5-second day keeps the last valid row of each minute', () => {
  const data = [];
  for (let sec = 9 * 3600; sec <= 13 * 3600 + 30 * 60; sec += 5) {
    const t = [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, sec % 60].map((x) => String(x).padStart(2, '0')).join(':');
    const n = sec - 9 * 3600;
    data.push([t, '0', '0', '0', '0', n ? String(n) : '', n ? (n * 10).toLocaleString('en-US') : '', n ? String(n * 2) : '']);
  }
  data[data.findIndex((r) => r[0] === '10:00:00')][6] = '';
  const { minutes } = parseMi5Rwd({ stat: 'OK', fields: MI5_RWD.fields, data });
  assert.equal(minutes.length, 270);
  assert.deepEqual(minutes[0], ['09:01', 600, 60, 120, '09:01:00']);
  assert.deepEqual(rowAt(minutes, '10:00'), ['10:00', 35950, 3595, 7190, '09:59:55'], '10:00:00 lacks volume → 09:59:55');
  assert.deepEqual(minutes.at(-1), ['13:30', 162000, 16200, 32400, '13:30:00']);
});

test('index_turnover: full 270-minute day × 5 comparison days matches the linear scan', async () => {
  const label = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const day = (step, skip = 0) => Array.from({ length: 270 }, (_, i) => i + 9 * 60 + 1).filter((m) => !skip || m % skip).map((m, i) => [label(m), (i + 1) * step, i + 1, i]);
  const days = ['2026-11-30', '2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24'].map((d, i) => ({ day: d, minutes: day(1000 + i * 100, i ? 7 + i : 0) }));
  const turnover = day(1200).map(([t, lots, trades]) => [t, lots, trades]);
  const twse = { ...mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').twse, tpe('2026-12-01T13:30:20')), turnover };
  const kv = cachedEnv({ marketBlock: { v: 1, twse, tpex: twse }, daily: { v: 1, day: '2026-12-01', calendar: { closed: false }, prev5: { twse: { comparisonDays: 5, days } } } });
  const out = await readIndexTurnover({ health_kv: kv }, {}, tpe('2026-12-01T13:31:00'));
  assert.equal(out.series.length, 270);
  for (const [t, lots, , avg, ratio] of out.series) {
    const same = days.map((d) => rowAt(d.minutes, t)?.[1]).filter((x) => x > 0);
    const want = Math.round(same.reduce((s, x) => s + x, 0) / same.length);
    assert.equal(avg, want, t);
    assert.equal(ratio, Math.round((lots / want) * 100) / 100, t);
  }
});

test('market_snapshot: TPEx stays closed after the close; short comparison shows in comparisonDays/comparisonReason, not status', async () => {
  const out = await readMarketSnapshot({ health_kv: cachedEnv() }, {}, tpe('2026-12-01T15:10:00'));
  const t = out.index.tpex.turnover;
  assert.deepEqual([t.status, t.comparisonDays], ['closed', 0]);
  assert.match(t.comparisonReason, /櫃買/);
  assert.equal(out.index.twse.turnover.status, 'closed');
  assert.equal(out.index.twse.turnover.comparisonDays, 3);
});

test('market_snapshot / readTaiexTurnover: after the 36h intraday cache expires, the daily close fill still answers', async () => {
  const final = { source: 'twse-mi5mins', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', cumLots: 12000000, cumTrades: 3000000, cumValueMillion: 990000, minutes: [['10:30', 5000000, 1, 300000, '10:30:00'], ['13:30', 12000000, 3000000, 990000, '13:30:00']] };
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false }, final: { twse: final } } });
  const now = tpe('2026-12-03T08:10:00');
  const snap = await readMarketSnapshot({ health_kv: kv }, {}, now);
  assert.deepEqual([snap.index.twse.day, snap.index.twse.reason, snap.index.twse.status], ['2026-12-01', 'index_cache_expired', 'closed']);
  assert.deepEqual([snap.index.twse.turnover.cumLots, snap.index.twse.turnover.cumValueMillion, snap.index.twse.turnover.status], [12000000, 990000, 'closed']);
  assert.equal(snap.index.tpex.turnover, null);
  const taiex = await readTaiexTurnover({ health_kv: kv }, now);
  assert.equal(taiex.turnover.cumValueMillion, 990000);
});

test('index_turnover: once the official close is in, the series, ratio and close fields all come from MI_5MINS', async () => {
  const kv = cachedEnv();
  const daily = JSON.parse(kv.data.get('market-daily:2026-12-01'));
  daily.final = { twse: { source: 'twse-mi5mins', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', cumLots: 12100000, cumTrades: 3000000, cumValueMillion: 990000, minutes: [['10:30', 6500000, 1600000, 400000, '10:30:00'], ['13:30', 12100000, 3000000, 990000, '13:30:00']] } };
  kv.data.set('market-daily:2026-12-01', JSON.stringify(daily));
  const out = await readIndexTurnover({ health_kv: kv }, {}, tpe('2026-12-01T15:10:00'));
  assert.deepEqual([out.source, out.asOf, out.fetchedAt, out.status], ['twse-mi5mins', '2026-12-01T05:30:00.000Z', '2026-12-01T07:00:00.000Z', 'closed']);
  assert.deepEqual(out.series.at(-1).slice(0, 3), ['13:30', 12100000, 3000000]);
  assert.equal(out.series.at(-1)[1], out.close.cumLots);
  assert.equal(out.volumeRatio, Math.round((12100000 / 12000000) * 100) / 100);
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
  const intradayBranch = scheduled.slice(scheduled.indexOf('event.cron === INTRADAY_CRON'), scheduled.indexOf('event.cron === AUTO_DAILY_CRON'));
  assert.doesNotMatch(intradayBranch, /MarketDaily|fillMarketClose|runPreOpen/, 'the minute cron writes market data only through recordIntradayMinute');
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

// ── 第 5 輪：資料完整性與重試狀態 ─────────────────────────────

// 只發布到 until（含）的 MI_5MINS 日報，例如盤中被截斷或證交所還沒補完。
const truncatedRwd = (perMinute, until = '10:20:00') => {
  const full = syntheticRwd(perMinute);
  return { ...full, data: full.data.filter((r) => r[0] <= until) };
};

test('retry state: newly confirmed missing days are saved even without more comparison days, so the next run moves on', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server({ perDay: {
    20261130: syntheticRwd(100), 20261127: syntheticRwd(100), 20261124: syntheticRwd(100), 20261123: syntheticRwd(100),
  } });
  const deps = (hm) => ({ now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.equal((await prepareMarketDaily({ health_kv: kv }, deps('08:00'))).comparisonDays, 2);
  const second = await prepareMarketDaily({ health_kv: kv }, deps('08:30'));
  assert.deepEqual([second.comparisonDays, second.wrote], [2, true], 'no new day, but the two gaps are recorded');
  assert.deepEqual(kv.json('market-daily:2026-12-01').prev5.twse.missingDays, ['2026-11-26', '2026-11-25']);
  const third = await prepareMarketDaily({ health_kv: kv }, deps('08:40'));
  assert.equal(third.comparisonDays, 3);
  assert.deepEqual(kv.json('market-daily:2026-12-01').prev5.twse.days.map((d) => d.day), ['2026-11-30', '2026-11-27', '2026-11-24']);
  for (const ymd of ['20261126', '20261125']) assert.equal(calls.filter((u) => u.includes(ymd)).length, 1, `${ymd} fetched once`);
  const fourth = await prepareMarketDaily({ health_kv: kv }, deps('08:50'));
  assert.deepEqual([fourth.fetches, fourth.wrote], [0, false], 'same state → no fetch, no write');
  assert.equal(kv.puts.length, 3);
});

test('retry state: intraday prep carries new missing days and the next prep starts from them', async () => {
  const prevDays = ['2026-11-30', '2026-11-27'].map((day) => ({ day, minutes: parseMi5Rwd(syntheticRwd(100)).minutes }));
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { fetchedAt: tpe('2026-12-01T08:00:00').toISOString(), comparisonDays: 2, days: prevDays } } } });
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261124: syntheticRwd(100) } });
  const deps = (hm) => ({ now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  const first = await ensureMarketDaily({ health_kv: kv }, deps('09:10'));
  assert.deepEqual(first.prep.prev5.twse.missingDays, ['2026-11-26', '2026-11-25']);
  kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: { v: 1, prep: first.prep } }));
  const next = await ensureMarketDaily({ health_kv: kv }, deps('09:20'));
  assert.deepEqual(next.prep.prev5.twse.days.map((d) => d.day), ['2026-11-30', '2026-11-27', '2026-11-24']);
  assert.deepEqual(calls.map((u) => /date=(\d{8})/.exec(u)?.[1]), ['20261126', '20261125', '20261124']);
  assert.equal(kv.puts.length, 0);
});

test('completeness: a previous-day report that stops at 10:20 is not a trading day — partial with the reason, refetched later', async () => {
  const kv = fakeKV();
  const perDay = { 20261130: truncatedRwd(100), 20261127: syntheticRwd(100) };
  const { calls, fetchImpl } = mi5Server({ perDay });
  const deps = (hm) => ({ now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  const res = await prepareMarketDaily({ health_kv: kv }, deps('08:00'));
  assert.deepEqual([res.comparisonDays, res.error], [0, '2026-11-30 mi5_incomplete:close_row；OpenAPI 備援 http_503']);
  const prev = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual([prev.status, prev.days.length], ['partial', 0]);

  perDay[20261130] = syntheticRwd(100);
  assert.equal((await prepareMarketDaily({ health_kv: kv }, deps('08:30'))).comparisonDays, 2);
  const days = kv.json('market-daily:2026-12-01').prev5.twse.days;
  assert.deepEqual(days.map((d) => [d.day, d.minutes.at(-1)[0]]), [['2026-11-30', '13:30'], ['2026-11-27', '13:30']]);
  assert.equal(calls.filter((u) => u.includes('20261130')).length, 2);
});

test('completeness: an incomplete day already in KV is not reused for the comparison; only that day is refetched', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const prevDays = [
    { day: '2026-11-27', minutes: parseMi5Rwd(truncatedRwd(100)).minutes },
    ...['2026-11-26', '2026-11-25', '2026-11-24'].map((day) => ({ day, minutes: full })),
  ];
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', prev5: { twse: { comparisonDays: 4, days: prevDays } }, final: { twse: { minutes: full } } } });
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261127: syntheticRwd(100) } });
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.equal(res.comparisonDays, 5);
  assert.deepEqual(calls.map((u) => /date=(\d{8})/.exec(u)?.[1]), ['20261127']);
  assert.ok(kv.json('market-daily:2026-12-01').prev5.twse.days.every((d) => d.minutes.at(-1)[0] === '13:30'));
});

// 收盤補抓只給 MI_5MINS；MI_INDEX 與期交所都還沒發布。
const mi5Only = (body) => async (url) => {
  if (url.includes('taifex')) return new Response('<html></html>');
  if (url.includes('MI_INDEX')) return json(NO_DATA);
  return json(body());
};

test('completeness: a 10:20 close report does not replace the 13:30 MIS cumulative; partial with the error until the full report lands', async () => {
  const good = parseMisIndices(MIS, '2026-12-01').twse;
  const atClose = { ...good, asOf: tpe('2026-12-01T13:30:00').toISOString(), time: '13:30', lots: 27000, trades: 5000 };
  const twse = mergeMarketMinute(mergeMarketMinute(null, { ...good, lots: 8000, trades: 800 }, tpe('2026-12-01T10:30:20')), atClose, tpe('2026-12-01T13:30:05'));
  const kv = cachedEnv({ marketBlock: { v: 1, twse, tpex: twse } });
  const env = { health_kv: kv };
  let body = truncatedRwd(100);
  const fill = (hm) => fillMarketClose(env, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: mi5Only(() => body), sleep: async () => {} });
  assert.deepEqual((await fill('15:00')).partial, { twse: ['close_row'] });

  const t = (await readMarketSnapshot(env, {}, tpe('2026-12-01T15:01:00'))).index.twse.turnover;
  assert.deepEqual([t.source, t.comparisonMinute, t.cumLots, t.cumTrades, t.status, t.error], ['twse-mis', '13:30', 27000, 5000, 'partial', 'mi5_incomplete:close_row']);
  assert.equal((await readTaiexTurnover(env, tpe('2026-12-01T15:01:00'))).turnover.cumLots, 27000);
  const series = await readIndexTurnover(env, {}, tpe('2026-12-01T15:01:00'));
  assert.deepEqual([series.source, series.series.at(-1)[0], series.series.at(-1)[1], series.close, series.status, series.error], ['twse-mis', '13:30', 27000, null, 'partial', 'mi5_incomplete:close_row']);

  body = syntheticRwd(100);
  await fill('15:30');
  const done = await readIndexTurnover(env, {}, tpe('2026-12-01T15:31:00'));
  assert.deepEqual([done.source, done.series.at(-1)[0], done.close.cumValueMillion, done.status, 'error' in done], ['twse-mi5mins', '13:30', 2700, 'closed', false]);
});

test('completeness: a MIS row without r (trades) is rejected — trades never become null, values kept, stale with the missing field', async () => {
  const first = mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').twse, tpe('2026-12-01T10:30:20'));
  const row = MIS.msgArray.find((r) => r.c === 't00');
  const noTrades = { msgArray: [{ ...row, r: '-', tlong: String(Number(row.tlong) + 60000), t: '10:31:15', m: String(Number(row.m) + 1000) }] };
  const parsed = parseMisIndices(noTrades, '2026-12-01').twse;
  assert.deepEqual(parsed, { error: 'mis_missing_fields:trades', missing: ['trades'] });
  const next = mergeMarketMinute(first, parsed, tpe('2026-12-01T10:31:20'));
  assert.deepEqual([next.status, next.error, next.missing, next.turnover], ['stale', 'mis_missing_fields:trades', ['trades'], first.turnover]);

  const kv = cachedEnv({ marketBlock: { v: 1, twse: next, tpex: next } });
  const idx = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:31:30'))).index.twse;
  assert.deepEqual([idx.status, idx.error, idx.missing, idx.price], ['stale', 'mis_missing_fields:trades', ['trades'], first.price]);
  assert.deepEqual([idx.turnover.status, idx.turnover.cumTrades, idx.turnover.error], ['stale', 1628075, 'mis_missing_fields:trades']);
});

test('completeness: a pre-open trial without prev close is partial with the missing field and keeps the last prev close', async () => {
  const parsed = parsePreOpenMis(misPre({ t: '08:50:05', z: '41250.00', y: '-' }), '2026-12-01').twse;
  assert.deepEqual([parsed.status, parsed.missing, parsed.price, parsed.change], ['partial', ['prevClose'], 41250, null]);
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { comparisonDays: 5, days: [] } } } });
  const run = (hm, mis) => runPreOpen({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:10`), marketClosedStatus: calendar(), fetchPreOpen: async (day) => parsePreOpenMis(mis, day) });
  await run('08:45', misPre({ t: '08:45:05', z: '41200.00' }));
  await run('08:50', misPre({ t: '08:50:05', z: '41250.00', y: '-' }));
  const twse = kv.json('market-daily:2026-12-01').preOpen.twse;
  assert.deepEqual([twse.status, twse.missing, twse.price, twse.prevClose, twse.change], ['partial', ['prevClose'], 41250, 41119.55, 130.45]);
  const pre = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T08:51:00'))).index.twse.preOpen;
  assert.deepEqual([pre.status, pre.missing], ['partial', ['prevClose']]);
});

// ── 第 6 輪：收盤列看來源時間、前 5 日兩階段、OpenAPI 只給確定的最近交易日 ──────────

// 13:29:55 也歸在 13:30 這一分鐘，但收盤集合競價（13:30:00）那列還沒出來。
const beforeCloseAuctionRwd = (perMinute) => {
  const full = syntheticRwd(perMinute);
  const rows = full.data.filter((r) => r[0] <= '13:29:00');
  const last = rows.at(-1);
  return { ...full, data: [...rows, ['13:29:55', ...last.slice(1)]] };
};

test('completeness: a report ending at 13:29:55 is labelled 13:30 but has no close row — never final', async () => {
  const early = parseMi5Rwd(beforeCloseAuctionRwd(100)).minutes;
  assert.deepEqual(early.at(-1).slice(0, 1).concat(early.at(-1)[4]), ['13:30', '13:29:55']);
  assert.deepEqual(mi5Missing(early), ['close_row']);

  // 13:30:00 那列在但張數空白：退回同一分鐘的 13:29:55，一樣不算收盤
  const full = syntheticRwd(100);
  const blankClose = { ...full, data: [...full.data.slice(0, -1), ['13:29:55', ...full.data.at(-2).slice(1)], [...full.data.at(-1).slice(0, 6), '', full.data.at(-1)[7]]] };
  assert.deepEqual(mi5Missing(parseMi5Rwd(blankClose).minutes), ['close_row']);
  assert.deepEqual(mi5Missing(parseMi5Rwd(full).minutes), []);
  // 沒有來源時間的舊格式不當作有收盤列
  assert.deepEqual(mi5Missing([['13:30', 1, 1, 1]]), ['close_row']);

  // 收盤補抓：標 partial、不定案，之後拿到完整報表才定案
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, final: { breadth: BREADTH_DONE } } });
  let body = beforeCloseAuctionRwd(100);
  const at = (hm) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: mi5Only(() => body), sleep: async () => {} });
  assert.deepEqual(await at('14:00'), { ok: true, partial: { twse: ['close_row'] }, pending: ['sectors', 'futures'], wrote: true });
  assert.equal(kv.json('market-daily:2026-12-01').final.twse.asOf, '2026-12-01T05:29:55.000Z');
  body = syntheticRwd(100);
  assert.deepEqual((await at('14:10')).filled, ['twse']);
  assert.equal(kv.json('market-daily:2026-12-01').final.twse.asOf, '2026-12-01T05:30:00.000Z');
  assert.deepEqual((await at('14:20')).pending, ['sectors', 'futures']);

  // 前幾日比較：同樣不算完整交易日
  const prepKv = fakeKV();
  const { fetchImpl: mi5 } = mi5Server({ perDay: { 20261130: beforeCloseAuctionRwd(100) } });
  const res = await prepareMarketDaily({ health_kv: prepKv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl: mi5, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([res.comparisonDays, res.error], [0, '2026-11-30 mi5_incomplete:close_row；OpenAPI 備援 http_503']);
});

test('prev5: a failed fetch of the latest day stops further requests but keeps cached days within the 5-day range', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const cached = ['2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23'].map((day) => ({ day, minutes: full }));
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', prev5: { twse: { comparisonDays: 5, days: cached } } } });
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261130: new Response('slow down', { status: 429 }) } });
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([res.comparisonDays, res.error], [4, '2026-11-30 http_429；OpenAPI 備援 http_503']);
  const prev = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual(prev.days.map((d) => d.day), ['2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24'], '11-23 is the sixth trading day');
  assert.equal(prev.status, 'partial');
  assert.equal(calls.filter((u) => u.includes('date=')).length, 1);

  const snapKv = cachedEnv({ daily: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: prev } } });
  const t = (await readMarketSnapshot({ health_kv: snapKv }, {}, tpe('2026-12-01T10:31:00'))).index.twse.turnover;
  assert.equal(t.comparisonDays, 4);
  assert.ok(t.volumeRatio > 0 && t.projectedLots > 0);
});

test('prev5: after a failure, later uncached days are not fetched; cached days on both sides of the gap are kept', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const cached = ['2026-11-27', '2026-11-25'].map((day) => ({ day, minutes: full }));
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', prev5: { twse: { comparisonDays: 2, days: cached } } } });
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261130: new Response('reset', { status: 503 }), 20261126: syntheticRwd(100), 20261124: syntheticRwd(100) } });
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([res.comparisonDays, res.fetches, res.error], [2, 1, '2026-11-30 http_503；OpenAPI 備援 http_503']);
  assert.deepEqual(kv.json('market-daily:2026-12-01').prev5.twse.days.map((d) => d.day), ['2026-11-27', '2026-11-25']);
  assert.deepEqual(calls.map((u) => /date=(\d{8})/.exec(u)?.[1] ?? 'openapi'), ['20261130', 'openapi']);
});

test('prev5: OpenAPI fallback only when the target is confirmed as the latest trading day', async () => {
  const lastModified = 'Mon, 30 Nov 2026 21:22:43 GMT'; // 台北 12/1 05:22，介於 11/27 收盤與 12/1 開盤之間
  const run = async (marketClosedStatus) => {
    const kv = fakeKV();
    const server = mi5Server({ perDay: { 20261127: new Response('reset', { status: 503 }) }, openapi: MI5_OPENAPI, lastModified });
    await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl: server.fetchImpl, sleep: async () => {}, marketClosedStatus });
    return { prev: kv.json('market-daily:2026-12-01').prev5.twse, calls: server.calls };
  };

  // 行事曆不明、11/30 沒資料：11/30 可能才是最近交易日，OpenAPI 的資料無法確定是 11/27
  const unknown = await run(async () => ({ closed: null, reason: null, source: null }));
  assert.deepEqual([unknown.prev.days.length, unknown.prev.status, unknown.prev.error], [0, 'partial', '2026-11-27 http_503']);
  assert.ok(!unknown.calls.some((u) => u.startsWith('https://openapi.')), 'no OpenAPI request');

  // 11/27 本身行事曆不明也不行
  const targetUnknown = await run(async (day) => (day === '2026-11-30' ? { closed: true, reason: '測試休市', source: 'twse' } : { closed: null }));
  assert.equal(targetUnknown.prev.days.length, 0);
  assert.ok(!targetUnknown.calls.some((u) => u.startsWith('https://openapi.')));

  // 11/30 確認休市、11/27 確認開市：11/27 就是最近交易日，可以用 OpenAPI
  const confirmed = await run(calendar({ '2026-11-30': '測試休市' }));
  assert.deepEqual([confirmed.prev.days[0].day, confirmed.prev.days[0].source], ['2026-11-27', 'twse-mi5mins-openapi']);
});

// ── 第 7 輪：收盤報表與 MIS 比來源秒數、前 5 日合併範圍內每一份快取 ──────────

// 一份 MI_5MINS：rows = [[HH:MM:SS, 張, 筆, 金額(百萬元)]]，金額給 '' 表示缺。
const rwdRows = (rows) => ({ stat: 'OK', fields: MI5_RWD.fields, data: rows.map(([t, lots, trades, value]) => [t, '0', '0', '0', '0', String(trades), lots.toLocaleString('en-US'), String(value)]) });

test('close vs MIS: same 13:30 label, a few seconds apart — the newer source time wins, never the label', async () => {
  const good = parseMisIndices(MIS, '2026-12-01').twse;
  const misAt = (hms, lots) => mergeMarketMinute(null, { ...good, asOf: tpe(`2026-12-01T${hms}`).toISOString(), time: hms.slice(0, 5), lots, trades: 5000000 }, tpe('2026-12-01T13:30:20'));
  const read = async (twse, body) => {
    const kv = cachedEnv({ marketBlock: { v: 1, twse, tpex: twse } });
    const env = { health_kv: kv };
    await fillMarketClose(env, { now: () => tpe('2026-12-01T14:00:00'), fetchImpl: async () => json(body) });
    const now = tpe('2026-12-01T14:01:00');
    return { t: (await readMarketSnapshot(env, {}, now)).index.twse.turnover, series: await readIndexTurnover(env, {}, now), taiex: (await readTaiexTurnover(env, now)).turnover };
  };

  // 報表停在 13:29:55（也標 13:30），MIS 是 13:30:00：MIS 較新，成交量不能倒退
  const early = rwdRows([['09:01:00', 100000, 100, 300], ['13:29:55', 10511004, 4800000, 380000]]);
  const a = await read(misAt('13:30:00', 12121392), early);
  assert.deepEqual([a.t.source, a.t.asOf, a.t.comparisonMinute, a.t.cumLots, a.t.error], ['twse-mis', '2026-12-01T05:30:00.000Z', '13:30', 12121392, 'mi5_incomplete:close_row']);
  assert.deepEqual([a.series.source, a.series.series.at(-1)[1], a.series.close], ['twse-mis', 12121392, null]);
  assert.equal(a.taiex.cumLots, 12121392);

  // 反過來：MIS 停在 13:29:50，報表到 13:29:55 → 報表較新
  const b = await read(misAt('13:29:50', 10400000), early);
  assert.deepEqual([b.t.source, b.t.asOf, b.t.cumLots, b.series.source, b.series.series.at(-1)[1]], ['twse-mi5mins', '2026-12-01T05:29:55.000Z', 10511004, 'twse-mi5mins', 10511004]);

  // 同一秒（13:30:00）但報表缺金額：用報表，它有官方筆數
  const noValue = rwdRows([['09:01:00', 100000, 100, 300], ['13:30:00', 12121392, 4900000, '']]);
  const c = await read(misAt('13:30:00', 12121392), noValue);
  assert.deepEqual([c.t.source, c.t.cumTrades, c.t.status, c.t.error], ['twse-mi5mins', 4900000, 'partial', 'mi5_incomplete:cumValueMillion']);
});

test('close fill: two incomplete reports in the same labelled minute — the later source second replaces the earlier one', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } } });
  let body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:50', 10400000, 4700000, 370000]]);
  const at = (hm) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: async () => json(body) });
  await at('14:00');
  assert.equal(kv.json('market-daily:2026-12-01').final.twse.asOf, '2026-12-01T05:29:50.000Z');
  body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:55', 10511004, 4800000, 380000]]);
  assert.equal((await at('15:00')).wrote, true);
  const final = kv.json('market-daily:2026-12-01').final.twse;
  assert.deepEqual([final.asOf, final.cumLots, final.status], ['2026-12-01T05:29:55.000Z', 10511004, 'partial']);
  // 較舊的又回來（邊緣快取）：不倒退
  body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:50', 10400000, 4700000, 370000]]);
  await at('15:30');
  assert.equal(kv.json('market-daily:2026-12-01').final.twse.cumLots, 10511004);
});

test('prev5: valid days are merged from every cached daily doc in range, not just the first one that has prev5', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const day = (d) => ({ day: d, minutes: full });
  const kv = fakeKV({
    // 11/30 那天補建時只拿到 11/27 就失敗了
    'market-daily:2026-11-30': { v: 1, day: '2026-11-30', prev5: { twse: { comparisonDays: 1, status: 'partial', days: [day('2026-11-27')], error: '2026-11-26 http_429' } } },
    // 更早的 11/27 文件存有其餘比較日
    'market-daily:2026-11-27': { v: 1, day: '2026-11-27', prev5: { twse: { comparisonDays: 5, days: ['2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23', '2026-11-20'].map(day) } } },
  });
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261130: new Response('slow down', { status: 429 }) } });
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([res.comparisonDays, res.fetches, res.error], [4, 1, '2026-11-30 http_429；OpenAPI 備援 http_503']);
  const prev = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual(prev.days.map((d) => d.day), ['2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24'], '11-23 and 11-20 are outside the 5-day range');
  assert.deepEqual(calls.map((u) => /date=(\d{8})/.exec(u)?.[1] ?? 'openapi'), ['20261130', 'openapi']);

  // 讀取端：盤中補建較新但天數較少，不能蓋掉 market-daily 較完整的前 5 日
  const fewer = { ...prev, fetchedAt: '2026-12-01T02:00:00.000Z', comparisonDays: 1, days: prev.days.slice(0, 1) };
  const snapKv = cachedEnv({ daily: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: prev } } });
  const intraday = snapKv.json('intraday:2026-12-01');
  snapKv.data.set('intraday:2026-12-01', JSON.stringify({ ...intraday, market: { ...intraday.market, prep: { calendar: null, prev5: { twse: fewer } } } }));
  assert.equal((await readMarketSnapshot({ health_kv: snapKv }, {}, tpe('2026-12-01T10:31:00'))).index.twse.turnover.comparisonDays, 4);
});

test('close fill: source time is checked before completeness — an older report never replaces a newer one, even with fewer missing items', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } } });
  let body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:55', 11000000, 4800000, '']]);
  const at = (hm) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: async () => json(body), sleep: async () => {} });
  assert.deepEqual((await at('14:00')).partial.twse, ['close_row', 'cumValueMillion']);

  // 10:20 的報表只缺收盤列（缺項較少），但來源時間較舊：逐列合併只補進 10:20 那列，累計量不從 1,100 萬退回 500 萬
  body = rwdRows([['09:01:00', 100, 1, 1], ['10:20:00', 5000000, 2000000, 150000]]);
  await at('14:30');
  const kept = kv.json('market-daily:2026-12-01').final.twse;
  assert.deepEqual([kept.asOf, kept.cumLots, kept.error], ['2026-12-01T05:29:55.000Z', 11000000, 'mi5_incomplete:close_row,cumValueMillion']);

  // 反過來：舊的有金額、新的沒有。秒數不同不互補（13:29:50 的金額不是 13:29:55 的）；
  // 整列換成新的會多缺金額，合併結果過 judgeCandidate 判為 less_complete，保留舊的那份
  const kv2 = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } } });
  const at2 = (hm) => fillMarketClose({ health_kv: kv2 }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: async () => json(body), sleep: async () => {} });
  body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:50', 10400000, 4700000, 370000]]);
  await at2('14:00');
  body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:55', 10511004, 4800000, '']]);
  await at2('14:30');
  const kept2 = kv2.json('market-daily:2026-12-01').final.twse;
  assert.deepEqual([kept2.asOf, kept2.cumLots, kept2.cumValueMillion, kept2.error], ['2026-12-01T05:29:50.000Z', 10400000, 370000, 'mi5_incomplete:close_row']);

  // 同一秒（13:29:55）的兩列才逐欄互補：金額由另一份同秒的報表補上
  body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:55', 10511004, 4800000, 371000]]);
  await at2('15:00');
  body = rwdRows([['09:01:00', 100, 1, 1], ['13:29:55', 10511004, '', '']]);
  await at2('15:30');
  const same = kv2.json('market-daily:2026-12-01').final.twse;
  assert.deepEqual([same.asOf, same.cumLots, same.cumTrades, same.cumValueMillion], ['2026-12-01T05:29:55.000Z', 10511004, 4800000, 371000]);
});

test('close fill: a merge that leaves the newest minute without a value is less complete — the stored summary keeps its value', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } } });
  let body = rwdRows([['09:01:00', 100, 1, 1], ['13:20:00', 9000000, 4000000, 700]]);
  const at = (hm) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: async () => json(body), sleep: async () => {} });
  assert.deepEqual((await at('14:00')).partial.twse, ['close_row']);

  // 較新的報表多了 13:25，但那一分鐘缺金額：合併後缺 close_row＋金額，比已存的多一項，不採用
  body = rwdRows([['09:01:00', 100, 1, 1], ['13:20:00', 9000000, 4000000, 700], ['13:25:00', 9500000, 4200000, '']]);
  assert.deepEqual((await at('14:30')).partial.twse, ['close_row']);
  const kept = kv.json('market-daily:2026-12-01').final.twse;
  assert.deepEqual([kept.asOf, kept.cumLots, kept.cumValueMillion, kept.minutes.at(-1)[0]], ['2026-12-01T05:20:00.000Z', 9000000, 700, '13:20']);
});

test('prev5 merge: an older intraday prep is rejected before day counts are compared', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const days = ['2026-11-30', '2026-11-27', '2026-11-26', '2026-11-25'].map((day) => ({ day, minutes: full }));
  const newer = { comparisonDays: 1, status: 'partial', fetchedAt: '2026-12-01T02:00:00.000Z', days: days.slice(0, 1) };
  const older = { comparisonDays: 4, status: 'partial', fetchedAt: '2026-12-01T01:00:00.000Z', days };
  const kv = cachedEnv({ daily: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: newer } } });
  const intraday = kv.json('intraday:2026-12-01');
  kv.data.set('intraday:2026-12-01', JSON.stringify({ ...intraday, market: { ...intraday.market, prep: { calendar: null, prev5: { twse: older } } } }));
  assert.equal((await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:31:00'))).index.twse.turnover.comparisonDays, 1);
});

test('status by data day: a past day\'s incomplete close report stays partial with its error whatever the current session', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false, source: 'twse' } } });
  const env = { health_kv: kv };
  await fillMarketClose(env, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl: async () => json(truncatedRwd(100)) });
  assert.equal(kv.json('market-daily:2026-11-30').final.twse.error, 'mi5_incomplete:close_row');
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));

  for (const hm of ['08:10', '10:00', '15:00']) {
    const now = tpe(`2026-12-01T${hm}:00`);
    const series = await readIndexTurnover(env, { date: '2026-11-30' }, now);
    assert.deepEqual([series.day, series.status, series.error], ['2026-11-30', 'partial', 'mi5_incomplete:close_row'], `index_turnover at ${hm}`);
    // 開盤前前一日是最新值，error 就是報表不完整；開盤後今天沒資料佔了 error，報表原因列在 closeFillError
    const closeFillOf = (t) => (hm === '08:10' ? t.error : t.closeFillError);
    const t = (await readMarketSnapshot(env, {}, now)).index.twse.turnover;
    assert.equal(closeFillOf(t), 'mi5_incomplete:close_row', `snapshot at ${hm}`);
    assert.notEqual(t.status, 'closed', `snapshot at ${hm}`);
    assert.equal(closeFillOf((await readTaiexTurnover(env, now)).turnover), 'mi5_incomplete:close_row', `taiex at ${hm}`);
  }
  // 開盤前：報表不完整 → partial；盤中今天沒資料 → stale；收盤後回到 closed，報表不完整再改成 partial，兩個原因都在
  assert.equal((await readMarketSnapshot(env, {}, tpe('2026-12-01T08:10:00'))).index.twse.turnover.status, 'partial');
  assert.equal((await readMarketSnapshot(env, {}, tpe('2026-12-01T10:00:00'))).index.twse.turnover.status, 'stale');
  const after = (await readMarketSnapshot(env, {}, tpe('2026-12-01T15:00:00'))).index.twse.turnover;
  assert.deepEqual([after.day, after.status, after.error, after.closeFillError], ['2026-11-30', 'partial', 'no_data_today', 'mi5_incomplete:close_row']);
  // 今天休市：前一日報表是定型的最新值，不完整就是 partial
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: true, reason: '休市', source: 'twse' } }));
  const holiday = (await readMarketSnapshot(env, {}, tpe('2026-12-01T15:00:00'))).index.twse.turnover;
  assert.deepEqual([holiday.status, holiday.error], ['partial', 'mi5_incomplete:close_row']);
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));

  // 今天 MIS 抓取失敗佔了 error：前一日報表不完整的原因另外列出
  kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: { v: 1, twse: { error: 'http_502', fetchedAt: '2026-12-01T02:00:00.000Z' } } }));
  const failed = (await readMarketSnapshot(env, {}, tpe('2026-12-01T10:00:00'))).index.twse.turnover;
  assert.deepEqual([failed.status, failed.error, failed.closeFillError], ['stale', 'http_502', 'mi5_incomplete:close_row']);

  // 今天的報表在盤中不揭露（還在累積），收盤後才揭露
  const today = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, final: { twse: { source: 'twse-mi5mins', status: 'partial', error: 'mi5_incomplete:close_row', minutes: parseMi5Rwd(truncatedRwd(100)).minutes } } } });
  assert.equal((await readIndexTurnover({ health_kv: today }, {}, tpe('2026-12-01T11:00:00'))).error, undefined);
  assert.equal((await readIndexTurnover({ health_kv: today }, {}, tpe('2026-12-01T14:00:00'))).error, 'mi5_incomplete:close_row');
});

// ── 第 9 輪：跳過的日子跨排程保存、盤中確認休市要讓工具讀得到 ──────────

const UNKNOWN_CAL = async () => ({ closed: null, reason: null, source: null });

test('prev5: with the calendar unknown, no-data days are saved and skipped next run, so four runs reach five days', async () => {
  const kv = fakeKV();
  const { calls, fetchImpl } = mi5Server({ perDay: {
    20261126: syntheticRwd(100), 20261125: syntheticRwd(100), 20261124: syntheticRwd(100), 20261123: syntheticRwd(100), 20261120: syntheticRwd(100),
  } });
  const deps = (hm) => ({ now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl, sleep: async () => {}, marketClosedStatus: UNKNOWN_CAL });

  const first = await prepareMarketDaily({ health_kv: kv }, deps('08:00'));
  assert.deepEqual([first.comparisonDays, first.wrote], [0, true], 'nothing comparable yet, but the two no-data days are a result worth saving');
  assert.deepEqual(kv.json('market-daily:2026-12-01').prev5.twse.noDataDays, ['2026-11-30', '2026-11-27']);

  const counts = [];
  for (const hm of ['09:00', '09:10', '09:20']) {
    const r = await ensureMarketDaily({ health_kv: kv }, deps(hm));
    // 盤中補建由 recordIntradayMinute 併進 intraday 那一次寫入；這裡照它的方式存回去。
    if (r.prep) kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: { v: 1, prep: r.prep } }));
    counts.push(r.comparisonDays);
  }
  assert.deepEqual(counts, [2, 4, 5]);
  const dates = calls.map((u) => /date=(\d{8})/.exec(u)?.[1]);
  for (const ymd of new Set(dates)) assert.equal(dates.filter((d) => d === ymd).length, 1, `${ymd} fetched once`);
  assert.equal(kv.puts.length, 1, 'intraday prep adds no market-daily writes');
});

test('prev5: a saved no-data day becomes a gap, not a refetch, once the calendar confirms it was open', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: {
    fetchedAt: tpe('2026-12-01T08:00:00').toISOString(), comparisonDays: 1, noDataDays: ['2026-11-30'], days: [{ day: '2026-11-27', minutes: full }],
  } } } });
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261126: syntheticRwd(100), 20261125: syntheticRwd(100) } });
  await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:30:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  const prev = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual(prev.missingDays, ['2026-11-30']);
  assert.equal(prev.noDataDays, undefined);
  assert.ok(!calls.some((u) => u.includes('20261130')));
});

test('holiday found intraday: market-daily calendar is recorded once and the tools stop answering unknown', async () => {
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: null, reason: null, source: null } } });
  const before = await readMarketSnapshot({ health_kv: kv }, { sections: ['state'] }, tpe('2026-12-01T10:00:00'));
  assert.equal(before.state.session, 'unknown');

  let quotes = 0;
  const run = (hm) => recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0056' }, {
    now: () => tpe(`2026-12-01T${hm}:00`), sleep: async () => {},
    marketClosedStatus: async () => ({ closed: true, reason: '測試休市', source: 'twse' }),
    fetchQuotes: async () => { quotes++; return {}; },
  });
  assert.deepEqual(await run('10:00'), { ok: true, skipped: 'holiday', calendarRecorded: true });
  assert.deepEqual(await run('10:01'), { ok: true, skipped: 'holiday' });
  assert.equal(quotes, 0);
  assert.deepEqual(kv.puts.map((p) => p.k), ['market-daily:2026-12-01'], 'one write for the day');

  const after = await readMarketSnapshot({ health_kv: kv }, { sections: ['state'] }, tpe('2026-12-01T10:02:00'));
  assert.deepEqual([after.state.session, after.state.holiday, after.state.status], ['holiday', '測試休市', 'ok']);
});

test('holiday found intraday: other fields are kept, and a failed KV read writes nothing', async () => {
  const preOpen = { twse: { status: 'stale', error: 'timeout' } };
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: null }, preOpen } });
  const closed = async () => ({ closed: true, reason: '測試休市', source: 'twse' });
  await recordIntradayMinute({ health_kv: kv }, { now: () => tpe('2026-12-01T09:30:00'), marketClosedStatus: closed });
  assert.deepEqual(kv.json('market-daily:2026-12-01').preOpen, preOpen);

  const broken = { ...fakeKV(), get: async () => { throw new Error('kv down'); }, put: async () => { throw new Error('must not write'); } };
  assert.deepEqual(await recordIntradayMinute({ health_kv: broken }, { now: () => tpe('2026-12-01T09:30:00'), marketClosedStatus: closed }), { ok: true, skipped: 'holiday' });
});

// ── 第 10 輪：行事曆未知時的推論要在恢復後重新驗證；單次排程 subrequest 有上限 ──────────

test('prev5: five days reached by skipping no-data days while the calendar was unknown are re-checked once it recovers; a real trading day becomes a gap and the sixth day drops out', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const inferred = {
    fetchedAt: tpe('2026-12-01T09:20:00').toISOString(), status: 'ok', comparisonDays: 5, noDataDays: ['2026-11-30', '2026-11-27'],
    days: ['2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23', '2026-11-20'].map((day) => ({ day, minutes: full })),
  };
  const seed = (calendarRow) => fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: calendarRow, prev5: { twse: inferred, tpex: {} } } });
  const { calls, fetchImpl } = mi5Server();
  // 恢復後：11/30 確認開市（只是那時證交所沒資料）、11/27 確認休市
  const recovered = calendar({ '2026-11-27': '測試休市' });

  // 08:00 準備：行事曆恢復，不能因為已滿五天就當準備完成
  const kv = seed({ closed: null, reason: null, source: null });
  const r = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:30:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: recovered });
  assert.notEqual(r.skipped, 'already_prepared');
  const prev = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual(prev.days.map((d) => d.day), ['2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23']);
  assert.deepEqual([prev.comparisonDays, prev.status, prev.missingDays, prev.noDataDays], [4, 'partial', ['2026-11-30'], undefined]);
  assert.equal(calls.length, 0, 'the confirmed-open day is a gap, not a refetch');

  // 盤中補建：market-daily 已記今天開市、前 5 日是推論出來的五天 → 一樣要重驗，補建結果要蓋得過舊的五天
  const kv2 = seed({ closed: false, source: 'twse' });
  kv2.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: cachedEnv().json('intraday:2026-12-01').market }));
  const e = await ensureMarketDaily({ health_kv: kv2 }, { now: () => tpe('2026-12-01T10:30:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: recovered });
  assert.equal(e.comparisonDays, 4);
  const intraday = kv2.json('intraday:2026-12-01');
  kv2.data.set('intraday:2026-12-01', JSON.stringify({ ...intraday, market: { ...intraday.market, prep: e.prep } }));
  const t = (await readMarketSnapshot({ health_kv: kv2 }, {}, tpe('2026-12-01T10:31:00'))).index.twse.turnover;
  assert.deepEqual([t.comparisonDays, t.status], [4, 'partial']);
  assert.match(t.comparisonReason, /2026-11-30 證交所沒有資料/);

  // 推論日全部確認休市 → 已驗證的五天是 ok，之後才算準備完成
  const kv3 = seed({ closed: null, reason: null, source: null });
  const allClosed = calendar({ '2026-11-30': '測試休市', '2026-11-27': '測試休市' });
  await prepareMarketDaily({ health_kv: kv3 }, { now: () => tpe('2026-12-01T08:30:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: allClosed });
  const verified = kv3.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual([verified.comparisonDays, verified.status, verified.noDataDays], [5, 'ok', undefined]);
  const again = await prepareMarketDaily({ health_kv: kv3 }, { now: () => tpe('2026-12-01T08:40:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: allClosed });
  assert.deepEqual([again.skipped, again.wrote], ['already_prepared', false]);
});

test('prev5: while the calendar stays unknown, an inferred five days is partial and every run re-checks it without refetching', async () => {
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: null, reason: null, source: null }, prev5: { twse: {
    fetchedAt: tpe('2026-12-01T08:00:00').toISOString(), status: 'partial', comparisonDays: 5, noDataDays: ['2026-11-30', '2026-11-27'],
    days: ['2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23', '2026-11-20'].map((day) => ({ day, minutes: full })),
  }, tpex: {} } } });
  const { calls, fetchImpl } = mi5Server();
  const r = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:30:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: UNKNOWN_CAL });
  assert.deepEqual([r.comparisonDays, r.wrote, calls.length], [5, false, 0], 'same inference, nothing to write, nothing fetched');
});

/**
 * 最壞情況：春節連休後第一個交易日、兩個行事曆來源都失敗、Cache API 也沒命中。
 * fetch 與 caches.default 全部計數（包含行事曆模組直接用的全域 fetch），每次排程各自歸零。
 */
async function withCountedSubrequests(perDay, run) {
  const { fetchImpl: mi5 } = mi5Server({ perDay });
  let count = 0;
  const counted = async (url, init) => {
    count++;
    const u = String(url?.url || url);
    if (u.includes('/afterTrading/MI_5MINS') || u.startsWith('https://openapi.twse.com.tw/v1/exchangeReport/')) return mi5(u, init);
    return new Response('down', { status: 503 });
  };
  const saved = { fetch: globalThis.fetch, caches: globalThis.caches };
  globalThis.fetch = counted;
  globalThis.caches = { default: { match: async () => { count++; return undefined; }, put: async () => { count++; } } };
  try {
    return await run(counted, () => { const c = count; count = 0; return c; });
  } finally {
    globalThis.fetch = saved.fetch;
    globalThis.caches = saved.caches;
  }
}

test('subrequest budget: after the Lunar New Year break with both calendar sources down, every market cron stays within the budget', async () => {
  assert.ok(SUBREQUEST_BUDGET <= 20, 'well below the 50 subrequests a free Worker shares per invocation');
  const holiday = ['2026-02-20', '2026-02-19', '2026-02-18', '2026-02-17', '2026-02-16', '2026-02-13', '2026-02-12'];
  const trading = { 20260211: syntheticRwd(100), 20260210: syntheticRwd(100), 20260209: syntheticRwd(100), 20260206: syntheticRwd(100), 20260205: syntheticRwd(100) };
  const full = parseMi5Rwd(syntheticRwd(100)).minutes;

  await withCountedSubrequests(trading, async (fetchImpl, take) => {
    // 稍早的排程已記下整段連假是 noDataDays、補到兩天；行事曆一直查不到
    const kv = fakeKV({ 'market-daily:2026-02-23': { v: 1, day: '2026-02-23', calendar: { closed: null, reason: null, source: null }, prev5: { twse: {
      fetchedAt: tpe('2026-02-23T08:00:00').toISOString(), status: 'partial', comparisonDays: 2, noDataDays: holiday,
      days: [{ day: '2026-02-11', minutes: full }, { day: '2026-02-10', minutes: full }],
    }, tpex: {} } } });
    const env = { health_kv: kv };
    const base = (hm) => ({ now: () => tpe(`2026-02-23T${hm}:00`), fetchImpl, sleep: async () => {} });
    const used = {};

    await runPreOpen(env, base('08:30'));
    used.preOpen = take();
    // 08:45 起盤前多抓台指期 futures_side（這裡 503）；同一分鐘逢 10 的補建也一起跑
    await runPreOpen(env, base('08:50'));
    used.preOpenFutures = take();
    // 冷啟動：連假每一天都還沒判斷過，MI_5MINS 一次只打兩份
    await prepareMarketDaily({ health_kv: fakeKV() }, base('08:00'));
    used.coldPrepare = take();
    await ensureMarketDaily(env, base('09:10'));
    used.intradayPrep = take();
    await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0056' }, {
      now: () => tpe('2026-02-23T09:20:00'), sleep: async () => {},
      fetchQuotes: async () => ({ quotes: {} }), fetchMarket: async () => ({ twse: { error: 'timeout' }, tpex: { error: 'timeout' } }),
      scanSymbols: async () => ['0056'], priceCard: async () => {},
    });
    used.intradayMinute = take();
    await fillMarketClose(env, base('15:00'));
    used.close = take();

    for (const [k, n] of Object.entries(used)) assert.ok(n <= SUBREQUEST_BUDGET, `${k}: ${n} > ${SUBREQUEST_BUDGET}`);
    // 行事曆一次排程只讀一次（證交所 match＋fetch、辦公日曆 2026 年 match＋fetch = 4），不隨回溯天數增加
    assert.deepEqual(used, {
      preOpen: 4 + 2 + 2 + 1 + 1, // MI_5MINS 2/9、2/6＋權重 2＋MIS 試撮＋上櫃代號清單（上市清單共用權重的 STOCK_DAY_ALL）
      preOpenFutures: 4 + 1 + 2 + 1 + 1 + 1, // MI_5MINS 剩 2/5＋權重 2＋MIS 試撮＋台指期＋上櫃代號清單
      coldPrepare: 4 + 2 + 2 + 1, // 連假頭兩天沒資料，記成 noDataDays；權重 2；上櫃代號清單
      intradayPrep: 4 + 2 + 1, // 五天已在盤前補齊（連假仍是未驗證的推論，只查行事曆不再抓）；權重與上櫃代號清單一直失敗，每次補建都再試
      intradayMinute: 4 + 2 + 1, // 今天休市檢查與補建共用同一份行事曆；權重與上櫃代號清單再試一次
      close: 4 + 3 + 2, // 當日 MI_5MINS＋MI_INDEX＋期交所日報＋上市 MS、上櫃 highlight 家數
    });
  });
});

test('subrequest budget: a lookback across New Year reads the office calendar once per year, never per day', async () => {
  await withCountedSubrequests({}, async (fetchImpl, take) => {
    await prepareMarketDaily({ health_kv: fakeKV() }, { now: () => tpe('2027-01-04T08:00:00'), fetchImpl, sleep: async () => {} });
    const n = take();
    // 證交所 2＋辦公日曆 2027、2026 各 2＋權重 2＋上櫃代號清單 1＋MI_5MINS 2（都沒資料，記成 noDataDays）
    assert.equal(n, 2 + 4 + 2 + 1 + 2);
    assert.ok(n <= SUBREQUEST_BUDGET);
  });
});

// ── 第 11 輪：stale 只在盤中、比較基礎未定案要反映到兩個工具 ──────────

test('comparison base: five days inferred through noDataDays is partial with the reason in both MCP tools, not ok', async () => {
  const days = ['2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23', '2026-11-20']
    .map((d) => ({ day: d, minutes: [['10:30', 5000000, 1, 300000], ['13:30', 12000000, 2, 900000]] }));
  const prev = { status: 'partial', comparisonDays: 5, days, noDataDays: ['2026-11-30', '2026-11-27'] };
  const kv = cachedEnv({ daily: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: prev } } });
  mock.timers.enable({ apis: ['Date'], now: tpe('2026-12-01T10:31:00') });
  try {
    const env = { health_kv: kv };
    const snap = (await mcp(env, 'tools/call', { name: 'market_snapshot', arguments: { sections: ['index'] } })).structuredContent;
    const t = snap.index.twse.turnover;
    assert.deepEqual([snap.index.twse.status, t.comparisonDays, t.status], ['ok', 5, 'partial']);
    assert.match(t.comparisonReason, /2026-11-30、2026-11-27/);
    assert.match(t.comparisonReason, /範圍未確認/);
    const series = (await mcp(env, 'tools/call', { name: 'index_turnover', arguments: { market: 'twse' } })).structuredContent;
    assert.deepEqual([series.comparisonDays, series.status, series.comparisonReason], [5, 'partial', t.comparisonReason]);
  } finally {
    mock.timers.reset();
  }

  // 驗證完（沒有 noDataDays、status ok）才回到 ok，原因為 null
  const settled = cachedEnv({ daily: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { status: 'ok', comparisonDays: 5, days } } } });
  const now = tpe('2026-12-01T10:31:00');
  const ok = (await readMarketSnapshot({ health_kv: settled }, {}, now)).index.twse.turnover;
  assert.deepEqual([ok.status, ok.comparisonReason], ['ok', null]);
  const okSeries = await readIndexTurnover({ health_kv: settled }, {}, now);
  assert.deepEqual([okSeries.status, okSeries.comparisonReason], ['ok', null]);

  // 收盤後時段 closed 優先，比較基礎未定案的原因仍留在 comparisonReason
  const late = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T15:00:00'))).index.twse.turnover;
  assert.equal(late.status, 'closed');
  assert.match(late.comparisonReason, /範圍未確認/);
  assert.match((await readIndexTurnover({ health_kv: kv }, {}, tpe('2026-12-01T15:00:00'))).comparisonReason, /範圍未確認/);
});

test('comparison base: a failed fetch noted on the prev5 block shows in comparisonReason', async () => {
  const days = ['2026-11-27', '2026-11-26'].map((d) => ({ day: d, minutes: [['10:30', 5000000, 1, 300000]] }));
  const kv = cachedEnv({ daily: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { status: 'partial', comparisonDays: 2, days, missingDays: ['2026-11-30'], error: '2026-11-25 http_502' } } } });
  const now = tpe('2026-12-01T10:31:00');
  for (const out of [(await readMarketSnapshot({ health_kv: kv }, {}, now)).index.twse.turnover, await readIndexTurnover({ health_kv: kv }, {}, now)]) {
    assert.equal(out.status, 'partial');
    assert.match(out.comparisonReason, /只有 2 天/);
    assert.match(out.comparisonReason, /2026-11-25 http_502/);
    assert.match(out.comparisonReason, /2026-11-30 證交所沒有資料/);
  }
});

test('stale only in session: calendar unknown with a failure off-session is closed, the error stays', async () => {
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' } });
  kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: { v: 1, twse: { error: 'http_502', fetchedAt: '2026-12-01T02:00:00.000Z' } } }));
  const live = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:05:00'))).index.twse;
  assert.deepEqual([live.day, live.status, live.error], ['2026-11-30', 'stale', 'http_502']);
  const after = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T15:00:00'))).index.twse;
  assert.deepEqual([after.day, after.status, after.error, after.turnover.status, after.turnover.error], ['2026-11-30', 'closed', 'http_502', 'closed', 'http_502']);
});

test('off-session: a cached index block marked partial (missing fields) stays partial, not closed', async () => {
  const good = parseMisIndices(MIS, '2026-12-01').twse;
  const block = { ...mergeMarketMinute(null, good, tpe('2026-12-01T13:30:20')), status: 'partial', missing: ['prevClose'] };
  const kv = cachedEnv({ marketBlock: { v: 1, twse: block } });
  const twse = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T15:00:00'))).index.twse;
  assert.deepEqual([twse.status, twse.missing], ['partial', ['prevClose']]);
  assert.equal(twse.turnover.status, 'closed', 'the turnover itself is complete; only index fields are missing');
});

test('errors never overwrite each other: no_data_today keeps the previous day\'s last fetch error; index_turnover keeps both MIS and close-report errors', async () => {
  // cachedEnv 把 12-01 的 MIS 樣本放在 intraday:2026-11-30 底下當前一日；這裡再疊一次失敗的抓取
  const good = parseMisIndices(MIS, '2026-12-01');
  const lastFailed = mergeMarket(mergeMarket(null, good, tpe('2026-12-01T10:30:20')), { twse: { error: 'http_502' }, tpex: { error: 'http_502' } }, tpe('2026-12-01T10:31:05'));
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' }, marketBlock: lastFailed });
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));
  const twse = (await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T15:00:00'))).index.twse;
  assert.deepEqual([twse.day, twse.status, twse.error, twse.lastFetchError], ['2026-11-30', 'closed', 'no_data_today', 'http_502']);
  assert.deepEqual([twse.turnover.error, twse.turnover.lastFetchError], ['no_data_today', 'http_502']);

  // 今天：MIS 最後一次失敗、收盤報表不完整且比 MIS 舊（沒採用）→ 兩個原因都要在
  const today = mergeMarket(mergeMarket(null, parseMisIndices(MIS, '2026-12-01'), tpe('2026-12-01T13:30:20')), { twse: { error: 'http_502' }, tpex: { error: 'http_502' } }, tpe('2026-12-01T13:31:05'));
  const kv2 = cachedEnv({ marketBlock: today });
  const daily = kv2.json('market-daily:2026-12-01');
  daily.final = { twse: { source: 'twse-mi5mins', asOf: '2026-12-01T02:20:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'partial', error: 'mi5_incomplete:close_row', minutes: [['10:20', 100, 1, 1]] } };
  kv2.data.set('market-daily:2026-12-01', JSON.stringify(daily));
  const series = await readIndexTurnover({ health_kv: kv2 }, {}, tpe('2026-12-01T15:00:00'));
  assert.equal(series.source, 'twse-mis');
  assert.deepEqual([series.status, series.error, series.closeFillError], ['partial', 'http_502', 'mi5_incomplete:close_row']);
});

// ── 第 12 輪：當天每一次抓取失敗（MIS、收盤補抓、OpenAPI 備援）在無序列與跨日備援時都要看得到 ──────────

const callTools = async (env, iso, turnoverArgs = { market: 'twse' }) => {
  mock.timers.enable({ apis: ['Date'], now: tpe(iso) });
  try {
    const snap = await mcp(env, 'tools/call', { name: 'market_snapshot', arguments: { sections: ['index'] } });
    const series = await mcp(env, 'tools/call', { name: 'index_turnover', arguments: turnoverArgs });
    assert.equal(snap.isError, false);
    assert.equal(series.isError, false);
    return { twse: snap.structuredContent.index.twse, series: series.structuredContent };
  } finally {
    mock.timers.reset();
  }
};
// 前一日（11/30）有盤中序列；今天（12/01）開市。
const yesterdayOnly = () => {
  const kv = cachedEnv({ day: '2026-11-30', daily: { v: 1, day: '2026-11-30' } });
  kv.data.set('market-daily:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } }));
  return kv;
};
// PR-2 收盤寫入有額度：只有失敗原因的變動留到 19:30 收尾才寫，這裡直接跑收尾那次。
const closeFill502 = (kv, hm = '19:30') =>
  fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: async () => new Response('x', { status: 502 }), sleep: async () => {} });
const misFailedToday = (kv, error = 'http_502', iso = '2026-12-01T13:29:20') =>
  kv.data.set('intraday:2026-12-01', JSON.stringify({ v: 1, day: '2026-12-01', bars: {}, market: mergeMarket(null, { twse: { error }, tpex: { error } }, tpe(iso)) }));
const CLOSE_AT = tpe('2026-12-01T19:30:00').toISOString();
const MIS_AT = tpe('2026-12-01T13:29:20').toISOString();

test('no series + cross-day fallback: today\'s close fill 502 reaches both tools with its fetchedAt, not just no_data_today', async () => {
  const kv = yesterdayOnly();
  assert.equal((await closeFill502(kv)).errors.twse, 'http_502');
  const { twse, series } = await callTools({ health_kv: kv }, '2026-12-01T19:31:00');
  // 成交量：收盤補抓就是今天唯一一次失敗，是主因
  assert.deepEqual([twse.turnover.day, twse.turnover.status, twse.turnover.error, twse.turnover.errorAt], ['2026-11-30', 'closed', 'http_502', CLOSE_AT]);
  // 指數不取自收盤報表：主因維持 no_data_today，收盤補抓另列
  assert.deepEqual([twse.day, twse.error, twse.closeFillError, twse.closeFillErrorAt], ['2026-11-30', 'no_data_today', 'http_502', CLOSE_AT]);
  assert.deepEqual([series.found, series.day, series.error, series.errorAt, series.fetchedAt], [false, '2026-12-01', 'http_502', CLOSE_AT, CLOSE_AT]);
  assert.equal(series.closeFillError, undefined, 'same attempt is listed once');
});

test('no series + cross-day fallback: MIS and close fill both failed with the same code — two attempts, both listed with their own times', async () => {
  const kv = yesterdayOnly();
  misFailedToday(kv);
  await closeFill502(kv);
  const { twse, series } = await callTools({ health_kv: kv }, '2026-12-01T19:31:00');
  for (const block of [twse.turnover, twse, series]) {
    assert.deepEqual([block.error, block.errorAt, block.closeFillError, block.closeFillErrorAt], ['http_502', MIS_AT, 'http_502', CLOSE_AT]);
  }
  assert.equal(series.found, false);
});

test('cross-day fallback: today\'s close fill failure takes closeFillError; the previous day\'s incomplete report stays when the slot is free', async () => {
  const kv = yesterdayOnly();
  const daily = kv.json('market-daily:2026-11-30');
  daily.final = { twse: { source: 'twse-mi5mins', asOf: '2026-11-30T02:20:00.000Z', fetchedAt: '2026-11-30T07:00:00.000Z', status: 'partial', error: 'mi5_incomplete:close_row', minutes: [['10:20', 100, 1, 1]] } };
  kv.data.set('market-daily:2026-11-30', JSON.stringify(daily));
  await closeFill502(kv);
  // 今天沒有 MIS 失敗紀錄：今天的收盤補抓是主因，前一日報表原因留在 closeFillError
  const only = (await callTools({ health_kv: kv }, '2026-12-01T19:31:00')).twse.turnover;
  assert.deepEqual([only.status, only.error, only.errorAt, only.closeFillError], ['partial', 'http_502', CLOSE_AT, 'mi5_incomplete:close_row']);
  // 今天 MIS 也失敗：MIS 為主因，今天的收盤補抓優先佔 closeFillError
  misFailedToday(kv, 'timeout');
  const both = (await callTools({ health_kv: kv }, '2026-12-01T19:31:00')).twse.turnover;
  assert.deepEqual([both.error, both.errorAt, both.closeFillError, both.closeFillErrorAt], ['timeout', MIS_AT, 'http_502', CLOSE_AT]);
});

test('cross-day fallback with the index cache expired: today\'s failures still reach the index block and its turnover', async () => {
  const kv = fakeKV({
    'market-daily:2026-11-30': { v: 1, day: '2026-11-30', final: { twse: { source: 'twse-mi5mins', asOf: '2026-11-30T05:30:00.000Z', fetchedAt: '2026-11-30T07:00:00.000Z', status: 'ok', cumLots: 12000000, cumTrades: 3000000, cumValueMillion: 990000, minutes: [['13:30', 12000000, 3000000, 990000]] } } },
    'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' } },
  });
  misFailedToday(kv);
  await closeFill502(kv);
  const { twse, series } = await callTools({ health_kv: kv }, '2026-12-01T19:31:00');
  assert.deepEqual([twse.reason, twse.day, twse.error, twse.errorAt, twse.fetchedAt, twse.closeFillError, twse.closeFillErrorAt], ['index_cache_expired', '2026-11-30', 'http_502', MIS_AT, MIS_AT, 'http_502', CLOSE_AT]);
  assert.deepEqual([twse.turnover.cumValueMillion, twse.turnover.error, twse.turnover.closeFillError], [990000, 'http_502', 'http_502']);
  assert.deepEqual([series.found, series.error, series.closeFillError], [false, 'http_502', 'http_502']);
});

test('no series, past date: a close fill failure from that day is still reported after the intraday cache expired', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false, source: 'twse' } } });
  await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T19:30:00'), fetchImpl: async () => new Response('x', { status: 503 }), sleep: async () => {} });
  const { series } = await callTools({ health_kv: kv }, '2026-12-01T10:00:00', { market: 'twse', date: '2026-11-30' });
  assert.deepEqual([series.found, series.error, series.errorAt], [false, 'http_503', tpe('2026-11-30T19:30:00').toISOString()]);
});

test('today, series from an incomplete close report: the last MIS failure stays as lastFetchError with its time', async () => {
  const misAt = tpe('2026-12-01T10:30:20');
  const failAt = tpe('2026-12-01T10:31:05');
  const market = mergeMarket(mergeMarket(null, parseMisIndices(MIS, '2026-12-01'), misAt), { twse: { error: 'http_502' }, tpex: { error: 'http_502' } }, failAt);
  const kv = cachedEnv({ marketBlock: market });
  const daily = kv.json('market-daily:2026-12-01');
  // 報表比 MIS 新（13:30）但缺金額 → 採用報表、仍不完整
  daily.final = { twse: { source: 'twse-mi5mins', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: CLOSE_AT, status: 'partial', error: 'mi5_incomplete:cumValueMillion', minutes: [['13:30', 12000000, 3000000, null, '13:30:00']] } };
  kv.data.set('market-daily:2026-12-01', JSON.stringify(daily));
  const { twse, series } = await callTools({ health_kv: kv }, '2026-12-01T15:01:00');
  for (const t of [twse.turnover, series]) {
    assert.equal(t.source, 'twse-mi5mins');
    assert.deepEqual([t.status, t.error, t.errorAt, t.lastFetchError, t.lastFetchErrorAt], ['partial', 'mi5_incomplete:cumValueMillion', CLOSE_AT, 'http_502', failAt.toISOString()]);
  }
  // 報表完整就是定案值，MIS 失敗不再列
  daily.final.twse = { ...daily.final.twse, status: 'ok', error: undefined, cumValueMillion: 990000, minutes: [['13:30', 12000000, 3000000, 990000, '13:30:00']] };
  kv.data.set('market-daily:2026-12-01', JSON.stringify(daily));
  const done = await callTools({ health_kv: kv }, '2026-12-01T15:01:00');
  for (const t of [done.twse.turnover, done.series]) assert.deepEqual([t.status, t.error, t.lastFetchError], ['closed', undefined, undefined]);
});

test('prev5 OpenAPI fallback: the rwd failure behind a fallback day, or both failures, show in comparisonReason with comparisonErrorAt in both tools', async () => {
  const lastModified = 'Mon, 30 Nov 2026 21:22:43 GMT';
  const prep = async (openapi) => {
    const kv = cachedEnv();
    const daily = kv.json('market-daily:2026-12-01');
    delete daily.prev5;
    kv.data.set('market-daily:2026-12-01', JSON.stringify(daily));
    // 11/27、11/26、11/25、11/24 已在 KV，只差最近交易日 11/30
    const days = ['2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24'].map((d) => ({ day: d, minutes: parseMi5Rwd(syntheticRwd(100)).minutes }));
    kv.data.set('market-daily:2026-11-27', JSON.stringify({ v: 1, day: '2026-11-27', prev5: { twse: { comparisonDays: 4, days } } }));
    const server = mi5Server({ perDay: { 20261130: new Response('reset', { status: 503 }) }, openapi, lastModified });
    await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl: server.fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
    return kv;
  };
  const at = tpe('2026-12-01T08:00:00').toISOString();

  const ok = await prep(MI5_OPENAPI);
  const prev = ok.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual([prev.comparisonDays, prev.status, prev.days[0].source, prev.days[0].fallbackFrom], [5, 'ok', 'twse-mi5mins-openapi', { error: 'http_503', fetchedAt: at }]);
  const used = await callTools({ health_kv: ok }, '2026-12-01T10:31:00');
  for (const t of [used.twse.turnover, used.series]) {
    assert.equal(t.status, 'ok');
    assert.match(t.comparisonReason, /2026-11-30 證交所報表抓取失敗（http_503），改用 OpenAPI 備援/);
    assert.equal(t.comparisonErrorAt, at);
  }

  const failed = await prep(null);
  const both = await callTools({ health_kv: failed }, '2026-12-01T10:31:00');
  for (const t of [both.twse.turnover, both.series]) {
    assert.equal(t.status, 'partial');
    assert.match(t.comparisonReason, /2026-11-30 http_503；OpenAPI 備援 /);
    assert.equal(t.comparisonErrorAt, at);
  }

});

test('prev5 OpenAPI fallback: a later run that adds days keeps the fallback day\'s source and rwd failure', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-26': { v: 1, day: '2026-11-26', prev5: { twse: { comparisonDays: 2, days: ['2026-11-26', '2026-11-25'].map((d) => ({ day: d, minutes: parseMi5Rwd(syntheticRwd(100)).minutes })) } } } });
  const perDay = { 20261130: new Response('reset', { status: 503 }), 20261127: syntheticRwd(100) };
  const server = mi5Server({ perDay, openapi: MI5_OPENAPI, lastModified: 'Mon, 30 Nov 2026 21:22:43 GMT' });
  const deps = (hm) => ({ now: () => tpe(`2026-12-01T${hm}:00`), fetchImpl: server.fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  await prepareMarketDaily({ health_kv: kv }, deps('08:00'));
  const first = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.deepEqual([first.comparisonDays, first.days[0].fallbackFrom?.error], [4, 'http_503']);
  perDay[20261124] = syntheticRwd(100);
  await runPreOpen({ health_kv: kv }, { ...deps('08:30'), fetchPreOpen: async () => ({ twse: { error: 'http_502' }, tpex: { error: 'http_502' } }) });
  const second = kv.json('market-daily:2026-12-01').prev5.twse;
  assert.equal(second.comparisonDays, 5);
  assert.deepEqual([second.days[0].day, second.days[0].source, second.days[0].fallbackFrom], ['2026-11-30', 'twse-mi5mins-openapi', { error: 'http_503', fetchedAt: tpe('2026-12-01T08:00:00').toISOString() }]);
});

// ── 第 13 輪：KV 讀取失敗不等於「沒有這個 key」──────────
// 每條「讀 KV → 合併 → 寫 KV」的排程路徑：讀取丟例外時這次不寫，舊快取逐字保留；讀取端回 unavailable＋error。

// 指定的 key 讀取丟例外，其餘照常；puts 照記，用來確認沒寫到受保護的 key。
function flakyKV(initial, failing) {
  const kv = fakeKV(initial);
  const get = kv.get;
  kv.get = async (k) => { if (failing.has(k)) throw new Error('kv down'); return get(k); };
  return kv;
}
const DAILY = 'market-daily:2026-12-01';
const INTRADAY = 'intraday:2026-12-01';
const MIS_502 = async () => ({ twse: { error: 'http_502' }, tpex: { error: 'http_502' } });
const fullPrev5 = () => ({
  source: 'twse-mi5mins', fetchedAt: '2026-12-01T00:00:10.000Z', status: 'ok', comparisonDays: 5,
  days: ['2026-11-30', '2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24'].map((day) => ({ day, minutes: parseMi5Rwd(syntheticRwd(100)).minutes })),
});
// 盤前已有五日比較與有效試撮價、收盤補抓只拿到不完整報表：每一欄都是不能被洗掉的舊值。
const seededDaily = (over = {}) => ({
  v: 1, day: '2026-12-01',
  calendar: { closed: false, reason: null, source: 'twse', checkedAt: '2026-12-01T00:00:05.000Z' },
  prev5: { twse: fullPrev5(), tpex: { source: null, status: 'partial', days: [] } },
  preOpen: {
    twse: { source: 'twse-mis', fetchedAt: '2026-12-01T00:50:20.000Z', asOf: '2026-12-01T00:50:15.000Z', status: 'ok', price: 23000.5, prevClose: 22900, change: 100.5, changePct: 0.44 },
    tpex: { source: 'twse-mis', fetchedAt: '2026-12-01T00:50:20.000Z', asOf: '2026-12-01T00:50:15.000Z', status: 'ok', price: 250.1, prevClose: 249, change: 1.1, changePct: 0.44 },
  },
  final: { twse: { source: 'twse-mi5mins', asOf: '2026-12-01T02:20:00.000Z', fetchedAt: '2026-12-01T06:00:00.000Z', status: 'partial', error: 'mi5_incomplete:close_row', minutes: [['10:20', 100, 1, 1]] } },
  ...over,
});
const seededIntraday = () => ({
  v: 1, day: '2026-12-01',
  bars: { '0050': [['10:30', 70, 70, 70, 70, 1]] },
  quality: { streak: 0, cardOpen: false },
  market: {
    v: 1,
    twse: mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').twse, tpe('2026-12-01T10:30:20')),
    tpex: mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').tpex, tpe('2026-12-01T10:30:20')),
    prep: { calendar: { closed: false, source: 'twse' }, prev5: { twse: fullPrev5(), tpex: { status: 'partial', days: [] } } },
  },
});
const untouched = (kv, key, before) => {
  assert.equal(kv.puts.filter((p) => p.k === key).length, 0, `${key} must not be written`);
  assert.equal(kv.data.get(key), JSON.stringify(before));
};

test('KV read failure: pre-open (the Codex repro) with MIS 502 writes nothing; five-day comparison and the valid trial price survive', async () => {
  for (const hm of ['08:30', '08:35', '08:50']) {
    const kv = flakyKV({ [DAILY]: seededDaily() }, new Set([DAILY]));
    const { calls, fetchImpl } = mi5Server();
    const res = await runPreOpen({ health_kv: kv }, { now: () => tpe(`2026-12-01T${hm}:00`), fetchPreOpen: MIS_502, fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
    assert.deepEqual([res.ok, res.reason, res.wrote], [false, 'kv_read_failed', false]);
    assert.match(res.error, /market-daily:2026-12-01/);
    assert.equal(calls.length, 0, 'no MI_5MINS fetch on a doc that could not be read');
    untouched(kv, DAILY, seededDaily());
  }
  // 讀取恢復後同一個 502 只把試撮標 stale，價格與五日比較都在。
  const kv = fakeKV({ [DAILY]: seededDaily() });
  await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:55:00'), fetchPreOpen: MIS_502, marketClosedStatus: calendar() });
  const after = kv.json(DAILY);
  assert.deepEqual([after.preOpen.twse.status, after.preOpen.twse.price, after.prev5.twse.comparisonDays], ['stale', 23000.5, 5]);
});

test('KV read failure: 08:00 prep writes nothing when today\'s doc cannot be read', async () => {
  const seeded = seededDaily({ prev5: { twse: { ...fullPrev5(), comparisonDays: 3, status: 'partial', days: fullPrev5().days.slice(0, 3) }, tpex: {} } });
  const kv = flakyKV({ [DAILY]: seeded }, new Set([DAILY]));
  const { calls, fetchImpl } = mi5Server();
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([res.ok, res.reason, res.wrote], [false, 'kv_read_failed', false]);
  assert.equal(calls.length, 0);
  untouched(kv, DAILY, seeded);
});

test('KV read failure: an earlier day\'s market-daily that cannot be read leaves the stored prev5 alone (calendar still recorded)', async () => {
  const partial = { ...fullPrev5(), comparisonDays: 3, status: 'partial', days: fullPrev5().days.slice(0, 3), missingDays: ['2026-11-20'], error: '2026-11-25 http_503' };
  const seeded = seededDaily({ calendar: undefined, prev5: { twse: partial, tpex: {} } });
  delete seeded.calendar;
  const kv = flakyKV({ [DAILY]: seeded }, new Set(['market-daily:2026-11-30']));
  const { calls, fetchImpl } = mi5Server({ perDay: { 20261125: syntheticRwd(100), 20261124: syntheticRwd(100) } });
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.match(res.error, /kv_read_failed:market-daily:2026-11-30/);
  assert.equal(calls.length, 0);
  const stored = kv.json(DAILY);
  assert.deepEqual(stored.prev5, seeded.prev5);
  assert.deepEqual([stored.calendar.closed, stored.preOpen, stored.final], [false, seeded.preOpen, seeded.final]);
});

test('KV read failure: intraday per-minute run writes nothing when intraday:<day> cannot be read; bars, market series and prep survive', async () => {
  const kv = flakyKV({ [DAILY]: seededDaily(), [INTRADAY]: seededIntraday() }, new Set([INTRADAY]));
  const base = { now: () => tpe('2026-12-01T10:31:05'), marketClosed: async () => false, scanSymbols: async () => [], fetchMarket: MIS_502, prepareMarket: async () => null };
  for (const fetchQuotes of [quoteAt(tpe('2026-12-01T10:31:05').toISOString()), async () => ({ quotes: {} })]) {
    const res = await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, { ...base, fetchQuotes });
    assert.deepEqual([res.ok, res.reason], [false, 'kv_read_failed']);
    untouched(kv, INTRADAY, seededIntraday());
  }
});

test('KV read failure: in-session rebuild (ensureMarketDaily) returns no prep, so the per-minute put keeps the stored prep', async () => {
  const seeded = seededDaily({ calendar: { closed: null }, prev5: undefined });
  const kv = flakyKV({ [DAILY]: seeded, [INTRADAY]: seededIntraday() }, new Set([DAILY]));
  const { calls, fetchImpl } = mi5Server();
  const res = await ensureMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T10:30:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: calendar() });
  assert.deepEqual([res.ok, res.reason, res.prep], [false, 'kv_read_failed', undefined]);
  assert.equal(calls.length, 0);

  // 走整條盤中路徑：market-daily 讀不到，intraday 照常寫，但舊的 prep 不被從零重建的結果蓋掉。
  await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, {
    now: () => tpe('2026-12-01T10:30:00'), marketClosedStatus: calendar(), scanSymbols: async () => [], fetchImpl,
    fetchQuotes: quoteAt(tpe('2026-12-01T10:30:00').toISOString()), fetchMarket: MIS_502,
  });
  assert.deepEqual(kv.json(INTRADAY).market.prep, seededIntraday().market.prep);
  untouched(kv, DAILY, seeded);
});

test('KV read failure: close fill writes nothing when either market-daily or intraday:<day> cannot be read', async () => {
  for (const failing of [DAILY, INTRADAY]) {
    const kv = flakyKV({ [DAILY]: seededDaily(), [INTRADAY]: seededIntraday() }, new Set([failing]));
    const { calls, fetchImpl } = mi5Server({ perDay: { 20261201: new Response('bad gateway', { status: 502 }) } });
    const res = await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-12-01T15:00:00'), fetchImpl, marketClosedStatus: calendar() });
    assert.deepEqual([res.ok, res.reason, res.wrote], [false, 'kv_read_failed', false]);
    assert.equal(calls.length, 0);
    untouched(kv, DAILY, seededDaily());
  }
});

test('KV read failure: holiday found in session writes no calendar over a doc it could not read', async () => {
  const seeded = seededDaily({ calendar: { closed: null } });
  const kv = flakyKV({ [DAILY]: seeded }, new Set([DAILY]));
  const res = await recordIntradayMinute({ health_kv: kv }, { now: () => tpe('2026-12-01T09:30:00'), marketClosedStatus: async () => ({ closed: true, reason: '測試休市', source: 'twse' }) });
  assert.equal(res.calendarRecorded, undefined);
  untouched(kv, DAILY, seeded);
});

test('KV read failure: corrupt JSON is a read failure too, never an empty doc', async () => {
  const kv = fakeKV();
  kv.data.set(DAILY, '{"v":1,"day":"2026-12-01","prev5":');
  const res = await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:35:00'), fetchPreOpen: MIS_502, marketClosedStatus: calendar() });
  assert.deepEqual([res.reason, kv.puts.length], ['kv_read_failed', 0]);
});

test('KV read failure: MCP tools answer unavailable with the error instead of "no data"', async () => {
  for (const failing of [DAILY, INTRADAY]) {
    const kv = flakyKV({ [DAILY]: seededDaily(), [INTRADAY]: seededIntraday() }, new Set([failing]));
    const snap = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:31:00'));
    assert.deepEqual([snap.ok, snap.status], [false, 'unavailable']);
    assert.match(snap.error, new RegExp(`kv_read_failed:${failing}`));
    assert.equal(snap.index, undefined);
    const series = await readIndexTurnover({ health_kv: kv }, { market: 'twse' }, tpe('2026-12-01T10:31:00'));
    assert.deepEqual([series.ok, series.status, series.found, series.day, series.market], [false, 'unavailable', undefined, '2026-12-01', 'twse']);
    assert.match(series.error, /kv_read_failed/);
    const taiex = await readTaiexTurnover({ health_kv: kv }, tpe('2026-12-01T10:31:00'));
    assert.deepEqual([taiex.turnover, taiex.status, taiex.reason], [null, 'unavailable', 'kv_read_failed']);
  }
  // 跨日備援時讀到更早的日子才失敗，也一樣不能當成沒資料；只有往回找的指數區塊受影響。
  const kv = flakyKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30' } }, new Set(['intraday:2026-11-30']));
  const snap = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:31:00'));
  // 沒有行事曆所以 state 是 partial，但不是 unavailable。
  assert.deepEqual([snap.ok, snap.state.status], [true, 'partial']);
  for (const m of ['twse', 'tpex']) {
    assert.deepEqual([snap.index[m].status, snap.index[m].reason, snap.index[m].turnover], ['unavailable', 'kv_read_failed', null]);
    assert.match(snap.index[m].error, /kv_read_failed:intraday:2026-11-30/);
  }
  // 經過 MCP：isError 為 true，內容帶 unavailable 與錯誤。
  const env = { health_kv: flakyKV({ [DAILY]: seededDaily(), [INTRADAY]: seededIntraday() }, new Set([DAILY])) };
  mock.timers.enable({ apis: ['Date'], now: tpe('2026-12-01T10:31:00') });
  try {
    for (const name of ['market_snapshot', 'index_turnover']) {
      const r = await mcp(env, 'tools/call', { name, arguments: {} });
      assert.equal(r.isError, true);
      assert.equal(r.structuredContent.status, 'unavailable');
      assert.match(r.structuredContent.error, /kv_read_failed/);
    }
  } finally {
    mock.timers.reset();
  }
});

// ── 第 14 輪：KV 讀取失敗只影響直接依賴它的區塊 ──────────

test('KV read failure: a failed lookback for one market leaves state and the other market intact (Codex repro)', async () => {
  const intraday = seededIntraday();
  intraday.market.tpex = { error: 'http_502', fetchedAt: tpe('2026-12-01T10:30:20').toISOString() };
  const kv = flakyKV({ [DAILY]: seededDaily(), [INTRADAY]: intraday }, new Set(['intraday:2026-11-30', 'market-daily:2026-11-30']));
  const env = { health_kv: kv };
  const at = tpe('2026-12-01T10:31:00');
  const reads = [];
  const get = kv.get;
  kv.get = async (k) => { reads.push(k); return get(k); };

  const stateOnly = await readMarketSnapshot(env, { sections: ['state'] }, at);
  assert.deepEqual([stateOnly.ok, stateOnly.state.status, stateOnly.state.session, stateOnly.index], [true, 'ok', 'open', undefined]);
  assert.deepEqual(reads.sort(), [DAILY, INTRADAY].sort(), 'state reads only today\'s keys');

  const snap = await readMarketSnapshot(env, {}, at);
  assert.equal(snap.ok, true);
  assert.equal(snap.state.status, 'ok');
  assert.equal(snap.index.twse.day, '2026-12-01');
  assert.notEqual(snap.index.twse.status, 'unavailable');
  assert.ok(snap.index.twse.turnover.cumLots > 0);
  assert.deepEqual([snap.index.tpex.status, snap.index.tpex.reason], ['unavailable', 'kv_read_failed']);
  assert.match(snap.index.tpex.error, /kv_read_failed:intraday:2026-11-30/);
  assert.equal(snap.index.tpex.preOpen.price, 250.1, 'pre-open comes from today\'s doc and stays');

  const taiex = await readTaiexTurnover(env, at);
  assert.equal(taiex.reason, null);
  assert.equal(taiex.turnover.day, '2026-12-01');
  assert.equal(taiex.turnover.cumLots, snap.index.twse.turnover.cumLots);

  const series = await readIndexTurnover(env, { market: 'twse' }, at);
  assert.deepEqual([series.ok, series.found], [true, true]);
});

test('KV read failure: a past-date series does not read today\'s keys, so their failure does not hide it', async () => {
  const past = { ...seededIntraday(), day: '2026-11-30' };
  past.market = { ...past.market };
  delete past.market.prep;
  const kv = flakyKV({ 'intraday:2026-11-30': past }, new Set([DAILY, INTRADAY]));
  const series = await readIndexTurnover({ health_kv: kv }, { market: 'twse', date: '2026-11-30' }, tpe('2026-12-01T10:31:00'));
  assert.deepEqual([series.ok, series.found, series.day, series.status], [true, true, '2026-11-30', 'closed']);
});

test('KV read failure: the previous day\'s market-daily failing only takes out turnover; the index values from intraday stay', async () => {
  const prev = { ...seededIntraday(), day: '2026-11-30' };
  prev.market = { v: 1, twse: mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').twse, tpe('2026-12-01T10:30:20')), tpex: mergeMarketMinute(null, parseMisIndices(MIS, '2026-12-01').tpex, tpe('2026-12-01T10:30:20')) };
  const kv = flakyKV({ [DAILY]: seededDaily({ final: undefined }), 'intraday:2026-11-30': prev }, new Set(['market-daily:2026-11-30']));
  const at = tpe('2026-12-01T10:31:00');
  const snap = await readMarketSnapshot({ health_kv: kv }, {}, at);
  for (const m of ['twse', 'tpex']) {
    const idx = snap.index[m];
    assert.equal(idx.day, '2026-11-30');
    assert.notEqual(idx.status, 'unavailable');
    assert.ok(idx.price > 0);
    assert.deepEqual([idx.turnover.status, idx.turnover.reason, idx.turnover.day], ['unavailable', 'kv_read_failed', '2026-11-30']);
    assert.match(idx.turnover.error, /kv_read_failed:market-daily:2026-11-30/);
  }
  const taiex = await readTaiexTurnover({ health_kv: kv }, at);
  assert.deepEqual([taiex.turnover, taiex.status, taiex.reason], [null, 'unavailable', 'kv_read_failed']);
});

// ── 每分鐘一次 MIS 批次：大盤搭取價的同一次請求 ─────────────────────

// 假 MIS：照 ex_ch 回對應的列（個股 0050、大盤 t00／o00），資料時間是這一分鐘的前 10 秒。
function misServer({ status = 200 } = {}) {
  const calls = [];
  const futures = [];
  let at = 0;
  const rowFor = (ch) => {
    const t = new Date(at - 10_000);
    const hms = new Date(t.getTime() + 8 * 3600_000).toISOString().slice(11, 19);
    const base = { d: '20261201', t: hms, tlong: String(t.getTime()), o: '-', h: '-', l: '-' };
    if (ch === 'tse_0050.tw') return { ...base, c: '0050', z: '70.10', y: '69.50', v: '1000' };
    if (ch === 'tse_t00.tw') return { ...base, c: 't00', z: '41965.84', y: '41119.55', o: '41118.57', h: '42041.72', l: '41118.57', m: '6541954', r: '1628075' };
    if (ch === 'otc_o00.tw') return { ...base, c: 'o00', z: '319.21', y: '303.09', o: '305.59', h: '319.75', l: '305.59', m: '918710', r: '326097' };
    return null;
  };
  const fetchMock = async (url) => {
    const u = new URL(String(url));
    if (u.hostname !== 'mis.twse.com.tw') throw new Error(`unexpected fetch ${u.hostname}`);
    // 台指期是另一個靜態檔，不是 getStockInfo 批次，分開記。
    if (u.pathname.endsWith('/futures_side.txt')) { futures.push(at); return json({ msgArray: [] }); }
    const channels = u.searchParams.get('ex_ch').split('|');
    calls.push(channels);
    if (status !== 200) return new Response('bad gateway', { status });
    return json({ msgArray: channels.map(rowFor).filter(Boolean), rtcode: '0000' });
  };
  return { calls, futures, fetchMock, setNow: (ms) => { at = ms; } };
}

test('intraday cron, real /quote path: 09:00–13:45 every minute makes exactly one getStockInfo request carrying stocks + t00 + o00 + sectors + weight stocks', async () => {
  const mis = misServer();
  const restore = mock.method(globalThis, 'fetch', mis.fetchMock);
  try {
    const weights = { basisDay: '2026-11-30', pool: [{ code: '2330', name: '台積電', weight: 0.4, close: 1000 }, { code: '0050', name: '元大台灣50', weight: 0.1, close: 70 }] };
    const kv = fakeKV({ 'intraday-symbols': trackedToday('2026-12-01T08:59:00'), [DAILY]: { v: 1, day: '2026-12-01', calendar: { closed: false }, weights } });
    const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
    const perMinute = [];
    for (let m = 9 * 60; m <= 13 * 60 + 45; m++) {
      const scheduled = tpe(`2026-12-01T${label(m)}:00`);
      const now = new Date(scheduled.getTime() + 5_000);
      mis.setNow(now.getTime());
      const before = mis.calls.length;
      await recordIntradayMinute(env, {
        now: () => now, scheduledTime: scheduled.getTime(), marketClosed: async () => false,
        scanSymbols: async () => [], priceCard: async () => {}, prepareMarket: async () => null,
      });
      perMinute.push(mis.calls.length - before);
    }
    assert.equal(perMinute.length, 286);
    assert.ok(perMinute.every((n) => n === 1), `MIS requests per minute: ${perMinute.join('')}`);
    assert.ok(mis.calls.every((ch) => ch.includes('tse_0050.tw') && ch.includes('otc_o00.tw') && ch.filter((c) => c === 'tse_t00.tw').length === 1));
    assert.ok(mis.calls.every((ch) => SECTOR_CODES.every((c) => ch.includes(`tse_${c}.tw`)) && ch.includes('tse_2330.tw')), 'sectors and weight stocks ride in the same batch');
    assert.ok(mis.calls.every((ch) => ch.filter((c) => c === 'tse_0050.tw').length === 1), 'a weight stock that is also tracked is asked once');
    assert.equal(mis.futures.length, 286, 'futures_side.txt is a separate file, once per minute');
    const doc = kv.json('intraday:2026-12-01');
    assert.equal(doc.bars['0050'].length, 286);
    assert.deepEqual([doc.market.twse.price, doc.market.tpex.price, doc.market.twse.status], [41965.84, 319.21, 'ok']);
    assert.equal(doc.market.twse.turnover.length, 286);
    assert.deepEqual([...new Set(kv.puts.map((p) => p.k))], ['intraday:2026-12-01'], 'quote path adds no KV writes on success');
  } finally {
    restore.mock.restore();
  }
});

test('intraday cron, real /quote path: TAIEX in the stock list is not asked twice; a failed batch is not followed by an index-only batch', async () => {
  const ok = misServer();
  let restore = mock.method(globalThis, 'fetch', ok.fetchMock);
  try {
    const now = tpe('2026-12-01T10:30:05');
    ok.setNow(now.getTime());
    const kv = fakeKV({ 'intraday-symbols': trackedToday('2026-12-01T08:59:00') });
    await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050,TAIEX' }, { now: () => now, marketClosed: async () => false, scanSymbols: async () => [], prepareMarket: async () => null });
    assert.equal(ok.calls.length, 1);
    assert.deepEqual(ok.calls[0].filter((c) => c === 'tse_t00.tw'), ['tse_t00.tw']);
    assert.equal(kv.json('intraday:2026-12-01').market.twse.price, 41965.84);
  } finally {
    restore.mock.restore();
  }

  const down = misServer({ status: 502 });
  restore = mock.method(globalThis, 'fetch', down.fetchMock);
  try {
    const kv = fakeKV({ 'intraday-symbols': trackedToday('2026-12-01T08:59:00') });
    await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, { now: () => tpe('2026-12-01T10:31:05'), marketClosed: async () => false, scanSymbols: async () => [], prepareMarket: async () => null });
    assert.ok(down.calls.length >= 1);
    assert.ok(down.calls.every((ch) => ch.includes('tse_0050.tw')), '/quote retries its own batch; no separate index request');
    const market = kv.json('intraday:2026-12-01').market;
    assert.match(market.twse.error, /HTTP 502/);
    assert.match(market.tpex.error, /HTTP 502/);
  } finally {
    restore.mock.restore();
  }
});

test('intraday cron: when /quote answers from its 15-second cache (no MIS), one market-only batch (indices + sectors) is made instead', async () => {
  const mis = misServer();
  const restore = mock.method(globalThis, 'fetch', mis.fetchMock);
  try {
    const now = tpe('2026-12-01T10:30:05');
    mis.setNow(now.getTime());
    const kv = fakeKV({ 'intraday-symbols': trackedToday('2026-12-01T08:59:00') });
    await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, {
      now: () => now, marketClosed: async () => false, scanSymbols: async () => [], prepareMarket: async () => null,
      fetchQuotes: quoteAt(now.toISOString()),
    });
    // 沒有權重名單 → 不帶權值股；台指期是另一個檔（futures_side.txt），不算在 getStockInfo 裡。
    assert.deepEqual(mis.calls, [['tse_t00.tw', 'otc_o00.tw', ...SECTOR_CODES.map((c) => `tse_${c}.tw`)]]);
    assert.equal(kv.json('intraday:2026-12-01').market.tpex.price, 319.21);
  } finally {
    restore.mock.restore();
  }
});

// ── 寫入上限由排程時間決定：KV 延遲可見也不會多寫 ──────────────────

// 寫入後 lagMs 內讀到的還是舊值（KV 最終一致，跨機房 60 秒以上才看得到）。
function laggyKV(initial = {}, lagMs = 90_000) {
  const versions = new Map(Object.entries(initial).map(([k, v]) => [k, [{ at: -Infinity, v: JSON.stringify(v) }]]));
  const puts = [];
  let clock = 0;
  return {
    puts,
    tick: (ms) => { clock = ms; },
    get: async (k) => {
      let seen = null;
      for (const x of versions.get(k) || []) if (x.at <= clock - lagMs) seen = x.v;
      return seen;
    },
    put: async (k, v) => {
      if (!versions.has(k)) versions.set(k, []);
      versions.get(k).push({ at: clock, v });
      puts.push({ k, at: clock });
    },
    latest: (k) => JSON.parse(versions.get(k).at(-1).v),
  };
}

test('KV visible only after 90 s: pre-open still writes at most once per :30/:35/…/:55, decided by scheduledTime not by the start time', async () => {
  const kv = laggyKV({ [DAILY]: { v: 1, day: '2026-12-01', calendar: { closed: false, source: 'twse' }, prev5: { twse: { comparisonDays: 5, days: [] } } } });
  for (let m = 30; m <= 59; m++) {
    const scheduled = tpe(`2026-12-01T08:${m}:00`);
    // 排程常晚幾十秒才開始跑；:34 那次拖到 :35 之後也不能算成 :35。
    const now = new Date(scheduled.getTime() + (m === 34 ? 80_000 : (m * 17) % 56 * 1000));
    kv.tick(now.getTime());
    await runPreOpen({ health_kv: kv }, {
      now: () => now, scheduledTime: scheduled.getTime(), marketClosedStatus: calendar(),
      fetchPreOpen: async (day) => parsePreOpenMis(misPre({ t: `08:${m}:00`, z: String(41100 + m) }), day),
      // 期貨每次都換失敗原因：值一直在變，寫入次數只能靠排程分鐘擋。
      fetchPreOpenFutures: async () => ({ error: `http_5${m}` }),
    });
  }
  const minutesOf = (k) => kv.puts.filter((p) => p.k === k).map((p) => label(taipeiParts(new Date(p.at)).minuteOfDay));
  assert.deepEqual(minutesOf(DAILY), ['08:30', '08:35', '08:40', '08:45', '08:50', '08:55']);
  assert.deepEqual(minutesOf('intraday:2026-12-01'), ['08:45', '08:50', '08:55'], 'pre-open futures: no slot read back from KV');
  assert.equal(kv.latest(DAILY).preOpen.twse.price, 41155);
});

test('KV visible only after 90 s: a holiday the 08:00 / pre-open calendar missed writes market-daily once in session, within the declared daily bound', async () => {
  const kv = laggyKV({ 'intraday-symbols': trackedToday('2026-12-01T07:59:00') });
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  let clock = 0;
  const at = (iso) => { const d = tpe(iso); clock = d.getTime(); kv.tick(clock); return d; };
  const UNKNOWN = { closed: null, reason: null, source: null };
  const cal = async (day) => (day !== '2026-12-01' ? OPEN : clock >= tpe('2026-12-01T09:00:00').getTime() ? { closed: true, reason: '測試休市', source: 'twse' } : UNKNOWN);
  const { fetchImpl } = mi5Server({ perDay: { 20261130: syntheticRwd(100), 20261127: syntheticRwd(100), 20261126: syntheticRwd(100), 20261125: syntheticRwd(100), 20261124: syntheticRwd(100) } });
  const deps = { fetchImpl, sleep: async () => {}, marketClosedStatus: cal };
  const writes = (from, to) => kv.puts.filter((p) => p.k === DAILY && p.at >= tpe(`2026-12-01T${from}`).getTime() && p.at < tpe(`2026-12-01T${to}`).getTime()).length;

  const t8 = at('2026-12-01T08:00:00');
  await prepareMarketDaily(env, { ...deps, now: () => t8 });
  for (let m = 30; m <= 59; m++) {
    const now = at(`2026-12-01T08:${m}:20`);
    await runPreOpen(env, { ...deps, now: () => now, scheduledTime: tpe(`2026-12-01T08:${m}:00`).getTime(), fetchPreOpen: MIS_502 });
  }
  let quotes = 0;
  for (let m = 9 * 60; m <= 13 * 60 + 45; m++) {
    const now = at(`2026-12-01T${label(m)}:30`);
    await recordIntradayMinute(env, { now: () => now, scheduledTime: tpe(`2026-12-01T${label(m)}:00`).getTime(), marketClosedStatus: cal, fetchQuotes: async () => { quotes++; return {}; } });
  }
  for (const hm of ['14:00', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30', '18:00', '18:30', '19:00', '19:30']) {
    const now = at(`2026-12-01T${hm}:10`);
    await fillMarketClose(env, { ...deps, now: () => now });
  }
  assert.equal(quotes, 0);
  assert.equal(writes('09:00:00', '14:00:00'), 1, 'recorded at 09:00; 09:30 already sees it (the 90 s lag is far shorter than 30 min)');
  assert.ok(writes('08:00:00', '08:01:00') <= 1);
  assert.ok(writes('08:30:00', '09:00:00') <= 6);
  assert.equal(writes('14:00:00', '20:00:00'), 0, 'holiday already recorded → close fills have nothing to add');
  assert.equal(kv.latest(DAILY).calendar.closed, true);
  // 盤前行事曆還是 unknown，08:45 起的期貨失敗照常記在 intraday:<day>，只在排程分鐘 :45／:50／:55。
  assert.deepEqual([...new Set(kv.puts.map((p) => p.k))].sort(), [DAILY, 'intraday:2026-12-01'].sort());
  assert.ok(kv.puts.filter((p) => p.k !== DAILY).every((p) => ['08:45', '08:50', '08:55'].includes(label(taipeiParts(new Date(p.at)).minuteOfDay))));
});

test('KV visible only after 90 s: holiday recording is limited to scheduled :00/:30 even when every read returns the old doc', async () => {
  // 最壞情況：讀回永遠是舊的（unknown）。寫入次數仍只由排程分鐘決定：09:00–13:30 的 :00／:30 共 10 次。
  const stuck = { [DAILY]: { v: 1, day: '2026-12-01', calendar: { closed: null } } };
  const kv = laggyKV(stuck, Infinity);
  const closed = async () => ({ closed: true, reason: '測試休市', source: 'twse' });
  for (let m = 9 * 60; m <= 13 * 60 + 45; m++) {
    const now = tpe(`2026-12-01T${label(m)}:40`);
    kv.tick(now.getTime());
    await recordIntradayMinute({ health_kv: kv }, { now: () => now, scheduledTime: tpe(`2026-12-01T${label(m)}:00`).getTime(), marketClosedStatus: closed });
  }
  assert.deepEqual(kv.puts.map((p) => label(taipeiParts(new Date(p.at)).minuteOfDay)), ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30']);
});
