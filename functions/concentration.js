/** 純函數：只計算股票持倉的市值集中度，不把成本或台股小計冒充全組合。 */
export const CONCENTRATION_THRESHOLDS = Object.freeze({ singlePct: 30, top3Pct: 60 });
const numeric = (v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "");
const positive = (v) => numeric(v) && Number.isFinite(Number(v)) && Number(v) > 0;

const older = (a, b) => !Number.isFinite(Date.parse(a || "")) || !Number.isFinite(Date.parse(b || ""))
  ? null : (Date.parse(a) <= Date.parse(b) ? a : b);
const taipeiDay = (iso) => Number.isFinite(Date.parse(iso || ""))
  ? new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 10) : null;

export function calculateConcentration(snapshot) {
  const holdings = Array.isArray(snapshot?.holdings) ? snapshot.holdings : null;
  const live = snapshot?.dataset?.livePrices;
  const quotes = live?.map || {};
  const failed = new Set(live?.failedSymbols || []);
  const missing = new Set();
  const values = new Map();
  // 美股報價與匯率存在 App 的 usLivePrices（台股 livePrices 沒有），livePrices 沒有時才用它。
  const us = snapshot?.dataset?.usLivePrices;
  const usQuotes = us?.quotes || {};
  const usFailed = new Set(us?.failed || []);
  const sameDay = (iso) => taipeiDay(iso) != null && taipeiDay(iso) === taipeiDay(snapshot?.syncedAt);
  const fxQuote = quotes.USDTWD;
  // 不以 live.at／us.at 冒充 FX 時間；即使 isStale:false，跨日或無時間仍不完整。
  const liveFx = positive(fxQuote?.price) && !fxQuote.isStale && !failed.has("USDTWD") && sameDay(fxQuote.asOfDate);
  const usFx = !liveFx && positive(us?.fx) && !usFailed.has("USD/TWD") && sameDay(us.fxAsOfDate);
  const fx = liveFx ? Number(fxQuote.price) : usFx ? Number(us.fx) : null;
  const fxAsOf = liveFx || !usFx ? fxQuote?.asOfDate || null : us.fxAsOfDate;
  for (const h of holdings || []) {
    if (numeric(h?.shares) && Number(h.shares) === 0) continue;
    const symbol = String(h?.symbol || "").trim().toUpperCase();
    if (!symbol || !positive(h?.shares)) { missing.add(symbol || "unknown_holding"); continue; }
    const market = /^[0-9]/.test(symbol) ? "TW" : "US";
    const liveQ = quotes[symbol];
    const liveOk = positive(liveQ?.price) && !liveQ.isStale && !failed.has(symbol);
    const usQ = market === "US" && !liveOk ? usQuotes[symbol] : null;
    const usOk = positive(usQ?.price) && !usQ.isStale && !usFailed.has(symbol);
    const q = usOk ? usQ : liveQ;
    const quoted = liveOk || usOk;
    // 保存市值只接受明確市值欄位，絕不 fallback 到 costBasis / avgCost / totalAssets。
    const saved = h.marketValue ?? h.currentValue;
    let value = quoted ? Number(q.price) * Number(h.shares) : (positive(saved) ? Number(saved) : null);
    const source = quoted ? "snapshot_quote" : "saved_market_value";
    if (value == null) missing.add(symbol);
    // 美股保存市值沒有明示 TWD 時仍視為 USD，不可默默混幣。
    const alreadyTwd = !quoted && h.marketValueCurrency === "TWD";
    if (market === "US" && !alreadyTwd) {
      if (fx == null) { missing.add("USDTWD"); value = null; }
      else if (value != null) value *= fx;
    }
    if (!Number.isFinite(value) || !(value > 0)) { missing.add(symbol); continue; }
    const previous = values.get(symbol);
    let valueAsOf = quoted ? q.asOfDate || (usOk ? us.at : live?.at) || null : h.marketValueAsOf || snapshot?.syncedAt || null;
    if (market === "US" && !alreadyTwd) valueAsOf = older(valueAsOf, fxAsOf);
    const asOf = !previous ? valueAsOf : older(previous.asOf, valueAsOf);
    values.set(symbol, { symbol, market, marketValueTwd: value + (previous?.marketValueTwd || 0), asOf,
      source: previous && previous.source !== source ? "mixed_snapshot" : source });
  }
  const rows = [...values.values()].sort((a, b) => b.marketValueTwd - a.marketValueTwd || a.symbol.localeCompare(b.symbol));
  const total = rows.reduce((s, h) => s + h.marketValueTwd, 0);
  const complete = Boolean(holdings?.length && !missing.size && total > 0 && Number.isFinite(total));
  const top3 = rows.slice(0, 3).reduce((s, h) => s + h.marketValueTwd, 0);
  const tw = rows.filter((h) => h.market === "TW").reduce((s, h) => s + h.marketValueTwd, 0);
  const singleBreach = complete && rows.some((h) => h.marketValueTwd * 100 > CONCENTRATION_THRESHOLDS.singlePct * total);
  const top3Breach = complete && top3 * 100 > CONCENTRATION_THRESHOLDS.top3Pct * total;
  return {
    status: complete ? "complete" : "insufficient_data",
    label: complete ? "持股集中度" : "資料不足",
    reason: complete ? null : (!holdings?.length ? "no_holdings" : "incomplete_valuation"),
    source: "portfolio_sync", asOf: snapshot?.syncedAt || null,
    quoteAsOf: live?.at || null, fxAsOf, currency: "TWD", basis: "equity_holdings_market_value",
    thresholds: CONCENTRATION_THRESHOLDS,
    missingSymbols: [...missing].sort(),
    totalMarketValueTwd: complete ? total : null,
    holdings: rows.map((h) => ({ ...h, weightPct: complete ? h.marketValueTwd / total * 100 : null,
      exceedsSingle: complete ? h.marketValueTwd * 100 > CONCENTRATION_THRESHOLDS.singlePct * total : null })),
    top3: { symbols: rows.slice(0, 3).map((h) => h.symbol), weightPct: complete ? top3 / total * 100 : null, exceeds: complete ? top3Breach : null },
    markets: { twPct: complete ? tw / total * 100 : null, usPct: complete ? (total - tw) / total * 100 : null },
    breaches: { single: complete ? singleBreach : null, top3: complete ? top3Breach : null },
  };
}
