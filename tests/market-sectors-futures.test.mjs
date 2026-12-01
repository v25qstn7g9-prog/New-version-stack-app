import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseMisIndices, parseMisSectors, mergeSectors, parseMiIndexSectors, computeWeights, parseMisStocks,
  mergeWeights, contractMonthOf, parseMisFutures, mergeFutures, SECTOR_CODES,
} from '../functions/market-data.js';
import { parseTxRows, regularCloseOf } from '../functions/taifex-tx.js';
import { fetchMarketMinute, mergeMarket, prepareMarketDaily, runPreOpen, fillMarketClose, readMarketSnapshot } from '../functions/market-snapshot.js';
import { recordIntradayMinute } from '../functions/intraday.js';
import { handlePreparedAssetMcp } from '../functions/ai-connector-prepared.js';

globalThis.caches = { default: { match: async () => null, put: async () => {} } };

const text = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const fixture = (name) => JSON.parse(text(name));
// 12/1 10:51 真實回應節錄：t00/o00、t01/t13/t24、一列 MIS 對不存在代碼回的空白列、5 檔權值股
const MIS = fixture('mis-sectors-stocks-20261201-excerpt.json');
const FUTURES = fixture('mis-futures-side-20261201.json');
// 數值是 11/30 證交所官方收盤（openapi MI_INDEX 同日資料），排成 rwd 版 MI_INDEX 的 tables 格式
const MI_INDEX = fixture('mi-index-ind-20261130-excerpt.json');
const SHARES_TEXT = text('twse-t187ap03-L-excerpt.json');
const DAY_ALL = fixture('twse-stock-day-all-20261130-excerpt.json');
const TPEX_CODES = fixture('tpex-daily-market-value-20261130-excerpt.json');
const TAIFEX_CLOSE = text('taifex-tx-20261130-regular-excerpt.html');
// 12/1 盤中查「一般交易時段」拿到的是前一夜盤：一般時段成交量欄是 "-"
const TAIFEX_INTRADAY = text('taifex-tx-20261201-intraday-excerpt.html');
// MIS 擋人時回 HTTP 200 的安全頁（12/1 實際遇到）
const MIS_BLOCKED = '<html><body>因為安全性考量，您所執行的頁面無法呈現。<BR>FOR SECURITY REASONS, THIS PAGE CAN NOT BE ACCESSED.</body></html>';
const NO_DATA = { stat: '很抱歉，沒有符合條件的資料!' };
const OPEN = { closed: false, reason: null, source: 'twse' };
const TODAY = '2026-12-01';
const tpe = (s) => new Date(`${s}+08:00`);
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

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

// 全市場算出來的 11/30 權重（前 5 檔），測試盤中貢獻點數用
const BASIS = {
  source: 'twse-openapi', basisDay: '2026-11-30', status: 'ok',
  pool: [['2330', '台積電', 0.43932], ['2454', '聯發科', 0.04764], ['2317', '鴻海', 0.02379], ['2308', '台達電', 0.02248], ['2382', '廣達', 0.00847]]
    .map(([code, name, weight]) => ({ code, name, weight })),
};
const dailyWithWeights = (extra = {}) => ({ v: 1, day: TODAY, calendar: { closed: false, source: 'twse', checkedAt: '2026-12-01T00:00:05.000Z' }, weights: BASIS, ...extra });

// ── 類股 ─────────────────────────────────────────────

test('sectors: MIS t01–t33 rows, names from MIS, blank rows for missing codes skipped', () => {
  assert.equal(SECTOR_CODES.length, 33);
  const { items } = parseMisSectors(MIS, TODAY);
  assert.deepEqual(items.map((it) => [it.code, it.name]), [['t01', '水泥類指數'], ['t13', '電子工業類指數'], ['t24', '半導體類指數']]);
  assert.deepEqual(items[0], {
    code: 't01', name: '水泥類指數', asOf: '2026-12-01T02:50:10.000Z', time: '10:50',
    price: 120.58, prevClose: 121.08, change: -0.5, changePct: -0.41, open: 121.06, high: 121.18, low: 119.98,
  });
  assert.deepEqual(parseMisSectors(MIS, '2026-12-02'), { error: 'mis_not_today', sourceDay: TODAY });
  assert.deepEqual(parseMisSectors({ msgArray: [] }, TODAY), { error: 'mis_missing_row' });
});

