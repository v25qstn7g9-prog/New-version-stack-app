import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet as tx, sessionAt, liveIsCurrent, nearExpiry } from '../functions/taifex-tx.js';

const at = (iso) => Date.parse(iso);
const yahoo = (time, price = 38572, prev = 38537) => [{ symbol: 'WTX&', exchange: 'TFE', price: { raw: String(price) }, regularMarketPreviousClose: { raw: String(prev) }, regularMarketOpen: { raw: '38535' }, regularMarketTime: time }];
// 2026-12-18 盤中期交所當天日報真的回過這組跟即時盤對不上的數字
const badToday = '<table><tr><td>TX</td><td>202701</td><td>38535</td><td>40111</td><td>38533</td><td>40075</td><td>▲1538</td><td>▲3.99%</td><td>39465</td></tr></table>';
const report = (price) => `<table><tr><td>TX</td><td>202701</td><td>38089</td><td>38575</td><td>37651</td><td>${price}</td><td>▲1615</td><td>▲4.38%</td><td>41066</td></tr></table>`;

function fakeFetch({ live, reports = {} }) {
  const asked = [];
  const fn = async (url, init) => {
    if (init?.body) {
      const d = init.body.get('queryDate'); asked.push(d);
      return new Response(reports[d] ?? '<table></table>');
    }
    if (live instanceof Error) throw live;
    return Response.json(live ?? []);
  };
  return { fn, asked };
}

test('session windows: day, night across midnight, weekend', () => {
  assert.equal(sessionAt(at('2026-12-18T04:58:00Z')).kind, 'day');          // 12:58 Fri
  assert.equal(sessionAt(at('2026-12-18T04:58:00Z')).open, true);
  const sat = sessionAt(at('2026-12-19T02:00:00Z'));                         // Sat 10:00
  assert.equal(sat.kind, 'night'); assert.equal(sat.open, false);
  const fri2am = sessionAt(at('2026-12-17T18:00:00Z'));                      // Fri 02:00
  assert.equal(fri2am.kind, 'night'); assert.equal(fri2am.open, true);
  assert.equal(nearExpiry(at('2026-12-15T16:00:00Z')), '202612');            // 12/16 settle day
  assert.equal(nearExpiry(at('2026-12-17T16:00:00Z')), '202701');
});

test('live quote inside the open session is used and marked fresh', async () => {
  const now = at('2026-12-18T04:58:00Z');
  const { fn, asked } = fakeFetch({ live: yahoo('2026-12-18T04:57:43Z'), reports: { '2026/12/18': badToday } });
  const body = await (await tx({ now, fetchImpl: fn })).json();
  assert.equal(body.ok, true); assert.equal(body.live, true); assert.equal(body.stale, false);
  assert.equal(body.quote.price, 38572); assert.equal(body.quote.change, 35); assert.equal(body.quote.changePct, 0.09);
  assert.equal(body.quote.expiry, '202701'); assert.equal(body.queryDate, '2026/12/18');
  assert.deepEqual(asked, []);
});

test('mid-session never reads today\'s daily report; stale live falls back to yesterday, flagged', async () => {
  const now = at('2026-12-18T04:58:00Z');
  const { fn, asked } = fakeFetch({ live: yahoo('2026-12-17T05:45:00Z', 38529), reports: { '2026/12/18': badToday, '2026/12/17': report(38529) } });
  const body = await (await tx({ now, fetchImpl: fn })).json();
  assert.ok(!asked.includes('2026/12/18'));
  assert.equal(body.queryDate, '2026/12/17'); assert.equal(body.quote.price, 38529);
  assert.equal(body.stale, true); assert.equal(body.isDelayedReport, true); assert.equal(body.live, false);
  assert.notEqual(body.quote.price, 40075);
});

test('after the day close, today\'s official report counts as current', async () => {
  const now = at('2026-12-18T06:10:00Z'); // 14:10
  const { fn } = fakeFetch({ live: new Error('down'), reports: { '2026/12/18': report(38600) } });
  const body = await (await tx({ now, fetchImpl: fn })).json();
  assert.equal(body.queryDate, '2026/12/18'); assert.equal(body.stale, false); assert.equal(body.session, 'regular_closed');
});

test('nothing confirmable returns ok:false instead of a guess', async () => {
  const { fn } = fakeFetch({ live: new Error('down') });
  const res = await tx({ now: at('2026-12-18T04:58:00Z'), fetchImpl: fn });
  assert.equal(res.status, 502); assert.equal((await res.json()).ok, false);
});

test('liveIsCurrent rejects a quote more than 10 minutes old while open', () => {
  const now = at('2026-12-18T04:58:00Z'); const win = sessionAt(now);
  assert.equal(liveIsCurrent(now - 9 * 60e3, win, now), true);
  assert.equal(liveIsCurrent(now - 11 * 60e3, win, now), false);
});
