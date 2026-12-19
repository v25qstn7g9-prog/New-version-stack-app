// Scriptable 中尺寸今天視圖。兩組讀取金鑰請另存於 Keychain。
const APP_URL = "https://new-version-stack-app.9n94fh64jr.workers.dev/";
const HOLDINGS_URL = APP_URL + "api/widget-summary";
const ATLAS_URL = "https://atlas-lab.9n94fh64jr.workers.dev/api/widget-summary";
const fm = FileManager.local();
const path = fm.joinPath(fm.documentsDirectory(), "widget-last-good.json");

function readCache() {
  try {
    if (fm.fileExists(path)) return JSON.parse(fm.readString(path)) || {};
  } catch (_) {}
  return {};
}

function token(key) {
  try {
    return Keychain.contains(key) ? Keychain.get(key) : null;
  } catch (_) {
    return null;
  }
}

// 只保留畫面需要的欄位，避免錯誤回應覆蓋上次成功的資料。
function holdingsData(d) {
  if (!d || !Number.isFinite(d.totalAssets) ||
      !["complete", "partial"].includes(d.quoteStatus)) return null;
  const { totalAssets, todayChange, todayChangePct, quoteStatus, quoteFetchedAt } = d;
  return { totalAssets, todayChange, todayChangePct, quoteStatus, quoteFetchedAt };
}

function trainingData(d) {
  if (!d || (!d.recovery && !d.plan)) return null;
  const { score, date, isToday } = d.recovery || {};
  const { status, title } = d.plan || {};
  if (!Number.isFinite(score) && typeof status !== "string") return null;
  return { recovery: { score, date, isToday }, plan: { status, title } };
}

async function load(url, key, parse, previous) {
  const fallback = reason => ({ data: parse(previous), reason });
  const value = token(key);
  if (!value) return fallback("尚未設定金鑰");
  try {
    const req = new Request(url);
    req.method = "GET";
    req.headers = { Authorization: "Bearer " + value };
    req.timeoutInterval = 15;
    req.onRedirect = () => null;
    const body = await req.loadString();
    const code = req.response.statusCode;
    if (code === 401) return fallback("金鑰無效");
    if (code === 503) return fallback("服務暫不可用");
    if (code !== 200) return fallback("讀取失敗");
    const json = JSON.parse(body);
    const data = json && json.ok === true && parse(json);
    return data ? { data } : fallback("資料不完整");
  } catch (_) {
    return fallback("讀取失敗");
  }
}

const pair = (light, dark) => Color.dynamic(new Color(light), new Color(dark));
const bg = pair("#FAFBFF", "#151924");
const ink = pair("#162139", "#F4F6FF");
const muted = pair("#59657A", "#ADB8CF");
const line = pair("#DCE2EF", "#343D51");
const violet = pair("#5846BC", "#B7ABFF");
const warning = pair("#935000", "#FFCA78");
const up = pair("#C52C3D", "#FF808A");
const down = pair("#08764C", "#57DAA4");

function label(stack, value, size, color = ink, bold = false) {
  const t = stack.addText(value);
  t.font = bold ? Font.boldSystemFont(size) : Font.systemFont(size);
  t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.65;
}

function row(parent) {
  const s = parent.addStack();
  s.layoutHorizontally();
  s.centerAlignContent();
  return s;
}

function column(parent, width) {
  const s = parent.addStack();
  s.layoutVertically();
  if (width) s.size = new Size(width, 0);
  return s;
}

function sign(n) {
  return n > 0 ? "+" : n < 0 ? "−" : "";
}

function money(n, signed = false) {
  const rounded = Math.round(n);
  const prefix = signed ? sign(rounded) : rounded < 0 ? "−" : "";
  return prefix + "NT$ " + Math.abs(rounded).toLocaleString("en-US");
}

function summary(parent, title, value, note, color, size) {
  label(parent, title, 12, muted, true);
  parent.addSpacer(3);
  const main = row(parent);
  main.size = new Size(0, 30);
  label(main, value, size, color, true);
  if (note) {
    main.addSpacer(4);
    label(main, note, 10, warning, true);
  }
  main.addSpacer();
  parent.addSpacer(8);
}

function holdingsView(s, result) {
  const d = result.data;
  const partial = d && d.quoteStatus === "partial";
  summary(s, "持股總市值", d ? money(d.totalAssets) : "—",
    partial ? "部分報價" : "", ink, partial ? 16 : 20);
  if (!d) return label(s, result.reason, 13, warning);
  const delta = d.todayChange;
  const pct = d.todayChangePct;
  const color = delta > 0 ? up : delta < 0 ? down : ink;
  const change = row(s);
  label(change, "今日", 12, muted);
  change.addSpacer(5);
  label(change, Number.isFinite(delta) ? money(delta, true) : "—", 14, color, true);
  s.addSpacer(2);
  label(s, Number.isFinite(pct) ? sign(pct) + Math.abs(pct).toFixed(2) + "%" : "—", 16, color, true);
}

function trainingView(s, result) {
  const d = result.data;
  const rec = d && d.recovery;
  const score = rec && Number.isFinite(rec.score) ? Math.round(rec.score) + "%" : "—";
  const date = rec && rec.isToday === false ? String(rec.date || "").slice(5) || "非今日" : "";
  summary(s, "WHOOP 恢復", score, date, violet, 26);
  if (!d) return label(s, result.reason, 13, warning);
  label(s, "今日訓練", 12, muted);
  s.addSpacer(2);
  const p = d.plan;
  const title = p.status === "ready" && typeof p.title === "string" && p.title.trim();
  label(s, title || "今日安排待確認", 16, ink, true);
}

function time(iso) {
  const date = new Date(iso || "");
  if (!Number.isFinite(date.getTime())) return "—";
  const f = new DateFormatter();
  f.locale = "zh_TW";
  f.dateFormat = "HH:mm";
  return f.string(date);
}

async function build() {
  const cache = readCache();
  const [h, a] = await Promise.all([
    load(HOLDINGS_URL, "widget_holdings_token", holdingsData, cache.holdings),
    load(ATLAS_URL, "widget_atlas_token", trainingData, cache.atlas)
  ]);
  const savedAt = h.reason && a.reason ? cache.savedAt : new Date().toISOString();
  if (!h.reason || !a.reason) {
    try {
      fm.writeString(path, JSON.stringify({ holdings: h.data, atlas: a.data, savedAt }));
    } catch (_) {} // 快取寫入失敗時仍顯示本次結果
  }

  const w = new ListWidget();
  w.url = APP_URL;
  w.backgroundColor = bg;
  w.setPadding(12, 14, 10, 14);
  const narrow = Math.min(Device.screenSize().width, Device.screenSize().height) <= 375;
  const body = w.addStack();
  body.layoutHorizontally();
  holdingsView(column(body, narrow ? 132 : 148), h);
  body.addSpacer(10);
  const rule = body.addStack();
  rule.size = new Size(1, 98);
  rule.backgroundColor = line;
  body.addSpacer(12);
  trainingView(column(body), a);
  body.addSpacer();
  w.addSpacer();
  const footer = row(w);
  const quoteTime = !h.reason && h.data.quoteFetchedAt;
  label(footer, "更新 " + time(quoteTime || savedAt), 11, muted);
  footer.addSpacer();
  if (h.reason && h.data) label(footer, "持股舊資料", 11, warning, true);
  footer.addSpacer(8);
  if (a.reason && a.data) label(footer, "訓練舊資料", 11, warning, true);
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  return w;
}

const widget = await build();
if (config.runsInWidget) Script.setWidget(widget);
else await widget.presentMedium();
Script.complete();