test('sectors close: MI_INDEX price-index table, sign from the HTML column, only 類指數 rows, date checked', () => {
  const out = parseMiIndexSectors(MI_INDEX, '2026-11-30');
  assert.deepEqual(out.items['水泥類指數'], { close: 121.08, change: 0.75, changePct: 0.62 });
  assert.deepEqual(out.items['食品類指數'], { close: 1885.6, change: -6.25, changePct: -0.33 });
  assert.deepEqual(out.items['電子工業類指數'], { close: 2563.7, change: 126.99, changePct: 5.21 });
  assert.ok(!('發行量加權股價指數' in out.items));
  assert.ok(!('水泥類報酬指數' in out.items), 'return-index table is not a price close');
  assert.match(parseMiIndexSectors(MI_INDEX, '2026-12-01').error, /mi_index_date:20261130/);
  assert.deepEqual(parseMiIndexSectors(NO_DATA, '2026-11-30'), { noData: true });
});

// ── 權重與貢獻點數 ─────────────────────────────────────────

test('weights: shares × previous close ÷ total listed common-stock market cap; TDR and ETF excluded', () => {
  const w = computeWeights(SHARES_TEXT, DAY_ALL);
  assert.equal(w.basisDay, '2026-11-30');
  assert.deepEqual(w.pool.map((p) => p.code), ['2330', '2454', '2317', '2308', '2382', '1101'], '9103 TDR and 0050 ETF are not stocks in the index');
  const shares = Object.fromEntries([...SHARES_TEXT.matchAll(/"公司代號":"(\d+)"[^}]*?"已發行普通股數或TDR原股發行股數":"(\d+)"/g)].map((m) => [m[1], Number(m[2])]));
  const total = DAY_ALL.filter((r) => shares[r.Code] && !r.Code.startsWith('91')).reduce((s, r) => s + shares[r.Code] * Number(r.ClosingPrice), 0);
  assert.equal(w.pool[0].weight, Math.round((shares['2330'] * 2280 / total) * 1e6) / 1e6);
  assert.ok(Math.abs(w.pool.reduce((s, p) => s + p.weight, 0) - 1) < 1e-5);
  assert.deepEqual(computeWeights('', DAY_ALL), { error: 'shares_missing' });
  assert.deepEqual(computeWeights(SHARES_TEXT, { message: 'x' }), { error: 'stock_day_all_not_array' });
});

test('contribution points ≈ index prevClose × weight × change%; ex-TSMC = index change − TSMC points; labelled estimate', () => {
  const stocks = parseMisStocks(MIS, TODAY, BASIS.pool.map((p) => p.code));
  assert.deepEqual(stocks['2330'], { price: 2320, prevClose: 2280, asOf: '2026-12-01T02:50:25.000Z' }, 'z is "-": last trade from trade.z');
  assert.equal(stocks['2382'].price, 275.5);
  const twse = parseMisIndices(MIS, TODAY).twse;
  const w = mergeWeights(null, { basis: BASIS, stocks }, twse, tpe('2026-12-01T10:51:20'));
  assert.equal(w.method, 'estimate');
  assert.equal(w.status, 'ok');
  const tsmc = w.items[0];
  assert.deepEqual(tsmc, { code: '2330', name: '台積電', weightPct: 43.932, price: 2320, prevClose: 2280, changePct: 1.75, points: 316.92 });
  assert.equal(Math.round(41119.55 * 0.43932 * (40 / 2280) * 100) / 100, 316.92);
  assert.equal(w.indexChange, 957.52);
  assert.equal(w.tsmcPoints, 316.92);
  assert.equal(w.indexChangeExTsmc, 640.6);
  assert.equal(w.topPoints, 397.08);
  assert.equal(w.othersPoints, 560.44);

  const missing = mergeWeights(null, { basis: BASIS, stocks: { ...stocks, 2317: undefined } }, twse, tpe('2026-12-01T10:51:20'));
  assert.equal(missing.status, 'partial');
  assert.equal(missing.items[2].points, null);
  assert.equal(missing.othersPoints, null);
  assert.equal(missing.indexChangeExTsmc, 640.6);
  const noBasis = mergeWeights(null, { basis: null, stocks: {} }, twse, tpe('2026-12-01T10:51:20'));
  assert.deepEqual([noBasis.status, noBasis.reason], ['partial', 'weights_not_prepared']);
});

