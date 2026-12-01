import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseMisIndices, mergeMarketMinute, parseMisSectors, mergeSectors, parseMiIndexSectors, computeWeights, parseMisStocks,
  mergeWeights, contractMonthOf, parseMisFutures, mergeFutures, pickFutures, SECTOR_CODES, futuresSession, futuresCloseLabel,
  sectorItems, sectorErrors, sectorRoster, sectorGaps,
} from '../functions/market-data.js';
import { parseTxRows, regularCloseOf } from '../functions/taifex-tx.js';
import { fetchMarketMinute, failedMinute, mergeMarket, prepareMarketDaily, ensureMarketDaily, runPreOpen, fillMarketClose, readMarketSnapshot, fetchPreOpenFutures } from '../functions/market-snapshot.js';
import { recordIntradayMinute } from '../functions/intraday.js';
import { handlePreparedAssetMcp } from '../functions/ai-connector-prepared.js';

globalThis.caches = { default: { match: async () => null, put: async () => {} } };

const text = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const fixture = (name) => JSON.parse(text(name));
// 12/1 10:51 真實回應節錄：t00/o00、t01/t13/t24、一列 MIS 對不存在代碼回的空白列、5 檔權值股
const MIS = fixture('mis-sectors-stocks-20261201-excerpt.json');
const FUTURES = fixture('mis-futures-side-20261201.json');
// 實際這份期貨是 10:50:17、大盤是 10:51:05；同一分鐘的情境只把期貨時間挪到 10:51:03。
const FUTURES_SAME_MINUTE = { ...FUTURES, msgArray: [{ ...FUTURES.msgArray[0], t: '10:51:03' }] };
// 數值是 11/30 證交所官方收盤（openapi MI_INDEX 同日資料），排成 rwd 版 MI_INDEX 的 tables 格式
const MI_INDEX = fixture('mi-index-ind-20261130-excerpt.json');
const SHARES_TEXT = text('twse-t187ap03-L-excerpt.json');
const DAY_ALL = fixture('twse-stock-day-all-20261130-excerpt.json');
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
const twseAt = (hms) => mergeMarketMinute(null, parseMisIndices(MIS, TODAY).twse, tpe(`${TODAY}T${hms}`));
// 改快取裡的類股：只動狀態表；fn 回 null 就拿掉該代碼。
const withSectors = (market, fn) => ({
  ...market,
  sectors: { ...market.sectors, codes: Object.fromEntries(Object.entries(market.sectors.codes).map(([code, e]) => [code, fn(e, code)]).filter(([, e]) => e)) },
});
const withSectorValues = (market, fn) => withSectors(market, (e, code) => (e.value ? { ...e, value: fn(e.value, code) } : e));
const dailyWithWeights = (extra = {}) => ({ v: 1, day: TODAY, calendar: { closed: false, source: 'twse', checkedAt: '2026-12-01T00:00:05.000Z' }, weights: BASIS, ...extra });

// ── 類股 ─────────────────────────────────────────────

test('sectors: MIS t01–t33 rows, names from MIS, blank rows for missing codes skipped', () => {
  assert.equal(SECTOR_CODES.length, 33);
  const parsed = parseMisSectors(MIS, TODAY);
  assert.equal(parsed.error, undefined);
  assert.deepEqual(Object.entries(parsed.rows).map(([code, r]) => [code, r.name]), [['t01', '水泥類指數'], ['t13', '電子工業類指數'], ['t24', '半導體類指數']]);
  assert.deepEqual(parsed.rows.t01, {
    name: '水泥類指數',
    value: { asOf: '2026-12-01T02:50:10.000Z', price: 120.58, prevClose: 121.08, change: -0.5, changePct: -0.41, open: 121.06, high: 121.18, low: 119.98 },
  });
  // 整批不是今天：逐列原因與名稱照樣回，另帶整批 error
  const stale = parseMisSectors(MIS, '2026-12-02');
  assert.deepEqual([stale.error, stale.sourceDay, stale.rows.t13], ['mis_not_today', TODAY, { name: '電子工業類指數', error: 'mis_not_today' }]);
  assert.deepEqual(parseMisSectors({ msgArray: [] }, TODAY), { rows: {}, error: 'mis_missing_row' });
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
  const twse = twseAt('10:51:20');
  const w = mergeWeights(null, { basis: BASIS, stocks }, twse, tpe('2026-12-01T10:51:20'));
  assert.equal(w.method, 'estimate');
  assert.equal(w.status, 'ok');
  const tsmc = w.items[0];
  assert.deepEqual(tsmc, { code: '2330', name: '台積電', weightPct: 43.932, price: 2320, prevClose: 2280, asOf: '2026-12-01T02:50:25.000Z', changePct: 1.75, points: 316.92 });
  assert.equal(Math.round(41119.55 * 0.43932 * (40 / 2280) * 100) / 100, 316.92);
  assert.equal(w.indexChange, 957.52);
  assert.equal(w.tsmcPoints, 316.92);
  assert.equal(w.indexChangeExTsmc, 640.6);
  assert.equal(w.topPoints, 397.08);
  assert.equal(w.othersPoints, 560.44);

  const noBasis = mergeWeights(null, { basis: null, stocks: {} }, twse, tpe('2026-12-01T10:51:20'));
  assert.deepEqual([noBasis.status, noBasis.reason], ['partial', 'weights_not_prepared']);
});

test('weights: a stock without a price this minute keeps its last values with an error, and recovers next minute', () => {
  const stocks = parseMisStocks(MIS, TODAY, BASIS.pool.map((p) => p.code));
  const first = mergeWeights(null, { basis: BASIS, stocks }, twseAt('10:51:20'), tpe('2026-12-01T10:51:20'));
  const hon = first.items[2];

  const gone = mergeWeights(first, { basis: BASIS, stocks: { ...stocks, 2317: undefined } }, twseAt('10:52:20'), tpe('2026-12-01T10:52:20'));
  assert.deepEqual({ ...gone.items[2], error: undefined }, { ...hon, error: undefined }, 'price, change and points kept');
  assert.equal(gone.items[2].error, 'mis_missing_row');
  assert.equal(gone.topPoints, first.topPoints);
  const noTrade = mergeWeights(first, { basis: BASIS, stocks: { ...stocks, 2317: { price: null, prevClose: 228, asOf: hon.asOf } } }, twseAt('10:52:20'), tpe('2026-12-01T10:52:20'));
  assert.deepEqual([noTrade.items[2].price, noTrade.items[2].error], [hon.price, 'no_trade_price']);

  const back = mergeWeights(gone, { basis: BASIS, stocks }, twseAt('10:53:20'), tpe('2026-12-01T10:53:20'));
  assert.ok(!('error' in back.items[2]));

  const never = mergeWeights(null, { basis: BASIS, stocks: { ...stocks, 2317: undefined } }, twseAt('10:51:20'), tpe('2026-12-01T10:51:20'));
  assert.deepEqual([never.items[2].points, never.items[2].error, never.othersPoints, never.indexChangeExTsmc], [null, 'mis_missing_row', null, 640.6]);
});

test('weights: when the index failed this minute the previous estimate is kept as stale, not recomputed with an old index', () => {
  const stocks = parseMisStocks(MIS, TODAY, BASIS.pool.map((p) => p.code));
  const first = mergeWeights(null, { basis: BASIS, stocks }, twseAt('10:51:20'), tpe('2026-12-01T10:51:20'));
  const failedIndex = mergeMarketMinute(twseAt('10:51:20'), { error: 'mis_missing_row' }, tpe('2026-12-01T10:52:20'));
  const moved = { ...stocks, 2330: { ...stocks['2330'], price: 2400 } };
  const w = mergeWeights(first, { basis: BASIS, stocks: moved }, failedIndex, tpe('2026-12-01T10:52:20'));
  assert.deepEqual([w.status, w.error, w.tsmcPoints, w.items, w.fetchedAt], ['stale', 'index_mis_missing_row', 316.92, first.items, '2026-12-01T02:52:20.000Z']);
  const viaMarket = mergeMarket({ twse: twseAt('10:51:20'), weights: first }, { twse: { error: 'timeout' }, weights: { basis: BASIS, stocks: moved } }, tpe('2026-12-01T10:52:20'));
  assert.deepEqual([viaMarket.weights.status, viaMarket.weights.tsmcPoints], ['stale', 316.92]);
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
  const twse = twseAt('10:51:20');
  const same = mergeFutures(null, parseMisFutures(FUTURES_SAME_MINUTE, TODAY), twse, tpe('2026-12-01T10:51:20'));
  assert.deepEqual([same.indexPrice, same.basis, same.basisPct, same.basisReason], [42077.07, 39.93, 0.09, null]);
  const failedIndex = mergeMarketMinute(twse, { error: 'timeout' }, tpe('2026-12-01T10:52:20'));
  const noIndex = mergeFutures(same, parseMisFutures(FUTURES_SAME_MINUTE, TODAY), failedIndex, tpe('2026-12-01T10:52:20'));
  assert.deepEqual([noIndex.basis, noIndex.indexPrice, noIndex.basisReason], [null, null, 'index_timeout'], 'no stale index paired with a fresh futures price');
  assert.deepEqual(parseMisFutures(FUTURES, '2026-12-02'), { error: 'mis_not_today', sourceDay: TODAY });
});

test('basis: futures 10:50:17 against index 10:51:05 is not the same minute → null with a reason', () => {
  const f = mergeFutures(null, parseMisFutures(FUTURES, TODAY), twseAt('10:51:20'), tpe('2026-12-01T10:51:20'));
  assert.deepEqual([f.price, f.indexPrice, f.basis, f.basisPct, f.basisReason], [42117, null, null, null, 'index_time_mismatch']);
  assert.equal(f.indexAsOf, '2026-12-01T02:51:05.000Z');
  const nextDay = { ...twseAt('10:51:20'), asOf: '2026-12-02T02:51:05.000Z' };
  assert.equal(mergeFutures(null, parseMisFutures(FUTURES_SAME_MINUTE, TODAY), nextDay, tpe('2026-12-01T10:51:20')).basisReason, 'index_time_mismatch');
  assert.deepEqual(parseMisFutures({ msgArray: [] }, TODAY), { error: 'futures_missing_row' });
});

test('TAIFEX daily report: regular-session close only once the regular volume column is filled', () => {
  const close = regularCloseOf(parseTxRows(TAIFEX_CLOSE));
  assert.deepEqual([close.expiry, close.price, close.change, close.changePct, close.open, close.high, close.low], ['202612', 41282, 1932, 4.91, 40005, 41305, 40000]);
  assert.equal(regularCloseOf(parseTxRows(TAIFEX_INTRADAY)), null, 'intraday query returns the previous night session');
});

// ── 盤中收集：一分鐘一次 MIS 批次、一次 KV 寫入 ──────────────────

function misServer({ stockInfo = () => json(MIS), futures = () => json(FUTURES_SAME_MINUTE) } = {}) {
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
  assert.equal(sectorItems(doc.market.sectors).length, 3);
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
  assert.equal(sectorItems(doc.market.sectors)[0].price, 120.58, 'old values kept');
  assert.equal(doc.market.weights.tsmcPoints, 316.92);
  assert.equal(doc.market.futures.status, 'ok', 'futures_side is a separate request');
  assert.deepEqual([doc.market.futures.basis, doc.market.futures.basisReason], [null, 'index_not_json'], 'index failed this minute → no basis');
});

test('intraday: without today\'s weights the batch only carries indices and weights say not prepared', async () => {
  const { calls, fetchImpl } = misServer();
  const out = await fetchMarketMinute({ health_kv: fakeKV() }, TODAY, { fetchImpl });
  assert.ok(!/tse_2330/.test(calls[0]));
  assert.equal(mergeMarket(null, out, tpe('2026-12-01T10:51:20')).weights.reason, 'weights_not_prepared');
});

// ── 每日權重：跟前 5 日同一次寫入 ───────────────────────────────

// 08:3x 的 MIS 試撮（t00／o00），數值取自同一份節錄、時間挪到盤前。
const TRIAL = async () => ({
  twse: { asOf: '2026-12-01T00:35:00.000Z', status: 'ok', price: 41200, prevClose: 41119.55, change: 80.45, changePct: 0.2 },
  tpex: { asOf: '2026-12-01T00:35:00.000Z', status: 'ok', price: 304, prevClose: 303.09, change: 0.91, changePct: 0.3 },
});

function dailyServer({ dayAll = () => json(DAY_ALL), mi5 = () => json(NO_DATA) } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/opendata/t187ap03_L')) return new Response(SHARES_TEXT);
    if (url.endsWith('/exchangeReport/STOCK_DAY_ALL')) return dayAll();
    return mi5(url);
  };
  return { calls, fetchImpl };
}

test('daily prep: weights computed at 08:00 and stored in the same single market-daily write', async () => {
  const minutes = [['10:30', 5000000, 1, 300000, '10:30:00'], ['13:30', 12000000, 2, 900000, '13:30:00']];
  const prevDays = ['2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23'].map((day) => ({ day, minutes }));
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', prev5: { twse: { comparisonDays: 5, days: prevDays } }, final: { twse: { minutes } } } });
  const { calls, fetchImpl } = dailyServer();
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, sleep: async () => {}, marketClosedStatus: async () => OPEN });
  assert.equal(res.comparisonDays, 5);
  assert.deepEqual(res.weights.top, ['2330', '2454', '2317', '2308', '2382', '1101']);
  assert.equal(calls.length, 2, 'only the two openapi files; prev5 came from KV');
  assert.equal(kv.puts.length, 1);
  const doc = kv.json('market-daily:2026-12-01');
  assert.equal(doc.weights.basisDay, '2026-11-30');
  assert.equal(doc.weights.source, 'twse-openapi');
  assert.equal(doc.prev5.twse.comparisonDays, 5);

  await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:30:00'), fetchImpl, fetchPreOpen: TRIAL, marketClosedStatus: async () => OPEN });
  assert.equal(calls.length, 2, 'weights already stored → openapi not fetched again');
});

test('daily prep: filling weights alone never adds a market-daily write (same count as without weights)', async () => {
  // prev5 齊、試撮值跟上一格一樣：沒有權重時本來就 0 次寫入，補到權重也不能變 1 次。
  const minutes = [['13:30', 12000000, 2, 900000]];
  const trial = await TRIAL(TODAY);
  const base = () => ({
    v: 1, day: TODAY, calendar: { closed: false, checkedAt: '2026-12-01T00:00:05.000Z' },
    prev5: { twse: { comparisonDays: 5, days: [{ day: '2026-11-30', minutes }] } },
    preOpen: { slot: '08:35', twse: { source: 'twse-mis', fetchedAt: 'x', ...trial.twse }, tpex: { source: 'twse-mis', fetchedAt: 'x', ...trial.tpex } },
  });
  const writes = async (doc, fn) => {
    const kv = fakeKV({ [`market-daily:${TODAY}`]: doc });
    const { calls, fetchImpl } = dailyServer();
    const res = await fn({ health_kv: kv }, fetchImpl);
    return { puts: kv.puts.length, openapi: calls.length, res, kv };
  };
  const preOpen = (env, fetchImpl) => runPreOpen(env, { now: () => tpe('2026-12-01T08:40:00'), fetchImpl, fetchPreOpen: TRIAL, marketClosedStatus: async () => OPEN });
  const prep = (env, fetchImpl) => prepareMarketDaily(env, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, marketClosedStatus: async () => OPEN });

  const withWeights = { ...base(), weights: BASIS };
  for (const fn of [preOpen, prep]) {
    const pr1 = await writes(withWeights, fn);
    const missing = await writes(base(), fn);
    assert.deepEqual([pr1.puts, pr1.openapi], [0, 0]);
    assert.deepEqual([missing.puts, missing.openapi], [0, 2], 'weights fetched but not written on their own');
    assert.equal(missing.res.weights.basisDay, '2026-11-30');
  }

  // 試撮值變了、本來就要寫的那一次，權重一起帶上去。
  const changed = await writes(base(), (env, fetchImpl) => runPreOpen(env, {
    now: () => tpe('2026-12-01T08:40:00'), fetchImpl, marketClosedStatus: async () => OPEN,
    fetchPreOpen: async () => ({ ...trial, twse: { ...trial.twse, price: trial.twse.price + 10 } }),
  }));
  assert.equal(changed.puts, 1);
  assert.equal(changed.kv.json(`market-daily:${TODAY}`).weights.pool[0].code, '2330');
});

