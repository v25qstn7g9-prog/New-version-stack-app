// UI v2.1：漲跌符號、集中度卡狀態、隱藏金額、手機「更多」。只測新加的分支邏輯與接線。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const src = fs.readFileSync(new URL("../src/app.jsx", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const line = (start) => { const a = src.indexOf(start); assert.ok(a >= 0, start); return src.slice(a, src.indexOf("\n", a) + 1); };
const block = (start, end) => { const a = src.indexOf(start); assert.ok(a >= 0, start); return src.slice(a, src.indexOf(end, a) + end.length); };

function load(store = {}) {
  const Babel = createRequire(import.meta.url)("@babel/standalone");
  const code = Babel.transform([
    "const COLORS = { sub: 'SUB', gain: 'GAIN', loss: 'LOSS' };",
    line("const HIDE_AMOUNTS_KEY = "), line("const AMOUNT_MASK = "), line("let HIDE_AMOUNTS = "), line("const maskAmt = "),
    line("const nfRaw = "), line("const nf = "),
    line("const pnlTone = "), line("const pnlMark = "), line("const signedNf = "),
    block("function concentrationView(", "\n}\n"),
    "this.api = { nf, nfRaw, maskAmt, pnlTone, pnlMark, signedNf, concentrationView, setHidden: (v) => { HIDE_AMOUNTS = v; } };",
  ].join("\n"), { presets: ["react"] }).code;
  const ctx = { localStorage: { getItem: (k) => store[k] ?? null } };
  vm.runInNewContext(code, ctx);
  return ctx.api;
}

test("漲跌：紅漲綠跌、0 與非數字是中性灰且沒有符號", () => {
  const a = load();
  assert.equal(a.pnlTone(5), "GAIN"); assert.equal(a.pnlTone(-0.1), "LOSS");
  assert.equal(a.pnlTone(0), "SUB"); assert.equal(a.pnlTone(NaN), "SUB");
  assert.equal(a.pnlMark(1), "▲"); assert.equal(a.pnlMark(-1), "▼"); assert.equal(a.pnlMark(0), "");
  assert.equal(a.signedNf(1234.4), "+1,234"); assert.equal(a.signedNf(-1234.6), "-1,235");
  assert.equal(a.signedNf(0), "0"); assert.equal(a.signedNf("x"), "—");
});

test("隱藏金額：localStorage 是 1 時一載入就遮；nfRaw 永遠是真數字", () => {
  const off = load();
  assert.equal(off.nf(1234567), "1,234,567");
  const on = load({ zaHideAmounts: "1" });
  assert.equal(on.nf(1234567), "••••");
  assert.equal(on.signedNf(-500), "-••••");
  assert.equal(on.nfRaw(1234567), "1,234,567");
  on.setHidden(false);
  assert.equal(on.nf(10), "10");
});

test("隱藏金額：存檔的收盤報告與 AI 工具文字只用 nfRaw，不會把遮罩寫進資料", () => {
  const report = block("  const buildAndAsk = async (force = false) => {", "await saveKey(reportKeyFor(day), saved);");
  const ai = src.slice(src.indexOf("// ---------------- AI 聊天/問答（浮動按鈕"), src.indexOf("function cleanAiDisplayText(text) {"));
  for (const part of [report, ai]) assert.doesNotMatch(part, /(?<![\w.])nf\(/);
  assert.match(html, /localStorage\.getItem\("zaHideAmounts"\) === "1"\) root\.setAttribute\("data-hide-amounts", "1"\)/);
  assert.ok(html.indexOf('data-hide-amounts') < html.indexOf('<script src="/app.js'), "head script runs before the app");
  assert.match(src, /aria-pressed=\{hidden \? "true" : "false"\}/);
});

test("集中度卡：401 不顯示、失敗、資料不足、完整（含真的 0 項）分得清楚", () => {
  const { concentrationView: v } = load();
  assert.equal(v(401, { ok: false }).kind, "hidden");
  assert.equal(v(503, { ok: false, error: "risk_read_failed" }).kind, "error");
  assert.equal(v(200, null).kind, "error");
  assert.equal(v(200, { ok: true, found: false, reason: "awaiting_first_sync" }).kind, "insufficient");
  const missing = v(200, { ok: true, found: true, concentration: { status: "insufficient_data", reason: "incomplete_valuation", missingSymbols: ["2330", "USDTWD"], asOf: "2026-12-13T06:00:00Z" } });
  assert.deepEqual(JSON.parse(JSON.stringify(missing)), { kind: "insufficient", reason: "incomplete_valuation", missing: ["2330", "USDTWD"], asOf: "2026-12-13T06:00:00Z" });
  const zero = v(200, { ok: true, found: true, concentration: { status: "complete", asOf: "t", thresholds: { singlePct: 30, top3Pct: 60 },
    holdings: [{ symbol: "0050", weightPct: 25, exceedsSingle: false }], top3: { weightPct: 55, exceeds: false }, breaches: { single: false, top3: false } } });
  assert.equal(zero.kind, "complete"); assert.equal(zero.breaches, 0); assert.equal(zero.top.symbol, "0050");
  const two = v(200, { ok: true, found: true, concentration: { status: "complete", holdings: [], top3: {}, breaches: { single: true, top3: true } } });
  assert.equal(two.breaches, 2);
  // 前端不自己算：卡片只讀 API，沒有任何加總或除法算比例
  const card = block("function ConcentrationCard(", "\n}\n");
  assert.match(card, /fetchWithTimeout\("\/api\/portfolio-risk"/);
  assert.match(card, /requestIdleCallback|setTimeout\(run/);
  assert.match(card, /controller\.abort\(\)/);
  assert.doesNotMatch(card, /\.reduce\(|marketValueTwd/);
});

test("手機分頁：4 個常用＋更多；7 頁都在、順序與滑動仍用 visibleTabs", () => {
  assert.match(src, /const MOBILE_PRIMARY_TABS = \["dashboard", "holdings", "daily", "dividends"\];/);
  const bar = block("function TabBar(", "\n}\n");
  assert.match(bar, /const overflow = mobile \? tabs\.filter\(\(t\) => !MOBILE_PRIMARY_TABS\.includes\(t\.id\)\) : \[\];/);
  assert.match(bar, /aria-haspopup="dialog"/);
  assert.match(bar, /e\.key === "Escape"/);
  assert.ok(src.includes("<TabBar tabs={visibleTabs} tab={tab} setTab={goToTab}"));
});
