// 總覽平面外觀、對比、即時總額與手機控制項。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const root = new URL("../", import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), "utf8");
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const heroCss = strip(read("forma-hero.css"));
const ledgerCss = strip(read("forma-ledger.css"));
const plainCss = strip(read("forma-plain.css"));
const cleanCss = strip(read("clean.css"));
const html = read("index.html");
const indexCss = strip([...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n"));
const jsx = read("src/app.jsx");

// ---------- 小型 CSS 讀取：只抓「選擇器 { 宣告 }」，@media 外層會被略過、內層規則照樣抓到 ----------
const rules = (css) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  sel: m[1].trim().replace(/\s+/g, " "),
  decl: Object.fromEntries(m[2].split(";").map((d) => d.split(/:(.*)/s)).filter((p) => p.length > 1).map(([k, v]) => [k.trim(), v.trim()])),
}));
const varsOf = (css, selector) => Object.assign({}, ...rules(css).filter((r) => r.sel === selector).map((r) => r.decl));

// ---------- 色彩工具 ----------
const hex = (h) => { h = h.replace("#", ""); if (h.length === 3) h = [...h].map((c) => c + c).join(""); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255); };
const toHex = (rgb) => "#" + rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = (h) => { const [r, g, b] = hex(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
// a 佔 (1-t)、b 佔 t（sRGB 線性內插，與 CSS 漸層／color-mix in srgb／alpha 合成相同）
const mix = (a, b, t) => toHex(hex(a).map((v, i) => v * (1 - t) + hex(b)[i] * t));
// 解析 var()／color-mix(in srgb, A P%, B)，回傳不透明色碼
const resolve = (value, vars, depth = 0) => {
  assert.ok(depth < 8, `var loop on ${value}`);
  value = value.replace(/!important$/, "").trim();
  const v = value.match(/^var\((--[\w-]+)(?:,\s*([^)]+))?\)$/);
  if (v) return resolve(vars[v[1]] ?? v[2], vars, depth + 1);
  const cm = value.match(/^color-mix\(in srgb,\s*(.+?)\s+(\d+(?:\.\d+)?)%,\s*(.+)\)$/);
  if (cm) return mix(resolve(cm[3], vars, depth + 1), resolve(cm[1], vars, depth + 1), Number(cm[2]) / 100);
  assert.match(value, /^#[0-9a-f]{3,6}$/i, `unresolved colour ${value}`);
  return value.toLowerCase();
};

const lightVars = varsOf(cleanCss, "html.za-clean");
const darkVars = {
  ...lightVars,
  ...varsOf(cleanCss, 'html.za-clean[data-theme="navy"]'),
  ...varsOf(cleanCss, 'html.za-clean[data-theme="navy"],html.za-clean:not([data-theme])'),
};

// 套在 hero 內的實際前景色（COLORS.sub → --z-sub；clean.css 對非粗體 sub 字再改成 --c-muted-2）
const foregrounds = (vars) => ({
  "text (--c-ink)": { fg: resolve("var(--z-text)", vars) },
  "sub regular (--c-muted-2)": { fg: resolve("var(--c-muted-2)", vars) },
  "sub bold (--z-sub)": { fg: resolve("var(--z-sub)", vars) },
  "gold/focus (--c-accent)": { fg: resolve("var(--z-gold)", vars) },
  "gain (--c-bad)": { fg: resolve("var(--z-gain)", vars) },
  "loss (--c-good)": { fg: resolve("var(--z-loss)", vars) },
  "warn (--c-warn)": { fg: resolve("var(--c-warn)", vars) },
  // index.html：hero 內 svg（漲跌箭頭）opacity .92 → 非文字資訊，需 3:1
  "gain icon @svg opacity": { fg: resolve("var(--z-gain)", vars), alpha: "svg", min: 3 },
  "loss icon @svg opacity": { fg: resolve("var(--z-loss)", vars), alpha: "svg", min: 3 },
});

test("--c-muted-2 really is what the hero's regular sub text uses", () => {
  assert.ok(rules(cleanCss).some((r) => r.sel.includes('.premium-main [style*="color: var(--z-sub"]') && /var\(--c-muted-2\)/.test(r.decl.color || "")));
  assert.equal(lightVars["--c-muted-2"], "var(--c-muted)");
  assert.match(darkVars["--c-muted-2"], /color-mix/);
  assert.match(jsx, /className="forma-asset-breakdown[^"]*"[^>]*color: COLORS\.sub/);
});

test("AA contrast of the hero foregrounds on each theme's flat card", (t) => {
  const svgOpacity = Number(rules(indexCss).find((r) => r.sel === ".premium-dashboard>.premium-asset-hero svg")?.decl.opacity ?? 1);
  assert.ok(rules(heroCss).some((r) => r.sel.includes(".forma-asset-heading>div") && /^1(!important)?$/.test(r.decl.opacity || "")));
  for (const [theme, vars] of [["light", lightVars], ["dark", darkVars]]) {
    const bg = resolve("var(--c-card)", vars);
    for (const [name, { fg, alpha, min = 4.5 }] of Object.entries(foregrounds(vars))) {
      const ratio = contrast(alpha === "svg" ? mix(bg, fg, svgOpacity) : fg, bg);
      t.diagnostic(`${theme} ${name}: ${ratio.toFixed(2)}:1 on ${bg}`);
      assert.ok(ratio >= min, `${theme} ${name} only ${ratio.toFixed(2)}:1 on ${bg}`);
    }
  }
});

test("the hero uses the shared flat card background in both themes", () => {
  const hero = rules(plainCss).find((r) => r.sel.endsWith(".premium-dashboard>.premium-asset-hero"));
  assert.equal(hero.decl.background, "var(--c-card)!important");
  assert.equal(hero.decl["background-image"], "none!important");
  assert.doesNotMatch(cleanCss + heroCss, /--forma-hero-(gradient|outdoor|contour)/);
});

test("cards have no shadow sources in either theme or the default theme", () => {
  const css = [indexCss, cleanCss, heroCss, ledgerCss, plainCss].join("\n");
  assert.doesNotMatch(css, /--c-shadow/);
  const cards = /\.(?:premium-panel|premium-asset-hero|trend-radar-shell|forma-expand-card|forma-alert-strip|forma-composer|rounded-xl|rounded-2xl)(?![\w-])/;
  for (const rule of rules(css).filter((r) => cards.test(r.sel) && "box-shadow" in r.decl)) {
    assert.match(rule.decl["box-shadow"], /^none(?:!important)?$/, rule.sel);
  }
  const flat = rules(plainCss).find((r) => r.sel.startsWith("html.za-clean :is(") && r.decl["box-shadow"]);
  assert.equal(flat.decl["box-shadow"], "none!important");
  for (const name of ["premium-panel", "premium-asset-hero", "trend-radar-shell", "forma-expand-card", "forma-alert-strip", "forma-composer"]) {
    assert.ok(flat.sel.includes(`.${name}`), name);
  }
  assert.doesNotMatch(jsx, /boxShadow\s*:\s*(?!["']none["'])["'`]/);
});

test("the hero has no contour assets or reserved space on narrow screens", () => {
  assert.doesNotMatch(heroCss, /data:image|mask-image|padding-right/);
  assert.doesNotMatch(indexCss + cleanCss + heroCss + plainCss, /\.premium-asset-hero::?(?:before|after)\b/);
});

test("the hero starts with the holdings label without a hidden eyebrow", () => {
  const r = renderDashboard(dashProps());
  assert.match(r.heroText, /^持股總市值 全部持股合計 NT\$ 1,500,000/);
  assert.doesNotMatch(r.hero, /forma-hero-eyebrow/);
});

test("the hero renders each formatted total immediately", () => {
  for (const english of [false, true]) {
    for (const totalToday of [1000, 2000, 1500, 0]) {
      const r = renderDashboard(dashProps({ totalToday }), { english });
      const total = r.hero.match(/<div class="forma-asset-total[^"]*"><small>NT\$<\/small> ([^<]+)<\/div>/);
      assert.ok(total, "currency and amount render immediately");
      assert.equal(total[1], totalToday.toLocaleString("en-US"));
    }
  }
  assert.doesNotMatch(jsx, /AnimatedNumber/);
});

test("the scrolling preference helper detects reduced motion and tolerates unavailable APIs", () => {
  const detect = vm.runInNewContext(`(${fnSrc(jsx, "prefersReducedMotion")})`);
  assert.equal(detect(), false);
  for (const matches of [true, false]) {
    const fn = vm.runInNewContext(`(${fnSrc(jsx, "prefersReducedMotion")})`, { window: { matchMedia: () => ({ matches }) } });
    assert.equal(fn(), matches);
  }
  const throwing = vm.runInNewContext(`(${fnSrc(jsx, "prefersReducedMotion")})`, { window: { matchMedia: () => { throw new Error("unavailable"); } } });
  assert.equal(throwing(), false);
});

test("compact controls retain a theme-independent touch height", () => {
  const controls = rules(plainCss).find((r) => r.sel === 'html.za-clean .premium-main :is(button,[role="button"])');
  assert.ok(Number.parseFloat(controls.decl["min-height"]) >= 40);
  assert.match(fnSrc(jsx, "DailyClosingAiReport"), /<button[^>]*onClick=\{\(\) => buildAndAsk\(true\)\}[^>]*className="forma-tap /);
  assert.match(fnSrc(jsx, "PlanPanel"), /<label className="forma-tap [^"]*"[^>]*>\s*<Upload/);
  assert.match(cleanCss, /html\.za-clean \.forma-tap\{min-height:44px!important\}/);
  for (const name of ["live-q-sum", "live-refresh-btn", "premium-add-button"]) {
    const control = rules(indexCss + cleanCss).find((r) => r.sel.endsWith(`.${name}`) && Number.parseFloat(r.decl["min-height"]) >= 40);
    assert.ok(control, `${name} has a touch height of at least 40px`);
  }
  for (const name of ["forma-ledger-asof", "forma-ledger-cta", "forma-ledger-seg-btn", "forma-ledger-primary", "forma-ledger-secondary"]) {
    const control = rules(ledgerCss).find((r) => r.sel.endsWith(`.${name}`));
    assert.ok(Number.parseFloat(control.decl["min-height"]) >= 40, name);
  }
});

test("performance and system rows let labels shrink while keeping values on the right", () => {
  const performance = fnSrc(jsx, "PortfolioPerformanceCard");
  const rows = [...performance.matchAll(/<span className="([^"]+)"[^>]*><UiLabel zh=(?:\{[^}]*\}|"[^"]*") \/><\/span>\s*<span className="([^"]+)"/g)];
  assert.equal(rows.length, 8, "all performance rows, including the mini row template");
  for (const [, label, value] of rows) {
    for (const name of ["min-w-0", "flex-1"]) assert.ok(label.split(" ").includes(name), label);
    for (const name of ["shrink-0", "whitespace-nowrap", "text-right"]) assert.ok(value.split(" ").includes(name), value);
  }
  assert.match(fnSrc(jsx, "PlanPanel"), /<span className="min-w-0 flex-1 text-\[12px\]"[^>]*>\{label\}<\/span>\s*<span className="mono text-sm font-semibold shrink-0 whitespace-nowrap text-right"/);
});

test("progress rows allow labels to wrap while values retain right alignment", () => {
  const progress = fnSrc(jsx, "ProgressPanel");
  assert.match(progress, /<span className="min-w-0 flex-1" style=\{\{ fontFamily: "inherit" \}\}><UiLabel zh="持倉成本（參考，不當本金）" inline \/><\/span>\s*<span className="shrink-0 whitespace-nowrap text-right">NT\$ \{nf\(totalInvested\)\}/);
  assert.match(progress, /M\("Plan that day", "同日計畫"\)/);
  assert.match(fnSrc(jsx, "PortfolioPerformanceCard"), /return intervals/);
  assert.match(fnSrc(jsx, "DailyClosingAiReport"), /uses no AI quota/);
});

test("changed assets have updated cache keys and preserve stylesheet order", () => {
  for (const [asset, version] of [["app.js", "46"], ["tw.css", "8"], ["forma-ledger.css", "3"], ["forma-plain.css", "14"], ["forma-hero.css", "3"], ["clean.css", "ui-v21-7"]]) {
    assert.ok(html.includes(`/${asset}?v=${version}"`), asset);
  }
  const sheets = ["clean.css", "tw.css", "forma-hero.css", "forma-ledger.css", "forma-plain.css"].map((name) => html.indexOf(`href="/${name}?v=`));
  assert.ok(sheets.every((pos, i) => pos >= 0 && (i === 0 || pos > sheets[i - 1])));
});

test("reduced motion: forma-hero.css adds no animation and stops hero transitions", () => {
  assert.doesNotMatch(heroCss, /@keyframes/);
  assert.match(heroCss, /prefers-reduced-motion:\s*reduce/);
});

// ---------- 美股開關（showUsFields）與主數字標籤 ----------
// 從 src/app.jsx 抽出「真的」Dashboard（連同 COLORS／UI_EN／uiText／UiLabel／nf／pf），
// 用 build 同一版 Babel 轉譯，在 vm 裡以極簡 React 替身（createElement＋同步 hooks）實際渲染成 HTML 字串。
// 沒有 react-dom/server 可用（vendor/ 只有瀏覽器用的 react-dom），所以自己做最小的靜態渲染器；
// Dashboard 用到、但不屬於 hero 的子元件與工具函式只換成「明確清單」DASHBOARD_STUBS 裡回傳 null 的替身，並記下收到的 props；
// 清單外的依賴會讓測試失敗。驗證範圍只到 hero 大卡，不代表整個總覽頁。
const block = (src, start, end = "\n};\n") => { const a = src.indexOf(start); assert.ok(a >= 0, start); return src.slice(a, src.indexOf(end, a) + end.length); };
const fnSrc = (src, name) => block(src, `function ${name}(`, "\n}\n");
const lineOf = (src, start) => { const a = src.indexOf(start); assert.ok(a >= 0, start); return src.slice(a, src.indexOf("\n", a) + 1); };

// Dashboard 實際用到、但不屬於本次驗證範圍的子元件／圖示／工具函式（一律回傳 null）。新增依賴時要在這裡明確加上。
const DASHBOARD_STUBS = [
  // 日期／交易日工具
  "changeLabelDate", "isNonTradingDay",
  // hero 以外的子區塊（另有各自的測試）
  "DashboardCollapsibleSection", "ConcentrationCard", "FactorBacktest", "LivePricePanel", "NewsCarousel", "PortfolioPerformanceCard", "TrendRadar", "ElliottWaveCard",
  // 資產曲線（Recharts 與刻度工具；圖表本身不在本測試驗證範圍）
  "ResponsiveContainer", "AreaChart", "Area", "CartesianGrid", "XAxis", "YAxis", "Tooltip", "ReferenceLine", "pickEvenTimeTicks", "formatTickDate",
];

const renderDashboard = (props, { english = false, hidden = false, returnsOpen = false } = {}) => {
  const Babel = createRequire(import.meta.url)("@babel/standalone");
  const parts = [
    block(jsx, "const COLORS = {"), block(jsx, "const UI_EN = {"), block(jsx, "const CHART_RANGES = [", "\n];\n"),
    fnSrc(jsx, "uiText"), fnSrc(jsx, "UiLabel"), lineOf(jsx, "const HIDE_AMOUNTS_KEY = "), lineOf(jsx, "const AMOUNT_MASK = "), lineOf(jsx, "let HIDE_AMOUNTS = "), lineOf(jsx, "const maskAmt = "), lineOf(jsx, "const nfRaw = "), lineOf(jsx, "const nf = "), lineOf(jsx, "const pf = "),
    lineOf(jsx, "const pnlSign = "), lineOf(jsx, "const signedFixed = "), lineOf(jsx, "const signedPct = "),
    lineOf(jsx, "const pnlTone = "), lineOf(jsx, "const pnlMark = "), lineOf(jsx, "const signedNf = "), lineOf(jsx, "function PnlMark("),
    lineOf(jsx, "const normalizeStockSymbol = "), fnSrc(jsx, "dividendGrowthPct"), fnSrc(jsx, "dividendReport"), fnSrc(jsx, "Dashboard"),
  ];
  const code = Babel.transform(parts.join("\n"), { presets: ["react"] }).code;
  const Fragment = Symbol("Fragment");
  const React = { Fragment, createElement: (type, p, ...children) => ({ type, props: { ...(p || {}), children } }) };
  let stateIndex = 0;
  const hooks = {
    useState: (init) => [stateIndex++ === 0 && returnsOpen ? true : typeof init === "function" ? init() : init, () => {}],
    useMemo: (fn) => fn(), useCallback: (fn) => fn, useRef: (v) => ({ current: v }), useEffect: () => {}, useLayoutEffect: () => {},
  };
  const stubCalls = [];
  const known = { ZinfLedger: { CHANGE_REASON: {} }, todayStr: () => "2026-06-18", React, ...hooks, UI_SHOW_ENGLISH: english, localStorage: { getItem: () => hidden ? "1" : null }, window: {}, performance: { now: () => 0 }, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} };
  const stub = (name) => (p) => { stubCalls.push([name, p]); return ["ResponsiveContainer", "AreaChart"].includes(name) ? p.children : null; };
  const stubs = new Map(DASHBOARD_STUBS.map((name) => [name, stub(name)]));
  // 只有明確列在 DASHBOARD_STUBS 的依賴會換成回傳 null 的替身；JS 內建（Math、Number…）照用。
  // 清單外的識別字一律記下，渲染後讓測試失敗並列出名稱（不默默補成空元件）。
  const unknown = new Set();
  const env = new Proxy({}, {
    has: (_t, k) => typeof k === "string" && k !== "__out" && (k in known || stubs.has(k) || !(k in globalThis)),
    get: (_t, k) => {
      if (k === Symbol.unscopables) return undefined;
      if (k in known) return known[k];
      if (stubs.has(k)) return stubs.get(k);
      unknown.add(k);
      return undefined;
    },
  });
  const ctx = vm.createContext({ __env: env, __out: {} });
  vm.runInContext(`with (__env) { ${code}\n__out.Dashboard = Dashboard; }`, ctx);
  const failUnknown = () => assert.deepEqual([...unknown].sort(), [], "Dashboard uses dependencies not in DASHBOARD_STUBS");
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let hero = null;
  const render = (n) => {
    if (n == null || n === false || n === true) return "";
    if (Array.isArray(n)) return n.map(render).join("");
    if (typeof n !== "object") return esc(n);
    const { type, props: p } = n;
    if (type === Fragment) return render(p.children);
    if (typeof type === "function") return render(type(p));
    const attrs = Object.entries(p).filter(([k, v]) => /^(className|role|title|aria-[\w-]+)$/.test(k) && v != null && v !== false)
      .map(([k, v]) => ` ${k === "className" ? "class" : k}="${esc(v)}"`).join("");
    const html = `<${type}${attrs}>${render(p.children)}</${type}>`;
    if (/\bpremium-asset-hero\b/.test(p.className || "")) hero = html;
    return html;
  };
  let html;
  try { html = render(ctx.__out.Dashboard(props)); } catch (e) { failUnknown(); throw e; }
  failUnknown();
  assert.ok(hero, "hero card rendered");
  const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return { html, hero, heroText: text(hero), text: text(html), stubCalls };
};

const dashProps = (over = {}) => ({
  totalToday: 1500000, currentTwValue: 1200000, currentUsValue: 300000, dailyChange: 1234, dailyChangePct: 0.08,
  capitalGain: 0, totalDividends: 0, totalReturn: 50000, totalReturnPct: 3.4, twTotalReturn: 30000, twTotalReturnPct: 2.5,
  usTotalReturn: 20000, usTotalReturnPct: 7, hasUsAssets: true, showUsFields: false, showGoal: false,
  highPoint: { value: -Infinity, date: null }, drawdown: 0, ytdGain: 0, ytdPct: 0, chartData: [], goal: null, goalDate: null,
  totalInvested: 0, holdings: [], dailyRecords: [], dividends: [], yesterdayTwValue: 0, yesterdayUsValue: 0,
  usHoldings: [{ symbol: "VOO", shares: 3 }], usLive: { brokerCalibrationActive: true }, firstRun: false, ...over,
});
const US_WORDS_ZH = /美股|已自動校準/;
const US_WORDS_EN = /\bUS\b|Auto-calibrated/;
const childUsFlags = (r) => r.stubCalls.filter(([n]) => n === "LivePricePanel" || n === "PortfolioPerformanceCard");

test("showUsFields default is off: initial state false, only a stored value === true turns it on", () => {
  assert.match(jsx, /const \[showUsFields, setShowUsFields\] = useState\(false\);/);
  // 載入：Promise.all 的第幾個 loadKey 就是解構的第幾個變數 → 找出 showUsFields 對應的變數名
  const m = jsx.match(/const \[([^\]]+)\] = await Promise\.all\(\[([\s\S]*?)\]\);/);
  assert.ok(m, "load block found");
  const names = m[1].split(",").map((s) => s.trim());
  // 每一行一個陣列元素；取該行第一個 loadKey 的 key
  const keys = m[2].split("\n").map((l) => l.trim()).filter(Boolean).map((l) => (l.match(/^loadKey\("([^"]+)"/) || [])[1] ?? "(other)");
  const idx = keys.indexOf("showUsFields");
  assert.ok(idx >= 0 && names.length === keys.length, "showUsFields is loaded in the same Promise.all");
  assert.match(m[2], /loadKey\("showUsFields", null\)/, "missing key loads as null (not true)");
  const v = names[idx];
  const setCalls = [...jsx.matchAll(/setShowUsFields\??\.?\(([^)]*)\)/g)].map((c) => c[1].trim());
  const loadExpr = setCalls.find((c) => new RegExp(`^${v}\\b`).test(c));
  assert.equal(loadExpr, `${v} === true`);
  // 實際執行同一個判斷式：只有 boolean true 會打開
  const decide = vm.runInNewContext(`(${v}) => (${loadExpr})`);
  for (const stored of [null, undefined, false, "true", 1, "1", {}, [], "yes"]) assert.equal(decide(stored), false, `stored ${JSON.stringify(stored)} keeps it off`);
  assert.equal(decide(true), true);
  // 其他會改到開關的只有每日紀錄頁的 checkbox（使用者自己勾）
  assert.deepEqual(setCalls.filter((c) => c !== loadExpr), ["e.target.checked"]);
  assert.match(jsx, /<input type="checkbox" checked=\{showUsFields\} onChange=\{\(e\) => setShowUsFields\?\.\(e\.target\.checked\)\} \/>/);
  // Dashboard 自己的預設也是關
  assert.match(fnSrc(jsx, "Dashboard"), /showUsFields = false/);
});

// 驗證範圍只到 hero 大卡（其餘子區塊是替身，這裡不宣稱整個總覽）
test("US switch off (default): the hero card has no TW / US split row and no US content, even when US holdings exist", () => {
  const cases = [
    ["US holdings, switch off", {}],
    ["switch not passed", { omit: true }],
    ["no US holdings", { hasUsAssets: false, currentUsValue: 0, usHoldings: [], usLive: null }],
  ];
  for (const english of [false, true]) {
    for (const [label, over] of cases) {
      const { omit, ...rest } = over;
      const props = dashProps(rest);
      if (omit) delete props.showUsFields; // 沒傳 → 元件預設 false
      const r = renderDashboard(props, { english });
      const tag = `${english ? "en" : "zh"} / ${label}`;
      assert.doesNotMatch(r.hero, /forma-asset-breakdown/, `${tag}: split row rendered`);
      assert.doesNotMatch(r.heroText, english ? /TW Assets/ : /台股資產/, `${tag}: ${r.heroText}`);
      assert.doesNotMatch(r.heroText, english ? US_WORDS_EN : US_WORDS_ZH, `${tag}: ${r.heroText}`);
      assert.doesNotMatch(r.heroText, english ? /TW \+ US/ : /台股＋美股/, tag);
      assert.doesNotMatch(r.heroText, /1,200,000|300,000/, `${tag}: no TW / US sub-amounts`);
      // 主數字照常顯示（數值不變）
      assert.match(r.heroText, /NT\$ 1,500,000|NT\$ 1,200,000/);
      // 交給子區塊的 hasUsAssets 旗標也跟著關（只檢查傳入的 props）
      for (const [name, p] of childUsFlags(r)) assert.equal(p.hasUsAssets, false, `${tag}: ${name}`);
    }
  }
});

test("hero card with goal and chart branches renders using only the listed dependencies", () => {
  for (const showUsFields of [false, true]) {
    const r = renderDashboard(dashProps({
      showUsFields, showGoal: true, goal: { targetAmount: 3000000, targetYear: 2030 }, goalDate: "2030-01",
      dailyChange: -500, dailyChangePct: -0.03,
      chartData: [{ date: "2026-11-05", total: 1400000, tw: 1100000, us: 300000 }, { date: "2026-11-06", total: 1500000, tw: 1200000, us: 300000 }],
    }));
    assert.match(r.heroText, /距目標 NT\$ 1,500,000/);
    assert.equal(/forma-asset-breakdown/.test(r.hero), showUsFields);
  }
  // 清單不放多餘的名字：每一個替身都真的出現在 Dashboard 原始碼
  const dash = fnSrc(jsx, "Dashboard");
  for (const name of DASHBOARD_STUBS) assert.match(dash, new RegExp(`\\b${name}\\b`), `${name} listed but not used by Dashboard`);
});

test("US switch on with US holdings: hero card shows the split row (TW + US + calibrated) and 台股＋美股合計", () => {
  const zh = renderDashboard(dashProps({ showUsFields: true }));
  assert.match(zh.hero, /class="forma-asset-breakdown[^"]*"/);
  assert.match(zh.heroText, /台股＋美股合計/);
  assert.match(zh.heroText, /台股資產 NT\$ 1,200,000/);
  assert.match(zh.heroText, /美股資產 NT\$ 300,000/);
  assert.match(zh.heroText, /已自動校準/);
  assert.doesNotMatch(zh.heroText, /全部持股合計/);
  assert.ok(zh.hero.indexOf("台股資產") < zh.hero.indexOf("美股資產"));
  const en = renderDashboard(dashProps({ showUsFields: true }), { english: true });
  assert.match(en.heroText, /TW \+ US Combined/);
  assert.match(en.heroText, /TW Assets NT\$ 1,200,000/);
  assert.match(en.heroText, /US Assets NT\$ 300,000/);
  assert.ok(childUsFlags(zh).length >= 1);
  for (const [name, p] of childUsFlags(zh)) assert.equal(p.hasUsAssets, true, name);
});

test("hero headline is 持股總市值 / Total Holdings Value (sums TW + US holdings value only), no 總資產 wording in the hero", () => {
  // 主數字 totalToday 只由台股、美股持股市值相加（無現金或其他資產）
  assert.match(jsx, /const totalToday = currentTwValue \+ currentUsValue;/);
  const zh = renderDashboard(dashProps());
  assert.match(zh.heroText, /^持股總市值 全部持股合計 NT\$ 1,500,000/);
  assert.doesNotMatch(zh.hero, /總資產/);
  const en = renderDashboard(dashProps(), { english: true });
  assert.match(en.heroText, /Total Holdings Value All holdings combined NT\$ 1,500,000/);
  assert.doesNotMatch(en.hero, /Total Assets|Current Total/);
  const on = renderDashboard(dashProps({ showUsFields: true }), { english: true });
  assert.match(on.heroText, /Total Holdings Value TW \+ US Combined/);
  // 英文與既有的 TW／US Holdings Value 用詞一致
  const uiEn = block(jsx, "const UI_EN = {");
  assert.match(uiEn, /"持股總市值": "Total Holdings Value"/);
  assert.match(uiEn, /"全部持股合計": "All holdings combined"/);
  assert.match(uiEn, /"台股持股市值": "TW Holdings Value"/);
  assert.match(uiEn, /"美股持股市值": "US Holdings Value"/);
  // 送給 AI 的提示字串不是畫面標籤，維持原樣
  // （AI 問答改用瀏覽器整理的資產摘要 buildPuterSummary，提示字串仍用「目前總資產」）
  assert.equal((jsx.match(/L\.push\(`目前總資產：/g) || []).length, 1);
});

test("phone projection columns size to their numbers and keep header aligned", () => {
  assert.match(plainCss, /\.forma-proj-table\{display:grid;grid-template-columns:repeat\(3,minmax\(max-content,1fr\)\)/);
  assert.match(plainCss, /grid-template-columns:subgrid!important/);
  assert.doesNotMatch(plainCss, /minmax\(96px/);
});

test("news ticker and closing report keep factual wording", () => {
  assert.match(jsx, /<UiLabel zh="持股快訊" \/>/);
  assert.match(jsx, /"持股快訊": "Holding News"/);
  assert.match(jsx, /14:00 後依收盤資料自動產生/);
});

test("範例：總覽只列今年截至今天已入帳的配息，遮蔽也套用到新欄位", () => {
  const props = dashProps({
    capitalGain: -3456,
    dividends: ["2025-12-31", "2026-06-18", "2026-06-19"].map((date) => ({ date, symbol: "0050", amount: 12345 })),
  });
  const shown = renderDashboard(props).heroText;
  assert.match(shown, /未實現損益 ▼ -3,456 今年已入帳配息 12,345/);
  const masked = renderDashboard(props, { hidden: true }).heroText;
  assert.match(masked, /未實現損益 ▼ -••••/);
  assert.match(masked, /今年已入帳配息 ••••/);
  assert.doesNotMatch(masked, /12,345|3,456|1,500,000/);
});

test("範例：市值線與觸控點沿用當日顏色，平盤或不可比較採中性色", () => {
  for (const [dailyChange, comparable, tone] of [[1,true,"gain"],[-1,true,"loss"],[0,true,"sub"],[1,false,"sub"]]) {
    const r = renderDashboard(dashProps({
      chartData: [{t:1,total:80},{t:2,total:90}], dailyChange, ledgerChange: { comparable },
    }));
    const area = r.stubCalls.find(([name]) => name === "Area")[1];
    assert.ok(area.stroke.startsWith(`var(--z-${tone},`));
    assert.equal(area.activeDot.fill, area.stroke);
    assert.equal(area.fill, "url(#portfolio-value-wash)");
  }
});

test("範例：總覽顯示到小數第二位，接近平盤不顯示正負零", () => {
  for (const pct of [0.004, -0.004]) {
    const shown = renderDashboard(dashProps({ dailyChange: Math.sign(pct) * 0.4, dailyChangePct: pct })).heroText;
    assert.match(shown, /今日損益 0 0[.]00%/);
  }
});

test("hero does not show a partial total, unrealized loss, or target progress with missing holdings data", () => {
  const r = renderDashboard(dashProps({
    totalToday: 10000, currentTwValue: 10000, currentUsValue: 0, capitalGain: -20000,
    showUsFields: true, showGoal: true, goal: { targetAmount: 40000 },
    ledger: { status: "unknown", tw: { mode: "live" }, us: { mode: "unknown" } },
    ledgerChange: { comparable: false },
  }), { returnsOpen: true });
  assert.match(r.heroText, /持股總市值.*未知/);
  assert.match(r.heroText, /未實現損益 —/);
  assert.match(r.heroText, /美股資產 未知/);
  assert.doesNotMatch(r.heroText, /美股資產 NT\$ 0|20,000|50,000|25\.0%|距目標/);
  const performance = r.stubCalls.find(([n]) => n === "PortfolioPerformanceCard")?.[1];
  // The stubbed parent is collapsed in this renderer; the hero assertion above
  // verifies the values the user sees without opening another card.
  if (performance) assert.equal(performance.capitalGain, null);
});

test("dated fallback totals remain visible only as an estimate without current performance", () => {
  for (const status of ["partial", "fallback"]) {
    const r = renderDashboard(dashProps({
      totalToday: 23345, capitalGain: 8000, totalReturn: 17000, ytdGain: 9000,
      showGoal: true, goal: { targetAmount: 40000 },
      ledger: { status, asOf: { recordDate: "2026-12-18" } },
      ledgerChange: { comparable: false, reason: "partial" },
    }), { returnsOpen: true });
    assert.match(r.heroText, /參考估值（每日紀錄 2026-12-18）.*NT\$ 23,345/, status);
    assert.match(r.heroText, /未實現損益 —/, status);
    assert.doesNotMatch(r.heroText, /全部持股合計|8,000|17,000|距目標/, status);
  }
});

test("mixed quote dates label the estimate and suppress current P&L", () => {
  const r = renderDashboard(dashProps({
    totalToday: 23345, capitalGain: 8000,
    ledger: { status: "stale", flags: { mixedDates: true } },
    ledgerChange: { comparable: false, reason: "mixed_dates" },
  }));
  assert.match(r.heroText, /參考估值（報價日期不一致）.*NT\$ 23,345/);
  assert.match(r.heroText, /未實現損益 —/);
  assert.doesNotMatch(r.heroText, /8,000/);
});

test("stale FX or quotes show a labeled estimate without current performance", () => {
  const r = renderDashboard(dashProps({
    totalToday: 23345, capitalGain: 8000,
    ledger: { status: "stale", flags: { stale: true, mixedDates: false } },
    ledgerChange: { comparable: true },
  }));
  assert.match(r.heroText, /參考估值（報價或匯率非最新）.*NT\$ 23,345/);
  assert.match(r.heroText, /未實現損益 —/);
  assert.doesNotMatch(r.heroText, /8,000|1,234/);
});

test("live holdings shows essential quotes directly, with no decorative planet or assets", () => {
  const live = fnSrc(jsx, "LivePricePanel");
  assert.doesNotMatch(jsx, /HoldingPlanet|mountHoldingPlanet|forma-orbit|trace-map/);
  assert.doesNotMatch(html, /\/(?:holding-planet|traces)\.(?:js|css)\b/);
  assert.match(live, /\{\(hasLive \|\| missingRows.length > 0\) && \(\s*<div>\s*<div className="live-quote-list">/);
  for (const label of ["名稱／代號", "市值", "今日損益"]) assert.ok(live.includes(label));
  assert.match(live, /<SessionSparkline\b/);
});