// ── 台指期與基差 ─────────────────────────────────────────

test('futures: futures_side.txt near month, contract month from the code, basis against the same-minute index', () => {
  assert.equal(contractMonthOf('TX126', TODAY), '2026-12');
  assert.equal(contractMonthOf('TX017', '2026-12-17'), '2027-01');
  assert.equal(contractMonthOf('TX010', '2029-12-20'), '2030-01');
  assert.equal(contractMonthOf('TX136', TODAY), null);
  assert.equal(contractMonthOf('TXF', TODAY), null);
  const f = parseMisFutures(FUTURES, TODAY);
  assert.deepEqual(f, {
    asOf: '2026-12-01T02:50:17.000Z', contract: 'TX126', name: '臺指期126', contractMonth: '2026-12',
    price: 42117, prevSettle: 41250, change: 867, changePct: 2.1, high: 42208, low: 40965,
  });
  const twse = parseMisIndices(MIS, TODAY).twse;
  const merged = mergeFutures(null, f, twse, tpe('2026-12-01T10:51:20'));
  assert.deepEqual([merged.indexPrice, merged.basis, merged.basisPct], [42077.07, 39.93, 0.09]);
  const noIndex = mergeFutures(merged, f, { error: 'timeout' }, tpe('2026-12-01T10:52:20'));
  assert.deepEqual([noIndex.basis, noIndex.indexPrice], [null, null], 'no stale index paired with a fresh futures price');
  assert.deepEqual(parseMisFutures(FUTURES, '2026-12-02'), { error: 'mis_not_today', sourceDay: TODAY });
  assert.deepEqual(parseMisFutures({ msgArray: [] }, TODAY), { error: 'futures_missing_row' });
});

test('TAIFEX daily report: regular-session close only once the regular volume column is filled', () => {
  const close = regularCloseOf(parseTxRows(TAIFEX_CLOSE));
  assert.deepEqual([close.expiry, close.price, close.change, close.changePct, close.open, close.high, close.low], ['202612', 41282, 1932, 4.91, 40005, 41305, 40000]);
  assert.equal(regularCloseOf(parseTxRows(TAIFEX_INTRADAY)), null, 'intraday query returns the previous night session');
});

// ── 盤中收集：一分鐘一次 MIS 批次、一次 KV 寫入 ──────────────────

