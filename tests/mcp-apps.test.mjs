import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { handlePreparedAssetMcp, PREPARED_ASSET_TOOLS } from '../functions/ai-connector-prepared.js';
import {
  MCP_APP_MIME_TYPE,
  MCP_APPS_EXTENSION_ID,
  PORTFOLIO_VIEW_HTML,
  PORTFOLIO_VIEW_URI,
} from '../functions/mcp-app-portfolio.js';

// MCP Apps（互動 UI，規格 2026-01-26／SEP-1865）：持股總覽卡。
// 全部用 mock 的 KV／caches，不需要任何 secret 或網路。

const token = 'cccccccccccccccccccccccccccccccc';
const origin = 'https://assets.example';

let injectedQuote = null;
globalThis.caches = { default: {
  match: async (req) => {
    const u = String(req?.url || req);
    if (injectedQuote && u.includes('/response/')) return Response.json({ ...injectedQuote, fetchedAt: new Date().toISOString() });
    return null;
  },
  put: async () => {},
} };

function env(holdings = []) {
  const data = new Map([[`portfolio-sync:${token}`, JSON.stringify({ syncedAt: '2026-12-08T05:30:00.000Z', holdings, totalAssets: 1234567 })]]);
  return { health_kv: { get: async k => data.get(k) ?? null, put: async (k, v) => data.set(k, v), delete: async k => data.delete(k) } };
}