test('daily prep: failed or out-of-date weights are not stored; a pre-open retry fills them with one write', async () => {
  const minutes = [['13:30', 12000000, 2, 900000]];
  const kv = fakeKV({ 'market-daily:2026-12-01': { v: 1, day: TODAY, calendar: { closed: false }, prev5: { twse: { comparisonDays: 5, days: [] } } } });
  let down = true;
  const { fetchImpl } = dailyServer({ dayAll: () => (down ? new Response('busy', { status: 503 }) : json(DAY_ALL)) });
  const first = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe('2026-12-01T08:00:00'), fetchImpl, marketClosedStatus: async () => OPEN });
  assert.deepEqual([first.weights, first.wrote], [{ error: 'http_503' }, false]);
  assert.equal(kv.puts.length, 0);
  down = false;
  const retry = await runPreOpen({ health_kv: kv }, { now: () => tpe('2026-12-01T08:40:00'), fetchImpl, fetchPreOpen: TRIAL, marketClosedStatus: async () => OPEN });
  assert.equal(retry.wrote, true);
  assert.equal(kv.puts.length, 1);
  assert.equal(kv.json('market-daily:2026-12-01').weights.pool[0].code, '2330');

  const old = await prepareMarketDaily({ health_kv: fakeKV({ 'market-daily:2026-12-15': { v: 1, day: '2026-12-15', calendar: { closed: false }, prev5: { twse: { comparisonDays: 5, days: [{ day: '2026-12-14', minutes }] } } } }) }, {
    now: () => tpe('2026-12-15T08:00:00'), fetchImpl, marketClosedStatus: async () => OPEN,
  });
  assert.deepEqual(old.weights, { error: 'stock_day_all_date:2026-11-30' });
});

// ── 收盤定案：併進 MI_5MINS 那一次寫入 ──────────────────────────

function closeServer({ mi5 = true, miIndex = () => json(MI_INDEX), taifex = () => new Response(TAIFEX_CLOSE) } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (url.includes('taifex.com.tw')) {
      assert.equal(init.method, 'POST');
      assert.match(String(init.body), /queryDate=2026%2F11%2F30/);
      assert.match(String(init.body), /marketCode=0/);
      return taifex();
    }
    if (url.includes('MI_INDEX')) return miIndex();
    if (url.includes('MI_5MINS')) return json(mi5 ? fixture('mi5mins-rwd-20261130-excerpt.json') : NO_DATA);
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

test('close fill: all three sources in one run → one write; afterwards already_filled', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const sleeps = [];
  const { calls, fetchImpl } = closeServer();
  const res = await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T15:00:00'), fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual([res.wrote, res.filled], [true, ['twse', 'sectors', 'futures']]);
  assert.equal(kv.puts.length, 1);
  assert.deepEqual(sleeps, [2500], 'gap between the two www.twse.com.tw requests');
  assert.equal(calls.length, 3);
  const final = kv.json('market-daily:2026-11-30').final;
  assert.equal(final.twse.cumValueMillion, 995597);
  assert.deepEqual(final.sectors.items['半導體類指數'], { close: 1415.66, change: 71.34, changePct: 5.31 });
  assert.equal(final.sectors.source, 'twse-mi-index');
  assert.deepEqual([final.futures.source, final.futures.contractMonth, final.futures.price, final.futures.asOf], ['taifex-daily-report', '2026-12', 41282, '2026-11-30T05:45:00.000Z']);
  assert.equal((await fillMarketClose({ health_kv: kv }, { now: () => tpe('2026-11-30T15:30:00'), fetchImpl })).skipped, 'already_filled');
  assert.equal(kv.puts.length, 1);
});

test('close fill: sources succeed at different runs — each success is written right away and never fetched again', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const env = { health_kv: kv };
  const ready = { mi5: true, miIndex: false, taifex: false };
  const { calls, fetchImpl } = closeServer({
    miIndex: () => json(ready.miIndex ? MI_INDEX : NO_DATA),
    taifex: () => new Response(ready.taifex ? TAIFEX_CLOSE : TAIFEX_INTRADAY),
  });
  const run = (hm) => fillMarketClose(env, { now: () => tpe(`2026-11-30T${hm}:00`), fetchImpl, sleep: async () => {} });

  const r1400 = await run('14:00');
  assert.deepEqual([r1400.filled, r1400.pending, r1400.wrote], [['twse'], ['sectors', 'futures'], true]);
  ready.miIndex = true;
  const r1500 = await run('15:00');
  assert.deepEqual([r1500.filled, r1500.wrote], [['sectors'], true]);
  ready.taifex = true;
  const r1530 = await run('15:30');
  assert.deepEqual([r1530.filled, r1530.wrote], [['futures'], true]);
  assert.equal(kv.puts.length, 3, 'at most one write per source');
  const final = kv.json('market-daily:2026-11-30').final;
  assert.ok(final.twse && final.sectors && final.futures);
  assert.equal((await run('16:00')).skipped, 'already_filled');
  assert.equal(calls.length, 3 + 2 + 1, 'a source already in final is not fetched again');
});