function misServer({ stockInfo = () => json(MIS), futures = () => json(FUTURES) } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    assert.equal(init.headers.referer, 'https://mis.twse.com.tw/stock/index.jsp');
    if (url.includes('futures_side.txt')) return futures();
    if (url.includes('getStockInfo.jsp')) return stockInfo();
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

const quoteAt = (iso) => async () => ({ quotes: { '0050': { price: 70, isStale: false, asOfDate: iso, priceSource: 'last' } } });

test('intraday cron: sectors, weights and futures ride on the one MIS batch and the one per-minute put', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights() });
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  let blocked = false;
  const { calls, fetchImpl } = misServer({ stockInfo: () => (blocked ? new Response(MIS_BLOCKED, { headers: { 'content-type': 'text/html' } }) : json(MIS)) });
  const run = (hms) => recordIntradayMinute(env, {
    now: () => tpe(`${TODAY}T${hms}`), marketClosed: async () => false, scanSymbols: async () => [],
    fetchQuotes: quoteAt(tpe(`${TODAY}T${hms}`).toISOString()),
    fetchMarket: (day) => fetchMarketMinute(env, day, { fetchImpl }),
  });
  await run('10:51:20');
  const stockInfo = calls.filter((u) => u.includes('getStockInfo'));
  assert.equal(stockInfo.length, 1);
  assert.equal(calls.filter((u) => u.includes('futures_side')).length, 1);
  const channels = decodeURIComponent(/ex_ch=([^&]+)/.exec(stockInfo[0])[1]).split('|');
  assert.equal(channels.length, 2 + 33 + 5);
  assert.deepEqual(channels.slice(-5), ['tse_2330.tw', 'tse_2454.tw', 'tse_2317.tw', 'tse_2308.tw', 'tse_2382.tw']);

  let doc = kv.json(`intraday:${TODAY}`);
  assert.equal(doc.market.sectors.items.length, 3);
  assert.equal(doc.market.weights.tsmcPoints, 316.92);
  assert.equal(doc.market.futures.basis, 39.93);

  blocked = true;
  await run('10:52:20');
  assert.equal(calls.filter((u) => u.includes('getStockInfo')).length, 2, 'still one MIS batch per minute');
  assert.equal(kv.puts.filter((p) => p.k === `intraday:${TODAY}`).length, 2, 'still one intraday write per minute');
  assert.ok(!kv.puts.some((p) => p.k.startsWith('market-daily:')), 'minute cron never writes the daily key');
  doc = kv.json(`intraday:${TODAY}`);
  for (const k of ['twse', 'sectors', 'weights']) {
    assert.equal(doc.market[k].status, 'stale', k);
    assert.equal(doc.market[k].error, 'not_json', k);
  }
  assert.equal(doc.market.sectors.items[0].price, 120.58, 'old values kept');
  assert.equal(doc.market.weights.tsmcPoints, 316.92);
  assert.equal(doc.market.futures.status, 'ok', 'futures_side is a separate request');
  assert.equal(doc.market.futures.basis, null, 'index failed this minute → no basis');
});

test('intraday: without today\'s weights the batch only carries indices and weights say not prepared', async () => {
  const { calls, fetchImpl } = misServer();
  const out = await fetchMarketMinute({ health_kv: fakeKV() }, TODAY, { fetchImpl });
  assert.ok(!/tse_2330/.test(calls[0]));
  assert.equal(mergeMarket(null, out, tpe('2026-12-01T10:51:20')).weights.reason, 'weights_not_prepared');
});

// ── 每日權重：跟前 5 日同一次寫入 ───────────────────────────────

function dailyServer({ dayAll = () => json(DAY_ALL), tpexCodes = () => json(TPEX_CODES), mi5 = () => json(NO_DATA) } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/opendata/t187ap03_L')) return new Response(SHARES_TEXT);
    if (url.endsWith('/exchangeReport/STOCK_DAY_ALL')) return dayAll();
    if (url.endsWith('/tpex_daily_market_value')) return tpexCodes();
    return mi5(url);
  };
  return { calls, fetchImpl };
}

test('daily prep: weights computed at 08:00 and stored in the same single market-daily write', async () => {
  const minutes = [['10:30', 5000000, 1, 300000], ['13:30', 12000000, 2, 900000]];
  const prevDays = ['2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23'].map((day) => ({ day, minutes }));
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', prev5: { twse: { comparisonDays: 5, days: prevDays } }, final: { twse: { minutes } } } });
  const { calls, fetchImpl } = dailyServer();
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: async () => OPEN });
  assert.equal(res.comparisonDays, 5);
  assert.deepEqual(res.weights.top, ['2330', '2454', '2317', '2308', '2382', '1101']);
  assert.equal(calls.length, 3, 'only the openapi files (STOCK_DAY_ALL once for weights and codes); prev5 came from KV');
  assert.equal(kv.puts.length, 1);
  const doc = kv.json('market-daily:2026-12-01');
  assert.equal(doc.weights.basisDay, '2026-11-30');
  assert.equal(doc.weights.source, 'twse-openapi');
  assert.equal(doc.prev5.twse.comparisonDays, 5);

  const again = await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:30:00'), fetchImpl, marketClosedStatus: async () => OPEN });
  assert.equal(again.skipped, 'already_prepared');
  assert.equal(calls.length, 3);
});

