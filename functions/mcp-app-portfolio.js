/**
 * functions/mcp-app-portfolio.js
 *
 * MCP Apps（互動 UI 擴充，規格 2026-01-26／SEP-1865）：「持股總覽」卡。
 *
 * - 支援 MCP Apps 的主機（Claude、ChatGPT、VS Code、Goose、Microsoft Copilot…）呼叫
 *   portfolio_live_snapshot 後，會用 resources/read 讀這份 HTML，放進沙盒 iframe，
 *   再用 postMessage（ui/* JSON-RPC）把工具結果的 structuredContent 傳進來畫卡片。
 * - 不支援的主機會忽略 tool._meta，照舊只讀文字結果；工具的文字輸出完全不變。
 * - 純顯示：卡片只讀主機轉來的工具結果，不自己連網（CSP 不開任何外部網域）、不改任何資料。
 *   未實現損益＝市值 − 股數 × 均價，只在卡片上顯示用，不寫回、不影響 App 的任何計算。
 */

export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const PORTFOLIO_VIEW_URI = "ui://stock/portfolio.html";
// 會用這張卡顯示結果的工具。
export const PORTFOLIO_VIEW_TOOLS = ["portfolio_live_snapshot"];

export const PORTFOLIO_VIEW_META = {
  ui: {
    // 不需要任何外部連線或外部資源：資料都經主機的 postMessage 傳進來。
    csp: { connectDomains: [], resourceDomains: [] },
    prefersBorder: true,
  },
};

export const PORTFOLIO_VIEW_RESOURCE = {
  uri: PORTFOLIO_VIEW_URI,
  name: "portfolio_overview",
  title: "持股總覽",
  description: "持股總覽互動卡：各持股的股數、均價、現價、未實現損益（金額與 %），以及總市值與總損益。只顯示 portfolio_live_snapshot 的結果，唯讀。",
  mimeType: MCP_APP_MIME_TYPE,
  _meta: PORTFOLIO_VIEW_META,
};

// 加在工具定義上的 _meta（新格式 ui.resourceUri；舊格式 ui/resourceUri 給還沒更新的主機）。
export function portfolioViewToolMeta() {
  return { ui: { resourceUri: PORTFOLIO_VIEW_URI }, "ui/resourceUri": PORTFOLIO_VIEW_URI };
}

