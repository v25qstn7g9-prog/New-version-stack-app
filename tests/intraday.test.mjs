import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INTRADAY_CRON, isRecordingWindow, buildMinuteBar, mergeBar, aggregateBars,
  usablePrices, livePrices, recordIntradayMinute, readIntradayBars, intradaySymbols, readIntradayHealth,
  describeIntradayRun, noteIntradayRun, readIntradayStatus,
  mergeTrackedSymbols, resolveIntradaySymbols, MAX_TRACKED_SYMBOLS,
} from '../functions/intraday.js';
import { PREPARED_ASSET_TOOLS } from '../functions/ai-connector-prepared.js';
import { readFileSync } from 'node:fs';

// quote.js 用 caches.default；Node 沒有 → 永遠 miss。
globalThis.caches = { default: { match: async () => null, put: async () => {} } };
// 休市表（證交所／人事總處）一律假裝抓不到，測試不連外網；要測休市就注入 deps.marketClosed。
{ const real = globalThis.fetch; globalThis.fetch = async (url, init) => /twse|TaiwanCalendar/.test(String(url)) ? new Response('offline', { status: 503 }) : real(url, init); }

// 2026-10-01 是週四；台北 = UTC+8。
const at = (iso) => () => new Date(iso);

function fakeKV() {
  const data = new Map();
  const puts = [];
  return {
    data, puts,
    get: async (k) => data.get(k) ?? null,
    put: async (k, v, opts) => { data.set(k, v); puts.push({ k, opts }); },
  };
}

const q = (price, asOfDate, extra = {}) => ({ price, asOfDate, isStale: false, priceSource: 'last', ...extra });

// ── 時間窗 ─────────────────────────────────────────────

test('recording window: Taipei Mon-Fri 09:00-13:45 only', () => {
  assert.equal(isRecordingWindow(new Date('2026-10-01T00:59:00Z')), false); // 08:59
  assert.equal(isRecordingWindow(new Date('2026-10-01T01:00:00Z')), true);  // 09:00
  assert.equal(isRecordingWindow(new Date('2026-10-01T05:30:00Z')), true);  // 13:30
  assert.equal(isRecordingWindow(new Date('2026-10-01T05:45:00Z')), true);  // 13:45
  assert.equal(isRecordingWindow(new Date('2026-10-01T05:46:00Z')), false); // 13:46
  assert.equal(isRecordingWindow(new Date('2026-10-03T02:00:00Z')), false); // 週六
  assert.equal(isRecordingWindow(new Date('2026-10-04T02:00:00Z')), false); // 週日
});

test('cron string stays in sync with wrangler.jsonc (default and production)', () => {
  const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const hits = wrangler.split(`"${INTRADAY_CRON}"`).length - 1;
  assert.equal(hits, 2, 'default + production triggers should both list the intraday cron');
});

// ── 純函式 ─────────────────────────────────────────────

test('buildMinuteBar: OHLC from samples, ignores invalid prices', () => {
  assert.deepEqual(buildMinuteBar('09:05', [56.7, 56.9, 56.5, 56.6]), ['09:05', 56.7, 56.9, 56.5, 56.6, 4]);
  assert.deepEqual(buildMinuteBar('09:05', [NaN, 0, 56.7]), ['09:05', 56.7, 56.7, 56.7, 56.7, 1]);
  assert.equal(buildMinuteBar('09:05', []), null);
  assert.equal(buildMinuteBar('09:05', [NaN, -1]), null);
});

test('mergeBar replaces the same minute and keeps time order', () => {
  let rows = [];
  rows = mergeBar(rows, ['09:02', 1, 1, 1, 1, 4]);
  rows = mergeBar(rows, ['09:00', 1, 1, 1, 1, 4]);
  rows = mergeBar(rows, ['09:02', 2, 2, 2, 2, 4]);
  assert.deepEqual(rows.map((r) => r[0]), ['09:00', '09:02']);
  assert.equal(rows[1][1], 2);
});

