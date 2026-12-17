import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { handlePreparedAssetMcp } from '../functions/ai-connector-prepared.js';

const widget = crypto.randomUUID();
const hub = crypto.randomUUID();
const owner = crypto.randomUUID();
const syncedAt = '2026-01-01T00:00:00.000Z';
const path = '/api/widget-summary';

function fixture(t, { synced = true, fx = true, outage = false } = {}) {
  const snapshot = { syncedAt, totalAssets: 1, holdings: [{ symbol: '2330', shares: 10 }, { symbol: 'VOO', shares: 2 }] };
  const env = {
    WIDGET_READ_TOKEN: widget, SI_HUB_READ_TOKEN: hub, LINE_REMINDER_SYNC_TOKEN: owner,
    health_kv: {
      get: async key => synced && key === 'portfolio-sync:' + owner ? JSON.stringify(snapshot) : null,
      put: t.mock.fn(), delete: t.mock.fn(),
    },
  };
  const quotes = {
    '2330': { price: 100, prevClose: 90 }, VOO: { price: 50, prevClose: 51 },
    TAIEX: { price: 20000, prevClose: 19900 },
    ...(fx && { USDTWD: { price: 32 } }),
  };
  const fetchedAt = new Date().toISOString();
  globalThis.caches = { default: {
    match: async req => !outage && req.url.includes('/response/')
      ? Response.json({ ok: true, quotes, fetchedAt, status: fx ? 'complete' : 'partial', missing: fx ? [] : ['USDTWD'] })
      : null,
    put: async () => {},
  } };
  t.mock.method(globalThis, 'fetch', async url => {
    // Leave just FX available so quote.js reaches its failed-TWSE diagnostic path.
    if (outage && String(url).includes('/chart/TWD%3DX')) {
      const now = Math.floor(Date.now() / 1000);
      return Response.json({ chart: { result: [{
        timestamp: [now - 86400, now], indicators: { quote: [{ close: [31, 32] }] },
      }] } });
    }
    return new Response(null, { status: 503 });
  });
  t.after(() => {
    delete globalThis.caches;
    assert.equal(env.health_kv.put.mock.callCount(), 0);
    assert.equal(env.health_kv.delete.mock.callCount(), 0);
  });
  return { env, fetchedAt };
}

async function call(env, status, { token = widget, route = path, method = 'GET', body, headers } = {}) {
  const res = await worker.fetch(new Request('https://example.test' + route, {
    method, body, headers: headers ?? { authorization: 'Bearer ' + token },
  }), env, {});
  assert.equal(res.status, status);
  if (route.startsWith(path)) assert.equal(res.headers.get('cache-control'), 'no-store');
  return res.json();
}

test('widget matches portfolio_live_snapshot totals and exposes only summary fields', async t => {
  const { env, fetchedAt } = fixture(t);
  const data = await call(env, 200, { route: path + '?force=1' });
  const res = await handlePreparedAssetMcp(new Request('https://example.test/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'portfolio_live_snapshot', arguments: {} } }),
  }), env, { syncToken: hub });
  const { totals } = (await res.json()).result.structuredContent;
  assert.equal(totals.coveredMarketValue, 4200);
  assert.equal(totals.coveredDailyChange, 36);
  assert.deepEqual(data, {
    ok: true, totalAssets: totals.coveredMarketValue, todayChange: totals.coveredDailyChange,
    todayChangePct: totals.coveredDailyChangePct, currency: 'TWD', quoteStatus: 'complete',
    quoteFetchedAt: fetchedAt, syncedAt, generatedAt: new Date(data.generatedAt).toISOString(),
  });
});

test('widget accepts only its dedicated Bearer and only GET', async t => {
  const { env } = fixture(t);
  for (const token of [crypto.randomUUID(), hub, owner]) await call(env, 401, { token });
  for (const headers of [{}, { 'x-api-key': widget }, { authorization: widget }]) {
    await call(env, 401, { headers, route: path + '?token=' + widget });
  }
  await call({ ...env, WIDGET_READ_TOKEN: undefined }, 503);
  await call({ ...env, SI_HUB_READ_TOKEN: undefined }, 503);
  await call(env, 405, { method: 'POST' });
});

test('widget token cannot authorize other APIs or legacy writes', async t => {
  const { env } = fixture(t);
  for (const route of ['/api/portfolio-sync', '/api/pending-trades', '/api/pending-trades/resolve']) {
    await call(env, 403, { route });
    await call(env, 403, { route: route + '?token=' + widget, headers: {} });
    await call(env, 403, { route, method: 'POST' });
    await call(env, 403, { route, method: 'POST', headers: {}, body: JSON.stringify({ token: widget }) });
  }
});

test('no owner snapshot preserves reason and returns null totals', async t => {
  const { env } = fixture(t, { synced: false });
  const data = await call(env, 200);
  assert.equal(data.ok, true);
  assert.equal(data.reason, 'awaiting_first_sync');
  for (const key of ['totalAssets', 'todayChange', 'todayChangePct', 'quoteStatus', 'quoteFetchedAt', 'syncedAt']) {
    assert.equal(data[key], null);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('missing FX excludes US holdings', async t => {
  const { env } = fixture(t, { fx: false });
  const data = await call(env, 200);
  assert.equal(data.quoteStatus, 'partial');
  assert.equal(data.totalAssets, 1000);
  assert.equal(data.todayChange, 100);
});

test('quote outage does not write diagnostics to KV', async t => {
  const { env } = fixture(t, { outage: true });
  const data = await call(env, 200);
  assert.ok(fetch.mock.callCount() > 0);
  assert.equal(data.totalAssets, null);
  assert.equal(data.quoteStatus, 'partial');
});