test('close fill: sources taking turns to 502 — every earlier success survives to 19:30; failures are recorded once, not cleared', async () => {
  const kv = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const up = { mi5: false, miIndex: false, taifex: false };
  const bad = () => new Response('Bad Gateway', { status: 502 });
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('taifex.com.tw')) return up.taifex ? new Response(TAIFEX_CLOSE) : bad();
    if (url.includes('MI_INDEX')) return up.miIndex ? json(MI_INDEX) : bad();
    return up.mi5 ? json(fixture('mi5mins-rwd-20261130-excerpt.json')) : bad();
  };
  const run = (hm, ok) => {
    Object.assign(up, { mi5: false, miIndex: false, taifex: false }, ok);
    return fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-11-30T${hm}:00`), fetchImpl, sleep: async () => {} });
  };

  const r1400 = await run('14:00', { mi5: true });
  assert.deepEqual([r1400.filled, r1400.errors], [['twse'], { sectors: 'http_502', futures: 'TAIFEX HTTP 502' }]);
  const recorded = kv.json('market-daily:2026-11-30').final;
  assert.deepEqual([recorded.sectors.error, recorded.futures.error, recorded.sectors.items], ['http_502', 'TAIFEX HTTP 502', undefined], 'failure reasons ride the same write');
  const r1500 = await run('15:00', {});
  assert.deepEqual([r1500.filled, r1500.wrote, r1500.errors], [undefined, false, { sectors: 'http_502', futures: 'TAIFEX HTTP 502' }], 'same failures → no extra write');
  assert.equal(kv.json('market-daily:2026-11-30').final.twse.cumValueMillion, 995597, 'a failed run keeps the earlier success');
  assert.deepEqual((await run('17:00', { miIndex: true })).filled, ['sectors']);
  const last = await run('19:30', { taifex: true });
  assert.deepEqual([last.filled, last.wrote], [['futures'], true]);
  assert.equal(kv.puts.length, 3);
  const final = kv.json('market-daily:2026-11-30').final;
  assert.deepEqual([final.twse.cumValueMillion, final.sectors.source, final.futures.price], [995597, 'twse-mi-index', 41282]);
  assert.ok(!calls.slice(3).some((u) => u.includes('MI_5MINS')), 'MI_5MINS not asked again after it succeeded');
  assert.deepEqual([final.sectors.error, final.futures.error], [undefined, undefined], 'a later success replaces the recorded failure');

  const kv2 = fakeKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false } } });
  const nothing = closeServer({ mi5: false, miIndex: () => json(NO_DATA), taifex: () => new Response(TAIFEX_INTRADAY) });
  assert.equal((await fillMarketClose({ health_kv: kv2 }, { now: () => tpe('2026-11-30T19:30:00'), fetchImpl: nothing.fetchImpl, sleep: async () => {} })).wrote, false);
  assert.equal(kv2.puts.length, 0);
});

// ── 讀取 ─────────────────────────────────────────────

async function cachedMarket(hms = '10:51:20') {
  const env = { health_kv: fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights() }) };
  const { fetchImpl } = misServer();
  return mergeMarket(null, await fetchMarketMinute(env, TODAY, { fetchImpl }), tpe(`${TODAY}T${hms}`));
}

// 正常收盤日盤中排程會抓到 13:30 之後的 MIS；fixture 是 10:50 的節錄，收盤情境把類股的來源時間挪到 13:30。
const AT_CLOSE = '2026-12-01T05:30:00.000Z';
const lastTickAtClose = (market) => withSectorValues(market, (v) => ({ ...v, asOf: AT_CLOSE }));

test('market_snapshot: sectors, weights and futures during the session; stale when the cache stops', async () => {
  const market = await cachedMarket();
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-01T10:52:00'));
  assert.deepEqual(out.sections, ['state', 'index', 'sectors', 'weights', 'futures']);
  assert.deepEqual([out.sectors.status, out.sectors.source, out.sectors.items.length], ['ok', 'twse-mis', 3]);
  assert.deepEqual(Object.keys(out.sectors.items[0]), ['code', 'name', 'asOf', 'price', 'prevClose', 'change', 'changePct', 'open', 'high', 'low', 'status']);
  assert.deepEqual(out.sectors.items.map((it) => it.status), ['ok', 'ok', 'ok']);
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
  // MI_INDEX 只涵蓋水泥：只有那一檔定案，整塊維持 partial，不冒充官方收盤
  assert.deepEqual([after.sectors.status, after.sectors.finalized], ['partial', false]);
  assert.match(after.sectors.finalReason, /電子工業類指數、半導體類指數/);
  // 盤中最後一筆停在 10:50：收盤值是官方的，但開高低不一定是全日值，這一檔不算定案
  assert.deepEqual([after.sectors.items[0].status, after.sectors.items[0].finalized, after.sectors.items[0].price], ['partial', false, 120.9]);
  assert.match(after.sectors.items[0].note, /10:50，早於 13:30/);
  // 盤中沒有官方值的類股：盤中最後一筆，不算 closed
  assert.deepEqual([after.sectors.items[1].price, after.sectors.items[1].finalized, after.sectors.items[1].source, after.sectors.items[1].status], [2631.1, false, 'twse-mis', 'partial']);

  // 盤中抓到 13:30：收盤值與 asOf 來自 MI_INDEX；MI_INDEX 沒有的昨收、開高低用盤中最後一筆，intraday 標出來源與時間
  const closing = { ...intraday, market: lastTickAtClose(market) };
  const at1330 = await readMarketSnapshot({ health_kv: fakeKV({ [`intraday:${TODAY}`]: closing, [`market-daily:${TODAY}`]: dailyWithWeights({ final }) }) }, { sections: ['sectors'] }, tpe('2026-12-01T15:10:00'));
  assert.deepEqual(at1330.sectors.items[0], {
    code: 't01', name: '水泥類指數', source: 'twse-mi-index', asOf: '2026-12-01T05:30:00.000Z', status: 'closed', finalized: true,
    price: 120.9, prevClose: 121.08, change: -0.18, changePct: -0.15, open: 121.06, high: 121.18, low: 119.98,
    officialFields: ['price', 'change', 'changePct'],
    intraday: { source: 'twse-mis', asOf: AT_CLOSE, fields: ['prevClose', 'open', 'high', 'low'] },
  });

  const all = { ...final.sectors, items: { ...final.sectors.items, 電子工業類指數: { close: 2640, change: 76.3, changePct: 2.98 }, 半導體類指數: { close: 1460, change: 44.34, changePct: 3.13 } } };
  const complete = await readMarketSnapshot({ health_kv: fakeKV({ [`intraday:${TODAY}`]: closing, [`market-daily:${TODAY}`]: dailyWithWeights({ final: { ...final, sectors: all } }) }) }, { sections: ['sectors'] }, tpe('2026-12-01T15:10:00'));
  assert.deepEqual([complete.sectors.status, complete.sectors.finalized, complete.sectors.source], ['closed', true, 'twse-mi-index']);
  assert.ok(complete.sectors.items.every((it) => it.finalized && it.status === 'closed' && it.source === 'twse-mi-index'));

  // 快取的大盤最後一筆是 10:51，不是 13:30 收盤：不算收盤基差
  assert.deepEqual([after.futures.status, after.futures.source, after.futures.price, after.futures.indexPrice, after.futures.basis], ['closed', 'taifex-daily-report', 42150, null, null]);
  assert.match(after.futures.basisReason, /10:51.*不是 13:30 收盤值/);

  const atClose = { ...intraday, market: { ...market, twse: { ...market.twse, asOf: '2026-12-01T05:30:00.000Z', price: 42077.07 } } };
  const closed = await readMarketSnapshot({ health_kv: fakeKV({ [`intraday:${TODAY}`]: atClose, [`market-daily:${TODAY}`]: dailyWithWeights({ final }) }) }, { sections: ['futures'] }, tpe('2026-12-01T15:10:00'));
  assert.deepEqual([closed.futures.indexPrice, closed.futures.basis, closed.futures.basisReason], [42077.07, 72.93, null]);
  assert.match(closed.futures.basisNote, /13:45/);
});

test('market_snapshot: sectors judged per item — one stuck for two hours makes the block partial with staleCodes', async () => {
  const market = await cachedMarket();
  const stuck = withSectorValues(market, (v, code) => (code === 't13' ? { ...v, asOf: '2026-12-01T00:55:00.000Z' } : v));
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: stuck }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe('2026-12-01T10:52:00'));
  assert.deepEqual([out.sectors.status, out.sectors.staleCodes], ['partial', ['t13']]);
  assert.deepEqual(out.sectors.items.map((it) => [it.code, it.status, it.asOf]), [
    ['t01', 'ok', '2026-12-01T02:50:10.000Z'], ['t13', 'stale', '2026-12-01T00:55:00.000Z'], ['t24', 'ok', '2026-12-01T02:50:55.000Z'],
  ]);
});

test('market_snapshot: a weight stock kept from an earlier minute shows per-item stale and the block partial', async () => {
  const market = await cachedMarket();
  const items = market.weights.items.map((it) => (it.code === '2317' ? { ...it, error: 'mis_missing_row' } : it));
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { ...market, weights: { ...market.weights, items } } }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = await readMarketSnapshot({ health_kv: kv }, { sections: ['weights'] }, tpe('2026-12-01T10:52:00'));
  assert.deepEqual([out.weights.status, out.weights.staleCodes, out.weights.items[2].status, out.weights.items[2].error], ['partial', ['2317'], 'stale', 'mis_missing_row']);
  assert.equal(out.weights.method, 'estimate');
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
    assert.equal(init.serverInfo.version, '1.5.0');
    assert.match(init.instructions, /estimate/);
    assert.match(init.instructions, /估算/);
    assert.match(init.instructions, /不得轉散布/);
    const tool = (await mcp('tools/list')).tools.find((t) => t.name === 'market_snapshot');
    assert.deepEqual(tool.inputSchema.properties.sections.items.enum, ['state', 'index', 'sectors', 'weights', 'futures']);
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

test('sectors merge: by code — a failed minute keeps everything stale; a missing or older row keeps that sector with an error', () => {
  const ok = mergeSectors(null, parseMisSectors(MIS, TODAY), tpe('2026-12-01T10:51:20'));
  assert.equal(ok.asOf, '2026-12-01T02:50:55.000Z', 'newest sector tick');
  const failed = mergeSectors(ok, { error: 'http_503' }, tpe('2026-12-01T10:52:20'));
  assert.deepEqual([failed.status, failed.error, failed.codes, failed.asOf], ['stale', 'http_503', ok.codes, ok.asOf]);

  const rows = MIS.msgArray.filter((r) => r?.c !== 't13').map((r) => (r?.c === 't24' ? { ...r, tlong: '1796093000000' } : r));
  const next = mergeSectors(ok, parseMisSectors({ ...MIS, msgArray: [...rows, { ...MIS.msgArray.find((r) => r?.c === 't01'), c: 't02', z: '-' }] }, TODAY), tpe('2026-12-01T10:52:20'));
  // t02 解析失敗又沒有舊值：不能無聲消失，錯誤留在狀態表、讀取時列在 itemErrors，整塊 partial
  assert.deepEqual([next.status, sectorErrors(next)], ['partial', { t02: 'mis_missing_fields:price' }]);
  assert.deepEqual(sectorItems(next).map((it) => [it.code, it.price, it.error]), [
    ['t01', 120.58, undefined], ['t13', 2631.1, 'mis_missing_row'], ['t24', 1451.34, 'source_time_regressed'],
  ]);
  // t13、t24 回來了；t02 這一輪沒有列，還沒恢復，錯誤留著
  const back = mergeSectors(next, parseMisSectors(MIS, TODAY), tpe('2026-12-01T10:53:20'));
  assert.ok(sectorItems(back).every((it) => !it.error));
  assert.deepEqual([back.status, sectorErrors(back)], ['partial', { t02: 'mis_missing_row' }]);
});

// ── 第 2 輪審查 ─────────────────────────────────────────────

const withTick = (code, hms) => ({
  ...MIS,
  msgArray: MIS.msgArray.map((r) => (r?.c === code ? { ...r, tlong: String(Date.parse(`${TODAY}T${hms}+08:00`)), t: hms } : r)),
});

test('intraday: without stock quotes every minute still writes once; sectors and futures ride along even with the index down', async () => {
  const kv = fakeKV();
  const run = (hms, parsed) => recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, {
    now: () => tpe(`${TODAY}T${hms}`), marketClosed: async () => false, scanSymbols: async () => [],
    fetchQuotes: async () => ({ quotes: {} }), fetchMarket: async () => parsed, prepareMarket: async () => ({ prep: null }),
  });
  const writes = () => kv.puts.filter((p) => p.k === `intraday:${TODAY}`).length;
  const live = { ...parseMisIndices(MIS, TODAY), sectors: parseMisSectors(MIS, TODAY), weights: { basis: null, stocks: {} }, futures: parseMisFutures(FUTURES, TODAY) };
  const indexDown = { ...live, twse: { error: 'http_502' }, tpex: { error: 'http_502' } };

  await run('09:00:05', indexDown);
  assert.equal(writes(), 1, 'the failure is stored so the reader can show it');
  await run('09:01:05', live);
  await run('09:02:05', indexDown);
  assert.equal(writes(), 3, 'one write per minute, never more');
  const doc = kv.json(`intraday:${TODAY}`);
  assert.deepEqual([doc.market.twse.status, doc.market.twse.error, doc.market.sectors.status, doc.market.futures.status], ['stale', 'http_502', 'ok', 'ok']);
  assert.equal(doc.market.twse.price, live.twse.price, 'the 09:01 index survives the 09:02 failure');
});

test('weights: index stuck at 09:30 while stocks tick to 10:51 → previous estimate kept, stale with index_stale', () => {
  const stuck = withTick('t00', '09:30:05');
  const twse = mergeMarketMinute(null, parseMisIndices(stuck, TODAY).twse, tpe(`${TODAY}T10:51:20`));
  assert.equal(twse.status, 'ok', 'MIS repeating the same tick still merges as ok');
  const stocks = parseMisStocks(stuck, TODAY, BASIS.pool.map((p) => p.code));
  const first = mergeWeights(null, { basis: BASIS, stocks }, twseAt('09:31:20'), tpe(`${TODAY}T09:31:20`));
  const w = mergeWeights(first, { basis: BASIS, stocks }, twse, tpe(`${TODAY}T10:51:20`));
  assert.deepEqual([w.status, w.error, w.items, w.tsmcPoints], ['stale', 'index_stale', first.items, first.tsmcPoints]);
  const fresh = mergeWeights(null, { basis: BASIS, stocks }, twseAt('10:51:20'), tpe(`${TODAY}T10:51:20`));
  assert.equal(fresh.status, 'ok', '10:51:05 index vs 10:51:00 stocks is fine');
});

test('weights and futures: an older MIS response never replaces newer prices; kept value is flagged and shows stale', async () => {
  const stocks = parseMisStocks(MIS, TODAY, BASIS.pool.map((p) => p.code));
  const first = mergeWeights(null, { basis: BASIS, stocks }, twseAt('10:51:20'), tpe(`${TODAY}T10:51:20`));
  const older = parseMisStocks(withTick('2330', '10:40:00'), TODAY, BASIS.pool.map((p) => p.code));
  older['2330'].price = 2300;
  const w = mergeWeights(first, { basis: BASIS, stocks: older }, twseAt('10:52:20'), tpe(`${TODAY}T10:52:20`));
  assert.deepEqual([w.items[0].price, w.items[0].asOf, w.items[0].points, w.items[0].error], [2320, '2026-12-01T02:50:25.000Z', 316.92, 'source_time_regressed']);
  assert.ok(!('error' in w.items[1]));

  const newer = mergeFutures(null, parseMisFutures(FUTURES_SAME_MINUTE, TODAY), twseAt('10:51:20'), tpe(`${TODAY}T10:51:20`));
  const back = parseMisFutures({ msgArray: [{ ...FUTURES.msgArray[0], t: '10:45:00', z: '42000.00' }] }, TODAY);
  const f = mergeFutures(newer, back, twseAt('10:52:20'), tpe(`${TODAY}T10:52:20`));
  assert.deepEqual([f.status, f.error, f.price, f.asOf, f.basis], ['stale', 'source_time_regressed', 42117, newer.asOf, newer.basis]);

  const market = { ...(await cachedMarket()), futures: f, weights: w };
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = await readMarketSnapshot({ health_kv: kv }, { sections: ['weights', 'futures'] }, tpe(`${TODAY}T10:52:30`));
  assert.deepEqual([out.weights.status, out.weights.staleCodes, out.futures.status, out.futures.error], ['partial', ['2330'], 'stale', 'source_time_regressed']);
});

test('daily prep: after the Lunar New Year break the previous trading day\'s weights are accepted (calendar, not 7 days)', async () => {
  // 2026 春節：2/12（四）–2/20（五）休市，2/23（一）開盤；openapi 最近一天是 2/11
  const dayAll = DAY_ALL.map((r) => ({ ...r, Date: '1150211' }));
  const closedDays = ['2026-02-12', '2026-02-13', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20'];
  const asked = [];
  const calendar = (open = []) => async (day) => {
    asked.push(day);
    return closedDays.includes(day) && !open.includes(day) ? { closed: true, reason: '春節', source: 'twse' } : OPEN;
  };
  const prep = (closedStatus) => prepareMarketDaily({ health_kv: fakeKV({ 'market-daily:2026-02-23': { v: 1, day: '2026-02-23', prev5: { twse: { comparisonDays: 5, days: [] } } } }) }, {
    now: () => tpe('2026-02-23T08:00:00'), fetchImpl: dailyServer({ dayAll: () => json(dayAll) }).fetchImpl, marketClosedStatus: closedStatus,
  });
  const ok = await prep(calendar());
  assert.deepEqual([ok.weights.basisDay, ok.weights.top[0]], ['2026-02-11', '2330']);
  assert.ok(asked.every((d) => d === '2026-02-23' || closedDays.includes(d)), 'only the weekdays in between are checked');

  const stale = await prep(calendar(['2026-02-20']));
  assert.deepEqual(stale.weights, { error: 'stock_day_all_date:2026-02-11' }, 'a known trading day was skipped → openapi is stale');
});

test('market_snapshot after the close: contract, month and settlement flag follow the TAIFEX daily report, not the intraday cache', async () => {
  // 結算日 12/16 收盤後 MIS 已換到 1 月合約，日報的一般時段收盤仍是 12 月合約
  const day = '2026-12-16';
  const market = await cachedMarket();
  const jan = { ...market.futures, contract: 'TX017', name: '臺指期017', contractMonth: '2027-01', prevSettle: 41300, asOf: '2026-12-16T05:44:00.000Z' };
  const final = { source: 'taifex-daily-report', asOf: '2026-12-16T05:45:00.000Z', fetchedAt: '2026-12-16T07:00:00.000Z', status: 'ok', contractMonth: '2026-12', price: 42150, change: 900, changePct: 2.18, open: 41305, high: 42300, low: 40965 };
  const kv = (futures) => fakeKV({
    [`intraday:${day}`]: { v: 1, day, bars: {}, market: { ...market, futures } },
    [`market-daily:${day}`]: { v: 1, day, calendar: { closed: false }, final: { futures: final } },
  });
  const out = (await readMarketSnapshot({ health_kv: kv(jan) }, { sections: ['futures'] }, tpe(`${day}T15:10:00`))).futures;
  assert.deepEqual(
    [out.contract, out.name, out.contractMonth, out.settlementDate, out.settlementDay, out.price, out.prevSettle, out.finalized],
    ['TX126', null, '2026-12', '2026-12-16', true, 42150, 41250, true],
  );
  // 換月：盤中是 1 月合約，昨結算用日報的收盤價 − 漲跌推回，標在 computed，不借 1 月合約的值
  assert.deepEqual([out.computed, out.intraday, out.status], [['prevSettle'], undefined, 'closed']);
  const same = (await readMarketSnapshot({ health_kv: kv({ ...market.futures, asOf: '2026-12-16T05:44:00.000Z' }) }, { sections: ['futures'] }, tpe(`${day}T15:10:00`))).futures;
  assert.deepEqual([same.contract, same.name, same.prevSettle], ['TX126', '臺指期126', 41250], 'same contract keeps the MIS name and previous settle');
});

test('market_snapshot: after the 36h intraday cache expires, a day where only sectors and futures were finalized is still found', async () => {
  const final = {
    sectors: { source: 'twse-mi-index', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', items: { 水泥類指數: { close: 120.9, change: -0.18, changePct: -0.15 } } },
    futures: { source: 'taifex-daily-report', asOf: '2026-12-01T05:45:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', contractMonth: '2026-12', price: 42150, change: 900, changePct: 2.18, open: 41305, high: 42300, low: 40965 },
  };
  const kv = fakeKV({
    'market-daily:2026-12-01': { v: 1, day: '2026-12-01', calendar: { closed: false }, final },
    'market-daily:2026-12-03': { v: 1, day: '2026-12-03', calendar: { closed: false } },
  });
  const out = await readMarketSnapshot({ health_kv: kv }, {}, tpe('2026-12-03T08:10:00'));
  // 盤中快取已過期：官方收盤價還在，但開高低沒有來源，該檔與整塊都不算定案
  assert.deepEqual([out.sectors.day, out.sectors.status, out.sectors.finalized, out.sectors.items[0].price, out.sectors.items[0].asOf], ['2026-12-01', 'partial', false, 120.9, '2026-12-01T05:30:00.000Z']);
  assert.deepEqual([out.sectors.items[0].prevClose, out.sectors.items[0].computed, out.sectors.items[0].missing], [121.08, ['prevClose'], ['open', 'high', 'low']]);
  assert.deepEqual([out.futures.day, out.futures.status, out.futures.price, out.futures.contract], ['2026-12-01', 'closed', 42150, 'TX126']);
  // 每一區各自往回找：那天指數沒有任何值，不借類股／期貨的日期。
  assert.deepEqual([out.index.twse.day, out.index.twse.reason, out.index.twse.turnover], [null, 'no_cached_data', null]);
});

test('market_snapshot: after the open with only yesterday\'s cache, sectors, weights and futures are stale (finalized or not)', async () => {
  const market = await cachedMarket('13:44:20');
  const final = {
    sectors: { source: 'twse-mi-index', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', items: { 水泥類指數: { close: 120.9, change: -0.18, changePct: -0.15 }, 電子工業類指數: { close: 2640, change: 76.3, changePct: 2.98 }, 半導體類指數: { close: 1460, change: 44.34, changePct: 3.13 } } },
    futures: { source: 'taifex-daily-report', asOf: '2026-12-01T05:45:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', contractMonth: '2026-12', price: 42150, change: 900, changePct: 2.18, open: 41305, high: 42300, low: 40965 },
  };
  const NEXT = '2026-12-02';
  const store = (todayIntraday) => fakeKV({
    [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: lastTickAtClose(market) },
    [`market-daily:${TODAY}`]: dailyWithWeights({ final }),
    [`market-daily:${NEXT}`]: { v: 1, day: NEXT, calendar: { closed: false, source: 'twse', checkedAt: '2026-12-02T00:00:05.000Z' } },
    ...(todayIntraday ? { [`intraday:${NEXT}`]: { v: 1, day: NEXT, bars: {}, market: todayIntraday } } : {}),
  });

  const open = await readMarketSnapshot({ health_kv: store() }, {}, tpe(`${NEXT}T10:00:00`));
  for (const k of ['sectors', 'weights', 'futures']) {
    assert.deepEqual([k, open[k].day, open[k].status], [k, TODAY, 'stale']);
    for (const it of open[k].items || []) assert.equal(it.status, 'stale', `${k} item`);
  }
  // 昨天的收盤確實定案，但今天盤中不能標 closed
  assert.deepEqual([open.sectors.finalized, open.futures.finalized, open.futures.price], [true, true, 42150]);

  // 今天抓過卻失敗：照樣 stale，並帶上今天那次的錯誤與時間
  const failedAt = '2026-12-02T02:00:00.000Z';
  const failed = await readMarketSnapshot({ health_kv: store({ sectors: { error: 'mis_not_today', fetchedAt: failedAt }, futures: { error: 'not_json', fetchedAt: failedAt } }) }, { sections: ['sectors', 'futures'] }, tpe(`${NEXT}T10:00:00`));
  assert.deepEqual([failed.sectors.status, failed.sectors.error, failed.sectors.fetchedAt], ['stale', 'mis_not_today', failedAt]);
  assert.deepEqual([failed.futures.status, failed.futures.error, failed.futures.price], ['stale', 'not_json', 42150]);

  // 開盤前（今天還沒抓過）前一交易日的收盤值是正常狀態
  const early = await readMarketSnapshot({ health_kv: store() }, {}, tpe(`${NEXT}T08:10:00`));
  assert.deepEqual([early.sectors.status, early.weights.status, early.futures.status], ['closed', 'closed', 'closed']);
});

test('market_snapshot after the close: sectors missing from the intraday cache are filled from the official MI_INDEX close', async () => {
  const market = await cachedMarket('13:44:20');
  const onlyCement = lastTickAtClose(withSectors(market, (e, code) => (code === 't01' ? e : null)));
  const sectors = { source: 'twse-mi-index', asOf: '2026-12-01T05:30:00.000Z', fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', items: { 水泥類指數: { close: 120.9, change: -0.18, changePct: -0.15 }, 電子工業類指數: { close: 2640, change: 76.3, changePct: 2.98 }, 半導體類指數: { close: 1460, change: 44.34, changePct: 3.13 } } };
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: onlyCement }, [`market-daily:${TODAY}`]: dailyWithWeights({ final: { sectors } }) });
  const out = (await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe('2026-12-01T15:10:00'))).sectors;
  // 官方補上的兩檔沒有開高低：收盤價照用，但不算定案，整塊 partial
  assert.deepEqual([out.status, out.finalized, out.items.length], ['partial', false, 3]);
  assert.deepEqual(out.items.map((it) => [it.name, it.code, it.price, it.status, it.finalized]), [
    ['水泥類指數', 't01', 120.9, 'closed', true],
    ['電子工業類指數', null, 2640, 'partial', false],
    ['半導體類指數', null, 1460, 'partial', false],
  ]);
  // 盤中沒收到的類股：昨收由官方收盤價 − 漲跌推回（computed），開高低不拿別檔或猜值補
  assert.deepEqual([out.items[1].open, out.items[1].prevClose, out.items[1].computed, out.items[1].missing, out.items[1].intraday], [null, 2563.7, ['prevClose'], ['open', 'high', 'low'], undefined]);
  assert.match(out.finalReason, /電子工業類指數、半導體類指數 有欄位不是官方值或缺值/);
});

// ── 第 4 輪：失敗與缺值保留（A）、各自的交易時段（B）──────────────────

// KV 讀取暫時失敗：只對符合 match 的 key 丟錯，其餘照常。
function flakyKV(initial, match) {
  const kv = fakeKV(initial);
  const get = kv.get;
  kv.failing = false;
  kv.get = async (k) => {
    if (kv.failing && match(k)) throw new Error('KV GET failed: 503');
    return get(k);
  };
  return kv;
}

const futuresAt = (t, row = {}) => ({ ...FUTURES, msgArray: [{ ...FUTURES.msgArray[0], t, ...row }] });
const minuteParsed = (futures) => ({
  ...parseMisIndices(MIS, TODAY), sectors: parseMisSectors(MIS, TODAY),
  weights: { basis: BASIS, stocks: parseMisStocks(MIS, TODAY, BASIS.pool.map((p) => p.code)) },
  futures,
});
const recordAt = (env, hms, fetchMarket) => recordIntradayMinute(env, {
  now: () => tpe(`${TODAY}T${hms}`), marketClosed: async () => false, scanSymbols: async () => [], priceCard: async () => {},
  fetchQuotes: quoteAt(tpe(`${TODAY}T${hms}`).toISOString()), fetchMarket, prepareMarket: async () => ({ prep: null }),
});

test('A: market-daily read fails for a minute → the weights estimate is kept as stale with kv_read_failed, then recovers', async () => {
  const kv = flakyKV({ [`market-daily:${TODAY}`]: dailyWithWeights() }, (k) => k.startsWith('market-daily:'));
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  const { fetchImpl } = misServer();
  const run = (hms) => recordAt(env, hms, (day) => fetchMarketMinute(env, day, { fetchImpl }));
  const weights = () => kv.json(`intraday:${TODAY}`).market.weights;

  await run('10:51:20');
  const before = weights();
  assert.deepEqual([before.status, before.items.length, before.tsmcPoints], ['ok', 5, 316.92]);

  kv.failing = true;
  await run('10:52:20');
  const kept = weights();
  assert.deepEqual([kept.status, kept.error, kept.tsmcPoints, kept.asOf, kept.basisDay], ['stale', 'kv_read_failed', 316.92, before.asOf, '2026-11-30']);
  assert.deepEqual(kept.items, before.items, 'prices and contribution points are not cleared');
  kv.failing = false;
  const shown = await readMarketSnapshot(env, { sections: ['weights'] }, tpe(`${TODAY}T10:52:30`));
  assert.deepEqual([shown.weights.status, shown.weights.error, shown.weights.items.length, shown.weights.tsmcPoints], ['stale', 'kv_read_failed', 5, 316.92]);

  await run('10:53:20');
  const back = weights();
  assert.deepEqual([back.status, 'error' in back, back.tsmcPoints], ['ok', false, 316.92]);

  // 從來沒有估算過：仍是「還沒算好」，但看得到是讀取失敗
  const none = mergeWeights(null, { basis: null, basisError: 'kv_read_failed', stocks: {} }, twseAt('10:51:20'), tpe(`${TODAY}T10:51:20`));
  assert.deepEqual([none.status, none.reason, none.error, none.items], ['partial', 'weights_not_prepared', 'kv_read_failed', []]);
});

test('A: the intraday doc cannot be read → that minute writes nothing instead of replacing the day with an empty doc', async () => {
  const kv = flakyKV({ [`market-daily:${TODAY}`]: dailyWithWeights() }, (k) => k.startsWith('intraday:'));
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  await recordAt(env, '10:51:20', async () => minuteParsed(parseMisFutures(FUTURES_SAME_MINUTE, TODAY)));
  const saved = kv.data.get(`intraday:${TODAY}`);
  const puts = kv.puts.length;
  kv.failing = true;
  const res = await recordAt(env, '10:52:20', async () => minuteParsed(parseMisFutures(FUTURES_SAME_MINUTE, TODAY)));
  assert.deepEqual([res.ok, res.reason, res.wrote], [false, 'kv_read_failed', false]);
  assert.match(res.error, new RegExp(`kv_read_failed:intraday:${TODAY}`));
  assert.equal(kv.puts.length, puts);
  assert.equal(kv.data.get(`intraday:${TODAY}`), saved);
  const market = JSON.parse(saved).market;
  assert.ok(sectorItems(market.sectors).length && market.weights.items.length && market.futures.price, 'sectors, weights and futures still there');
});

test('A: market-daily cannot be read → 08:00 prep, pre-open and the close fill write nothing; weights, prev5 and finals survive', async () => {
  const final = { sectors: { source: 'twse-mi-index', asOf: '2026-12-01T05:30:00.000Z', status: 'ok', items: { 水泥類指數: { close: 120.9, change: -0.18, changePct: -0.15 } } } };
  const doc = dailyWithWeights({ prev5: { twse: { comparisonDays: 5, days: [] } }, final });
  const kv = flakyKV({ [`market-daily:${TODAY}`]: doc }, (k) => k.startsWith('market-daily:'));
  kv.failing = true;
  const { fetchImpl } = dailyServer();
  const deps = (hm) => ({ now: () => tpe(`${TODAY}T${hm}:00`), fetchImpl, sleep: async () => {}, marketClosedStatus: async () => OPEN, fetchPreOpen: async () => ({ twse: { error: 'x' }, tpex: { error: 'x' } }) });
  for (const [run, hm] of [[prepareMarketDaily, '08:00'], [runPreOpen, '08:35'], [fillMarketClose, '15:00']]) {
    const res = await run({ health_kv: kv }, deps(hm));
    assert.deepEqual([res.ok, res.reason, res.wrote], [false, 'kv_read_failed', false], hm);
    assert.match(res.error, new RegExp(`kv_read_failed:market-daily:${TODAY}`), hm);
  }
  assert.equal(kv.puts.length, 0);
  assert.deepEqual(kv.json(`market-daily:${TODAY}`), doc);
});

test('A: today\'s intraday cache unreadable at read time → unavailable with the error, never yesterday\'s values or "no data"', async () => {
  const market = await cachedMarket();
  const yesterday = '2026-11-30';
  const kv = flakyKV({
    [`intraday:${yesterday}`]: { v: 1, day: yesterday, bars: {}, market },
    [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market },
    [`market-daily:${TODAY}`]: dailyWithWeights(),
  }, (k) => k === `intraday:${TODAY}`);
  kv.failing = true;
  const out = await readMarketSnapshot({ health_kv: kv }, {}, tpe(`${TODAY}T10:52:00`));
  assert.deepEqual([out.ok, out.status], [false, 'unavailable']);
  assert.match(out.error, new RegExp(`kv_read_failed:intraday:${TODAY}`));
  for (const k of ['index', 'sectors', 'weights', 'futures']) assert.equal(out[k], undefined, k);
});

test('A: missing fields keep the last value — futures high/low/prev settle, sector open/high/low; the index without open still feeds weights and basis', () => {
  const first = mergeFutures(null, parseMisFutures(FUTURES_SAME_MINUTE, TODAY), twseAt('10:51:20'), tpe(`${TODAY}T10:51:20`));
  const gap = parseMisFutures(futuresAt('10:52:03', { z: '42150.00', h: '-', l: '-', y: '-' }), TODAY);
  const kept = mergeFutures(first, gap, twseAt('10:51:20'), tpe(`${TODAY}T10:52:20`));
  assert.deepEqual([kept.status, kept.missing, kept.price, kept.high, kept.low, kept.prevSettle, kept.change], ['partial', ['prevSettle', 'high', 'low'], 42150, 42208, 40965, 41250, 900]);
  const otherContract = mergeFutures(first, { ...gap, contract: 'TX016' }, twseAt('10:51:20'), tpe(`${TODAY}T10:52:20`));
  assert.deepEqual([otherContract.high, otherContract.prevSettle], [null, null], 'values of another contract are not borrowed');

  const s1 = mergeSectors(null, parseMisSectors(MIS, TODAY), tpe(`${TODAY}T10:51:20`));
  const blank = { ...MIS, msgArray: MIS.msgArray.map((r) => (r.c === 't01' ? { ...r, o: '-', h: '-', l: '-', tlong: String(Number(r.tlong) + 60000) } : r)) };
  const s2 = mergeSectors(s1, parseMisSectors(blank, TODAY), tpe(`${TODAY}T10:52:20`));
  const t01 = sectorItems(s2).find((it) => it.code === 't01');
  assert.deepEqual([t01.status, t01.missing, t01.open, t01.high, t01.low], ['partial', ['open', 'high', 'low'], 121.06, 121.18, 119.98]);

  const full = mergeMarketMinute(null, parseMisIndices(MIS, TODAY).twse, tpe(`${TODAY}T10:51:20`));
  const noOpen = { ...MIS, msgArray: MIS.msgArray.map((r) => (r.c === 't00' ? { ...r, o: '-' } : r)) };
  const twse = mergeMarketMinute(full, parseMisIndices(noOpen, TODAY).twse, tpe(`${TODAY}T10:52:20`));
  assert.equal(twse.status, 'partial');
  const stocks = parseMisStocks(MIS, TODAY, BASIS.pool.map((p) => p.code));
  assert.equal(mergeWeights(null, { basis: BASIS, stocks }, twse, tpe(`${TODAY}T10:52:20`)).status, 'ok', 'only open is missing; price and prev close are fresh');
  assert.equal(mergeFutures(null, parseMisFutures(FUTURES_SAME_MINUTE, TODAY), twse, tpe(`${TODAY}T10:52:20`)).basisReason, null);
});

test('A: a sector item carrying old open/high/low is partial — the block is partial, not stale', async () => {
  const market = await cachedMarket();
  const one = withSectorValues(market, (v, code) => (code === 't01' ? { ...v, status: 'partial', missing: ['open'] } : v));
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: one }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe(`${TODAY}T10:52:00`));
  assert.deepEqual([out.sectors.status, out.sectors.staleCodes, out.sectors.items[0].status], ['partial', undefined, 'partial']);
  const allPartial = withSectorValues(market, (v) => ({ ...v, status: 'partial', missing: ['open'] }));
  kv.data.set(`intraday:${TODAY}`, JSON.stringify({ v: 1, day: TODAY, bars: {}, market: allPartial }));
  assert.equal((await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe(`${TODAY}T10:52:00`))).sectors.status, 'partial');
});

test('B: futures freshness follows 08:45–13:45 — 13:30–13:45 success is ok, a stall or a 502 is stale; closed only after 13:45', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights() });
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  const snap = async (hms) => (await readMarketSnapshot(env, { sections: ['index', 'sectors', 'futures'] }, tpe(`${TODAY}T${hms}`)));

  await recordAt(env, '13:35:05', async () => minuteParsed(parseMisFutures(futuresAt('13:35:00'), TODAY)));
  const ok = await snap('13:36:00');
  assert.deepEqual([ok.futures.status, ok.futures.price, 'finalized' in ok.futures], ['ok', 42117, false], 'still trading: not waiting for a close');
  assert.equal(ok.index.twse.status, 'closed', 'stocks did close at 13:30');
  assert.equal(ok.sectors.status, 'partial');

  const stalled = await snap('13:40:00');
  assert.deepEqual([stalled.futures.status, stalled.futures.asOf], ['stale', '2026-12-01T05:35:00.000Z']);

  await recordAt(env, '13:41:05', async () => minuteParsed({ error: 'http_502' }));
  const failed = await snap('13:41:30');
  assert.deepEqual([failed.futures.status, failed.futures.error, failed.futures.price], ['stale', 'http_502', 42117]);

  await recordAt(env, '13:44:05', async () => minuteParsed(parseMisFutures(futuresAt('13:44:00'), TODAY)));
  assert.equal((await snap('13:44:30')).futures.status, 'ok', 'recovered');
  const after = await snap('13:46:00');
  assert.deepEqual([after.futures.status, after.futures.finalized], ['partial', false], 'after 13:45: waiting for the TAIFEX daily report');
  assert.match(after.futures.finalReason, /期交所日報/);
});

test('B: yesterday\'s futures before today\'s session are closed at 08:40 and stale from 08:45; index stays closed until 09:00, stale in session, closed with no_data_today after', async () => {
  const yesterday = '2026-11-30';
  const market = await cachedMarket();
  const kv = fakeKV({
    [`intraday:${yesterday}`]: { v: 1, day: yesterday, bars: {}, market },
    [`market-daily:${yesterday}`]: { v: 1, day: yesterday, final: { futures: { source: 'taifex-daily-report', asOf: '2026-11-30T05:45:00.000Z', status: 'ok', contractMonth: '2026-12', price: 41282, change: 1932, changePct: 4.91, open: 40005, high: 41305, low: 40000 } } },
    [`market-daily:${TODAY}`]: dailyWithWeights(),
  });
  const at = async (hm) => readMarketSnapshot({ health_kv: kv }, { sections: ['index', 'futures'] }, tpe(`${TODAY}T${hm}:00`));
  const early = await at('08:40');
  assert.deepEqual([early.futures.status, early.futures.price, early.index.twse.status], ['closed', 41282, 'closed']);
  const futuresOpen = await at('08:50');
  assert.deepEqual([futuresOpen.futures.status, futuresOpen.index.twse.status], ['stale', 'closed']);
  const midday = await at('10:00');
  assert.deepEqual([midday.index.twse.status, midday.index.twse.error], ['stale', 'no_data_today']);
  // 13:40：股票已收盤，指數只剩昨天的值是 closed，但帶 no_data_today；期貨日盤到 13:45 仍在時段內 → stale
  const late = await at('13:40');
  assert.deepEqual([late.futures.status, late.index.twse.status, late.index.twse.error], ['stale', 'closed', 'no_data_today']);
  const evening = await at('15:00');
  assert.deepEqual([evening.futures.status, evening.futures.error, evening.futures.day], ['closed', 'no_data_today', yesterday]);
  const nothing = await readMarketSnapshot({ health_kv: fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights() }) }, { sections: ['futures'] }, tpe(`${TODAY}T13:40:00`));
  assert.equal(nothing.futures.status, 'stale', 'no futures cache at all during the futures session');
});

test('B: pre-open 08:45–08:59 — today\'s futures ride the pre-open slot writes (still 6 a day) and are read before the first intraday minute', async () => {
  const settled = { twse: { status: 'ok', comparisonDays: 5, days: [] }, tpex: {} };
  const kv = fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights({ prev5: settled }) });
  const futuresAsked = [];
  const run = (hm) => runPreOpen({ health_kv: kv }, {
    now: () => tpe(`${TODAY}T${hm}:00`), marketClosedStatus: async () => OPEN, sleep: async () => {},
    fetchImpl: async () => new Response('x', { status: 502 }),
    // 試撮的失敗原因每分鐘都不同：每一格都有東西要寫，用來看期貨會不會多寫
    fetchPreOpen: async () => ({ twse: { error: `trial_${hm}` }, tpex: { error: `trial_${hm}` } }),
    fetchPreOpenFutures: async (day) => {
      futuresAsked.push(hm);
      return parseMisFutures(futuresAt(`${hm}:00`, { z: String(42000 + Number(hm.slice(3))) }), day);
    },
  });
  const results = [];
  for (let m = 30; m <= 59; m++) results.push(await run(`08:${m}`));
  assert.deepEqual(futuresAsked, Array.from({ length: 15 }, (_, i) => `08:${45 + i}`), 'futures only from 08:45');
  assert.equal(kv.puts.length, 6, 'one write per 5-minute slot, futures included — no extra writes');
  assert.deepEqual(results.filter((r) => r.wrote).map((r) => r.slot), ['08:30', '08:35', '08:40', '08:45', '08:50', '08:55']);
  const saved = kv.json(`market-daily:${TODAY}`).preOpen.futures;
  assert.deepEqual([saved.asOf, saved.price, saved.status, saved.basis, saved.basisReason], ['2026-12-01T00:55:00.000Z', 42055, 'ok', null, 'index_pre_open']);

  // 09:00 前還沒有 intraday：讀取端用盤前的期貨，放寬到盤前寫入間隔才算 stale
  const read = async (hm, store = kv) => (await readMarketSnapshot({ health_kv: store }, { sections: ['futures'] }, tpe(`${TODAY}T${hm}:00`))).futures;
  const at0858 = await read('08:58');
  assert.deepEqual([at0858.day, at0858.status, at0858.price, at0858.contractMonth], [TODAY, 'ok', 42055, '2026-12']);
  // 08:55 那格寫的是 08:55 的值，到 09:00 前都可能沒有新的寫入：5 分鐘後仍是 ok（盤中 3 分鐘就算 stale）
  assert.equal((await read('09:00')).status, 'ok', 'pre-open writes every 5 minutes');
  assert.equal((await read('09:03')).status, 'stale', 'no newer value 8 minutes later');

  // 09:00 第一分鐘盤中期貨失敗：沿用盤前的值，標 stale 並帶這次失敗
  kv.data.set(`intraday:${TODAY}`, JSON.stringify({ v: 1, day: TODAY, bars: {}, market: { futures: { source: 'twse-mis-futures', status: 'stale', error: 'http_502', fetchedAt: '2026-12-01T01:00:05.000Z' } } }));
  const failed = await read('09:00');
  assert.deepEqual([failed.status, failed.error, failed.price, failed.day], ['stale', 'http_502', 42055, TODAY]);
  // 盤中有值之後就以盤中為準
  const market = await cachedMarket('09:01:20');
  kv.data.set(`intraday:${TODAY}`, JSON.stringify({ v: 1, day: TODAY, bars: {}, market: { ...market, futures: { ...market.futures, asOf: '2026-12-01T01:01:03.000Z' } } }));
  assert.equal((await read('09:01')).price, 42117);
});

test('B: across 09:00 — the first intraday merge takes the pre-open futures cache as the old value (time regression rejected, missing fields kept)', async () => {
  const settled = { twse: { status: 'ok', comparisonDays: 5, days: [] }, tpex: {} };
  const preOpenDay = async () => {
    const kv = fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights({ prev5: settled }) });
    for (const hm of ['08:45', '08:50', '08:55']) {
      await runPreOpen({ health_kv: kv }, {
        now: () => tpe(`${TODAY}T${hm}:00`), marketClosedStatus: async () => OPEN, sleep: async () => {},
        fetchImpl: async () => new Response('x', { status: 502 }),
        fetchPreOpen: async () => ({ twse: { error: 'no_trial_price' }, tpex: { error: 'no_trial_price' } }),
        fetchPreOpenFutures: async (day) => parseMisFutures(futuresAt(`${hm}:00`, { z: String(42000 + Number(hm.slice(3))) }), day),
      });
    }
    const cached = kv.json(`market-daily:${TODAY}`).preOpen.futures;
    assert.deepEqual([cached.asOf, cached.price, cached.prevSettle > 0, cached.high > 0, cached.low > 0], ['2026-12-01T00:55:00.000Z', 42055, true, true, true]);
    return { kv, cached };
  };
  // 盤中寫入端走真正的 ensureMarketDaily（同一次讀 market-daily 帶出盤前快取）
  const record = (env, hms, futures) => recordIntradayMinute(env, {
    now: () => tpe(`${TODAY}T${hms}`), marketClosed: async () => false, scanSymbols: async () => [], priceCard: async () => {},
    fetchQuotes: quoteAt(tpe(`${TODAY}T${hms}`).toISOString()), fetchMarket: async () => minuteParsed(futures),
    prepareMarket: () => ensureMarketDaily(env, { now: () => tpe(`${TODAY}T${hms}`), marketClosedStatus: async () => OPEN, fetchImpl: async () => new Response('x', { status: 502 }) }),
  });
  const read = async (kv, hm) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['futures'] }, tpe(`${TODAY}T${hm}:00`))).futures;

  // 1) 09:00 第一筆是比盤前快取舊的 08:50 報價：不採用，保留 08:55 的值，標 stale／source_time_regressed
  {
    const { kv, cached } = await preOpenDay();
    await record({ health_kv: kv }, '09:00:05', parseMisFutures(futuresAt('08:50:00', { z: '41990' }), TODAY));
    const stored = kv.json(`intraday:${TODAY}`).market.futures;
    assert.deepEqual([stored.asOf, stored.price, stored.status, stored.error], [cached.asOf, 42055, 'stale', 'source_time_regressed']);
    const shown = await read(kv, '09:00');
    assert.deepEqual([shown.price, shown.status, shown.error], [42055, 'stale', 'source_time_regressed']);
  }

  // 2) 09:00 新報價缺昨結算與高低：沿用盤前快取的值（同一合約），列在 missing、標 partial，不清空
  {
    const { kv, cached } = await preOpenDay();
    await record({ health_kv: kv }, '09:00:05', parseMisFutures(futuresAt('09:00:02', { z: '42100', y: '-', h: '-', l: '-' }), TODAY));
    const stored = kv.json(`intraday:${TODAY}`).market.futures;
    assert.deepEqual([stored.price, stored.status, stored.missing], [42100, 'partial', ['prevSettle', 'high', 'low']]);
    assert.deepEqual([stored.prevSettle, stored.high, stored.low], [cached.prevSettle, cached.high, cached.low]);
    assert.deepEqual([stored.change, stored.changePct], [Math.round((42100 - cached.prevSettle) * 100) / 100, Math.round(((42100 - cached.prevSettle) / cached.prevSettle) * 10000) / 100]);
    // 下一分鐘回來完整的值就照常更新
    await record({ health_kv: kv }, '09:01:05', parseMisFutures(futuresAt('09:01:00', { z: '42110' }), TODAY));
    const next = kv.json(`intraday:${TODAY}`).market.futures;
    assert.deepEqual([next.price, next.status, 'missing' in next], [42110, 'ok', false]);
  }

  // 3) 09:00 第一分鐘期貨抓取失敗、09:01 才有值：中間那筆只有 error 也不算舊值，09:01 照樣跟盤前快取比
  {
    const { kv } = await preOpenDay();
    await record({ health_kv: kv }, '09:00:05', { error: 'http_502' });
    const failedMinute = kv.json(`intraday:${TODAY}`).market.futures;
    assert.deepEqual([failedMinute.price, failedMinute.status, failedMinute.error], [42055, 'stale', 'http_502'], 'pre-open value kept with the failure');
    await record({ health_kv: kv }, '09:01:05', parseMisFutures(futuresAt('08:52:00', { z: '41990' }), TODAY));
    assert.deepEqual([kv.json(`intraday:${TODAY}`).market.futures.price, kv.json(`intraday:${TODAY}`).market.futures.error], [42055, 'source_time_regressed']);
  }

  // 4) 那一分鐘讀不到 market-daily（不知道盤前舊值）：不直接寫新報價，記失敗；讀取端仍顯示盤前快取並標 stale
  {
    const { kv } = await preOpenDay();
    const realGet = kv.get.bind(kv);
    kv.get = async (k) => { if (k.startsWith('market-daily:')) throw new Error('kv down'); return realGet(k); };
    await record({ health_kv: kv }, '09:00:05', parseMisFutures(futuresAt('09:00:02', { z: '42100' }), TODAY));
    kv.get = realGet;
    const stored = kv.json(`intraday:${TODAY}`).market.futures;
    assert.deepEqual([stored.price ?? null, stored.status, stored.error], [null, 'stale', 'preopen_cache_unread']);
    const shown = await read(kv, '09:00');
    assert.deepEqual([shown.price, shown.status, shown.error], [42055, 'stale', 'preopen_cache_unread']);
    await record({ health_kv: kv }, '09:01:05', parseMisFutures(futuresAt('09:01:00', { z: '42110' }), TODAY));
    assert.equal(kv.json(`intraday:${TODAY}`).market.futures.price, 42110, 'next minute reads the cache and merges normally');
  }
});

test('B: reading across 09:00 — a pre-open cache newer than the intraday value (late 08:59 write) is not hidden by it', async () => {
  const market = await cachedMarket('09:00:20');
  const intradayFutures = { ...market.futures, asOf: '2026-12-01T00:58:00.000Z', price: 42040 };
  const preOpenFutures = { ...market.futures, asOf: '2026-12-01T00:59:00.000Z', price: 42059, basis: null, basisReason: 'index_pre_open' };
  const kv = fakeKV({
    [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { ...market, futures: intradayFutures } },
    [`market-daily:${TODAY}`]: dailyWithWeights({ preOpen: { futures: preOpenFutures } }),
  });
  const out = (await readMarketSnapshot({ health_kv: kv }, { sections: ['futures'] }, tpe(`${TODAY}T09:00:40`))).futures;
  assert.deepEqual([out.price, out.asOf], [42059, '2026-12-01T00:59:00.000Z']);
});

test('B: pre-open futures — a night-session tick dated today (before 08:45) is not taken as today\'s day session', async () => {
  const at = (t) => fetchPreOpenFutures(TODAY, { fetchImpl: async () => json(futuresAt(t)) });
  assert.deepEqual(await at('04:59:58'), { error: 'futures_not_open' });
  assert.equal((await at('08:45:03')).price, 42117);
  assert.deepEqual(await fetchPreOpenFutures(TODAY, { fetchImpl: async () => new Response(MIS_BLOCKED) }), { error: 'not_json' });
});

test('A: close fill — a TAIFEX report missing fields is partial, uses the intraday value, and is completed by a later run', async () => {
  const market = await cachedMarket('13:44:20');
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const env = { health_kv: kv };
  const gappy = TAIFEX_CLOSE.replace('<span class="red">▲1932</span>', '-').replace('<span class="red">▲4.91%</span>', '-');
  let report = gappy;
  const day = TODAY.replace(/-/g, '');
  const fetchImpl = async (url) => {
    if (url.includes('taifex')) return new Response(report);
    if (url.includes('MI_INDEX')) return json({ ...MI_INDEX, date: day });
    return json(NO_DATA);
  };
  const run = (hm) => fillMarketClose(env, { now: () => tpe(`${TODAY}T${hm}:00`), fetchImpl, sleep: async () => {} });
  const r1 = await run('14:00');
  assert.deepEqual(r1.partial.futures, ['change', 'changePct']);
  const stored = kv.json(`market-daily:${TODAY}`).final.futures;
  assert.deepEqual([stored.status, stored.price, stored.change, stored.error], ['partial', 41282, null, 'taifex_incomplete:change,changePct']);
  const shown = (await readMarketSnapshot(env, { sections: ['futures'] }, tpe(`${TODAY}T14:01:00`))).futures;
  // 漲跌用日報收盤價與昨結算重算（computed），不拿盤中的 867 配收盤價
  assert.deepEqual([shown.status, shown.finalized, shown.price, shown.prevSettle, shown.change, shown.changePct, shown.error], ['partial', false, 41282, 41250, 32, 0.08, 'taifex_incomplete:change,changePct']);
  assert.deepEqual([shown.computed, shown.intraday.fields, shown.missing], [['change', 'changePct'], ['prevSettle'], ['change', 'changePct']]);
  assert.match(shown.finalReason, /期交所日報缺 change、changePct，漲跌先用收盤價與昨結算重算/);

  assert.equal((await run('15:00')).wrote, false, 'same gaps → no extra write');
  report = TAIFEX_CLOSE;
  const r3 = await run('15:30');
  assert.ok(r3.filled.includes('futures'));
  const done = (await readMarketSnapshot(env, { sections: ['futures'] }, tpe(`${TODAY}T15:31:00`))).futures;
  assert.deepEqual([done.status, done.finalized, done.change, 'error' in done], ['closed', true, 1932, false]);
});

test('A: a close source that only failed so far keeps the intraday values with the failure reason (no crash, no clearing)', async () => {
  const market = await cachedMarket('13:44:20');
  const final = {
    sectors: { source: 'twse-mi-index', status: 'stale', fetchedAt: '2026-12-01T06:00:00.000Z', error: 'http_502' },
    futures: { source: 'taifex-daily-report', status: 'stale', fetchedAt: '2026-12-01T06:00:00.000Z', error: 'TAIFEX HTTP 502' },
  };
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights({ final }) });
  const out = await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors', 'futures'] }, tpe(`${TODAY}T14:10:00`));
  assert.deepEqual([out.sectors.status, out.sectors.error, out.sectors.finalized, out.sectors.items.length], ['partial', 'http_502', false, 3]);
  assert.deepEqual([out.futures.status, out.futures.error, out.futures.finalized, out.futures.price], ['partial', 'TAIFEX HTTP 502', false, 42117]);
});

// ── 第 5 輪：收盤來源共用規則（寫入預算、已知集合、逐欄合併、到期合約 13:30 收盤）──────────

const CLOSE_RUNS = ['14:00', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30', '18:00', '18:30', '19:00', '19:30'];
const MI5_DAY = fixture('mi5mins-rwd-20261130-excerpt.json');
const FAILURES = [
  () => new Response('Bad Gateway', { status: 502 }),
  () => new Response(MIS_BLOCKED),
  () => new Response('Service Unavailable', { status: 503 }),
  () => { throw new Error('network down'); },
];
const closeDay = (extra = {}) => ({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30', calendar: { closed: false }, ...extra } });
const closeRun = (kv, hm, fetchImpl) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`2026-11-30T${hm}:00`), fetchImpl, sleep: async () => {} });
// MI_5MINS 一路發布到 until（含）為止的列。
const mi5Until = (until) => ({ ...MI5_DAY, data: MI5_DAY.data.filter((r) => r[0] <= until) });
const miIndexWithout = (...names) => ({ ...MI_INDEX, tables: MI_INDEX.tables.map((t) => ({ ...t, data: t.data.filter((r) => !names.includes(r[0])) })) });
const miIndexBlank = (name) => ({ ...MI_INDEX, tables: MI_INDEX.tables.map((t) => ({ ...t, data: t.data.map((r) => (r[0] === name ? [r[0], r[1], '', '', '', ''] : r)) })) });
const taifexWith = (pairs) => pairs.reduce((html, [from, to]) => html.replace(from, to), TAIFEX_CLOSE);
const NO_HIGH = ['>41305</td>', '>-</td>'];
const NO_CHANGE = [['<span class="red">▲1932</span>', '-'], ['<span class="red">▲4.91%</span>', '-']];

test('close write budget: every source failing in turn all day (502 / HTML / 503 / network) → no write until the 19:30 wrap-up', async () => {
  const kv = fakeKV(closeDay());
  let n = 0;
  const fetchImpl = async () => FAILURES[n++ % FAILURES.length]();
  const results = [];
  for (const hm of CLOSE_RUNS) results.push(await closeRun(kv, hm, fetchImpl));
  assert.ok(results.slice(0, -1).every((r) => r.wrote === false && r.deferred === true), 'failure reasons change every run but never trigger a write');
  assert.equal(results.at(-1).wrote, true);
  assert.equal(kv.puts.length, 1);
  const doc = kv.json('market-daily:2026-11-30');
  assert.equal(doc.closeWrites, 1);
  assert.ok(['twse', 'sectors', 'futures'].every((k) => doc.final[k].error && doc.final[k].status === 'stale'));
});

test('close write budget: failures and improving reports alternating all day → at most 3 writes, the last run saves the newest merge', async () => {
  const kv = fakeKV(closeDay());
  const plan = {
    // 每一輪各來源的回應：失敗、不完整報表、完整報表交錯
    '14:00': { mi5: mi5Until('10:20:05'), miIndex: 'fail', taifex: taifexWith([NO_HIGH]) },
    '15:00': { mi5: 'fail', miIndex: miIndexWithout('鋼鐵類指數'), taifex: 'fail' },
    '15:30': { mi5: mi5Until('13:25:05'), miIndex: 'fail', taifex: 'fail' },
    '16:00': { mi5: 'fail', miIndex: 'fail', taifex: taifexWith(NO_CHANGE) },
    '16:30': { mi5: mi5Until('13:29:55'), miIndex: miIndexBlank('食品類指數'), taifex: 'fail' },
    '17:00': { mi5: 'fail', miIndex: 'fail', taifex: 'fail' },
    '17:30': { mi5: 'fail', miIndex: 'fail', taifex: 'fail' },
    '18:00': { mi5: 'fail', miIndex: 'fail', taifex: 'fail' },
    '18:30': { mi5: 'fail', miIndex: 'fail', taifex: 'fail' },
    '19:00': { mi5: 'fail', miIndex: 'fail', taifex: 'fail' },
    '19:30': { mi5: mi5Until('13:29:55'), miIndex: miIndexBlank('食品類指數'), taifex: taifexWith(NO_CHANGE) },
  };
  let n = 0;
  let step;
  const fetchImpl = async (url) => {
    const fail = () => FAILURES[n++ % FAILURES.length]();
    if (url.includes('taifex')) return step.taifex === 'fail' ? fail() : new Response(step.taifex);
    if (url.includes('MI_INDEX')) return step.miIndex === 'fail' ? fail() : json(step.miIndex);
    return step.mi5 === 'fail' ? fail() : json(step.mi5);
  };
  const wrote = [];
  for (const hm of CLOSE_RUNS) {
    step = plan[hm];
    if ((await closeRun(kv, hm, fetchImpl)).wrote) wrote.push(hm);
  }
  assert.deepEqual(wrote, ['14:00', '15:00', '19:30'], 'two writes for new data, the third held for the wrap-up');
  assert.equal(kv.puts.length, 3);
  const doc = kv.json('market-daily:2026-11-30');
  assert.equal(doc.closeWrites, 3);
  assert.deepEqual([doc.final.twse.status, doc.final.twse.minutes.at(-1)[4], doc.final.twse.missing], ['partial', '13:29:55', ['close_row']]);
  assert.deepEqual([doc.final.futures.high, doc.final.futures.change, doc.final.futures.status], [41305, 1932, 'ok'], 'high and change each kept from whichever report had them');
  assert.equal(doc.final.sectors.status, 'ok');
  assert.equal(doc.final.sectors.items['半導體類指數'].close, 1415.66);

  // 預算用完後就算拿到完整報表也不再寫
  const full = closeServer();
  const after = await closeRun(kv, '19:45', full.fetchImpl);
  assert.deepEqual([after.wrote, after.deferred], [false, true]);
  assert.equal(kv.puts.length, 3);
});

test('close write budget: a run that finalizes everything may use the reserved last write; nothing is fetched afterwards', async () => {
  const kv = fakeKV(closeDay());
  const ready = { mi5: true, miIndex: false, taifex: false };
  const { calls, fetchImpl } = closeServer({
    miIndex: () => json(ready.miIndex ? MI_INDEX : NO_DATA),
    taifex: () => new Response(ready.taifex ? TAIFEX_CLOSE : TAIFEX_INTRADAY),
  });
  assert.equal((await closeRun(kv, '14:00', fetchImpl)).wrote, true);
  ready.miIndex = true;
  assert.equal((await closeRun(kv, '15:00', fetchImpl)).wrote, true);
  ready.taifex = true;
  const done = await closeRun(kv, '15:30', fetchImpl);
  assert.deepEqual([done.filled, done.wrote], [['futures'], true]);
  assert.equal(kv.json('market-daily:2026-11-30').closeWrites, 3);
  const before = calls.length;
  for (const hm of CLOSE_RUNS.slice(3)) assert.equal((await closeRun(kv, hm, fetchImpl)).skipped, 'already_filled');
  assert.equal(calls.length, before);
});

test('sectors close: rows are checked against the known set — a sector seen intraday but missing from MI_INDEX stays partial and is retried', async () => {
  const market = lastTickAtClose(await cachedMarket('13:30:20'));
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const env = { health_kv: kv };
  const day = TODAY.replace(/-/g, '');
  let body = { ...miIndexWithout('電子工業類指數'), date: day };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('taifex')) return new Response(TAIFEX_CLOSE);
    if (url.includes('MI_INDEX')) return json(body);
    return json(NO_DATA);
  };
  const run = (hm) => fillMarketClose(env, { now: () => tpe(`${TODAY}T${hm}:00`), fetchImpl, sleep: async () => {} });
  const r1 = await run('14:00');
  assert.deepEqual(r1.partial.sectors, ['電子工業類指數']);
  const stored = kv.json(`market-daily:${TODAY}`).final.sectors;
  assert.deepEqual([stored.status, stored.missing, stored.error], ['partial', ['電子工業類指數'], 'mi_index_incomplete:電子工業類指數']);
  const shown = (await readMarketSnapshot(env, { sections: ['sectors'] }, tpe(`${TODAY}T14:01:00`))).sectors;
  assert.deepEqual([shown.status, shown.finalized], ['partial', false]);
  assert.match(shown.finalReason, /電子工業類指數/);

  body = { ...MI_INDEX, date: day };
  const r2 = await run('15:00');
  assert.ok(r2.filled.includes('sectors'));
  assert.ok(calls.filter((u) => u.includes('MI_INDEX')).length === 2, 'the incomplete close was fetched again');
  const done = (await readMarketSnapshot(env, { sections: ['sectors'] }, tpe(`${TODAY}T15:01:00`))).sectors;
  // 盤中看過的三檔都定案；MI_INDEX 另有、盤中節錄沒有的類股缺開高低，所以整塊仍是 partial，但不再缺收盤列
  assert.deepEqual(done.items.filter((it) => it.code).map((it) => [it.name, it.status, it.finalized]), [
    ['水泥類指數', 'closed', true], ['電子工業類指數', 'closed', true], ['半導體類指數', 'closed', true],
  ]);
  assert.ok(done.items.filter((it) => !it.code).every((it) => !it.finalized && it.missing.join() === 'open,high,low'));
  assert.doesNotMatch(done.finalReason, /還缺/);
});

test('sectors close: the previous trading day\'s official list counts too — a sector no intraday minute saw is still required', async () => {
  const kv = fakeKV({
    ...closeDay(),
    'market-daily:2026-11-27': { v: 1, day: '2026-11-27', final: { sectors: { source: 'twse-mi-index', items: { 水泥類指數: { close: 120, change: 1, changePct: 0.8 }, 塑膠類指數: { close: 150, change: 1, changePct: 0.7 } } } } },
  });
  const { fetchImpl } = closeServer();
  const res = await closeRun(kv, '15:00', fetchImpl);
  assert.deepEqual(res.partial, { sectors: ['塑膠類指數'] });
  assert.equal(kv.json('market-daily:2026-11-30').final.sectors.status, 'partial');
});

test('per-field merge: two TAIFEX reports missing different fields → the high from the first and the change from the second both survive', async () => {
  const kv = fakeKV(closeDay());
  let report = taifexWith([NO_HIGH]);
  const { fetchImpl } = closeServer({ taifex: () => new Response(report) });
  const r1 = await closeRun(kv, '14:00', fetchImpl);
  assert.deepEqual(r1.partial, { futures: ['high'] });
  report = taifexWith(NO_CHANGE);
  const r2 = await closeRun(kv, '15:00', fetchImpl);
  assert.deepEqual([r2.filled, r2.wrote], [['futures'], true]);
  const f = kv.json('market-daily:2026-11-30').final.futures;
  assert.deepEqual([f.status, f.high, f.change, f.changePct, f.price, 'error' in f, 'missing' in f], ['ok', 41305, 1932, 4.91, 41282, false, false]);
});

test('per-field merge: MI_INDEX rows merge by name — a blank change keeps the earlier value, a missing row keeps the earlier row', async () => {
  const kv = fakeKV(closeDay());
  let body = miIndexBlank('半導體類指數');
  const { fetchImpl } = closeServer({ miIndex: () => json(body) });
  assert.deepEqual((await closeRun(kv, '14:00', fetchImpl)).partial, { sectors: ['半導體類指數'] });
  body = MI_INDEX;
  assert.ok((await closeRun(kv, '15:00', fetchImpl)).filled.includes('sectors'));
  const items = kv.json('market-daily:2026-11-30').final.sectors.items;
  assert.deepEqual(items['半導體類指數'], { close: 1415.66, change: 71.34, changePct: 5.31 });
  // 已定案就不再抓；直接驗證合併規則：新報表少了一列、另一列缺漲跌，舊值都留著
  const kv2 = fakeKV(closeDay({ final: { sectors: { source: 'twse-mi-index', status: 'partial', missing: ['食品類指數'], items: { ...items, 食品類指數: { close: 1885.6, change: null, changePct: null } } } } }));
  body = miIndexWithout('鋼鐵類指數');
  const res = await closeRun(kv2, '15:00', closeServer({ miIndex: () => json(body) }).fetchImpl);
  assert.ok(res.filled.includes('sectors'));
  const merged = kv2.json('market-daily:2026-11-30').final.sectors.items;
  assert.deepEqual([merged['鋼鐵類指數'].close, merged['食品類指數'].change], [113.95, -6.25]);
});

test('per-field merge: a MI_5MINS minute from an older report never overrides the newer source time; cells fill only from the same source second', async () => {
  const kv = fakeKV(closeDay());
  let body = MI5_DAY;
  const { fetchImpl } = closeServer({ miIndex: () => json(NO_DATA), taifex: () => new Response(TAIFEX_INTRADAY) });
  const mi5 = async (url) => (url.includes('MI_5MINS') ? json(body) : fetchImpl(url));
  // 先收到少了金額欄的完整報表，再收到停在 13:29:55 的舊報表：兩列都標 13:30，但 13:29:55 的金額不是收盤金額
  body = { ...MI5_DAY, data: MI5_DAY.data.map((r) => [...r.slice(0, 7), '']) };
  assert.deepEqual((await closeRun(kv, '14:00', mi5)).partial, { twse: ['cumValueMillion'] });
  body = mi5Until('13:29:55');
  assert.deepEqual((await closeRun(kv, '15:00', mi5)).partial, { twse: ['cumValueMillion'] }, 'still partial — keeps retrying');
  const f = kv.json('market-daily:2026-11-30').final.twse;
  assert.deepEqual([f.minutes.at(-1)[4], f.cumValueMillion, f.asOf, f.status], ['13:30:00', null, '2026-11-30T05:30:00.000Z', 'partial']);

  // 同一秒的列才互補：補上 13:30:00 有金額的報表就定案（寫入額度留給收盤收尾，19:30 落地）
  body = MI5_DAY;
  const r1530 = await closeRun(kv, '15:30', mi5);
  assert.deepEqual([r1530.filled.includes('twse'), r1530.cumValueMillion], [true, 995597]);
  await closeRun(kv, '19:30', mi5);
  const done = kv.json('market-daily:2026-11-30').final.twse;
  assert.deepEqual([done.minutes.at(-1)[4], done.cumValueMillion, done.status], ['13:30:00', 995597, 'ok']);
});

test('futures expiry: the expiring contract closes at 13:30 on its last trading day (third Wednesday, or the postponed day)', () => {
  assert.deepEqual([futuresSession('2026-12-16', '2026-12'), futuresSession('2026-12-16', '2027-01')], ['futures_last_day', 'futures']);
  assert.equal(futuresSession('2026-12-17', '2026-12'), 'futures_last_day', 'settlement postponed by a holiday: still trading after the nominal date');
  assert.deepEqual([futuresSession('2026-12-16'), futuresSession('2026-12-15'), futuresSession('2026-12-01', '2026-12')], ['futures_last_day', 'futures', 'futures']);
  assert.deepEqual([futuresCloseLabel('futures_last_day'), futuresCloseLabel('futures')], ['13:30', '13:45']);
});

test('futures expiry: on the last trading day the close, freshness and basis note follow 13:30, not 13:45', async () => {
  const SETTLE = '2026-12-16';
  const market = await cachedMarket('13:29:20');
  const futures = mergeFutures(null, parseMisFutures(futuresAt('13:29:00', { d: '20261216' }), SETTLE), null, tpe(`${SETTLE}T13:29:20`));
  const twse = { ...market.twse, asOf: tpe(`${SETTLE}T13:30:00`).toISOString() };
  const kv = fakeKV({
    [`intraday:${SETTLE}`]: { v: 1, day: SETTLE, bars: {}, market: { ...market, twse, tpex: twse, futures } },
    [`market-daily:${SETTLE}`]: { v: 1, day: SETTLE, calendar: { closed: false, source: 'twse' } },
  });
  const env = { health_kv: kv };
  const at = async (hm) => (await readMarketSnapshot(env, { sections: ['futures'] }, tpe(`${SETTLE}T${hm}:00`))).futures;
  const afterClose = await at('13:35');
  assert.deepEqual([afterClose.status, afterClose.finalized, afterClose.closeTime, afterClose.settlementDay], ['partial', false, '13:30', true], 'a normal 13:30 close, not a stall');
  assert.match(afterClose.finalReason, /期交所日報/);

  const fetchImpl = async (url) => {
    if (url.includes('taifex')) return new Response(TAIFEX_CLOSE);
    return json(NO_DATA);
  };
  await fillMarketClose(env, { now: () => tpe(`${SETTLE}T14:00:00`), fetchImpl, sleep: async () => {} });
  assert.equal(kv.json(`market-daily:${SETTLE}`).final.futures.asOf, '2026-12-16T05:30:00.000Z');
  const done = await at('14:01');
  assert.deepEqual([done.status, done.finalized, done.asOf, done.closeTime], ['closed', true, '2026-12-16T05:30:00.000Z', '13:30']);
  assert.match(done.basisNote, /到期合約最後交易日收盤（13:30）/);

  // 一般日照舊 13:45
  const normal = await readMarketSnapshot({ health_kv: fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: await cachedMarket('13:35:20') }, [`market-daily:${TODAY}`]: dailyWithWeights() }) }, { sections: ['futures'] }, tpe(`${TODAY}T13:35:30`));
  assert.equal(normal.futures.closeTime, '13:45');
});

// ── 第 6 輪：逐檔狀態照實際欄位來源 ─────────────────────────────

test('sectors close: an official row without change is recomputed from the official close, never paired with the intraday change; that item is partial', async () => {
  // 盤中最後一筆水泥 120.58（跌 0.5），官方收盤 121.5 卻缺漲跌：沿用盤中 -0.5 會跟收盤價方向相反
  const market = lastTickAtClose(await cachedMarket('13:44:20'));
  const sectors = {
    source: 'twse-mi-index', asOf: AT_CLOSE, fetchedAt: '2026-12-01T07:00:00.000Z', status: 'partial', missing: ['水泥類指數'],
    items: { 水泥類指數: { close: 121.5, change: null, changePct: null }, 電子工業類指數: { close: 2640, change: 76.3, changePct: 2.98 }, 半導體類指數: { close: 1460, change: 44.34, changePct: 3.13 } },
  };
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights({ final: { sectors } }) });
  const out = (await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe('2026-12-01T15:10:00'))).sectors;
  const cement = out.items[0];
  assert.deepEqual(
    [cement.status, cement.finalized, cement.source, cement.price, cement.prevClose, cement.change, cement.changePct],
    ['partial', false, 'twse-mi-index', 121.5, 121.08, 0.42, 0.35],
  );
  assert.deepEqual([cement.officialFields, cement.computed, cement.missing, cement.intraday.fields], [['price'], ['change', 'changePct'], ['change', 'changePct'], ['prevClose', 'open', 'high', 'low']]);
  assert.match(cement.note, /沒有change、changePct，用官方收盤價與昨收重算/);
  assert.deepEqual(out.items.slice(1).map((it) => [it.status, it.finalized]), [['closed', true], ['closed', true]]);
  assert.deepEqual([out.status, out.finalized], ['partial', false]);
  assert.match(out.finalReason, /水泥類指數 有欄位不是官方值或缺值/);
});

// ── 類股狀態表：所有路徑的組合 ─────────────────────────────
// MIS fixture 有 t01 水泥、t13 電子工業、t24 半導體；官方 MI_INDEX fixture 有水泥、鋼鐵、電子工業、半導體、綠能環保、食品。
// 每一分鐘用代碼描述：ok 正常、okNoName 有價沒名稱、noPrice 缺價、noName 缺價又沒名稱、absent 整列沒回；batchFail 是整批抓取失敗。

const SECTOR_ROW = Object.fromEntries(MIS.msgArray.filter((r) => /^t\d\d$/.test(r?.c) && r.c !== 't00').map((r) => [r.c, r]));
function misMinute(spec, hms) {
  const tlong = String(tpe(`${TODAY}T${hms}`).getTime());
  const rows = [];
  for (const [code, kind] of Object.entries(spec)) {
    if (kind === 'absent') continue;
    const base = { ...SECTOR_ROW[code], tlong, t: hms };
    rows.push(kind === 'ok' ? base : kind === 'okNoName' ? { ...base, n: '' } : kind === 'noPrice' ? { ...base, z: '-' } : { ...base, z: '-', n: '' });
  }
  return { ...MIS, msgArray: [...MIS.msgArray.filter((r) => !/^t(0[1-9]|[1-3]\d)$/.test(r?.c || '')), ...rows] };
}
const officialOf = (names) => ({ ...MI_INDEX, date: '20261201', tables: MI_INDEX.tables.map((t) => ({ ...t, data: t.data.filter((r) => !/類指數$/.test(r[0]) || names.includes(r[0])) })) });
const ALL_OFFICIAL = ['水泥類指數', '鋼鐵類指數', '電子工業類指數', '半導體類指數', '綠能環保類指數', '食品類指數'];
const PREV_DAY = '2026-11-30';
const prevDaily = (names, sectorNames) => ({
  v: 1, day: PREV_DAY, calendar: { closed: false },
  final: { sectors: { source: 'twse-mi-index', status: 'ok', items: Object.fromEntries(names.map((n) => [n, { close: 100, change: 1, changePct: 1 }])) } },
  ...(sectorNames ? { sectorNames } : {}),
});

const SECTOR_CASES = [
  {
    name: '全缺價 → 部分恢復但 t13 漏列 → 完全恢復（整批失敗也保留逐檔錯誤與名稱）',
    minutes: [
      { spec: { t01: 'noPrice', t13: 'noPrice', t24: 'noPrice' }, status: 'stale', items: [], errors: { t01: 'mis_missing_fields:price', t13: 'mis_missing_fields:price', t24: 'mis_missing_fields:price' }, read: 'stale' },
      { spec: { t01: 'ok', t13: 'absent', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_row' }, read: 'partial', names: { t13: '電子工業類指數' } },
      { spec: { t01: 'ok', t13: 'ok', t24: 'ok' }, status: 'ok', items: ['t01', 't13', 't24'], errors: null, read: 'ok' },
    ],
  },
  {
    name: '首次部分缺價 → 整批失敗 → 又缺價 → 恢復；錯誤只在該代碼解析成功時清掉',
    minutes: [
      { spec: { t01: 'ok', t13: 'noPrice', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' }, read: 'partial' },
      { batchFail: 'http_503', status: 'stale', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } },
      { spec: { t01: 'ok', t13: 'absent', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_row' } },
      { spec: { t01: 'ok', t13: 'noPrice', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } },
      { spec: { t01: 'ok', t13: 'ok', t24: 'ok' }, status: 'ok', items: ['t01', 't13', 't24'], errors: null, read: 'ok' },
    ],
  },
  {
    name: '有值之後漏列：保留舊值、該檔帶錯誤，恢復後清掉',
    minutes: [
      { spec: { t01: 'ok', t13: 'ok', t24: 'ok' }, status: 'ok', items: ['t01', 't13', 't24'], errors: null },
      { spec: { t01: 'ok', t13: 'absent', t24: 'ok' }, status: 'partial', items: ['t01', 't13', 't24'], errors: null, itemError: { t13: 'mis_missing_row' }, read: 'partial' },
      { spec: { t01: 'ok', t13: 'ok', t24: 'ok' }, status: 'ok', items: ['t01', 't13', 't24'], errors: null },
    ],
  },
  {
    name: '前日完整清單（舊資料沒有代碼對照）＋今日 t13 無名稱失敗：無法確認 t13 是哪一列，官方完整也維持缺 t13',
    minutes: [{ spec: { t01: 'ok', t13: 'noName', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } }],
    prev: prevDaily(ALL_OFFICIAL), official: ALL_OFFICIAL, gaps: ['t13'],
  },
  {
    name: '前日完整清單附代碼對照＋今日 t13 無名稱失敗：對照補回名稱，官方漏電子工業就列名稱',
    minutes: [{ spec: { t01: 'ok', t13: 'noName', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } }],
    prev: prevDaily(ALL_OFFICIAL, { t01: '水泥類指數', t13: '電子工業類指數', t24: '半導體類指數' }),
    official: ALL_OFFICIAL.filter((n) => n !== '電子工業類指數'), gaps: ['電子工業類指數'],
  },
  {
    name: '前日完整清單＋今日 t13 無名稱失敗，官方只剩盤中兩檔：前日的名稱與 t13 都缺',
    minutes: [{ spec: { t01: 'ok', t13: 'noName', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } }],
    prev: prevDaily(ALL_OFFICIAL), official: ['水泥類指數', '半導體類指數'],
    gaps: ['鋼鐵類指數', '電子工業類指數', '綠能環保類指數', '食品類指數', 't13'],
  },
  {
    name: '無前日清單＋官方漏列：只失敗過、有名稱的 t13 仍要有收盤列',
    minutes: [{ spec: { t01: 'ok', t13: 'noPrice', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } }],
    official: ['水泥類指數', '半導體類指數'], gaps: ['電子工業類指數'],
  },
  {
    name: '無前日清單＋官方漏列：無名稱的 t13 沒有多出來的列可抵',
    minutes: [{ spec: { t01: 'ok', t13: 'noName', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } }],
    official: ['水泥類指數', '半導體類指數'], gaps: ['t13'],
  },
  {
    name: '無前日清單＋官方完整：多出來的列不能抵無名稱的 t13',
    minutes: [{ spec: { t01: 'ok', t13: 'noName', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } }],
    official: ALL_OFFICIAL, gaps: ['t13'],
  },
  {
    name: '無前日清單＋官方漏電子工業但含鋼鐵等其他類股：其他類股的列抵不掉 t13',
    minutes: [{ spec: { t01: 'ok', t13: 'noName', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_fields:price' } }],
    official: ALL_OFFICIAL.filter((n) => n !== '電子工業類指數'), gaps: ['t13'], retry: true,
  },
  {
    name: '有值但 MIS 從沒給名稱的 t13：收盤對不到官方名稱，照樣列出盤中值並維持缺 t13',
    minutes: [{ spec: { t01: 'ok', t13: 'okNoName', t24: 'ok' }, status: 'ok', items: ['t01', 't13', 't24'], errors: null }],
    official: ALL_OFFICIAL, gaps: ['t13'], closedCodes: ['t01', 't13', 't24'],
  },
  {
    name: '全缺價後部分恢復但漏列，收盤官方漏電子工業：收盤仍判缺',
    minutes: [
      { spec: { t01: 'noPrice', t13: 'noPrice', t24: 'noPrice' }, status: 'stale', items: [], errors: { t01: 'mis_missing_fields:price', t13: 'mis_missing_fields:price', t24: 'mis_missing_fields:price' } },
      { spec: { t01: 'ok', t13: 'absent', t24: 'ok' }, status: 'partial', items: ['t01', 't24'], errors: { t13: 'mis_missing_row' } },
    ],
    prev: prevDaily(ALL_OFFICIAL), official: ALL_OFFICIAL.filter((n) => n !== '電子工業類指數'), gaps: ['電子工業類指數'],
  },
];

for (const c of SECTOR_CASES) {
  test(`sector table: ${c.name}`, async () => {
    let block = null;
    for (const [i, m] of c.minutes.entries()) {
      const hms = `10:${String(51 + i).padStart(2, '0')}:05`;
      const parsed = m.batchFail ? { error: m.batchFail } : parseMisSectors(misMinute(m.spec, hms), TODAY);
      block = mergeSectors(block, parsed, tpe(`${TODAY}T${hms}`));
      const step = `${c.name} #${i + 1}`;
      assert.equal(block.status, m.status, step);
      assert.deepEqual(sectorItems(block).map((it) => it.code), m.items, step);
      assert.deepEqual(sectorErrors(block), m.errors, step);
      for (const [code, err] of Object.entries(m.itemError || {})) assert.equal(sectorItems(block).find((it) => it.code === code).error, err, step);
      for (const [code, name] of Object.entries(m.names || {})) assert.equal(block.codes[code].name, name, `${step}: name kept`);
      if (m.read) {
        const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { sectors: block } }, [`market-daily:${TODAY}`]: dailyWithWeights() });
        const out = (await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe(`${TODAY}T${hms.slice(0, 5)}:30`))).sectors;
        assert.equal(out.status, m.read, `${step}: read`);
        if (m.read === 'partial' && m.errors) assert.deepEqual(out.itemErrors, m.errors, `${step}: read itemErrors`);
      }
    }
    if (!c.official) return;

    // 收盤：盤中最後一筆挪到 13:30，fillMarketClose 對官方報表；MI_5MINS 沒資料、期交所失敗不影響類股
    const market = withSectorValues({ sectors: block }, (v) => ({ ...v, asOf: AT_CLOSE }));
    const kv = fakeKV({
      [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market },
      [`market-daily:${TODAY}`]: dailyWithWeights(),
      ...(c.prev ? { [`market-daily:${PREV_DAY}`]: c.prev } : {}),
    });
    const report = officialOf(c.official);
    const fetchImpl = async (url) => (url.includes('MI_INDEX') ? json(report) : url.includes('MI_5MINS') ? json(NO_DATA) : new Response('x', { status: 502 }));
    const r = await fillMarketClose({ health_kv: kv }, { now: () => tpe(`${TODAY}T14:00:00`), fetchImpl, sleep: async () => {} });
    const final = kv.json(`market-daily:${TODAY}`).final.sectors;
    if (c.gaps.length) {
      assert.deepEqual(r.partial?.sectors, c.gaps, c.name);
      assert.deepEqual([final.status, final.missing], ['partial', c.gaps], c.name);
    } else {
      assert.ok(r.filled?.includes('sectors'), c.name);
      assert.equal(final.status, 'ok', c.name);
    }
    // 今天的代碼→名稱跟著同一次寫入落地，隔天才對得回代碼
    assert.deepEqual(kv.json(`market-daily:${TODAY}`).sectorNames, Object.fromEntries(Object.entries(block.codes).filter(([, e]) => e.name).map(([code, e]) => [code, e.name])), c.name);
    // 讀取端用今天的名冊再對一次：有缺就不能 finalized
    const out = (await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe(`${TODAY}T15:10:00`))).sectors;
    if (c.gaps.length) assert.equal(out.finalized, false, c.name);
    for (const code of c.closedCodes || []) assert.ok(out.items.some((it) => it.code === code), `${c.name}: ${code} listed after the close`);
    for (const gap of c.gaps) assert.ok(out.finalReason.includes(gap), `${c.name}: ${gap} named in finalReason`);
    if (c.retry) {
      // 缺口沒消失：下一輪收盤排程照樣再打 MI_INDEX
      let fetched = 0;
      const again = await fillMarketClose({ health_kv: kv }, { now: () => tpe(`${TODAY}T15:00:00`), fetchImpl: async (url) => { if (url.includes('MI_INDEX')) fetched++; return fetchImpl(url); }, sleep: async () => {} });
      assert.equal(fetched, 1, `${c.name}: MI_INDEX fetched again`);
      assert.deepEqual(again.partial?.sectors, c.gaps, c.name);
    }
  });
}