test('aggregateBars: 5-minute candles aligned to 09:00', () => {
  const rows = [
    ['09:00', 10, 11, 9, 10.5, 4],
    ['09:01', 10.5, 12, 10, 11, 4],
    ['09:04', 11, 11.5, 10.8, 11.2, 4],
    ['09:05', 11.2, 11.3, 10.9, 11.0, 4],
    ['09:09', 11.0, 11.1, 10.5, 10.6, 3],
  ];
  assert.deepEqual(aggregateBars(rows, 5), [
    { time: '09:00', open: 10, high: 12, low: 9, close: 11.2, samples: 12, minutes: 3 },
    { time: '09:05', open: 11.2, high: 11.3, low: 10.5, close: 10.6, samples: 7, minutes: 2 },
  ]);
  // 10 分 K 把兩根合成一根；15 分 K 同理
  const ten = aggregateBars(rows, 10);
  assert.equal(ten.length, 1);
  assert.deepEqual([ten[0].open, ten[0].high, ten[0].low, ten[0].close], [10, 12, 9, 10.6]);
  assert.equal(aggregateBars(rows, 15).length, 1);
  assert.equal(aggregateBars(rows, 1).length, 5);
  assert.deepEqual(aggregateBars([], 5), []);
});

test('aggregateBars: afternoon bucket keeps 09:00 alignment', () => {
  const rows = [['13:28', 5, 5, 5, 5, 4], ['13:30', 6, 6, 6, 6, 4]];
  // 13:30 剛好是下一個 15 分鐘格的起點（09:00 + 270 分鐘），收盤那一分鐘自成一根。
  assert.deepEqual(aggregateBars(rows, 15).map((b) => b.time), ['13:15', '13:30']);
  assert.deepEqual(aggregateBars(rows, 5).map((b) => b.time), ['13:25', '13:30']);
});

test('usablePrices drops stale, invalid and not-today quotes (holiday guard)', () => {
  const data = { quotes: {
    '0056': q(56.7, '2026-10-01T04:13:28.000Z'),
    '0050': q(112, '2026-10-01T04:13:28.000Z', { isStale: true }),
    '2330': q(2500, '2026-09-30T05:30:00.000Z'),   // 昨天的資料
    TAIEX: q(0, '2026-10-01T04:13:28.000Z'),
    '1101': { price: 40 },                          // 沒有時間戳
  } };
  assert.deepEqual(usablePrices(data, '2026-10-01'), { '0056': 56.7 });
  assert.deepEqual(usablePrices(null, '2026-10-01'), {});
});

test('intradaySymbols: defaults, env override, sanitising', () => {
  assert.deepEqual(intradaySymbols({}), ['0050', '0056', '2330', 'TAIEX']);
  assert.deepEqual(intradaySymbols({ INTRADAY_SYMBOLS: '0056, 2317 ,bad symbol,0056' }), ['0056', '2317']);
  assert.deepEqual(intradaySymbols({ INTRADAY_SYMBOLS: '!!!' }), ['0050', '0056', '2330', 'TAIEX']);
});

// ── 寫入 ───────────────────────────────────────────────

test('recordIntradayMinute: one quote per run becomes one 1-minute bar, one KV write, no sleeping', async () => {
  const kv = fakeKV();
  let calls = 0; let slept = 0;
  const res = await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0056' }, {
    now: at('2026-10-01T04:13:05Z'), // 12:13
    sleep: async () => { slept += 1; },
    fetchQuotes: async () => { calls += 1; return { quotes: { '0056': q(56.7, '2026-10-01T04:13:00.000Z') } }; },
  });
  assert.deepEqual(res, { ok: true, recorded: ['0056'], minute: '12:13' });
  assert.equal(calls, 1);
  assert.equal(slept, 0); // cron 內不可 sleep，免費方案會在寫入前被中斷
  assert.equal(kv.puts.length, 1);
  assert.equal(kv.puts[0].k, 'intraday:2026-10-01');
  assert.equal(kv.puts[0].opts.expirationTtl, 60 * 60 * 36);
  const doc = JSON.parse(kv.data.get('intraday:2026-10-01'));
  assert.deepEqual(doc.bars['0056'], [['12:13', 56.7, 56.7, 56.7, 56.7, 1]]);
});

test('recordIntradayMinute: later minutes append, repeated minute overwrites', async () => {
  const kv = fakeKV();
  const run = (iso, price) => recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0056' }, {
    now: at(iso), sleep: async () => {},
    fetchQuotes: async () => ({ quotes: { '0056': q(price, iso) } }),
  });
  await run('2026-10-01T04:13:05Z', 56.7);
  await run('2026-10-01T04:14:05Z', 56.8);
  await run('2026-10-01T04:14:30Z', 56.9); // 同一分鐘再跑 → 覆寫
  const rows = JSON.parse(kv.data.get('intraday:2026-10-01')).bars['0056'];
  assert.deepEqual(rows.map((r) => [r[0], r[4]]), [['12:13', 56.7], ['12:14', 56.9]]);
});