test('daily prep: failed or out-of-date weights are not stored; a pre-open retry fills them with one write', async () => {
  const minutes = [['13:30', 12000000, 2, 900000]];
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: TODAY, calendar: { closed: false }, prev5: { twse: { comparisonDays: 5, days: [] } } } });
  let down = true;
  const busy = (body) => () => (down ? new Response('busy', { status: 503 }) : json(body));
  const { fetchImpl } = dailyServer({ dayAll: busy(DAY_ALL), tpexCodes: busy(TPEX_CODES) });
  const first = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, marketClosedStatus: async () => OPEN });
  assert.deepEqual([first.weights, first.wrote], [{ error: 'http_503' }, false]);
  assert.equal(kv.puts.length, 0);
  down = false;
  const retry = await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:40:00'), fetchImpl, marketClosedStatus: async () => OPEN });
  assert.equal(retry.wrote, true);
  assert.equal(kv.puts.length, 1);
  assert.equal(kv.json('market-daily:2026-12-01').weights.pool[0].code, '2330');

  const old = await prepareMarketDaily({ health_kv: fakeKV({ 'market-daily:2026-12-15': { v: 1, day: '2026-12-15', calendar: { closed: false }, prev5: { twse: { comparisonDays: 5, days: [{ day: '2026-12-14', minutes }] } } } }) }, {
    now: () => tpe('2026-12-15T08:00:00'), fetchImpl, marketClosedStatus: async () => OPEN,
  });
  assert.deepEqual(old.weights, { error: 'stock_day_all_date:2026-11-30' });
});

// ── 收盤定案：併進 MI_5MINS 那一次寫入 ──────────────────────────

function closeServer({ mi5 = true, miIndex = () => json(MI_INDEX), taifex = () => new Response(TAIFEX_CLOSE), breadth = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (url.includes('taifex.com.tw')) {
      assert.equal(init.method, 'POST');
      assert.match(String(init.body), /queryDate=2026%2F11%2F30/);
      assert.match(String(init.body), /marketCode=0/);
      return taifex();
    }
    if (url.includes('type=MS')) return json(breadth ? fixture('mi-index-ms-20261130.json') : NO_DATA);
    if (url.includes('afterTrading/highlight')) return json(breadth ? fixture('tpex-highlight-20261130.json') : { date: '20261130', stat: '查無資料，請重新輸入日期查詢。' });
    if (url.includes('MI_INDEX')) return miIndex();
    if (url.includes('MI_5MINS')) return json(mi5 ? fixture('mi5mins-rwd-20261130-excerpt.json') : NO_DATA);
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

test('close fill: sector and futures closes join the single MI_5MINS write', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const sleeps = [];
  const { calls, fetchImpl } = closeServer();
  const res = await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(res.wrote, true);
  assert.equal(kv.puts.length, 1);
  assert.deepEqual(sleeps, [2500, 2500], 'gap between the www.twse.com.tw requests');
  assert.equal(calls.length, 5);
  const final = kv.json('market-daily:2026-11-30').final;
  assert.equal(final.twse.cumValueMillion, 995597);
  assert.deepEqual(final.sectors.items['半導體類指數'], { close: 1415.66, change: 71.34, changePct: 5.31 });
  assert.equal(final.sectors.source, 'twse-mi-index');
  assert.deepEqual([final.futures.source, final.futures.contractMonth, final.futures.price, final.futures.asOf], ['taifex-daily-report', '2026-12', 41282, '2026-11-30T05:45:00.000Z']);
  assert.equal((await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T15:30:00'), fetchImpl })).skipped, 'already_filled');
  assert.equal(kv.puts.length, 1);
});

test('close fill: unpublished MI_INDEX / night-session TAIFEX are not stored; MI_5MINS missing all evening → one write at 19:30', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const partial = closeServer({ miIndex: () => json(NO_DATA), taifex: () => new Response(TAIFEX_INTRADAY) });
  const res = await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl: partial.fetchImpl, sleep: async () => {} });
  assert.deepEqual([res.sectorsError, res.futuresError], ['not_published_yet', 'not_published_yet']);
  const final = kv.json('market-daily:2026-11-30').final;
  assert.ok(final.twse && !final.sectors && !final.futures);

  const kv2 = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const noMi5 = closeServer({ mi5: false });
  assert.equal((await fillMarketClose({ health_kv: kv2 }, { now: () => tpe('2026-11-30T19:00:00'), fetchImpl: noMi5.fetchImpl })).skipped, 'not_published_yet');
  assert.equal(noMi5.calls.length, 1, 'before the last slot only MI_5MINS is tried');
  const last = await fillMarketClose({ health_kv: kv2 }, { now: () => tpe('2026-11-30T19:30:00'), fetchImpl: noMi5.fetchImpl, sleep: async () => {} });
  assert.equal(last.wrote, true);
  assert.equal(kv2.puts.length, 1);
  const f2 = kv2.json('market-daily:2026-11-30').final;
  assert.ok(!f2.twse && f2.sectors && f2.futures);

  const kv3 = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const nothing = closeServer({ mi5: false, miIndex: () => json(NO_DATA), taifex: () => new Response(TAIFEX_INTRADAY), breadth: false });
  assert.equal((await fillMarketClose({ health_kv: kv3 }, { now: () => tpe('2026-11-30T19:30:00'), fetchImpl: nothing.fetchImpl, sleep: async () => {} })).wrote, false);
  assert.equal(kv3.puts.length, 0);
});

