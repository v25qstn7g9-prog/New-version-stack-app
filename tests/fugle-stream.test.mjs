// 擁有者裝置盤中每 4 秒的富果即時成交：一條 WebSocket、有人讀才連、斷線不立刻重連、家人裝置讀不到。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FugleStream, onRequestFastQuotes, parseStreamSymbols, inStreamHours, IDLE_CLOSE_MS } from '../functions/fugle-stream.js';

const OPEN = Date.parse('2026-12-30T02:00:00Z'); // 週三台北 10:00
const us = (ms) => ms * 1000;

function fakeSocket() {
  const sent = [], handlers = {};
  return {
    sent, closed: null,
    send(m) { sent.push(JSON.parse(m)); },
    close(code) { this.closed = code; },
    addEventListener(type, fn) { handlers[type] = fn; },
    emit(type, ev) { handlers[type]?.(ev); },
    msg(obj) { handlers.message?.({ data: JSON.stringify(obj) }); },
  };
}

const streams = [];
// 測試失敗時也清掉 keepalive 計時器，測試程式才會結束。
test.afterEach(() => { streams.forEach((s) => { if (s.timer) clearInterval(s.timer); }); streams.length = 0; });

function makeStream({ now = OPEN } = {}) {
  const clock = { now };
  const sockets = [];
  const s = new FugleStream({}, { FUGLE_API_KEY: 'k' }, {
    now: () => clock.now,
    openSocket: async (key) => { assert.equal(key, 'k'); const ws = fakeSocket(); sockets.push(ws); return ws; },
  });
  streams.push(s);
  return { s, clock, sockets };
}
const read = (s, symbols) => s.fetch(new Request(`https://fugle-stream.local/ticks?symbols=${symbols}`)).then((r) => r.json());
const stop = (s) => { if (s.timer) clearInterval(s.timer); };

test('symbols: at most 4 Taiwan codes, duplicates and junk dropped', () => {
  assert.deepEqual(parseStreamSymbols('0050,0056,2330,0050,VOO,00878,2454'), ['0050', '0056', '2330', '00878']);
  assert.deepEqual(parseStreamSymbols(''), []);
});

test('stream hours: weekdays 08:55–13:40 Taipei only', () => {
  assert.equal(inStreamHours(OPEN), true);
  assert.equal(inStreamHours(Date.parse('2026-12-30T00:50:00Z')), false); // 08:50
  assert.equal(inStreamHours(Date.parse('2026-12-30T05:45:00Z')), false); // 13:45
  assert.equal(inStreamHours(Date.parse('2027-01-02T02:00:00Z')), false); // 週六
});

test('first read connects once, subscribes 3 holdings + TAIEX (4 of 5) after auth, and returns real trades', async () => {
  const { s, sockets } = makeStream();
  await read(s, '0050,0056,2330');
  await read(s, '0050,0056,2330');
  assert.equal(sockets.length, 1);
  const ws = sockets[0];
  assert.equal(ws.sent.length, 0); // 驗證成功前不送訂閱
  ws.msg({ event: 'authenticated', data: {} });
  assert.deepEqual(ws.sent, [
    { event: 'subscribe', data: { channel: 'trades', symbols: ['0050', '0056', '2330'] } },
    { event: 'subscribe', data: { channel: 'indices', symbols: ['IX0001'] } },
  ]);
  ws.msg({ event: 'subscribed', data: [{ id: 'a', channel: 'trades', symbol: '0050' }, { id: 'b', channel: 'trades', symbol: '0056' }, { id: 'c', channel: 'trades', symbol: '2330' }] });
  ws.msg({ event: 'subscribed', data: { id: 'd', channel: 'indices', symbol: 'IX0001' } });
  ws.msg({ event: 'data', channel: 'trades', id: 'c', data: { symbol: '2330', price: 1510, time: us(OPEN - 2000), serial: 10 } });
  ws.msg({ event: 'data', channel: 'indices', id: 'd', data: { symbol: 'IX0001', index: 23001.5, time: us(OPEN - 1000) } });
  const out = await read(s, '0050,0056,2330');
  assert.equal(out.stream, 'connected');
  assert.deepEqual(out.quotes, { 2330: { price: 1510, time: OPEN - 2000 } });
  assert.deepEqual(out.index, { price: 23001.5, time: OPEN - 1000 });
  assert.equal(ws.sent.length, 2); // 已訂閱的不重複送
  stop(s);
});

