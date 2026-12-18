import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMinuteBar, aggregateBars, usableVolumes, recordIntradayMinute, readIntradayBars, archiveIntradayDay,
} from '../functions/intraday.js';

globalThis.caches = { default: { match: async () => null, put: async () => {} } };
{ const real = globalThis.fetch; globalThis.fetch = async (url, init) => /twse|TaiwanCalendar/.test(String(url)) ? new Response('offline', { status: 503 }) : real(url, init); }

function fakeKV() {
  const data = new Map();
  return { data, get: async (k) => data.get(k) ?? null, put: async (k, v) => { data.set(k, v); } };
}
const tw = (price, volume, asOfDate = '2026-10-01T04:13:00.000Z', extra = {}) => ({ price, volume, asOfDate, isStale: false, source: 'TWSE', ...extra });
const row = (t, c, cum) => [t, c, c, c, c, 1, 1, cum];

test('buildMinuteBar stores cumulative volume only when it is a valid number', () => {
  assert.deepEqual(buildMinuteBar('09:01', [10], 1200), ['09:01', 10, 10, 10, 10, 1, 1, 1200]);
  assert.deepEqual(buildMinuteBar('09:01', [10]), ['09:01', 10, 10, 10, 10, 1]);
  assert.deepEqual(buildMinuteBar('09:01', [10], NaN), ['09:01', 10, 10, 10, 10, 1]);
  assert.deepEqual(buildMinuteBar('09:01', [10], -1), ['09:01', 10, 10, 10, 10, 1]);
});

test('aggregateBars: volume is the change in cumulative volume; 09:00 row counts the opening auction', () => {
  const rows = [row('09:00', 10, 500), row('09:01', 10, 520), row('09:04', 10, 600), row('09:05', 10, 650), row('09:06', 10, 700)];
  assert.deepEqual(aggregateBars(rows, 5).map((b) => [b.time, b.volume]), [['09:00', 600], ['09:05', 100]]);
  assert.deepEqual(aggregateBars(rows, 1).map((b) => b.volume ?? null), [500, 20, null, 50, 50]);
});

test('aggregateBars: no volume for a bar with an unknown part (late start, gap from an earlier bar, missing or falling cumulative)', () => {
  // 從盤中才開始記錄（第一列不是 09:00）：那根不給量，下一根照算。
  assert.deepEqual(aggregateBars([row('10:32', 10, 9000), row('10:34', 10, 9050), row('10:35', 10, 9100), row('10:36', 10, 9150)], 5).map((b) => b.volume ?? null), [null, 100]);
  // 舊格式（沒有累計量）後面接新格式：第一根新列不給量。
  assert.deepEqual(aggregateBars([['10:33', 10, 10, 10, 10, 1], row('10:34', 10, 9000), row('10:35', 10, 9100)], 5).map((b) => b.volume ?? null), [null, 100]);
  // 前一列在更早的一根 K：中間漏的量分不清是哪根的，不給量。
  assert.deepEqual(aggregateBars([row('09:00', 10, 100), row('09:03', 10, 200), row('09:12', 10, 300), row('09:13', 10, 310)], 5).map((b) => b.volume ?? null), [200, null]);
  // 同一根 K 裡的缺漏可以算進去；前一根最後一分鐘到這根第一分鐘也算。
  assert.deepEqual(aggregateBars([row('09:00', 10, 100), row('09:04', 10, 200), row('09:05', 10, 260), row('09:09', 10, 300)], 5).map((b) => b.volume), [200, 100]);
  // 累計量變少（資料異常）：不給量，不出現負數。
  assert.deepEqual(aggregateBars([row('09:00', 10, 100), row('09:01', 10, 90)], 5).map((b) => b.volume ?? null), [null]);
  // 一列沒有累計量：整根不給量。
  assert.deepEqual(aggregateBars([row('09:00', 10, 100), ['09:01', 10, 10, 10, 10, 1], row('09:02', 10, 120)], 5).map((b) => b.volume ?? null), [null]);
  // 全部沒有量：不出現 volume 欄位（畫面就顯示「未提供成交量」）。
  assert.equal('volume' in aggregateBars([['09:00', 10, 10, 10, 10, 1]], 5)[0], false);
});

test('usableVolumes: TWSE stocks only; TAIEX, Yahoo fallback, stale and not-today quotes are excluded', () => {
  const data = { quotes: {
    '0056': tw(36, 1234),
    '2330': tw(1000, 0),
    TAIEX: tw(23000, 5000),
    '0050': tw(180, 99, '2026-10-01T04:13:00.000Z', { source: 'Yahoo' }),
    '00878': tw(20, 50, '2026-10-01T04:13:00.000Z', { isStale: true }),
    '2884': tw(30, 50, '2026-09-30T05:30:00.000Z'),
    '2412': tw(120, null),
  } };
  assert.deepEqual(usableVolumes(data, '2026-10-01'), { '0056': 1234, '2330': 0 });
});

test('recordIntradayMinute stores cumulative volume with the minute bar, still one KV write', async () => {
  const kv = fakeKV();
  let puts = 0;
  const put = kv.put; kv.put = async (...a) => { puts += 1; return put(...a); };
  const env = { health_kv: kv, INTRADAY_SYMBOLS: '0056' };
  const run = (iso, price, vol) => recordIntradayMinute(env, {
    now: () => new Date(iso), sleep: async () => {}, marketClosed: async () => false,
    fetchQuotes: async () => ({ quotes: { '0056': tw(price, vol, iso), TAIEX: tw(23000, 9999, iso) } }),
  });
  await run('2026-10-01T01:00:05Z', 36, 800);
  await run('2026-10-01T01:01:05Z', 36.1, 830);
  const doc = JSON.parse(kv.data.get('intraday:2026-10-01'));
  assert.deepEqual(doc.bars['0056'], [['09:00', 36, 36, 36, 36, 1, 1, 800], ['09:01', 36.1, 36.1, 36.1, 36.1, 1, 1, 830]]);
  assert.equal(puts, 2);
  const res = await readIntradayBars(env, { symbols: ['0056'], interval: 5 }, new Date('2026-10-01T01:02:00Z'));
  assert.equal(res.bars['0056'][0].volume, 830);
});

test('archived 5-minute bars keep volume, and 15-minute bars read back from the archive add it up', async () => {
  const kv = fakeKV();
  const rows = [];
  let cum = 0;
  for (let m = 0; m < 30; m += 1) { cum += 10; rows.push(row(`09:${String(m).padStart(2, '0')}`, 10, cum)); }
  rows[12] = ['09:12', 10, 10, 10, 10, 1]; // 09:10 那根缺累計量
  kv.data.set('intraday:2026-10-01', JSON.stringify({ v: 1, day: '2026-10-01', bars: { '0056': rows } }));
  await archiveIntradayDay({ health_kv: kv }, new Date('2026-10-01T05:50:00Z'));
  kv.data.delete('intraday:2026-10-01');
  const five = await readIntradayBars({ health_kv: kv }, { date: '2026-10-01', symbols: ['0056'], interval: 5 }, new Date('2026-10-03T05:00:00Z'));
  assert.equal(five.source, 'archive5');
  assert.deepEqual(five.bars['0056'].map((b) => b.volume ?? null), [50, 50, null, 50, 50, 50]);
  const fifteen = await readIntradayBars({ health_kv: kv }, { date: '2026-10-01', symbols: ['0056'], interval: 15 }, new Date('2026-10-03T05:00:00Z'));
  assert.deepEqual(fifteen.bars['0056'].map((b) => b.volume ?? null), [null, 150]);
});
