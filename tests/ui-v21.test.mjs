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
    line("const pnlTone = "), line("const pnlMark = "), line("const pnlSign = "), line("const signedFixed = "),
    line("const signedPct = "), line("const markSigned = "), line("const signedNf = "),
    block("function concentrationView(", "\n}\n"),
    "this.api = { nf, nfRaw, maskAmt, pnlTone, pnlMark, pnlSign, signedFixed, signedPct, markSigned, signedNf, concentrationView, setHidden: (v) => { HIDE_AMOUNTS = v; } };",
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
  assert.equal(a.pnlSign(3), "+"); assert.equal(a.pnlSign(-3, "−"), "−"); assert.equal(a.pnlSign(0), "");
  // 依顯示位數判斷：0.004% 顯示成 0.00% 就是平盤，不加 +、不加 ▲
  assert.equal(a.signedPct(0.004), "0.00%"); assert.equal(a.signedPct(-0.004), "0.00%");
  assert.equal(a.signedPct(1.234), "+1.23%"); assert.equal(a.signedPct(-1.235, 1), "-1.2%");
  assert.equal(a.signedPct(null), "0.00%"); assert.equal(a.signedPct(undefined), "—");
  assert.equal(a.markSigned(0, a.signedPct(0)), "0.00%"); assert.equal(a.markSigned(-2, "-2.00%"), "▼ -2.00%");
});

test("平盤：畫面上的漲跌不再用 >= 0 判兩態，走勢線平盤不畫成上漲色", () => {
  const panel = block("function LivePricePanel(", "\n}\n");
  assert.doesNotMatch(panel, />= ?0 \? "[+▲]/);
  assert.match(panel, /tone=\{pnlTone\(portfolioDayDelta\)\}/);
  assert.match(panel, /\{pnlSign\(Math\.round\(diff\)\)\}NT\$ \{maskAmt\(formatNtdPrice\(Math\.abs\(diff\), 0\)\)\}/, "較昨日的負號留在遮罩外");
  for (const fn of ["function MiniSparkline(", "function SessionSparkline("]) {
    const sp = block(fn, "\n}\n");
    assert.match(sp, /const stroke=tone \|\| pnlTone\(delta\);/);
    assert.doesNotMatch(sp, /up\?COLORS\.gain/);
  }
  for (const fn of ["function PeriodStat(", "function DailyRecordCard(", "function DividendReport("]) assert.doesNotMatch(block(fn, "\n}\n"), />= ?0 \? "\+"/);
});

test("隱藏金額：公開市場數據（融資融券張數）不遮，股數一律遮", () => {
  assert.match(src, /\{nfRaw\(r\.margin\.marginBal\)\}/);
  assert.match(src, /\{nfRaw\(r\.margin\.shortBal\)\}/);
  assert.match(src, /\{maskAmt\(Number\(t\.shares\)\.toLocaleString/);
  assert.match(src, /\{maskAmt\(Number\(d\.shares\)\.toLocaleString/);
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
  // 不閃現靠的是 app.js 載入時就讀 localStorage（第一次 render 前），不需要 <html> 屬性
  assert.doesNotMatch(html, /data-hide-amounts/);
  assert.doesNotMatch(src, /^\s*HIDE_AMOUNTS = hideAmounts;/m, "render 期間不改全域變數");
  const toggle = block("  const toggleHideAmounts = () => {", "\n  };");
  assert.ok(toggle.indexOf("HIDE_AMOUNTS = next") < toggle.indexOf("setHideAmounts(next)"));
  assert.doesNotMatch(toggle, /setHideAmounts\(\(/, "localStorage 不寫在 setState updater 裡");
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
  assert.match(src, /const MOBILE_PRIMARY_TABS = \["dashboard", "holdings", "trades", "dividends"\];/);
  const bar = block("function TabBar(", "\n}\n");
  assert.match(bar, /const overflow = mobile \? tabs\.filter\(\(t\) => !MOBILE_PRIMARY_TABS\.includes\(t\.id\)\) : \[\];/);
  assert.match(bar, /aria-haspopup="dialog"/);
  assert.match(bar, /e\.key === "Escape"/);
  assert.ok(src.includes("<TabBar tabs={visibleTabs} tab={tab} setTab={goToTab}"));
});