test('recordIntradayMinute: skips outside hours, writes no bars on stale data (only the quality counter), and needs KV', async () => {
  const kv = fakeKV();
  const fetchQuotes = async () => ({ quotes: { '0056': q(56.7, '2026-09-30T05:30:00.000Z') } });
  assert.deepEqual(
    await recordIntradayMinute({ health_kv: kv }, { now: at('2026-10-01T09:00:00Z'), sleep: async () => {}, fetchQuotes }),
    { ok: true, skipped: 'outside_market_hours' },
  );
  assert.deepEqual(
    await recordIntradayMinute({ health_kv: kv }, { now: at('2026-10-01T04:13:05Z'), sleep: async () => {}, fetchQuotes }),
    { ok: true, skipped: 'no_fresh_quotes' },
  );
  // 盤中沒有可用報價：不寫分 K，只記「報價品質」連續失敗次數（給盤中報價警示用）
  assert.equal(kv.puts.length, 1);
  const saved = JSON.parse(kv.data.get(kv.puts[0].k));
  assert.deepEqual(saved.bars, {});
  assert.equal(saved.quality.streak, 1);
  assert.deepEqual(await recordIntradayMinute({}, { now: at('2026-10-01T04:13:05Z') }), { ok: false, reason: 'no_kv' });
});

test('recordIntradayMinute: a failing quote fetch writes no bars and does not throw', async () => {
  const kv = fakeKV();
  const res = await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0056' }, {
    now: at('2026-10-01T04:13:05Z'), sleep: async () => {},
    fetchQuotes: async () => { throw new Error('boom'); },
  });
  assert.deepEqual(res, { ok: true, skipped: 'no_fresh_quotes' });
  // 不寫分 K；只留品質計數（連續失敗才能觸發警示）
  assert.equal(kv.puts.length, 1);
});

test('recordIntradayMinute: a weekday market holiday (e.g. 2026-10-09 國慶補假) fetches no quotes at all', async () => {
  const kv = fakeKV(); let fetched = 0; const asked = [];
  const res = await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0056' }, {
    now: at('2026-10-09T02:00:00Z'), sleep: async () => {},
    marketClosed: async (day) => { asked.push(day); return true; },
    fetchQuotes: async () => { fetched++; return {}; },
  });
  assert.deepEqual(res, { ok: true, skipped: 'holiday' });
  assert.deepEqual(asked, ['2026-10-09']);
  assert.equal(fetched, 0);
  assert.equal(kv.puts.length, 0);
});