test('a late snapshot never overwrites a newer trade; a trade from yesterday is not returned', async () => {
  const { s, sockets } = makeStream();
  await read(s, '2330');
  const ws = sockets[0];
  ws.msg({ event: 'authenticated' });
  ws.msg({ event: 'data', channel: 'trades', data: { symbol: '2330', price: 1515, time: us(OPEN - 1000), serial: 20 } });
  ws.msg({ event: 'snapshot', channel: 'trades', data: { symbol: '2330', price: 1500, time: us(OPEN - 9000), serial: 5 } });
  assert.equal((await read(s, '2330')).quotes['2330'].price, 1515);
  s.ticks.set('2330', { price: 1490, time: OPEN - 24 * 3600_000, serial: 1 });
  assert.deepEqual((await read(s, '2330')).quotes, {});
  stop(s);
});

test('a dropped connection waits before reconnecting (5 s, then 10 s), not immediately', async () => {
  const { s, clock, sockets } = makeStream();
  await read(s, '2330');
  sockets[0].emit('close', { code: 1006 });
  sockets[0].emit('error', {}); // close 與 error 只算一次
  await read(s, '2330');
  assert.equal(sockets.length, 1);
  assert.equal(s.status, 'backoff');
  clock.now += 5_000;
  await read(s, '2330');
  assert.equal(sockets.length, 2);
  sockets[1].emit('close', { code: 1006 });
  clock.now += 5_000;
  await read(s, '2330');
  assert.equal(sockets.length, 2);
  clock.now += 5_000;
  await read(s, '2330');
  assert.equal(sockets.length, 3);
  stop(s);
});

test('rejected key backs off 30 minutes; connection limit (1013) backs off 2 minutes', async () => {
  const { s, clock, sockets } = makeStream();
  await read(s, '2330');
  sockets[0].msg({ event: 'error', code: 1000, data: { message: 'Invalid authentication credentials' } });
  sockets[0].emit('close', { code: 1001 });
  clock.now += 29 * 60_000;
  await read(s, '2330');
  assert.equal(sockets.length, 1);
  clock.now += 60_000;
  await read(s, '2330');
  assert.equal(sockets.length, 2);
  sockets[1].emit('close', { code: 1013 });
  clock.now += 119_000;
  await read(s, '2330');
  assert.equal(sockets.length, 2);
  stop(s);
});

test('subscription limit error: the same set is not re-sent; holdings change unsubscribes by id', async () => {
  const { s, sockets } = makeStream();
  await read(s, '0050,2330');
  const ws = sockets[0];
  ws.msg({ event: 'authenticated' });
  ws.msg({ event: 'subscribed', data: [{ id: 'a', channel: 'trades', symbol: '0050' }, { id: 'c', channel: 'trades', symbol: '2330' }] });
  ws.msg({ event: 'subscribed', data: { id: 'd', channel: 'indices', symbol: 'IX0001' } });
  ws.sent.length = 0;
  await read(s, '2330,0056');
  assert.deepEqual(ws.sent, [
    { event: 'unsubscribe', data: { ids: ['a'] } },
    { event: 'subscribe', data: { channel: 'trades', symbols: ['0056'] } },
  ]);
  ws.msg({ event: 'error', code: 1001, data: { message: 'Subscription limit exceeded' } });
  ws.sent.length = 0;
  s.syncSubscriptions();
  assert.deepEqual(ws.sent, []);
  stop(s);
});

test('nobody reading for 90 s, or after the session, closes the connection; outside hours nothing connects', async () => {
  const { s, clock, sockets } = makeStream();
  await read(s, '2330');
  sockets[0].msg({ event: 'authenticated' });
  clock.now += 20_000;
  s.keepalive();
  assert.deepEqual(sockets[0].sent.at(-1), { event: 'ping' });
  clock.now += IDLE_CLOSE_MS;
  s.keepalive();
  assert.equal(sockets[0].closed, 1000);
  assert.equal(s.ws, null);
  assert.equal(s.timer, null);

  const late = makeStream({ now: Date.parse('2026-12-30T06:00:00Z') });
  const out = await read(late.s, '2330');
  assert.equal(late.sockets.length, 0);
  assert.equal(out.stream, 'closed');
});