test('sector table: the roster merges codes and names in one place and never counts a sector twice', () => {
  const block = mergeSectors(null, parseMisSectors(misMinute({ t01: 'ok', t13: 'noName', t24: 'ok' }, '10:51:05'), TODAY), tpe(`${TODAY}T10:51:05`));
  // 無對照：前日名稱各算一檔，t13 只有代碼
  assert.deepEqual(sectorRoster(block, { names: ['水泥類指數', '電子工業類指數'] }), [
    { code: 't01', name: '水泥類指數' }, { code: 't13', name: null }, { code: 't24', name: '半導體類指數' }, { code: null, name: '電子工業類指數' },
  ]);
  // 有對照：電子工業併回 t13，不再另列
  assert.deepEqual(sectorRoster(block, { names: ['水泥類指數', '電子工業類指數', '電子工業類指數'], codes: { t13: '電子工業類指數' } }), [
    { code: 't01', name: '水泥類指數' }, { code: 't13', name: '電子工業類指數' }, { code: 't24', name: '半導體類指數' },
  ]);
  // 前一日有、今天沒出現的代碼，照對照帶代碼加入
  assert.deepEqual(sectorRoster(block, { names: ['鋼鐵類指數'], codes: { t10: '鋼鐵類指數' } }).map((r) => [r.code, r.name]), [
    ['t01', '水泥類指數'], ['t10', '鋼鐵類指數'], ['t13', null], ['t24', '半導體類指數'],
  ]);
  // 無名稱代碼只有確認過的對照才能消掉；官方有哪些列、多幾列都不算數
  const row = { close: 1, change: 0, changePct: 0 };
  const items = { 水泥類指數: row, 半導體類指數: row, 電子工業類指數: row };
  assert.deepEqual(sectorGaps(items, sectorRoster(block, { names: ['電子工業類指數'] })), ['t13']);
  assert.deepEqual(sectorGaps(items, sectorRoster(block, { names: ['電子工業類指數'], codes: { t13: '電子工業類指數' } })), []);
  const { 電子工業類指數: _, ...twoRows } = items;
  assert.deepEqual(sectorGaps(twoRows, sectorRoster(block)), ['t13']);
});