test('recordIntradayMinute: when the holiday calendar cannot be read it still records (quote dates guard stale prices)', async () => {
  const kv = fakeKV();
  const res = await recordIntradayMinute({ health_kv: kv, INTRADAY_SYMBOLS: '0056' }, {
    now: at('2026-10-01T04:13:05Z'), sleep: async () => {},
    marketClosed: async () => null,
    fetchQuotes: async () => ({ quotes: { '0056': q(37.5, '2026-10-01T04:13:00.000Z') } }),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.recorded, ['0056']);
});

test('recordIntradayMinute: Yahoo delayed and last-seen fallbacks leave the minute empty instead of making the bars jump', async () => {
  const kv = fakeKV();
  const env = { health_kv: kv, INTRADAY_SYMBOLS: 'TAIEX' };
  // 2026-12-28 10:41～10:43 的實際順序：即時 38114.08 → Yahoo 37722.75 → 稍早看到的 38106.62
  const run = (iso, price, priceSource) => recordIntradayMinute(env, {
    now: at(iso), marketClosed: async () => false,
    fetchQuotes: async () => ({ quotes: { TAIEX: q(price, iso, { priceSource }) } }),
  });
  await run('2026-12-28T02:41:05Z', 38114.08, 'last');
  assert.deepEqual(await run('2026-12-28T02:42:05Z', 37722.75, 'yahoo'), { ok: true, skipped: 'no_fresh_quotes' });
  assert.deepEqual(await run('2026-12-28T02:43:05Z', 38106.62, 'last-seen'), { ok: true, skipped: 'no_fresh_quotes' });
  await run('2026-12-28T02:44:05Z', 38120, 'last');
  const rows = JSON.parse(kv.data.get('intraday:2026-12-28')).bars.TAIEX;
  assert.deepEqual(rows.map((r) => [r[0], r[4]]), [['10:41', 38114.08], ['10:44', 38120]]);
  const res = await readIntradayBars(env, { symbols: ['TAIEX'], interval: 5 }, new Date('2026-12-28T02:45:00Z'));
  assert.deepEqual(res.bars.TAIEX, [{ time: '10:40', open: 38114.08, high: 38120, low: 38114.08, close: 38120, samples: 2, minutes: 2 }]);
});

test('livePrices keeps only real TWSE trades; usablePrices still serves the Yahoo close to the daily record', () => {
  const iso = '2026-10-01T04:13:28.000Z';
  const data = { quotes: Object.fromEntries(['last', 'last-seen', 'yahoo', 'open', 'bid', 'ask'].map((src, i) => [String(1101 + i), q(10 + i, iso, { priceSource: src })])) };
  assert.deepEqual(livePrices(data, '2026-10-01'), { 1101: 10 });
  assert.equal(Object.keys(usablePrices(data, '2026-10-01')).length, 6);
  assert.deepEqual(livePrices(null, '2026-10-01'), {});
});

// ── 讀取 ───────────────────────────────────────────────

test('readIntradayBars: aggregates stored 1-minute bars, reports coverage and missing symbols', async () => {
  const kv = fakeKV();
  kv.data.set('intraday:2026-10-01', JSON.stringify({ v: 1, day: '2026-10-01', bars: {
    '0056': [['09:00', 10, 11, 9, 10.5, 4], ['09:04', 10.5, 12, 10, 11, 4], ['09:05', 11, 11, 10, 10, 4]],
  } }));
  const res = await readIntradayBars({ health_kv: kv }, { symbols: ['0056', '2330'], interval: 5 }, new Date('2026-10-01T05:00:00Z'));
  assert.equal(res.ok, true);
  assert.equal(res.found, true);
  assert.equal(res.day, '2026-10-01');
  assert.deepEqual(res.bars['0056'].map((b) => [b.time, b.open, b.high, b.low, b.close]), [
    ['09:00', 10, 12, 9, 11], ['09:05', 11, 11, 10, 10],
  ]);
  assert.deepEqual(res.recorded['0056'], { firstMinute: '09:00', lastMinute: '09:05', oneMinuteBars: 3 });
  assert.deepEqual(res.missing, ['2330']);

  const limited = await readIntradayBars({ health_kv: kv }, { interval: 5, limit: 1 }, new Date('2026-10-01T05:00:00Z'));
  assert.equal(limited.bars['0056'].length, 1);
  assert.equal(limited.bars['0056'][0].time, '09:05');
});

test('readIntradayBars: no data → found:false with an explicit reason, never fabricated', async () => {
  const res = await readIntradayBars({ health_kv: fakeKV() }, {}, new Date('2026-10-01T05:00:00Z'));
  assert.equal(res.ok, true);
  assert.equal(res.found, false);
  assert.match(res.reason, /沒有任何盤中紀錄/);
  assert.equal(res.bars, undefined);
});

test('readIntradayBars: rejects bad interval and missing KV', async () => {
  assert.equal((await readIntradayBars({ health_kv: fakeKV() }, { interval: 7 })).ok, false);
  assert.equal((await readIntradayBars({}, {})).ok, false);
});

// ── 健康摘要 ────────────────────────────────────────────

test('readIntradayHealth: healthy when all symbols are current and continuous', async () => {
  const kv = fakeKV();
  kv.data.set('intraday:2026-10-01', JSON.stringify({ v: 1, day: '2026-10-01', bars: {
    '0050': [['09:00', 1,1,1,1,1], ['09:01', 1,1,1,1,1], ['09:02', 1,1,1,1,1]],
    '0056': [['09:00', 1,1,1,1,1], ['09:01', 1,1,1,1,1], ['09:02', 1,1,1,1,1]],
    '2330': [['09:00', 1,1,1,1,1], ['09:01', 1,1,1,1,1], ['09:02', 1,1,1,1,1]],
    TAIEX: [['09:00', 1,1,1,1,1], ['09:01', 1,1,1,1,1], ['09:02', 1,1,1,1,1]],
  } }));
  const h = await readIntradayHealth({ health_kv: kv }, new Date('2026-10-01T01:03:00Z')); // 09:03
  assert.equal(h.status, 'healthy');
  assert.equal(h.lastMinute, '09:02');
  assert.equal(h.lagMinutes, 1);
  assert.equal(h.totalGaps, 0);
  assert.deepEqual(h.missingSymbols, []);
  assert.equal(h.symbols['0050'].bars, 3);
});

test('readIntradayHealth: degraded on gaps, missing symbols or stale collection', async () => {
  const kv = fakeKV();
  kv.data.set('intraday:2026-10-01', JSON.stringify({ v: 1, day: '2026-10-01', bars: {
    '0050': [['09:00', 1,1,1,1,1], ['09:02', 1,1,1,1,1]],
  } }));
  const h = await readIntradayHealth({ health_kv: kv }, new Date('2026-10-01T01:10:00Z')); // 09:10
  assert.equal(h.status, 'degraded');
  assert.equal(h.lastMinute, '09:02');
  assert.equal(h.lagMinutes, 8);
  assert.equal(h.totalGaps, 1);
  assert.deepEqual(h.missingSymbols, ['0056', '2330', 'TAIEX']);
});

test('readIntradayHealth: pre-market without data is idle, missing KV is unavailable', async () => {
  const idle = await readIntradayHealth({ health_kv: fakeKV() }, new Date('2026-10-01T00:30:00Z'));
  assert.equal(idle.status, 'idle');
  const unavailable = await readIntradayHealth({}, new Date('2026-10-01T01:10:00Z'));
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.status, 'unavailable');
});

