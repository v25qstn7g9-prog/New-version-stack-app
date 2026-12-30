// 富果行情備援：證交所沒有當下成交價時才用，只收今天的真實成交價，沒設金鑰就不呼叫，被限流就停手。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFugleQuote, fillFromFugle, fugleEnabledFor, resetFugleLimiter, FUGLE_MAX_PER_MINUTE } from '../functions/fugle-quote.js';

const day = '2026-12-30';
const body = (over = {}) => ({
  date: day, symbol: '2330', referencePrice: 1500, previousClose: 1500, openPrice: 1505, highPrice: 1520, lowPrice: 1495,
  closePrice: 1510, closeTime: 1798596000000000, lastPrice: 1512,
  lastTrade: { price: 1510, time: 1798596000000000 }, total: { tradeVolume: 21000 }, ...over,
});
const noCache = () => { globalThis.caches = { default: { match: async () => null, put: async () => {} } }; };
const fakeFetch = (bodies, calls = []) => async (url, init) => {
  calls.push({ url, key: init.headers['X-API-KEY'] });
  const sym = decodeURIComponent(url.split('/').pop());
  const b = bodies[sym];
  if (typeof b === 'number') return new Response('{}', { status: b });
  return new Response(JSON.stringify(b ?? body({ symbol: sym })), { status: 200 });
};

test('parses the last real trade and ignores the trial-match price', () => {
  const q = parseFugleQuote(body(), day);
  assert.equal(q.price, 1510);
  assert.equal(q.prevClose, 1500);
  assert.equal(q.source, 'Fugle');
  assert.equal(q.priceSource, 'last');
  assert.equal(q.volume, 21000);
  assert.equal(parseFugleQuote(body({ lastTrade: undefined, closePrice: undefined }), day), null);
});

test('a quote from another day is not used', () => {
  assert.equal(parseFugleQuote(body({ date: '2026-12-29' }), day), null);
});

test('no API key: Fugle is never called', async () => {
  resetFugleLimiter(); noCache();
  const calls = [];
  const quotes = {};
  const used = await fillFromFugle(quotes, ['2330'], {}, day, { fetchImpl: fakeFetch({}, calls) });
  assert.deepEqual(used, []);
  assert.equal(calls.length, 0);
});

test('only symbols without a current TWSE trade are filled; TWSE prevClose is kept', async () => {
  resetFugleLimiter(); noCache();
  const calls = [];
  const quotes = {
    '0050': { source: 'TWSE', price: 70, priceSource: 'last', prevClose: 69.5 },
    '2330': { source: 'TWSE', price: 1490, priceSource: 'last-seen', prevClose: 1499.5 },
  };
  const used = await fillFromFugle(quotes, ['0050', '2330', '0056'], { FUGLE_API_KEY: 'k' }, day, { fetchImpl: fakeFetch({}, calls) });
  assert.deepEqual(used.sort(), ['0056', '2330']);
  assert.deepEqual(calls.map((c) => c.url.split('/').pop()).sort(), ['0056', '2330']);
  assert.equal(calls[0].key, 'k');
  assert.equal(quotes['0050'].price, 70);
  assert.equal(quotes['2330'].price, 1510);
  assert.equal(quotes['2330'].prevClose, 1499.5);
  assert.equal(quotes['0056'].prevClose, 1500);
});

test('TAIEX is asked for as IX0001', async () => {
  resetFugleLimiter(); noCache();
  const calls = [];
  await fillFromFugle({}, ['TAIEX'], { FUGLE_API_KEY: 'k' }, day, { fetchImpl: fakeFetch({}, calls) });
  assert.match(calls[0].url, /IX0001$/);
});

test('a 429 pauses further calls for a minute', async () => {
  resetFugleLimiter(); noCache();
  const calls = [];
  const now = Date.parse('2026-12-30T02:00:00Z');
  await fillFromFugle({}, ['2330'], { FUGLE_API_KEY: 'k' }, day, { fetchImpl: fakeFetch({ 2330: 429 }, calls), now });
  const quotes = {};
  await fillFromFugle(quotes, ['0050'], { FUGLE_API_KEY: 'k' }, day, { fetchImpl: fakeFetch({}, calls), now: now + 30 * 1000 });
  assert.equal(calls.length, 1);
  assert.equal(quotes['0050'], undefined);
  await fillFromFugle(quotes, ['0050'], { FUGLE_API_KEY: 'k' }, day, { fetchImpl: fakeFetch({}, calls), now: now + 61 * 1000 });
  assert.equal(calls.length, 2);
});