test('/api/fast-quotes: owner token only; family devices get 403 and never reach the stream', async () => {
  const calls = [];
  const env = {
    FUGLE_API_KEY: 'k', LINE_REMINDER_SYNC_TOKEN: 'owner-secret',
    FUGLE_STREAM: { idFromName: (n) => n, get: (id) => ({ fetch: async (u) => { calls.push([id, u]); return Response.json({ ok: true, quotes: {} }); } }) },
  };
  const req = (auth) => new Request('https://app.test/api/fast-quotes?symbols=0050,0056,2330,00878,2454', auth ? { headers: { authorization: auth } } : {});
  assert.equal((await onRequestFastQuotes({ request: req(), env })).status, 403);
  assert.equal((await onRequestFastQuotes({ request: req('Bearer family'), env })).status, 403);
  assert.equal((await onRequestFastQuotes({ request: req('Bearer owner-secret'), env: { ...env, FUGLE_API_KEY: '' } })).status, 403);
  assert.equal(calls.length, 0);
  const ok = await onRequestFastQuotes({ request: req('Bearer owner-secret'), env });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, [['owner', 'https://fugle-stream.local/ticks?symbols=0050%2C0056%2C2330%2C00878']]);
});

test('worker exports the Durable Object and wrangler binds it with a migration', () => {
  const worker = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const wrangler = fs.readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(worker, /export \{ FugleStream \} from "\.\/functions\/fugle-stream\.js"/);
  assert.match(worker, /\/api\/fast-quotes/);
  assert.match(wrangler, /"name": "FUGLE_STREAM", "class_name": "FugleStream"/);
  assert.match(wrangler, /"new_sqlite_classes": \["FugleStream"\]/);
});

// 前端：抽出 app.jsx 的兩個小函式來測（只改價格與時間，舊的報價不會把較新的富果價蓋回去）。
const src = fs.readFileSync(new URL('../src/app.jsx', import.meta.url), 'utf8');
const pick = (name) => { const i = src.indexOf(`function ${name}(`); return src.slice(i, src.indexOf('\n}\n', i) + 2); };
const taipeiDateKey = (d) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
// eslint-disable-next-line no-new-func
const fe = new Function('taipeiDateKey', `const quoteTimeMs = (v) => (v instanceof Date ? v.getTime() : Date.parse(v || "")) || 0;\n${pick('applyFastTicks')}\n${pick('keepNewerFastTick')}\nreturn { applyFastTicks, keepNewerFastTick };`)(taipeiDateKey);

test('front end: a fast tick only replaces price/time when it is newer, keeps prevClose and volume', () => {
  const t0 = '2026-12-30T02:00:00.000Z';
  const map = { 2330: { price: 1500, prevClose: 1490, volume: 12000, asOfDate: t0, source: 'TWSE' } };
  const idx = { price: 23000, prevClose: 22900, asOfDate: t0 };
  const r = fe.applyFastTicks(map, idx, { quotes: { 2330: { price: 1505, time: OPEN + 3000 }, 9999: { price: 1, time: OPEN + 3000 } }, index: { price: 23010, time: OPEN + 2000 } });
  assert.equal(r.changed, true);
  assert.equal(r.map['2330'].price, 1505);
  assert.equal(r.map['2330'].prevClose, 1490);
  assert.equal(r.map['2330'].volume, 12000);
  assert.equal(r.map['2330'].fastTick, true);
  assert.equal(r.map['9999'], undefined);
  assert.equal(r.marketIndex.price, 23010);
  const older = fe.applyFastTicks(map, idx, { quotes: { 2330: { price: 1400, time: OPEN - 1000 } } });
  assert.equal(older.changed, false);
  assert.equal(older.map['2330'].price, 1500);
});

test('front end: the 15-second quote keeps the newer fast price, but wins when it is newer', () => {
  const prev = { price: 1505, asOfDate: new Date(OPEN + 3000), fastTick: true };
  const staleTwse = { price: 1500, prevClose: 1490, asOfDate: new Date(OPEN).toISOString() };
  assert.equal(fe.keepNewerFastTick(staleTwse, prev).price, 1505);
  assert.equal(fe.keepNewerFastTick(staleTwse, prev).prevClose, 1490);
  const newTwse = { ...staleTwse, price: 1510, asOfDate: new Date(OPEN + 9000).toISOString() };
  assert.equal(fe.keepNewerFastTick(newTwse, prev).price, 1510);
  assert.equal(fe.keepNewerFastTick(staleTwse, { ...prev, fastTick: false }).price, 1500);
});

test('front end: fast ticks run only on the owner device and skip the 15-second radar tape', () => {
  assert.match(src, /useOwnerFastTicks\(holdingsWithShares, zinfSyncToken, ready && isOwner\)/);
  assert.match(src, /if\(d\.fastTick\)return;/);
  assert.match(src, /const FAST_TICK_MS = 3000;/);
  // 狀態列的「每 3 秒」只在富果連線真的回 connected 時出現
  assert.match(src, /data\?\.stream === "connected"\) window\.dispatchEvent\(new CustomEvent\("fastTicksAlive"\)\)/);
  assert.match(src, /window\.addEventListener\("fastTicksAlive", onAlive\)/);
});