// ── MCP 工具 ───────────────────────────────────────────

test('MCP exposes intraday_bars as a read-only tool with a bounded schema', () => {
  const tool = PREPARED_ASSET_TOOLS.find((t) => t.name === 'intraday_bars');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.properties.interval.enum, [1, 5, 10, 15, 30, 60]);
  assert.equal(tool.inputSchema.additionalProperties, false);
});


// ── Cron 心跳 ──────────────────────────────────────────

test('describeIntradayRun labels every outcome', () => {
  assert.deepEqual(describeIntradayRun({ ok: true, recorded: ['0056'], minute: '12:13' }), { kind: 'recorded', detail: null });
  assert.deepEqual(describeIntradayRun({ ok: true, skipped: 'no_fresh_quotes' }), { kind: 'skipped:no_fresh_quotes', detail: null });
  assert.deepEqual(describeIntradayRun({ ok: false, reason: 'no_kv' }), { kind: 'failed:no_kv', detail: null });
  assert.deepEqual(describeIntradayRun({ ok: false, error: 'KV put() limit exceeded for the day.' }), { kind: 'error', detail: 'KV put() limit exceeded for the day.' });
  assert.equal(describeIntradayRun({ ok: false, error: 'x'.repeat(500) }).detail.length, 160);
  assert.deepEqual(describeIntradayRun(undefined), { kind: 'unknown', detail: null });
});

test('noteIntradayRun writes on first run and on a change, but throttles repeats for 10 minutes', async () => {
  const kv = fakeKV();
  const env = { health_kv: kv };
  const skipped = { ok: true, skipped: 'no_fresh_quotes' };
  assert.deepEqual(await noteIntradayRun(env, skipped, new Date('2026-10-02T01:00:00Z')), { ok: true, wrote: true });
  assert.deepEqual(await noteIntradayRun(env, skipped, new Date('2026-10-02T01:01:00Z')), { ok: true, wrote: false });
  assert.deepEqual(await noteIntradayRun(env, skipped, new Date('2026-10-02T01:09:00Z')), { ok: true, wrote: false });
  assert.equal(kv.puts.length, 1);
  assert.deepEqual(await noteIntradayRun(env, skipped, new Date('2026-10-02T01:10:00Z')), { ok: true, wrote: true });
  const refreshed = await readIntradayStatus(env);
  assert.equal(refreshed.since, '2026-10-02T01:00:00.000Z'); // 同一種結果的起點不變
  assert.equal(refreshed.lastAt, '2026-10-02T01:10:00.000Z');
  // 證交所時好時壞：有記到／沒記到每分鐘互換也不多寫，滿 10 分鐘才更新
  const recorded = { ok: true, recorded: ['0056'] };
  assert.deepEqual(await noteIntradayRun(env, recorded, new Date('2026-10-02T01:11:00Z')), { ok: true, wrote: false });
  assert.deepEqual(await noteIntradayRun(env, skipped, new Date('2026-10-02T01:12:00Z')), { ok: true, wrote: false });
  await noteIntradayRun(env, recorded, new Date('2026-10-02T01:20:00Z'));
  const changed = await readIntradayStatus(env);
  assert.equal(changed.kind, 'recorded');
  assert.equal(changed.since, '2026-10-02T01:20:00.000Z');
  // 真的出錯仍立刻寫
  assert.deepEqual(await noteIntradayRun(env, { ok: false, error: 'boom' }, new Date('2026-10-02T01:21:00Z')), { ok: true, wrote: true });
  assert.equal(kv.puts.at(-1).opts.expirationTtl, 60 * 60 * 36);
});