test('sector gaps: other sectors\' rows in the official report never stand in for an unnamed code (more gaps rather than fewer)', () => {
  // Codex 重現：t13 盤中無名稱、也沒成功值；官方漏電子工業，卻多了鋼鐵等列
  const block = mergeSectors(null, parseMisSectors(misMinute({ t01: 'ok', t13: 'noName', t24: 'ok' }, '13:30:05'), TODAY), tpe(`${TODAY}T13:30:05`));
  const row = { close: 1, change: 0, changePct: 0 };
  const official = { 水泥類指數: row, 半導體類指數: row, 鋼鐵類指數: row, 航運類指數: row };
  assert.deepEqual(sectorGaps(official, sectorRoster(block)), ['t13']);
  // 前一日只有名稱、沒有代碼對照：不能認定 t13 就是電子工業，兩邊都列缺
  assert.deepEqual(sectorGaps(official, sectorRoster(block, { names: ['電子工業類指數'] })), ['電子工業類指數', 't13']);

});

test('after the close: an item that kept an old value with an error is never stale — closed with its error kept, partial only when incomplete', async () => {
  const market = lastTickAtClose(await cachedMarket('13:44:20'));
  const { sectors } = withSectors(market, (e, code) => (code === 't13' ? { ...e, error: 'mis_missing_row' } : e));
  const weights = { ...market.weights, items: market.weights.items.map((it) => (it.code === '2317' ? { ...it, error: 'no_trade_price' } : it)) };
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { ...market, sectors, weights } }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors', 'weights'] }, tpe('2026-12-01T14:10:00'));
  // 類股沒有官方值：每一檔都是盤中最後一筆（未定案 → partial），抓取失敗的那一檔照附 error，不是 stale
  assert.deepEqual(out.sectors.items.map((it) => [it.code, it.status, it.finalized, it.error]), [['t01', 'partial', false, undefined], ['t13', 'partial', false, 'mis_missing_row'], ['t24', 'partial', false, undefined]]);
  // 權值股：2317 保留舊價、算得出點數 → closed 帶 error，代碼列在 errorCodes；整塊 closed
  const w2317 = out.weights.items.find((it) => it.code === '2317');
  assert.deepEqual([w2317.status, w2317.error, w2317.points != null], ['closed', 'no_trade_price', true]);
  assert.deepEqual([out.weights.status, out.weights.staleCodes, out.weights.errorCodes], ['closed', undefined, ['2317']]);
  assert.ok(out.weights.items.every((it) => it.status === 'closed'));

  // 收盤後拿到官方值：盤中那一檔抓取失敗，開高低是更早的值，不算定案
  const final = { sectors: { source: 'twse-mi-index', asOf: AT_CLOSE, fetchedAt: '2026-12-01T07:00:00.000Z', status: 'ok', items: { 水泥類指數: { close: 120.9, change: -0.18, changePct: -0.15 }, 電子工業類指數: { close: 2640, change: 76.3, changePct: 2.98 }, 半導體類指數: { close: 1460, change: 44.34, changePct: 3.13 } } } };
  const kv2 = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { ...market, sectors } }, [`market-daily:${TODAY}`]: dailyWithWeights({ final }) });
  const filled = (await readMarketSnapshot({ health_kv: kv2 }, { sections: ['sectors'] }, tpe('2026-12-01T15:10:00'))).sectors;
  const elec = filled.items.find((it) => it.code === 't13');
  assert.deepEqual([elec.status, elec.finalized, elec.price], ['partial', false, 2640]);
  assert.match(elec.note, /mis_missing_row/);
  assert.deepEqual([filled.status, filled.finalized], ['partial', false]);
});