// ── 讀取 ─────────────────────────────────────────────

async function cachedMarket(hms = '10:51:20') {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights() }) };
  const { fetchImpl } = misServer();
  return mergeMarket(null, await fetchMarketMinute(env, TODAY, { fetchImpl }), tpe(`${TODAY}T${hms}`));
}

test('market_snapshot: sectors, weights and futures during the session; stale when the cache stops', async () => {
  const market = await cachedMarket();
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:52:00'));
  assert.deepEqual(out.sections, ['state', 'index', 'sectors', 'weights', 'futures', 'breadth']);
  assert.deepEqual([out.sectors.status, out.sectors.source, out.sectors.items.length], ['ok', 'twse-mis', 3]);
  assert.deepEqual(Object.keys(out.sectors.items[0]), ['code', 'name', 'price', 'prevClose', 'change', 'changePct', 'open', 'high', 'low']);
  const w = out.weights;
  assert.deepEqual([w.status, w.method, w.basisDay, w.tsmcPoints, w.indexChangeExTsmc], ['ok', 'estimate', '2026-11-30', 316.92, 640.6]);
  assert.match(w.note, /估算/);
  const f = out.futures;
  assert.deepEqual([f.status, f.contractMonth, f.settlementDate, f.settlementDay, f.basis, f.basisPct], ['ok', '2026-12', '2026-12-16', false, 39.93, 0.09]);
  for (const k of ['sectors', 'weights', 'futures']) for (const field of ['source', 'asOf', 'fetchedAt', 'status']) assert.ok(field in out[k], `${k}.${field}`);

  const late = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T11:00:00'));
  assert.deepEqual([late.sectors.status, late.weights.status, late.futures.status], ['stale', 'stale', 'stale']);
});

