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

test('TAIFEX holiday eve night follows the next exchange business day, not the next weekday', async () => {
  for (const [now, date] of [
    ['2026-12-24T15:00:00+08:00', '2026/12/28'],
    ['2026-12-25T02:00:00+08:00', '2026/12/28'],
    ['2026-12-31T15:00:00+08:00', '2027/01/04'],
    ['2027-01-01T04:59:00+08:00', '2027/01/04'],
    ['2026-12-18T16:00:00+08:00', '2026/12/21'],
    ['2027-02-01T16:00:00+08:00', '2027/02/11'],
    ['2026-07-09T16:00:00+08:00', '2026/07/13'],
  ]) {
    const { fn } = fakeFetch({ live: yahoo(now) });
    const body = await (await tx({ now: at(now), fetchImpl: fn })).json();
    assert.deepEqual([body.session, body.marketOpen, body.sessionTradeDate], ['after_hours', true, date], now);
  }
});

test('holidays do not open day or night sessions, and fallback skips their reports', async () => {
  for (const [holiday, prior] of [['2026-12-25', '2026/12/24'], ['2027-01-01', '2026/12/31']]) {
    for (const time of ['05:00:00', '10:00:00', '15:00:00', '16:00:00']) {
      const now = holiday + 'T' + time + '+08:00';
      const { fn, asked } = fakeFetch({ live: yahoo(now), reports: { [prior]: report(38000) } });
      const body = await (await tx({ now: at(now), fetchImpl: fn })).json();
      assert.deepEqual([body.session, body.marketOpen, body.live, body.stale, body.queryDate], ['holiday', false, false, true, prior], now);
      assert.deepEqual(asked, [prior], now);
    }
  }
  const reopen = '2026-12-28T08:45:00+08:00';
  const { fn } = fakeFetch({ live: yahoo(reopen) });
  const live = await (await tx({ now: at(reopen), fetchImpl: fn })).json();
  assert.deepEqual([live.session, live.marketOpen, live.sessionTradeDate], ['regular', true, '2026/12/28']);
});

test('outside published calendar years the endpoint does not infer market open', async () => {
  const now = '2028-01-03T10:00:00+08:00';
  const { fn, asked } = fakeFetch({ live: yahoo(now) });
  const res = await tx({ now: at(now), fetchImpl: fn });
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.deepEqual([body.ok, body.marketOpen, body.sessionTradeDate, body.session], [false, null, null, 'calendar_unknown']);
  assert.deepEqual(asked, []);
});

test('holiday-adjusted near-month expiry stays on the contract that settles on the postponed day', async () => {
  for (const [time, settleDate, following, expiry] of [
    ['2026-02-11T16:00:00+08:00', '2026/02/23', '2026-02-24', '202602'],
    ['2027-09-14T16:00:00+08:00', '2027/09/16', '2027-09-17', '202709'],
  ]) {
    const { fn } = fakeFetch({ live: yahoo(time) });
    const body = await (await tx({ now: at(time), fetchImpl: fn })).json();
    assert.equal(body.queryDate, settleDate);
    assert.equal(body.quote.expiry, expiry);
    assert.notEqual(nearExpiry(at(following+'T00:00:00+08:00')), expiry);
  }
});

const holdingsRequest = new Request('https://fixture.invalid/taifex-tx?view=holdings');
test('holdings quotes refresh across a Friday night through Saturday 05:20, then pause until Monday', async () => {
  const { holdingsTxSchedule } = await import('../functions/taifex-tx.js');
  const before = at('2026-12-19T05:19:30+08:00');
  const cutoff = at('2026-12-19T05:20:00+08:00');
  assert.equal(holdingsTxSchedule(before).nextPollAt, before + 15000);
  assert.equal(holdingsTxSchedule(cutoff).nextPollAt, at('2026-12-21T08:45:00+08:00'));
  assert.equal(holdingsTxSchedule(before).windows.night.tradeDay, at('2026-12-21T00:00:00+08:00'));
});

test('holdings quotes keep the two official closes separate and reject reports with substituted dates', async () => {
  const now = at('2026-12-19T05:19:00+08:00');
  const get = async (badDate) => (await tx({ request: holdingsRequest, now, fetchImpl: async url => {
    if (url.includes('yahoo.com')) return Response.json(yahoo('2026-12-18T13:44:00+08:00'));
    const q = new URL(url).searchParams;
    const night = q.get('marketCode') === '1';
    assert.equal(q.get('queryDate'), night ? '2026/12/21' : '2026/12/18');
    const date = badDate && night ? '2026/12/17' : '2026/12/18';
    const label = night ? '15:00~次日05:00 盤後交易時段行情表' : '08:45~13:45 一般交易時段行情表';
    return new Response(`${date}&nbsp;&nbsp;${label}<br>${report(night ? 38600 : 38500)}`);
  } })).json();
  const result = await get(false);
  assert.equal(result.day.quote.price, 38500);
  assert.equal(result.night.quote.price, 38600);
  assert.equal(result.night.tradeDate, '2026/12/21');
  assert.equal((await get(true)).night.status, 'unavailable');
});