test('weights: the per-stock error says what is actually missing (row, trade price, or previous close)', () => {
  const stocks = parseMisStocks(MIS, TODAY, BASIS.pool.map((p) => p.code));
  const twse = twseAt('10:51:20');
  const w = mergeWeights(null, { basis: BASIS, stocks: { ...stocks, 2454: { ...stocks['2454'], prevClose: null }, 2317: { ...stocks['2317'], price: null }, 2308: undefined } }, twse, tpe('2026-12-01T10:51:20'));
  const by = Object.fromEntries(w.items.map((it) => [it.code, it]));
  assert.deepEqual([by['2454'].error, by['2454'].price > 0, by['2454'].points], ['mis_missing_fields:prevClose', true, null]);
  assert.deepEqual([by['2317'].error, by['2317'].price], ['no_trade_price', null]);
  assert.deepEqual([by['2308'].error, by['2308'].price], ['mis_missing_row', null]);
  assert.equal(by['2330'].error, undefined);
});

test('weights after the close: the last minutes failed and older estimates were kept → closed with the error, not stale', async () => {
  const market = await cachedMarket('13:44:20');
  const weights = { ...market.weights, status: 'stale', error: 'index_stale' };
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { ...market, weights } }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const out = (await readMarketSnapshot({ health_kv: kv }, { sections: ['weights'] }, tpe('2026-12-01T14:10:00'))).weights;
  assert.deepEqual([out.status, out.error], ['closed', 'index_stale']);
  assert.ok(out.items.every((it) => it.status === 'closed'));
  // 同一份快取在盤中（13:20）就是 stale
  const live = (await readMarketSnapshot({ health_kv: kv }, { sections: ['weights'] }, tpe('2026-12-01T13:20:00'))).weights;
  assert.deepEqual([live.status, live.error], ['stale', 'index_stale']);
});