test('noteIntradayRun never throws, even when KV is broken or missing', async () => {
  const broken = { get: async () => { throw new Error('read boom'); }, put: async () => { throw new Error('KV put() limit exceeded'); } };
  assert.deepEqual(await noteIntradayRun({ health_kv: broken }, { ok: true, skipped: 'no_fresh_quotes' }), { ok: false, reason: 'status_write_failed' });
  assert.deepEqual(await noteIntradayRun({}, { ok: true }), { ok: false, reason: 'no_kv' });
  assert.equal(await readIntradayStatus({ health_kv: broken }), null);
});

test('health and intraday_bars show the last collector run when there is no data', async () => {
  const kv = fakeKV();
  const env = { health_kv: kv };
  await noteIntradayRun(env, { ok: false, error: 'KV put() limit exceeded for the day.' }, new Date('2026-10-02T01:05:00Z'));
  const now = new Date('2026-10-02T02:46:00Z'); // 10:46，週五盤中
  const health = await readIntradayHealth(env, now);
  assert.equal(health.status, 'no_data');
  assert.equal(health.collector.kind, 'error');
  assert.match(health.collector.detail, /limit exceeded/);
  const bars = await readIntradayBars(env, { interval: 1 }, now);
  assert.equal(bars.found, false);
  assert.equal(bars.collector.kind, 'error');
  // 不是今天的查詢不附 collector。
  const old = await readIntradayBars(env, { interval: 1, date: '2026-09-30' }, now);
  assert.equal(old.collector, undefined);
});