test('market_snapshot after the close: official MI_INDEX / TAIFEX closes when filled, otherwise partial with the reason', async () => {
  const market = await cachedMarket('13:44:20');
  const intraday = { v: 1, day: TODAY, bars: {}, market };
  const pending = fakeKV({ [`intraday:${TODAY}`]: intraday, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const before = await readMarketSnapshot({ health_kv: pending }, {}, tpe('2026-12-01T14:10:00'));
  assert.deepEqual([before.sectors.status, before.sectors.finalized], ['partial', false]);
  assert.match(before.sectors.finalReason, /MI_INDEX/);
  assert.deepEqual([before.futures.status, before.futures.finalized, before.futures.price], ['partial', false, 42117]);
  assert.equal(before.weights.status, 'closed');

  const final = {
    sectors: { source: 'twse-mi-index', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', items: { 水泥類指數: { close: 120.9, change: -0.18, changePct: -0.15 } } },
    futures: { source: 'taifex-daily-report', asOf: '2026-12-01T05:45:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', contractMonth: '2026-12', price: 42150, change: 900, changePct: 2.18, open: 41305, high: 42300, low: 40965 },
  };
  const filled = fakeKV({ [`intraday:${TODAY}`]: intraday, [`market-daily:${TODAY}`]: dailyWithWeights({ final }) });
  const after = await readMarketSnapshot({ health_kv: filled }, {}, tpe('2026-12-01T15:10:00'));
  assert.deepEqual([after.sectors.status, after.sectors.finalized, after.sectors.source], ['closed', true, 'twse-mi-index']);
  assert.deepEqual(after.sectors.items[0], { code: 't01', name: '水泥類指數', price: 120.9, prevClose: 121.08, change: -0.18, changePct: -0.15, open: 121.06, high: 121.18, low: 119.98 });
  assert.equal(after.sectors.items[1].price, 2631.1, 'sector missing from MI_INDEX keeps its last MIS value');
  assert.deepEqual([after.futures.status, after.futures.source, after.futures.price, after.futures.indexPrice, after.futures.basis], ['closed', 'taifex-daily-report', 42150, 42077.07, 72.93]);
  assert.match(after.futures.basisNote, /13:45/);
});

test('market_snapshot: settlement day flag on the contract; nothing cached is explicit', async () => {
  const market = await cachedMarket();
  const day = '2026-12-16';
  const moved = { ...market, futures: { ...market.futures, asOf: '2026-12-16T02:50:17.000Z' }, twse: { ...market.twse, asOf: '2026-12-16T02:51:05.000Z' } };
  const kv = fakeKV({ [`intraday:${day}`]: { v: 1, day, bars: {}, market: moved }, [`market-daily:${day}`]: { v: 1, day, calendar: { closed: false } } });
  const out = await readMarketSnapshot({ health_kv: kv }, { sections: ['state', 'futures'] }, tpe('2026-12-16T10:51:30'));
  assert.equal(out.state.settlementDay, true);
  assert.deepEqual([out.futures.settlementDate, out.futures.settlementDay], ['2026-12-16', true]);

  const empty = await readMarketSnapshot({ health_kv: fakeKV({ [`market-daily:${TODAY}`]: { v: 1, day: TODAY, calendar: { closed: false } } }) }, {}, tpe('2026-12-01T10:00:00'));
  for (const k of ['sectors', 'weights', 'futures']) assert.deepEqual([empty[k].status, empty[k].reason], ['stale', 'no_cached_data'], k);
  assert.equal(empty.weights.method, 'estimate');
});

test('MCP market_snapshot: all sections from KV only, no upstream fetch; instructions say estimate and no redistribution', async () => {
  const market = await cachedMarket();
  const env = { health_kv: fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() }) };
  const mcp = async (method, params) => {
    const req = new Request('https://assets.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return (await (await handlePreparedAssetMcp(req, env, { syncToken: 'a'.repeat(32) })).json()).result;
  };
  const real = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response('no', { status: 503 }); };
  try {
    const init = await mcp('initialize', {});
    assert.equal(init.serverInfo.version, '1.6.0');
    assert.match(init.instructions, /estimate/);
    assert.match(init.instructions, /估算/);
    assert.match(init.instructions, /不得轉散布/);
    const tool = (await mcp('tools/list')).tools.find((t) => t.name === 'market_snapshot');
    assert.deepEqual(tool.inputSchema.properties.sections.items.enum, ['state', 'index', 'sectors', 'weights', 'futures', 'breadth']);
    assert.match(tool.description, /ESTIMATED/);
    const snap = await mcp('tools/call', { name: 'market_snapshot', arguments: {} });
    assert.equal(snap.isError, false);
    assert.equal(snap.structuredContent.weights.method, 'estimate');
    assert.equal(snap.structuredContent.futures.contract, 'TX126');
    assert.equal(fetched.length, 0, 'tools never call upstream sources');
  } finally {
    globalThis.fetch = real;
  }
});

test('sectors merge: failed minute keeps the previous items and marks stale', () => {
  const ok = mergeSectors(null, parseMisSectors(MIS, TODAY), tpe('2026-12-01T10:51:20'));
  assert.equal(ok.asOf, '2026-12-01T02:50:55.000Z', 'newest sector tick');
  const failed = mergeSectors(ok, { error: 'http_503' }, tpe('2026-12-01T10:52:20'));
  assert.deepEqual([failed.status, failed.error, failed.items, failed.asOf], ['stale', 'http_503', ok.items, ok.asOf]);
});