// ── 第 11 輪：期貨兩份快取比來源時間、類股名冊共用一份、status 一律由同一個函式決定 ──────────

test('futures: an 08:59 pre-open write landing after the 09:00 intraday write — the 09:01 merge and the reader keep its prevSettle/high/low', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights({ prev5: { twse: { status: 'ok', comparisonDays: 5, days: [] }, tpex: {} } }) });
  const env = { health_kv: kv };
  const gappy = (t, z) => parseMisFutures(futuresAt(t, { z, y: '-', h: '-', l: '-' }), TODAY);
  const record = (hms, futures) => recordIntradayMinute(env, {
    now: () => tpe(`${TODAY}T${hms}`), marketClosed: async () => false, scanSymbols: async () => [], priceCard: async () => {},
    fetchQuotes: quoteAt(tpe(`${TODAY}T${hms}`).toISOString()), fetchMarket: async () => minuteParsed(futures),
    prepareMarket: () => ensureMarketDaily(env, { now: () => tpe(`${TODAY}T${hms}`), marketClosedStatus: async () => OPEN, fetchImpl: async () => new Response('x', { status: 502 }) }),
  });
  // 09:00 盤中第一筆缺昨結算與高低，那時還沒有盤前快取
  await record('09:00:05', gappy('09:00:02', '42100'));
  const first = kv.json(`intraday:${TODAY}`).market.futures;
  assert.deepEqual([first.price, first.prevSettle, first.high, first.low], [42100, null, null, null]);
  // 08:59 那格的盤前寫入晚到（09:00:40 才落地），帶著完整的昨結算與高低
  await runPreOpen(env, {
    now: () => tpe(`${TODAY}T08:59:00`), marketClosedStatus: async () => OPEN, sleep: async () => {},
    fetchImpl: async () => new Response('x', { status: 502 }),
    fetchPreOpen: async () => ({ twse: { error: 'no_trial_price' }, tpex: { error: 'no_trial_price' } }),
    fetchPreOpenFutures: async (day) => parseMisFutures(futuresAt('08:59:00', { z: '42059' }), day),
  });
  const cached = kv.json(`market-daily:${TODAY}`).preOpen.futures;
  assert.deepEqual([cached.asOf, cached.prevSettle > 0, cached.high > 0, cached.low > 0], ['2026-12-01T00:59:00.000Z', true, true, true]);

  // 讀取端（09:00:50，下一次盤中寫入之前）：盤中 09:00 較新為基底，缺的三欄用盤前補，不顯示成 null
  const read = async (hms) => (await readMarketSnapshot(env, { sections: ['futures'] }, tpe(`${TODAY}T${hms}`))).futures;
  const between = await read('09:00:50');
  assert.deepEqual([between.price, between.prevSettle, between.high, between.low], [42100, cached.prevSettle, cached.high, cached.low]);
  assert.deepEqual([between.status, between.missing], ['partial', ['prevSettle', 'high', 'low']]);
  assert.equal(between.change, Math.round((42100 - cached.prevSettle) * 100) / 100, 'change recomputed from the filled prevSettle');

  // 09:01 又是缺欄的回應：寫入端同樣先比兩份快取的來源時間，再缺欄保留 → 不會變成 null
  await record('09:01:05', gappy('09:01:00', '42110'));
  const next = kv.json(`intraday:${TODAY}`).market.futures;
  assert.deepEqual([next.price, next.prevSettle, next.high, next.low], [42110, cached.prevSettle, cached.high, cached.low]);
  assert.deepEqual([next.status, next.missing], ['partial', ['prevSettle', 'high', 'low']]);
  const shown = await read('09:01:20');
  assert.deepEqual([shown.price, shown.prevSettle, shown.high, shown.low, shown.status], [42110, cached.prevSettle, cached.high, cached.low, 'partial']);
});