export const PORTFOLIO_VIEW_HTML = `<!DOCTYPE html>
<html lang="zh-Hant-TW" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<title>持股總覽</title>
<style>
/* 配色照存股 App 的 clean 主題（clean.css）：深色＝App 預設，淺色＝霧藍白。
   台股習慣：紅＝漲／賺（--gain），綠＝跌／賠（--loss），只用在損益數字。 */
:root{
  --bg:#171717;--card:#232323;--ink:#ffffff;--muted:#b5bcc8;--line:rgba(255,255,255,.08);--line-2:rgba(255,255,255,.16);
  --accent:#a8c2ff;--btn:#ffffff;--btn-ink:#1f2b4d;--gain:#ff9999;--loss:#00d26a;--warn:#f5c26b;
  --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang TC","Noto Sans TC",sans-serif;
  color-scheme:dark;
}
html[data-theme="light"]{
  --bg:#f1f0ec;--card:#ffffff;--ink:#19233d;--muted:#5b6780;--line:#e4e7e2;--line-2:#d6dcd5;
  --accent:#3f6b91;--btn:#3f6b91;--btn-ink:#ffffff;--gain:#cf1d19;--loss:#007a38;--warn:#8f6300;
  color-scheme:light;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font-family:var(--font);-webkit-text-size-adjust:100%}
body{padding:12px;overflow-x:hidden}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;max-width:560px;margin:0 auto;min-width:0}
.head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.title{font-size:15px;font-weight:700;margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.btn{appearance:none;-webkit-appearance:none;border:1px solid var(--line-2);background:transparent;color:var(--ink);font:inherit;font-size:13px;font-weight:600;
  min-height:44px;min-width:44px;padding:0 14px;border-radius:12px;cursor:pointer;flex:0 0 auto}
.btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.btn[disabled]{opacity:.55;cursor:default}
.hero{margin-top:10px;padding:12px 0 14px;border-bottom:1px solid var(--line)}
.lbl{font-size:11px;line-height:17px;color:var(--muted)}
.big{font-size:26px;line-height:32px;font-weight:700;font-variant-numeric:tabular-nums;word-break:break-all}
.pl{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;margin-top:6px}
.pl .amt{font-size:17px;font-weight:700;font-variant-numeric:tabular-nums}
.pl .pct{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}
.gain{color:var(--gain)}.loss{color:var(--loss)}.flat{color:var(--ink)}
ul{list-style:none;margin:0;padding:0}
li.row{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:10px;row-gap:2px;padding:10px 0;min-height:44px;border-bottom:1px solid var(--line)}
li.row:last-child{border-bottom:0}
.nm{font-size:14px;line-height:20px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nm .code{font-size:11px;font-weight:500;color:var(--muted);margin-left:6px}
.r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.r.amt{font-size:14px;line-height:20px;font-weight:700}
/* 已核准例外：密集財務資料 11px／17px */
.det{font-size:11px;line-height:17px;color:var(--muted);min-width:0;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.r.pct{font-size:11px;line-height:17px;font-weight:600}
.note{font-size:11px;line-height:17px;color:var(--muted);margin-top:10px}
.note.warn{color:var(--warn)}
.empty{font-size:13px;line-height:20px;color:var(--muted);padding:16px 0}
@media (prefers-reduced-motion:no-preference){.btn{transition:opacity .15s ease}}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
</style>
</head>
<body>
<main class="card" aria-live="polite">
  <div class="head">
    <h1 class="title">持股總覽</h1>
    <button class="btn" id="refresh" type="button" hidden>重新整理</button>
  </div>
  <section class="hero" aria-label="組合合計">
    <div class="lbl">總市值（新台幣）</div>
    <div class="big" id="total">—</div>
    <div class="pl"><span class="lbl">未實現損益</span><span class="amt flat" id="tpl">—</span><span class="pct flat" id="tpct"></span></div>
  </section>
  <ul id="list" aria-label="持股清單"><li class="empty">等待資料…</li></ul>
  <div class="note" id="meta"></div>
  <div class="note warn" id="warn" hidden></div>
</main>
<script>
(function(){
  "use strict";
  var PROTOCOL = "2026-01-26";
  var TOOL = "portfolio_live_snapshot";
  var nextId = 1, pending = {}, hostCaps = {}, busy = false;
  var $ = function(id){ return document.getElementById(id); };

  function post(msg){ try { window.parent.postMessage(msg, "*"); } catch (e) {} }
  function request(method, params){
    var id = nextId++;
    post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    return new Promise(function(resolve, reject){
      pending[id] = { resolve: resolve, reject: reject };
      setTimeout(function(){ if (pending[id]) { delete pending[id]; reject(new Error("timeout")); } }, 30000);
    });
  }
  function notify(method, params){ post({ jsonrpc: "2.0", method: method, params: params || {} }); }

  function num(v){ if (v === null || v === undefined || v === "") return null; var x = Number(v); return isFinite(x) ? x : null; }
  function fmt(v, d){ var x = num(v); if (x === null) return "—"; d = d == null ? 0 : d;
    return x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }); }
  function signed(v, d){ var x = num(v); if (x === null) return "—"; var s = fmt(Math.abs(x), d); return (x > 0 ? "+" : x < 0 ? "−" : "") + s; }
  function cls(v){ var x = num(v); if (x === null || x === 0) return "flat"; return x > 0 ? "gain" : "loss"; }
  function price(v, us){ var x = num(v); if (x === null) return "—"; return (us ? "US$" : "") + fmt(x, 2); }
  function el(tag, className, text){ var e = document.createElement(tag); if (className) e.className = className; if (text != null) e.textContent = text; return e; }
  function when(s){ if (!s) return null; var t = Date.parse(s); if (!isFinite(t)) return String(s);
    try { return new Date(t).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return String(s); } }

  function applyTheme(ctx){
    var theme = ctx && ctx.theme;
    if (theme !== "light" && theme !== "dark") {
      theme = (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
    }
    document.documentElement.setAttribute("data-theme", theme);
  }

  function dataFrom(result){
    if (!result) return null;
    if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
    var c = Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < c.length; i++) {
      if (c[i] && c[i].type === "text") { try { var j = JSON.parse(c[i].text); if (j && typeof j === "object") return j; } catch (e) {} }
    }
    return null;
  }

  function render(data, isError){
    var list = $("list"); list.textContent = "";
    var warn = $("warn"); warn.hidden = true; warn.textContent = "";
    if (!data || isError || data.ok === false) {
      list.appendChild(el("li", "empty", "暫時讀不到持股資料" + (data && data.error ? "：" + String(data.error).slice(0, 120) : "。")));
      $("total").textContent = "—"; $("tpl").textContent = "—"; $("tpl").className = "amt flat"; $("tpct").textContent = "";
      $("meta").textContent = "";
      return;
    }
    if (data.found === false) {
      list.appendChild(el("li", "empty", "還沒有同步快照：打開存股 App 讓它同步一次後再試。"));
      $("total").textContent = "—"; $("tpl").textContent = "—"; $("tpct").textContent = "";
      $("meta").textContent = "";
      return;
    }
    var rows = Array.isArray(data.holdings) ? data.holdings : [];
    var sumPl = 0, sumCost = 0, plCount = 0;
    if (!rows.length) list.appendChild(el("li", "empty", "快照中沒有持股。"));
    rows.forEach(function(h){
      var us = h.isUS === true;
      var shares = num(h.shares), avg = num(h.avgCost), mv = num(h.marketValue);
      // 均價與市值都是新台幣（美股市值已由伺服器乘匯率）；缺任一個就不算損益。
      var cost = shares !== null && avg !== null ? shares * avg : null;
      var pl = cost !== null && mv !== null ? mv - cost : null;
      var pct = pl !== null && cost > 0 ? pl / cost * 100 : null;
      if (pl !== null) { sumPl += pl; sumCost += cost; plCount++; }
      var li = el("li", "row");
      var nm = el("div", "nm", h.name || h.symbol || "?");
      if (h.name && h.symbol) nm.appendChild(el("span", "code", h.symbol));
      li.appendChild(nm);
      li.appendChild(el("div", "r amt " + cls(pl), pl === null ? "—" : signed(pl, 0)));
      li.appendChild(el("div", "det", (shares === null ? "—" : shares.toLocaleString("en-US", { maximumFractionDigits: 4 })) + " 股 · 均價 " + (avg === null ? "—" : (us ? "NT$" : "") + fmt(avg, 2)) + " · 現價 " + price(h.latestPrice, us) + (h.stale ? "（舊）" : "")));
      li.appendChild(el("div", "r pct " + cls(pl), pct === null ? "" : signed(pct, 2) + "%"));
      list.appendChild(li);
    });
    var totals = data.totals || {};
    var total = num(totals.coveredMarketValue);
    $("total").textContent = total === null ? "—" : "NT$ " + fmt(total, 0);
    var tpl = plCount ? sumPl : null;
    $("tpl").textContent = tpl === null ? "—" : signed(tpl, 0); $("tpl").className = "amt " + cls(tpl);
    $("tpct").textContent = tpl !== null && sumCost > 0 ? signed(sumPl / sumCost * 100, 2) + "%" : ""; $("tpct").className = "pct " + cls(tpl);
    var bits = [];
    if (data.syncedAt) bits.push("持股同步 " + when(data.syncedAt));
    if (data.quoteFetchedAt) bits.push("報價 " + when(data.quoteFetchedAt));
    bits.push("損益＝市值 − 股數×均價");
    $("meta").textContent = bits.join(" · ");
    var cov = data.coverage || {};
    var msgs = [];
    if (num(cov.totalHoldings) !== null && num(cov.quotedHoldings) !== null && cov.quotedHoldings < cov.totalHoldings) msgs.push("報價不完整：合計只含有報價的 " + cov.quotedHoldings + "／" + cov.totalHoldings + " 檔。");
    if (plCount < rows.length && rows.length) msgs.push("有 " + (rows.length - plCount) + " 檔缺均價或現價，未計入損益。");
    if (data.fx && data.fx.missing) msgs.push("缺 USD/TWD 匯率，美股市值未換算。");
    if (msgs.length) { warn.textContent = msgs.join(" "); warn.hidden = false; }
  }

  function setBusy(b){ busy = b; var r = $("refresh"); r.disabled = b; r.textContent = b ? "更新中…" : "重新整理"; }
  function refresh(){
    if (busy) return; setBusy(true);
    request("tools/call", { name: TOOL, arguments: {} })
      .then(function(res){ render(dataFrom(res), res && res.isError); })
      .catch(function(){ var w = $("warn"); w.textContent = "重新整理失敗，畫面仍是上一份資料。"; w.hidden = false; })
      .then(function(){ setBusy(false); });
  }

  window.addEventListener("message", function(ev){
    var m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id != null && !m.method && pending[m.id]) {
      var p = pending[m.id]; delete pending[m.id];
      if (m.error) p.reject(m.error); else p.resolve(m.result);
      return;
    }
    if (m.method === "ui/notifications/tool-result") render(dataFrom(m.params), m.params && m.params.isError);
    else if (m.method === "ui/notifications/host-context-changed") applyTheme(m.params || {});
    else if (m.method === "ui/notifications/tool-cancelled") { var w = $("warn"); w.textContent = "這次查詢已取消。"; w.hidden = false; }
    else if (m.method === "ui/resource-teardown" && m.id != null) post({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "ping" && m.id != null) post({ jsonrpc: "2.0", id: m.id, result: {} });
  });

  $("refresh").addEventListener("click", refresh);
  applyTheme(null);

  var lastH = 0;
  function reportSize(){
    // 用內容本身的高度（body 沒有固定高度），不是 iframe 目前的高度，主機才能把框縮到剛好。
    var b = document.body && document.body.getBoundingClientRect ? document.body.getBoundingClientRect() : null;
    var h = Math.ceil(b ? b.height : document.documentElement.scrollHeight);
    if (h !== lastH) { lastH = h; notify("ui/notifications/size-changed", { width: Math.ceil(document.documentElement.scrollWidth), height: h }); }
  }
  if (window.ResizeObserver) new ResizeObserver(reportSize).observe(document.body);

  request("ui/initialize", {
    protocolVersion: PROTOCOL,
    appInfo: { name: "z-infinity-portfolio-view", version: "1.0.0" },
    clientInfo: { name: "z-infinity-portfolio-view", version: "1.0.0" },
    appCapabilities: { availableDisplayModes: ["inline"] },
    capabilities: {}
  }).then(function(res){
    res = res || {};
    hostCaps = res.hostCapabilities || {};
    applyTheme(res.hostContext || {});
    if (hostCaps.serverTools) $("refresh").hidden = false;
    notify("ui/notifications/initialized", {});
    reportSize();
  }).catch(function(){ reportSize(); });
})();
</script>
</body>
</html>
`;
