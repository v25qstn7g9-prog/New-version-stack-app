import { liveSnapshot } from "./ai-connector-prepared.js";
import { bearerToken, isWidgetToken } from "./request-guard.js";

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

export async function widgetSummary({ request, env }) {
  if (!env.WIDGET_READ_TOKEN?.trim()) return json({ ok: false, error: "Unavailable" }, 503);
  if (!isWidgetToken(env, bearerToken(request))) return json({ ok: false, error: "Unauthorized" }, 401);

  const syncToken = env.SI_HUB_READ_TOKEN?.trim();
  if (!syncToken) return json({ ok: false, error: "Unavailable" }, 503);
  try {
    const snapshot = await liveSnapshot(env, syncToken, false, { summaryOnly: true });
    const totals = snapshot.totals;
    return json({
      ok: true,
      totalAssets: totals?.coveredMarketValue ?? null,
      todayChange: totals?.coveredDailyChange ?? null,
      todayChangePct: totals?.coveredDailyChangePct ?? null,
      currency: "TWD",
      quoteStatus: snapshot.quoteStatus ?? null,
      quoteFetchedAt: snapshot.quoteFetchedAt ?? null,
      syncedAt: snapshot.syncedAt ?? null,
      generatedAt: new Date().toISOString(),
      ...(!snapshot.found && { reason: snapshot.reason }),
    });
  } catch {
    return json({ ok: false, error: "Unavailable" }, 503);
  }
}