test('futures: whichever cache landed first, the newer source time is the base (pickFutures on both the writer and the reader)', async () => {
  const at = (t, row = {}) => mergeFutures(null, parseMisFutures(futuresAt(t, row), TODAY), { error: 'pre_open' }, tpe(`${TODAY}T${t}`));
  const older = at('08:58:00', { z: '42050' });
  const newer = at('09:00:30', { z: '42090', h: '-', l: '-' });
  // 盤前較新：以盤前為基底；盤中較新：以盤中為基底，缺的高低用另一份補
  const preNewer = pickFutures(older, { ...newer });
  assert.deepEqual([preNewer.fromCached, preNewer.block.price], [true, 42090]);
  assert.deepEqual([preNewer.block.high, preNewer.block.low, preNewer.block.missing], [older.high, older.low, ['high', 'low']]);
  const intradayNewer = pickFutures(newer, older);
  assert.deepEqual([intradayNewer.fromCached, intradayNewer.block.price, intradayNewer.block.high], [false, 42090, older.high]);
  // 換月（合約不同）不互補
  const otherContract = { ...older, contract: 'TX016', contractMonth: '2027-01' };
  assert.equal(pickFutures(newer, otherContract).block.high, null);
  // 一份沒有價格：用有價格的那一份
  assert.equal(pickFutures({ error: 'http_502' }, older).block.price, 42050);
  assert.deepEqual(pickFutures({ error: 'http_502' }, null).block, { error: 'http_502' });
});

test('sectors: the roster saved by the close fill is the one the reader uses — no duplicate t13/電子工業, no "will retry" after it is finalized', async () => {
  // Codex 重現：今天 t13 有值但 MIS 沒給名稱；前一日存了 t13 → 電子工業類指數 的對照，官方報表完整
  const block = mergeSectors(null, parseMisSectors(misMinute({ t01: 'ok', t13: 'okNoName', t24: 'ok' }, '13:30:05'), TODAY), tpe(`${TODAY}T13:30:05`));
  const market = withSectorValues({ sectors: block }, (v) => ({ ...v, asOf: AT_CLOSE }));
  const prevNames = ['水泥類指數', '電子工業類指數', '半導體類指數'];
  const kv = fakeKV({
    [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market },
    [`market-daily:${TODAY}`]: dailyWithWeights(),
    [`market-daily:${PREV_DAY}`]: prevDaily(prevNames, { t01: '水泥類指數', t13: '電子工業類指數', t24: '半導體類指數' }),
  });
  const report = officialOf(prevNames);
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return url.includes('MI_INDEX') ? json(report) : url.includes('MI_5MINS') ? json(NO_DATA) : new Response('x', { status: 502 }); };
  const r = await fillMarketClose({ health_kv: kv }, { now: () => tpe(`${TODAY}T14:00:00`), fetchImpl, sleep: async () => {} });
  assert.ok(r.filled?.includes('sectors'), 'the fill finalizes sectors with the previous day\'s code map');
  const doc = kv.json(`market-daily:${TODAY}`);
  assert.deepEqual(doc.sectorRoster, [{ code: 't01', name: '水泥類指數' }, { code: 't13', name: '電子工業類指數' }, { code: 't24', name: '半導體類指數' }]);

  // 補抓定案後的讀取：同一份名冊 → t13 就是電子工業，只列一次，用官方收盤
  const out = (await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe(`${TODAY}T14:10:00`))).sectors;
  assert.deepEqual(out.items.map((it) => [it.code, it.name, it.source]), [
    ['t01', '水泥類指數', 'twse-mi-index'], ['t13', '電子工業類指數', 'twse-mi-index'], ['t24', '半導體類指數', 'twse-mi-index'],
  ]);
  assert.ok(!/還缺|排程會再補/.test(out.finalReason || ''), `reader must not claim missing rows: ${out.finalReason}`);
  // 排程那邊也確實不再打 MI_INDEX
  calls.length = 0;
  await fillMarketClose({ health_kv: kv }, { now: () => tpe(`${TODAY}T15:00:00`), fetchImpl, sleep: async () => {} });
  assert.ok(!calls.some((u) => u.includes('MI_INDEX')), 'sectors are not fetched again');
});

test('sectors / futures: after the 19:30 wrap-up an incomplete close report no longer says the schedule will retry', async () => {
  const block = mergeSectors(null, parseMisSectors(misMinute({ t01: 'ok', t13: 'ok', t24: 'ok' }, '13:30:05'), TODAY), tpe(`${TODAY}T13:30:05`));
  const market = withSectorValues({ sectors: block }, (v) => ({ ...v, asOf: AT_CLOSE }));
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const report = officialOf(['水泥類指數', '半導體類指數']);
  const fetchImpl = async (url) => (url.includes('MI_INDEX') ? json(report) : url.includes('MI_5MINS') ? json(NO_DATA) : new Response('x', { status: 502 }));
  await fillMarketClose({ health_kv: kv }, { now: () => tpe(`${TODAY}T19:30:00`), fetchImpl, sleep: async () => {} });
  const read = async (hm) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['sectors'] }, tpe(`${TODAY}T${hm}:00`))).sectors;
  assert.match((await read('19:00')).finalReason, /還缺 電子工業類指數.*排程會再補/);
  const late = await read('19:45');
  assert.match(late.finalReason, /還缺 電子工業類指數.*收盤補抓已結束/);
  assert.ok(!late.finalReason.includes('排程會再補'));
});

test('weights outside the session: a failed last fetch and per-stock errors are closed with error; a stock with no price makes it partial', async () => {
  const market = await cachedMarket('13:29:20');
  const items = market.weights.items.map((it) => (it.code === '2317' ? { ...it, error: 'no_trade_price' } : it.code === '2308' ? { ...it, price: null, changePct: null, points: null, error: 'mis_missing_row' } : it));
  const weights = { ...market.weights, status: 'stale', error: 'http_502', items };
  const kv = fakeKV({ [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market: { ...market, weights } }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const read = async (hms) => (await readMarketSnapshot({ health_kv: kv }, { sections: ['weights'] }, tpe(`${TODAY}T${hms}`))).weights;
  const after = await read('14:10:00');
  const by = Object.fromEntries(after.items.map((it) => [it.code, it]));
  assert.deepEqual([after.status, after.error, after.errorCodes, after.staleCodes], ['partial', 'http_502', ['2317', '2308'], undefined]);
  assert.deepEqual([by['2317'].status, by['2317'].error], ['closed', 'no_trade_price']);
  assert.deepEqual([by['2308'].status, by['2308'].error], ['partial', 'mis_missing_row']);
  assert.ok(after.items.every((it) => it.status !== 'stale'));
  // 同一份快取在盤中：整塊與逐檔 stale
  const live = await read('13:29:40');
  assert.deepEqual([live.status, live.error], ['stale', 'http_502']);
  // 前一交易日的權值股：盤外帶 no_data_today，那份資料自己的 http_502 改列 lastFetchError（跟指數一樣），逐檔也不是 stale
  const kvPast = fakeKV({ 'intraday:2026-11-30': { v: 1, day: '2026-11-30', bars: {}, market: { ...market, weights } }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const past = (await readMarketSnapshot({ health_kv: kvPast }, { sections: ['weights'] }, tpe(`${TODAY}T14:10:00`))).weights;
  assert.deepEqual([past.day, past.status, past.error, past.lastFetchError], ['2026-11-30', 'partial', 'no_data_today', 'http_502']);
  assert.ok(past.items.every((it) => it.status !== 'stale'));
});

test('status literals: the reader decides stale in exactly one place', () => {
  const src = readFileSync(new URL('../functions/market-snapshot.js', import.meta.url), 'utf8');
  const reader = src.slice(src.indexOf('// ── 讀取（MCP 工具；只讀 KV）'));
  // 讀取端只有 statusFor 回 "stale"；另一處是 rollupItems 在每一檔（都由 statusFor 判定）全是 stale 時的彙總。
  // 其餘出現的 "stale" 只是比對 statusFor 的結果。
  const assigns = [...reader.matchAll(/(?:status:\s*|return\s+|\?\s*|:\s*)"stale"/g)].map((m) => m[0]);
  assert.deepEqual(assigns, ['return "stale"', 'status: "stale"']);
  assert.match(reader, /staleCodes\.length === marked\.length\) return \{ status: "stale"/);
  assert.ok(!/isLiveSession\([^)]*\)\s*\?\s*"stale"/.test(src));
});

// ── 第 12 輪：類股／權值股／期貨沒有今天的值時，跟指數一樣帶當天收盤補抓的失敗 ─────────

const FILL_AT = tpe(`${TODAY}T19:30:00`).toISOString();
const fill502 = (kv) => fillMarketClose({ health_kv: kv }, { now: () => tpe(`${TODAY}T19:30:00`), fetchImpl: async () => new Response('bad gateway', { status: 502 }), sleep: async () => {} });

test('close fill 502 at 19:30 with no cache at all: sectors and futures carry closeFillError/At like the index, not just no_data_today', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights() });
  const res = await fill502(kv);
  assert.deepEqual([res.errors.sectors, res.errors.futures, res.wrote], ['http_502', 'TAIFEX HTTP 502', true]);
  const out = await readMarketSnapshot({ health_kv: kv }, {}, tpe(`${TODAY}T19:31:00`));
  for (const k of ['sectors', 'futures']) {
    const b = out[k];
    assert.deepEqual([b.day, b.reason, b.error, b.closeFillError, b.closeFillErrorAt], [null, 'no_cached_data', 'no_data_today', res.errors[k], FILL_AT], k);
  }
  // 權值股沒有收盤來源：沒有 closeFillError，主因照樣是 no_data_today
  assert.deepEqual([out.weights.error, 'closeFillError' in out.weights], ['no_data_today', false]);
});

test('close fill 502 at 19:30 with only yesterday\'s cache: sectors and futures fall back to 11/30 and keep today\'s close fill failure and time', async () => {
  const market = await cachedMarket();
  const yesterday = '2026-11-30';
  const kv = fakeKV({ [`intraday:${yesterday}`]: { v: 1, day: yesterday, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  const { errors } = await fill502(kv);
  const out = await readMarketSnapshot({ health_kv: kv }, {}, tpe(`${TODAY}T19:31:00`));
  assert.deepEqual([out.index.twse.day, out.index.twse.error, out.index.twse.closeFillError, out.index.twse.closeFillErrorAt], [yesterday, 'no_data_today', 'http_502', FILL_AT]);
  for (const k of ['sectors', 'futures']) {
    const b = out[k];
    assert.deepEqual([b.day, b.error, b.closeFillError, b.closeFillErrorAt], [yesterday, 'no_data_today', errors[k], FILL_AT], k);
  }
  // 時段內退回前一日：stale，今天 MIS 的失敗是主因，收盤補抓的失敗仍另列（期貨 13:45 前還在時段內）
  const kv2 = fakeKV({ [`intraday:${yesterday}`]: { v: 1, day: yesterday, bars: {}, market }, [`market-daily:${TODAY}`]: dailyWithWeights({ final: { futures: { source: 'taifex', status: 'stale', fetchedAt: FILL_AT, error: 'http_502' } } }) });
  kv2.data.set(`intraday:${TODAY}`, JSON.stringify({ v: 1, day: TODAY, bars: {}, market: mergeMarket(null, failedMinute('timeout'), tpe(`${TODAY}T13:40:00`)) }));
  const live = (await readMarketSnapshot({ health_kv: kv2 }, { sections: ['futures'] }, tpe(`${TODAY}T13:40:30`))).futures;
  assert.deepEqual([live.day, live.status, live.error, live.closeFillError, live.closeFillErrorAt], [yesterday, 'stale', 'timeout', 'http_502', FILL_AT]);
});

test('fallback block with its own last-fetch error: today\'s reason takes error, the block\'s own failure moves to lastFetchError (same rule as the index)', async () => {
  const market = await cachedMarket();
  const yesterday = '2026-11-30';
  const failedAt = tpe(`${yesterday}T13:29:20`).toISOString();
  const futures = { ...market.futures, error: 'http_429', fetchedAt: failedAt };
  const kv = fakeKV({ [`intraday:${yesterday}`]: { v: 1, day: yesterday, bars: {}, market: { ...market, futures } }, [`market-daily:${TODAY}`]: dailyWithWeights() });
  await fill502(kv);
  const b = (await readMarketSnapshot({ health_kv: kv }, { sections: ['futures'] }, tpe(`${TODAY}T19:31:00`))).futures;
  assert.deepEqual([b.error, b.closeFillError, b.closeFillErrorAt, b.lastFetchError, b.lastFetchErrorAt], ['no_data_today', 'TAIFEX HTTP 502', FILL_AT, 'http_429', failedAt]);
});

// ── 第 13 輪（PR-1 合併）：PR-2 新增的讀→合併→寫路徑，KV 讀不到就不寫 ─────────

test('KV read failure: close fill cannot read the previous day\'s sector roster → writes nothing and fetches nothing', async () => {
  const market = await cachedMarket();
  const prev = { v: 1, day: '2026-11-30', final: { sectors: { source: 'twse-mi-index', status: 'ok', items: { 水泥類指數: { close: 120.9, change: -0.18, changePct: -0.15 } } } } };
  const kv = flakyKV({
    [`market-daily:${TODAY}`]: dailyWithWeights(),
    [`intraday:${TODAY}`]: { v: 1, day: TODAY, bars: {}, market },
    'market-daily:2026-11-30': prev,
  }, (k) => k === 'market-daily:2026-11-30');
  kv.failing = true;
  const calls = [];
  const res = await fillMarketClose({ health_kv: kv }, { now: () => tpe(`${TODAY}T15:00:00`), fetchImpl: async (u) => { calls.push(u); return new Response('x', { status: 502 }); }, sleep: async () => {} });
  assert.deepEqual([res.ok, res.reason, res.wrote], [false, 'kv_read_failed', false]);
  assert.match(res.error, /kv_read_failed:market-daily:2026-11-30/);
  assert.deepEqual([kv.puts.length, calls.length], [0, 0]);
  assert.deepEqual(kv.json(`market-daily:${TODAY}`), dailyWithWeights());
});

test('KV read failure: 08:00 prep that cannot read an earlier day keeps today\'s calendar and weights, leaves prev5 alone', async () => {
  const kv = flakyKV({ 'market-daily:2026-11-30': { v: 1, day: '2026-11-30' } }, (k) => k === 'market-daily:2026-11-30');
  kv.failing = true;
  const { fetchImpl } = dailyServer();
  const res = await prepareMarketDaily({ health_kv: kv }, { now: () => tpe(`${TODAY}T08:00:00`), fetchImpl, sleep: async () => {}, marketClosedStatus: async () => OPEN });
  assert.match(res.error, /kv_read_failed:market-daily:2026-11-30/);
  assert.equal(res.wrote, true);
  const doc = kv.json(`market-daily:${TODAY}`);
  assert.deepEqual([doc.calendar.closed, doc.weights.basisDay, doc.prev5], [false, '2026-11-30', undefined]);
});

test('KV read failure: market-daily unreadable during the session → futures do not inherit an unknown pre-open cache, the minute still writes, market-daily untouched', async () => {
  const preOpen = { futures: { source: 'twse-mis', asOf: tpe(`${TODAY}T08:50:00`).toISOString(), fetchedAt: tpe(`${TODAY}T08:50:05`).toISOString(), status: 'ok', price: 99999 } };
  const daily = dailyWithWeights({ preOpen });
  const kv = flakyKV({ [`market-daily:${TODAY}`]: daily }, (k) => k === `market-daily:${TODAY}`);
  kv.failing = true;
  const res = await ensureMarketDaily({ health_kv: kv }, { now: () => tpe(`${TODAY}T09:00:20`), marketClosedStatus: async () => OPEN });
  assert.deepEqual([res.ok, res.reason, res.prep, res.early], [false, 'kv_read_failed', undefined, { unknown: true }]);
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0050' };
  await recordIntradayMinute(env, {
    now: () => tpe(`${TODAY}T09:00:20`), marketClosed: async () => false, marketClosedStatus: async () => OPEN, scanSymbols: async () => [], priceCard: async () => {},
    fetchQuotes: quoteAt(tpe(`${TODAY}T09:00:20`).toISOString()), fetchMarket: async () => failedMinute('http_502'),
  });
  const fut = kv.json(`intraday:${TODAY}`).market.futures;
  assert.notEqual(fut.price, 99999, 'pre-open cache that could not be read is not merged in');
  assert.equal(fut.error, 'preopen_cache_unread');
  assert.deepEqual(kv.json(`market-daily:${TODAY}`), daily);
});

test('KV read failure: corrupt intraday:<day> JSON on the per-minute path writes nothing — sectors, weights and futures survive', async () => {
  const kv = fakeKV({ [`market-daily:${TODAY}`]: dailyWithWeights() });
  const corrupt = '{"v":1,"day":"2026-12-01","bars":{},"market":{"sectors":';
  kv.data.set(`intraday:${TODAY}`, corrupt);
  const res = await recordAt({ health_kv: kv, INTRADAY_SYMBOLS: '0050' }, '10:52:20', async () => minuteParsed(parseMisFutures(FUTURES_SAME_MINUTE, TODAY)));
  assert.deepEqual([res.ok, res.reason, res.wrote], [false, 'kv_read_failed', false]);
  // 只看大盤相關的 key（持股代碼清單 intraday-symbols 跟這份文件無關）
  assert.deepEqual(kv.puts.filter((p) => p.k.startsWith(`intraday:`) || p.k.startsWith('market-daily:')), []);
  assert.equal(kv.data.get(`intraday:${TODAY}`), corrupt);
});