async function rpc(method, params, e = env()) {
  const res = await handlePreparedAssetMcp(new Request(`${origin}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
  }), e, { syncToken: token });
  assert.equal(res.status, 200);
  return res.json();
}

test('initialize 宣告 resources 能力與 MCP Apps 擴充（io.modelcontextprotocol/ui）', async () => {
  const { result } = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } } });
  assert.deepEqual(result.capabilities.tools, { listChanged: false });
  assert.deepEqual(result.capabilities.resources, { listChanged: false });
  assert.deepEqual(result.capabilities.extensions[MCP_APPS_EXTENSION_ID], { mimeTypes: ['text/html;profile=mcp-app'] });
  assert.equal(result.protocolVersion, '2025-11-25');
});

test('resources/list 有 ui:// 資源且 mimeType 是 text/html;profile=mcp-app', async () => {
  const { result } = await rpc('resources/list', {});
  const r = result.resources.find(x => x.uri === PORTFOLIO_VIEW_URI);
  assert.ok(r, JSON.stringify(result));
  assert.equal(PORTFOLIO_VIEW_URI, 'ui://stock/portfolio.html');
  assert.match(r.uri, /^ui:\/\//);
  assert.equal(r.mimeType, 'text/html;profile=mcp-app');
  assert.ok(r.name && r.description);
  assert.deepEqual(r._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  const t = await rpc('resources/templates/list', {});
  assert.deepEqual(t.result, { resourceTemplates: [] });
});

test('resources/read 回傳完整的自含 HTML；不存在的 URI 回錯誤', async () => {
  const { result } = await rpc('resources/read', { uri: PORTFOLIO_VIEW_URI });
  assert.equal(result.contents.length, 1);
  const c = result.contents[0];
  assert.equal(c.uri, PORTFOLIO_VIEW_URI);
  assert.equal(c.mimeType, 'text/html;profile=mcp-app');
  assert.equal(c.text, PORTFOLIO_VIEW_HTML);
  assert.match(c.text, /^<!DOCTYPE html>/);
  assert.match(c.text, /<\/html>\s*$/);
  assert.match(c.text, /name="viewport"/);
  assert.match(c.text, /ui\/initialize/);
  assert.match(c.text, /ui\/notifications\/tool-result/);
  assert.match(c.text, /ui\/notifications\/initialized/);
  assert.match(c.text, /prefers-reduced-motion/);
  assert.match(c.text, /min-height:44px/);
  // 自含：沒有外部腳本、樣式、字型或圖片，也不自己連網。
  assert.doesNotMatch(c.text, /<script[^>]+src=/i);
  assert.doesNotMatch(c.text, /<link[^>]+href=/i);
  assert.doesNotMatch(c.text, /https?:\/\//i);
  assert.doesNotMatch(c.text, /\bfetch\(|XMLHttpRequest|WebSocket/);
  // 台股習慣：紅漲綠跌（跟 clean.css 的 --z-gain／--z-loss 一致）。
  assert.match(c.text, /--gain:#ff9999;--loss:#00d26a/);
  assert.match(c.text, /--gain:#cf1d19;--loss:#007a38/);
  // 純顯示，不含投資建議字眼。
  assert.doesNotMatch(c.text, /建議|買進|賣出|加碼|減碼/);

  const missing = await rpc('resources/read', { uri: 'ui://stock/nope.html' });
  assert.equal(missing.error.code, -32002);
});

test('portfolio_live_snapshot 有 _meta.ui.resourceUri（含舊格式），其他工具不變', async () => {
  const { result } = await rpc('tools/list', {});
  const tool = result.tools.find(t => t.name === 'portfolio_live_snapshot');
  assert.equal(tool._meta.ui.resourceUri, PORTFOLIO_VIEW_URI);
  assert.equal(tool._meta['ui/resourceUri'], PORTFOLIO_VIEW_URI);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tool), ['name', 'title', 'annotations', 'description', 'inputSchema', '_meta']);
  for (const t of result.tools.filter(x => x.name !== 'portfolio_live_snapshot')) assert.equal(t._meta, undefined, t.name);
  assert.equal(result.tools.length, PREPARED_ASSET_TOOLS.length);
  // 每個工具引用的 ui:// 資源都讀得到。
  for (const t of result.tools.filter(x => x._meta?.ui?.resourceUri)) {
    const read = await rpc('resources/read', { uri: t._meta.ui.resourceUri });
    assert.equal(read.result.contents[0].mimeType, MCP_APP_MIME_TYPE);
  }
});

const HOLDINGS = [
  { symbol: '2330', name: '台積電', shares: 1000, avgCost: 600 },
  { symbol: '0056', name: '元大高股息', shares: 2000, avgCost: 40 },
];
const QUOTES = {
  '2330': { price: 1000.5, prevClose: 990, source: 'test', asOfDate: '2026-12-08' },
  '0056': { price: 38.12, prevClose: 38, source: 'test', asOfDate: '2026-12-08' },
  TAIEX: { price: 28000, prevClose: 27900, source: 'test', asOfDate: '2026-12-08' },
};

async function liveCall() {
  injectedQuote = { ok: true, status: 'complete', quotes: QUOTES, missing: [] };
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('offline', { status: 503 });
  try {
    return (await rpc('tools/call', { name: 'portfolio_live_snapshot', arguments: {} }, env(HOLDINGS))).result;
  } finally {
    globalThis.fetch = original;
    injectedQuote = null;
  }
}

test('portfolio_live_snapshot 的文字輸出不變：仍是 structuredContent 的 JSON，結果沒有多加欄位', async () => {
  const r = await liveCall();
  assert.deepEqual(Object.keys(r), ['content', 'structuredContent', 'isError']);
  assert.equal(r.isError, false);
  assert.equal(r.content.length, 1);
  assert.equal(r.content[0].type, 'text');
  assert.equal(r.content[0].text, JSON.stringify(r.structuredContent));
  const d = r.structuredContent;
  assert.deepEqual(Object.keys(d), ['ok', 'found', 'syncedAt', 'quoteFetchedAt', 'quoteStatus', 'coverage', 'totals', 'holdings', 'missingQuotes', 'index', 'note']);
  assert.deepEqual(Object.keys(d.holdings[0]), ['symbol', 'name', 'shares', 'avgCost', 'latestPrice', 'prevClose', 'marketValue', 'dailyChange', 'dailyChangePct', 'quoteSource', 'quoteAsOf', 'stale']);
  assert.equal(d.holdings[0].marketValue, 1000500);
});

// ── 卡片本身：在沒有瀏覽器的環境用最小 DOM 跑內嵌腳本，模擬主機的 postMessage ──
function runView() {
  const html = PORTFOLIO_VIEW_HTML;
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const nodes = new Map();
  const make = (tag) => ({
    tagName: tag, children: [], className: '', hidden: false, disabled: false, _text: '', listeners: {},
    set textContent(v) { this._text = String(v); this.children = []; },
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    setAttribute(k, v) { this[k] = v; },
  });
  for (const id of ['refresh', 'total', 'tpl', 'tpct', 'list', 'meta', 'warn']) nodes.set(id, make('div'));
  nodes.get('refresh').hidden = true;
  const sent = [];
  const listeners = [];
  const documentElement = { setAttribute(k, v) { this[k] = v; }, scrollHeight: 400, scrollWidth: 375, style: {} };
  const window = {
    parent: { postMessage: (m) => sent.push(m) },
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    matchMedia: () => ({ matches: false }),
  };
  const document = { getElementById: (id) => nodes.get(id), createElement: make, documentElement, body: {} };
  vm.runInNewContext(script, { window, document, setTimeout: () => 0, Promise, Number, Date, JSON, Math, String, Array, isFinite });
  const deliver = (data) => listeners.forEach(fn => fn({ data }));
  return { nodes, sent, deliver, documentElement };
}

const flush = () => new Promise(r => setImmediate(r));

test('卡片：ui/initialize 握手、套用主機主題、收到 tool-result 後畫出持股與合計（紅漲綠跌）', async () => {
  const { nodes, sent, deliver, documentElement } = runView();
  const init = sent.find(m => m.method === 'ui/initialize');
  assert.ok(init && init.id != null);
  assert.equal(init.params.protocolVersion, '2026-01-26');
  deliver({ jsonrpc: '2.0', id: init.id, result: { protocolVersion: '2026-01-26', hostCapabilities: { serverTools: {} }, hostContext: { theme: 'light' } } });
  await flush();
  assert.ok(sent.some(m => m.method === 'ui/notifications/initialized'));
  assert.equal(documentElement['data-theme'], 'light');
  assert.equal(nodes.get('refresh').hidden, false, '主機能代呼工具時才顯示重新整理');

  const r = await liveCall();
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: r });
  const rows = nodes.get('list').children;
  assert.equal(rows.length, 2);
  // 2330：市值 1,000,500 − 成本 600,000 = +400,500（+66.75%），紅色
  assert.match(rows[0].textContent, /台積電2330/);
  assert.match(rows[0].textContent, /\+400,500/);
  assert.match(rows[0].textContent, /\+66\.75%/);
  assert.match(rows[0].textContent, /1,000 股 · 均價 600\.00 · 現價 1,000\.50/);
  assert.match(rows[0].children[1].className, /gain/);
  // 0056：76,240 − 80,000 = −3,760（−4.70%），綠色
  assert.match(rows[1].textContent, /−3,760/);
  assert.match(rows[1].textContent, /−4\.70%/);
  assert.match(rows[1].children[1].className, /loss/);
  assert.equal(nodes.get('total').textContent, 'NT$ 1,076,740');
  assert.equal(nodes.get('tpl').textContent, '+396,740');
  assert.match(nodes.get('tpl').className, /gain/);
  assert.equal(nodes.get('tpct').textContent, '+58.34%');
  assert.equal(nodes.get('warn').hidden, true);

  deliver({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } });
  assert.equal(documentElement['data-theme'], 'dark');
});

test('卡片：沒有 structuredContent 時改讀文字 JSON；缺報價時不補猜並提示', async () => {
  const { nodes, deliver } = runView();
  const data = {
    ok: true, found: true, syncedAt: null, quoteFetchedAt: null, coverage: { quotedHoldings: 1, totalHoldings: 2 },
    totals: { coveredMarketValue: 5000 },
    holdings: [
      { symbol: '2330', name: '台積電', shares: 10, avgCost: 400, latestPrice: 500, marketValue: 5000 },
      { symbol: '2317', name: '鴻海', shares: 10, avgCost: 100, latestPrice: null, marketValue: null },
    ],
  };
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
  const rows = nodes.get('list').children;
  assert.match(rows[0].textContent, /\+1,000/);
  assert.match(rows[1].textContent, /—/);
  assert.equal(nodes.get('tpl').textContent, '+1,000');
  assert.equal(nodes.get('warn').hidden, false);
  assert.match(nodes.get('warn').textContent, /報價不完整/);
});

test('卡片：沒有同步快照或工具錯誤時顯示說明，不顯示假數字', () => {
  const { nodes, deliver } = runView();
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { ok: true, found: false, holdings: [] } } });
  assert.match(nodes.get('list').textContent, /還沒有同步快照/);
  assert.equal(nodes.get('total').textContent, '—');
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { isError: true, structuredContent: { ok: false, error: 'boom' } } });
  assert.match(nodes.get('list').textContent, /暫時讀不到持股資料：boom/);
});
