// 富果行情 API（玉山行情同一家做的）：證交所沒有給出「當下成交價」時的備援，只讀報價。
// 金鑰放在 Cloudflare secret FUGLE_API_KEY；沒設就完全不呼叫。家人也用同一個網址，所以只有帶著擁有者同步 token
// （LINE_REMINDER_SYNC_TOKEN）的請求才會用富果，家人的報價流程維持不變、也不會吃到這把金鑰的額度。免費方案每分鐘 60 次，所以每檔快取 20 秒、
// 每分鐘最多呼叫 FUGLE_MAX_PER_MINUTE 次，被回 429／401／403 就停一分鐘。

const FUGLE_BASE = "https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/";
export const FUGLE_CACHE_MS = 20 * 1000;
// 免費方案每分鐘 60 次，跟 AI 模擬器共用同一把金鑰：這邊最多 20 次，模擬器最多 35 次，留 5 次餘裕。
export const FUGLE_MAX_PER_MINUTE = 20;
const FUGLE_BACKOFF_MS = 60 * 1000;

const limiter = { windowStart: 0, count: 0, pausedUntil: 0 };
export function resetFugleLimiter() { limiter.windowStart = 0; limiter.count = 0; limiter.pausedUntil = 0; }

function takeSlot(now) {
  if (now < limiter.pausedUntil) return false;
  if (now - limiter.windowStart >= 60 * 1000) { limiter.windowStart = now; limiter.count = 0; }
  if (limiter.count >= FUGLE_MAX_PER_MINUTE) return false;
  limiter.count += 1;
  return true;
}

function sameSecret(a, b) {
  const x = new TextEncoder().encode(String(a ?? ""));
  const y = new TextEncoder().encode(String(b ?? ""));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function fugleEnabledFor(request, env) {
  if (!String(env?.FUGLE_API_KEY || "").trim()) return false;
  const owner = String(env?.LINE_REMINDER_SYNC_TOKEN || "").trim();
  const auth = String(request?.headers?.get("authorization") || "");
  const supplied = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : "";
  return Boolean(owner && supplied && sameSecret(supplied, owner));
}

const fugleSymbol = (s) => (s === "TAIEX" ? "IX0001" : s);
const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const usToIso = (us) => (Number.isFinite(Number(us)) && Number(us) > 0 ? new Date(Math.floor(Number(us) / 1000)).toISOString() : null);

// 只收今天的真實成交價：最後一筆成交（lastTrade），沒有就收盤價（最後成交）；試撮價不收。
export function parseFugleQuote(json, day) {
  if (!json || typeof json !== "object" || json.date !== day) return null;
  const tradePrice = positive(json.lastTrade?.price);
  const price = tradePrice ?? positive(json.closePrice);
  const prevClose = positive(json.referencePrice) ?? positive(json.previousClose);
  if (price == null || prevClose == null) return null;
  const asOfDate = usToIso(tradePrice != null ? json.lastTrade.time : json.closeTime) || usToIso(json.lastUpdated);
  const volume = Number(json.total?.tradeVolume);
  return {
    price,
    prevClose,
    high: positive(json.highPrice),
    low: positive(json.lowPrice),
    volume: Number.isFinite(volume) && volume >= 0 ? volume : null,
    open: positive(json.openPrice),
    isStale: false,
    asOfDate,
    source: "Fugle",
    priceSource: "last",
  };
}

async function readCache(symbol, now) {
  try {
    const hit = await caches.default.match(new Request(`https://quote-cache.local/fugle/${symbol}`));
    if (!hit) return null;
    const j = await hit.json();
    return now - Number(j?.at) < FUGLE_CACHE_MS ? j.body : null;
  } catch { return null; }
}
async function writeCache(symbol, body, now) {
  try {
    await caches.default.put(new Request(`https://quote-cache.local/fugle/${symbol}`), new Response(JSON.stringify({ at: now, body }), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=60" },
    }));
  } catch { /* 快取可有可無 */ }
}

async function fetchFugleRaw(symbol, apiKey, fetchImpl, now) {
  const cached = await readCache(symbol, now);
  if (cached) return cached;
  if (!takeSlot(now)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetchImpl(FUGLE_BASE + encodeURIComponent(fugleSymbol(symbol)), {
      signal: controller.signal,
      headers: { "accept": "application/json", "X-API-KEY": apiKey },
    });
    if ([401, 403, 429].includes(res.status)) { limiter.pausedUntil = now + FUGLE_BACKOFF_MS; return null; }
    if (!res.ok) return null;
    const body = await res.json();
    await writeCache(symbol, body, now);
    return body;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 證交所這輪沒有當下成交價（整批失敗、z 是 "-" 後只拿到稍早價／開盤價）的台股，改用富果的最後成交價。
// 證交所的昨收（y）比較可靠，已經有就保留；沒有才用富果的參考價。
export async function fillFromFugle(quotes, symbols, env, day, { fetchImpl = fetch, now = Date.now() } = {}) {
  const apiKey = String(env?.FUGLE_API_KEY || "").trim();
  if (!apiKey) return [];
  const need = symbols.filter((s) => !quotes[s] || quotes[s].price == null || quotes[s].priceSource !== "last");
  const used = [];
  const results = await Promise.all(need.map(async (s) => [s, parseFugleQuote(await fetchFugleRaw(s, apiKey, fetchImpl, now), day)]));
  for (const [sym, fq] of results) {
    if (!fq) continue;
    const prev = quotes[sym];
    quotes[sym] = { ...fq, prevClose: Number.isFinite(prev?.prevClose) && prev.prevClose > 0 ? prev.prevClose : fq.prevClose };
    used.push(sym);
  }
  return used;
}