test('worker records a heartbeat for every intraday cron run, including thrown errors', () => {
  const src = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(src, /noteIntradayRun\(env, result\)/);
  assert.match(src, /catch \(e\)[\s\S]*result = \{ ok: false, error:/);
});

test('intraday cron uses weekday names (Cloudflare numeric 1 = Sunday, so 1-5 would skip Friday)', () => {
  const dow = INTRADAY_CRON.split(' ')[4];
  assert.equal(dow, 'MON-FRI');
  const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.doesNotMatch(wrangler, /\* 1-5 \* \* 1-5/);
});


// ── 追蹤清單：所有同步使用者的持股，相同的只記一次 ──────────────────────

// 帶 list() 的假 KV：portfolio-sync:<token> 是各使用者的持股快照。
function syncKV(snapshots) {
  const kv = fakeKV();
  kv.lists = 0; kv.gets = [];
  snapshots.forEach((snap, i) => kv.data.set(`portfolio-sync:token-${i}-xxxxxxxxxxxx`, JSON.stringify(snap)));
  const rawGet = kv.get;
  kv.get = async (k) => { kv.gets.push(k); return rawGet(k); };
  kv.list = async ({ prefix }) => { kv.lists += 1; return { keys: [...kv.data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; };
  return kv;
}
const hold = (...syms) => ({ holdings: syms.map((symbol) => ({ symbol, shares: 100 })) });

test('mergeTrackedSymbols: a stock held by several users counts once; popular first; TW symbols only; capped', () => {
  const merged = mergeTrackedSymbols([['0050', '0056', 'VOO', 'AAPL'], ['0050', '00878'], ['0050', '0056', '2330'], [' 00919 ', 'bad symbol', '']]);
  assert.deepEqual(merged, ['0050', '0056', '00878', '00919', '2330']);
  const many = Array.from({ length: 80 }, (_, i) => String(1000 + i));
  assert.equal(mergeTrackedSymbols([many]).length, MAX_TRACKED_SYMBOLS);
  assert.deepEqual(mergeTrackedSymbols(undefined), []);
});

test('resolveIntradaySymbols: defaults + every synced user\'s holdings, shared symbols only once', async () => {
  const kv = syncKV([hold('0050', '0056', '006208'), hold('0050', '00878', 'VOO'), hold('2330', '00919')]);
  const syms = await resolveIntradaySymbols({ health_kv: kv }, new Date('2026-10-13T00:30:00Z'));
  assert.deepEqual(syms, ['0050', '0056', '2330', 'TAIEX', '006208', '00878', '00919']);
  assert.equal(new Set(syms).size, syms.length);
  // only public symbols are persisted: no shares, no tokens
  const stored = kv.data.get('intraday-symbols');
  assert.ok(!/shares|token/i.test(stored));
  assert.deepEqual(JSON.parse(stored).symbols, ['0050', '0056', '006208', '00878', '00919', '2330']); // 被 2 人持有的 0050 排最前，其餘按代號
});

test('resolveIntradaySymbols: scans at most once per day / 6 hours, not every minute', async () => {
  const kv = syncKV([hold('0050', '006208')]);
  const env = { health_kv: kv };
  await resolveIntradaySymbols(env, new Date('2026-10-13T01:00:00Z'));
  await resolveIntradaySymbols(env, new Date('2026-10-13T01:01:00Z'));
  await resolveIntradaySymbols(env, new Date('2026-10-13T03:00:00Z'));
  assert.equal(kv.lists, 1);
  await resolveIntradaySymbols(env, new Date('2026-10-13T07:30:00Z')); // > 6h later
  assert.equal(kv.lists, 2);
  await resolveIntradaySymbols(env, new Date('2026-10-14T01:00:00Z')); // next Taipei day
  assert.equal(kv.lists, 3);
});

test('resolveIntradaySymbols: scan failure or missing list() falls back to defaults and writes nothing', async () => {
  const plain = fakeKV(); // no list()
  assert.deepEqual(await resolveIntradaySymbols({ health_kv: plain }, new Date('2026-10-13T01:00:00Z')), ['0050', '0056', '2330', 'TAIEX']);
  assert.equal(plain.puts.length, 0);
  const boom = syncKV([hold('0050')]); boom.list = async () => { throw new Error('kv down'); };
  assert.deepEqual(await resolveIntradaySymbols({ health_kv: boom }, new Date('2026-10-13T01:00:00Z')), ['0050', '0056', '2330', 'TAIEX']);
  assert.deepEqual(await resolveIntradaySymbols({}, new Date()), ['0050', '0056', '2330', 'TAIEX'], 'no KV at all');
});

test('resolveIntradaySymbols: refresh:false never scans (health check)', async () => {
  const kv = syncKV([hold('006208')]);
  assert.deepEqual(await resolveIntradaySymbols({ health_kv: kv }, new Date('2026-10-13T01:00:00Z'), { refresh: false }), ['0050', '0056', '2330', 'TAIEX']);
  assert.equal(kv.lists, 0);
});

test('recordIntradayMinute: quotes and bars cover the users\' holdings too (one shared bar per symbol)', async () => {
  const kv = syncKV([hold('0050', '006208'), hold('0050', '00878')]);
  let asked = null;
  const iso = '2026-10-13T01:30:05Z'; // 09:30 on Tue 10/13
  const res = await recordIntradayMinute({ health_kv: kv }, {
    now: at(iso), sleep: async () => {}, marketClosed: async () => false,
    fetchQuotes: async (syms) => { asked = syms; return { quotes: Object.fromEntries(syms.map((s) => [s, q(100, iso)])) }; },
  });
  assert.deepEqual(asked, ['0050', '0056', '2330', 'TAIEX', '006208', '00878']);
  assert.deepEqual([...res.recorded].sort(), [...asked].sort()); // (數字樣的 key 如 2330 在物件裡會排最前面，所以比較排序後的)
  const doc = JSON.parse(kv.data.get('intraday:2026-10-13'));
  assert.deepEqual(Object.keys(doc.bars).sort(), [...asked].sort());
});