test('calls per minute stay under the free-plan limit', async () => {
  resetFugleLimiter(); noCache();
  const calls = [];
  const syms = Array.from({ length: FUGLE_MAX_PER_MINUTE + 10 }, (_, i) => String(1000 + i));
  await fillFromFugle({}, syms, { FUGLE_API_KEY: 'k' }, day, { fetchImpl: fakeFetch({}, calls), now: Date.parse('2026-12-30T03:00:00Z') });
  assert.equal(calls.length, FUGLE_MAX_PER_MINUTE);
  assert.ok(FUGLE_MAX_PER_MINUTE < 60);
});

test('/quote: TWSE down during trading hours -> Fugle price, Yahoo not needed', async (t) => {
  resetFugleLimiter();
  const { onRequestGet } = await import('../functions/quote.js');
  const original = { fetch: globalThis.fetch, caches: globalThis.caches };
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T02:00:00Z') }); // 台北 10:00，週三
  noCache();
  const hosts = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    hosts.push(new URL(u).host);
    if (u.includes('mis.twse.com.tw')) return new Response('', { status: 403 });
    if (u.includes('api.fugle.tw')) return new Response(JSON.stringify(body()), { status: 200 });
    return new Response('{}', { status: 500 });
  };
  try {
    const request = new Request('https://app.test/quote?symbols=2330&force=1', { headers: { authorization: 'Bearer owner-secret' } });
    const res = await onRequestGet({ request, env: { FUGLE_API_KEY: 'k', LINE_REMINDER_SYNC_TOKEN: 'owner-secret' } });
    const json = await res.json();
    assert.equal(json.quotes['2330'].source, 'Fugle');
    assert.equal(json.quotes['2330'].price, 1510);
    assert.ok(!hosts.includes('query1.finance.yahoo.com'));
  } finally {
    globalThis.fetch = original.fetch; globalThis.caches = original.caches;
  }
});

test('only the owner token turns Fugle on; family requests (no token or another token) stay on the old path', () => {
  const env = { FUGLE_API_KEY: 'k', LINE_REMINDER_SYNC_TOKEN: 'owner-secret' };
  const req = (auth) => new Request('https://app.test/quote?symbols=2330', auth ? { headers: { authorization: auth } } : {});
  assert.equal(fugleEnabledFor(req('Bearer owner-secret'), env), true);
  assert.equal(fugleEnabledFor(req(), env), false);
  assert.equal(fugleEnabledFor(req('Bearer family-token'), env), false);
  assert.equal(fugleEnabledFor(req('Bearer owner-secret'), { ...env, FUGLE_API_KEY: '' }), false);
  assert.equal(fugleEnabledFor(req('Bearer '), { ...env, LINE_REMINDER_SYNC_TOKEN: '' }), false);
});

test('/quote without the owner token never calls Fugle and does not read the owner cache', async (t) => {
  resetFugleLimiter();
  const { onRequestGet } = await import('../functions/quote.js');
  const original = { fetch: globalThis.fetch, caches: globalThis.caches };
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T02:00:00Z') });
  const keys = [];
  globalThis.caches = { default: { match: async (r) => { keys.push(r.url); return null; }, put: async () => {} } };
  const hosts = [];
  globalThis.fetch = async (url) => {
    const u = String(url); hosts.push(new URL(u).host);
    if (u.includes('mis.twse.com.tw')) return new Response('', { status: 403 });
    return new Response('{}', { status: 500 });
  };
  try {
    await onRequestGet({ request: new Request('https://app.test/quote?symbols=2330&force=1'), env: { FUGLE_API_KEY: 'k', LINE_REMINDER_SYNC_TOKEN: 'owner-secret' } });
    assert.ok(!hosts.includes('api.fugle.tw'));
    assert.ok(!keys.some((k) => k.includes('/fugle/')));
  } finally {
    globalThis.fetch = original.fetch; globalThis.caches = original.caches;
  }
});

test('front end sends the token on /quote only when the server already confirmed this device is the owner', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/app.jsx', import.meta.url), 'utf8');
  assert.match(src, /setQuoteOwnerToken\(isOwner \? zinfSyncToken : ""\)/);
  const fn = src.slice(src.indexOf('async function fetchQuotesWithFallback'), src.indexOf('async function fetchQuotesWithFallback') + 900);
  assert.match(fn, /ownerToken \? \{ headers: \{ authorization: "Bearer " \+ ownerToken \} \}/);
});
