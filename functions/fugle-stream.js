/**
 * fugle-stream.js — 擁有者裝置盤中每幾秒更新持股價：一條富果 WebSocket 由 Durable Object 撐住。
 *
 * - 只有擁有者 token（同 /quote 的富果開關）能讀；家人裝置拿到 403，報價流程不變。
 * - 有人在讀才連：最後一次讀取後 90 秒沒人讀、或過了盤中時段就關掉連線。
 * - 富果免費方案只允許 1 條連線、5 個訂閱：最多 4 檔股票（trades）＋ 加權指數（indices IX0001）。
 *   之後若模擬器也改用 WebSocket，兩邊會搶同一條連線（被拒時收到 close code 1013）。
 * - 斷線不立刻重連（富果的使用規範）：5 秒起每次加倍，最多 2 分鐘；金鑰被拒停 30 分鐘。
 * - 只回成交價與成交時間；成交量單位（張）和證交所不同，不回。
 */
import { fugleEnabledFor } from "./fugle-quote.js";

export const FUGLE_WS_URL = "https://api.fugle.tw/marketdata/v1.0/stock/streaming";
export const MAX_STREAM_STOCKS = 4;
export const IDLE_CLOSE_MS = 90_000;
const KEEPALIVE_MS = 25_000;
const INDEX_SYMBOL = "IX0001";

function taipei(nowMs) {
  const t = new Date(nowMs + 8 * 3600_000);
  return { day: t.toISOString().slice(0, 10), weekday: t.getUTCDay(), minutes: t.getUTCHours() * 60 + t.getUTCMinutes() };
}

// 08:55 起（試撮前先連好）到 13:40（收盤成交 13:30 之後再留幾分鐘）。
export function inStreamHours(nowMs) {
  const { weekday, minutes } = taipei(nowMs);
  return weekday >= 1 && weekday <= 5 && minutes >= 8 * 60 + 55 && minutes <= 13 * 60 + 40;
}

export function parseStreamSymbols(raw) {
  const out = [];
  for (const s of String(raw || "").split(",")) {
    const sym = s.trim().toUpperCase();
    if (/^[0-9]{4,6}[A-Z]?$/.test(sym) && !out.includes(sym)) out.push(sym);
    if (out.length === MAX_STREAM_STOCKS) break;
  }
  return out;
}

const usToMs = (us) => (Number.isFinite(Number(us)) && Number(us) > 0 ? Math.floor(Number(us) / 1000) : 0);

export class FugleStream {
  constructor(state, env, { now = () => Date.now(), openSocket } = {}) {
    this.state = state;
    this.env = env;
    this.now = now;
    if (openSocket) this.openSocket = openSocket;
    this.ws = null;
    this.status = "closed";
    this.authed = false;
    this.wanted = [];
    this.subs = new Map();      // "trades:2330" -> 訂閱 id
    this.pending = new Set();   // 已送出、還沒收到 subscribed 的 "channel:symbol"
    this.limitHit = "";         // 被富果以訂閱數上限拒絕時的 wanted 組合，換組合前不再送
    this.ticks = new Map();     // 2330 -> { price, time, serial }
    this.index = null;          // { price, time }
    this.lastReadAt = 0;
    this.failCount = 0;
    this.backoffUntil = 0;
    this.closingByUs = false;
    this.authFailed = false;
    this.timer = null;
  }

  async openSocket(apiKey) {
    const resp = await fetch(FUGLE_WS_URL, { headers: { Upgrade: "websocket" } });
    const ws = resp.webSocket;
    if (!ws) throw new Error(`HTTP ${resp.status}`);
    ws.accept();
    ws.send(JSON.stringify({ event: "auth", data: { apikey: apiKey } }));
    return ws;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = this.now();
    this.lastReadAt = now;
    this.setWanted(parseStreamSymbols(url.searchParams.get("symbols")));
    if (inStreamHours(now)) await this.ensureConnected();
    return Response.json(this.snapshot(now), { headers: { "cache-control": "no-store" } });
  }

  snapshot(now) {
    const day = taipei(now).day;
    const today = (t) => t && taipei(t.time).day === day;
    const quotes = {};
    for (const sym of this.wanted) {
      const t = this.ticks.get(sym);
      if (today(t)) quotes[sym] = { price: t.price, time: t.time };
    }
    return { ok: true, stream: this.status, quotes, index: today(this.index) ? { ...this.index } : null };
  }

  setWanted(symbols) {
    if (symbols.join(",") === this.wanted.join(",")) return;
    this.wanted = symbols;
    this.limitHit = "";
    if (this.authed) this.syncSubscriptions();
  }

  async ensureConnected() {
    if (this.ws || this.status === "connecting") return;
    const apiKey = String(this.env?.FUGLE_API_KEY || "").trim();
    if (!apiKey || this.now() < this.backoffUntil) {
      this.status = apiKey ? "backoff" : "no_key";
      return;
    }
    this.status = "connecting";
    this.closingByUs = false;
    try {
      const ws = await this.openSocket(apiKey);
      this.ws = ws;
      ws.addEventListener("message", (ev) => this.onMessage(ev.data));
      ws.addEventListener("close", (ev) => this.onClosed(ev?.code));
      ws.addEventListener("error", () => this.onClosed(0));
      this.timer = setInterval(() => this.keepalive(), KEEPALIVE_MS);
    } catch {
      this.onClosed(0);
    }
  }

  // 每 25 秒：沒人讀或收盤就關；否則送 ping，讓富果知道連線還活著（60 秒沒收到任何訊框會被斷）。
  keepalive() {
    const now = this.now();
    if (now - this.lastReadAt > IDLE_CLOSE_MS || !inStreamHours(now)) return this.close();
    if (this.authed) this.send({ event: "ping" });
  }

  close() {
    this.closingByUs = true;
    const ws = this.ws;
    this.reset();
    this.status = "closed";
    try { ws?.close(1000, "idle"); } catch {}
  }

  reset() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.ws = null;
    this.authed = false;
    this.subs.clear();
    this.pending.clear();
  }

  onClosed(code) {
    if (this.closingByUs) return;
    if (!this.ws && this.status !== "connecting") return; // close 與 error 只算一次
    this.reset();
    this.failCount += 1;
    let wait = Math.min(5_000 * 2 ** (this.failCount - 1), 120_000);
    if (code === 1013) wait = 120_000; // 連線數已滿（例如另一個程式也連著）
    if (this.authFailed) wait = 30 * 60_000;
    this.authFailed = false;
    this.backoffUntil = this.now() + wait;
    this.status = "backoff";
  }

  send(msg) {
    try { this.ws?.send(JSON.stringify(msg)); } catch {}
  }

  syncSubscriptions() {
    const want = new Set([...this.wanted.map((s) => `trades:${s}`), `indices:${INDEX_SYMBOL}`]);
    const drop = [...this.subs].filter(([key]) => !want.has(key)).map(([, id]) => id);
    if (drop.length) this.send({ event: "unsubscribe", data: { ids: drop } });
    for (const [key] of [...this.subs]) if (!want.has(key)) this.subs.delete(key);
    if (this.limitHit && this.limitHit === this.wanted.join(",")) return;
    const missing = (channel) => [...want].filter((k) => k.startsWith(channel + ":") && !this.subs.has(k) && !this.pending.has(k));
    for (const channel of ["trades", "indices"]) {
      const keys = missing(channel);
      if (!keys.length) continue;
      keys.forEach((k) => this.pending.add(k));
      this.send({ event: "subscribe", data: { channel, symbols: keys.map((k) => k.split(":")[1]) } });
    }
  }

  onMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch { return; }
    const ev = msg?.event;
    if (ev === "authenticated") {
      this.authed = true;
      this.failCount = 0;
      this.status = "connected";
      this.syncSubscriptions();
    } else if (ev === "subscribed") {
      for (const s of [].concat(msg.data || [])) {
        const key = `${s.channel}:${s.symbol}`;
        this.pending.delete(key);
        if (s.id) this.subs.set(key, s.id);
      }
    } else if (ev === "snapshot" || ev === "data") {
      this.onQuote(msg.channel, msg.data);
    } else if (ev === "error") {
      if (msg.code === 1000) this.authFailed = true;
      if (msg.code === 1001) {
        this.limitHit = this.wanted.join(",");
        this.pending.clear();
      }
    }
  }

  // 依 time／serial 判斷新舊，snapshot 不會蓋掉比它新的資料。
  onQuote(channel, d) {
    if (!d?.symbol) return;
    if (channel === "trades") {
      const price = Number(d.price), time = usToMs(d.time), serial = Number(d.serial) || 0;
      if (!(price > 0) || !time) return;
      const prev = this.ticks.get(d.symbol);
      if (prev && (time < prev.time || (time === prev.time && serial <= prev.serial))) return;
      this.ticks.set(d.symbol, { price, time, serial });
    } else if (channel === "indices" && d.symbol === INDEX_SYMBOL) {
      const price = Number(d.index), time = usToMs(d.time);
      if (!(price > 0) || !time || (this.index && time <= this.index.time)) return;
      this.index = { price, time };
    }
  }
}

// GET /api/fast-quotes?symbols=0050,0056,2330 — 只給擁有者裝置。
export async function onRequestFastQuotes({ request, env }) {
  if (!fugleEnabledFor(request, env) || !env?.FUGLE_STREAM) {
    return Response.json({ ok: false, error: "Forbidden" }, { status: 403, headers: { "cache-control": "no-store" } });
  }
  const symbols = parseStreamSymbols(new URL(request.url).searchParams.get("symbols"));
  const stub = env.FUGLE_STREAM.get(env.FUGLE_STREAM.idFromName("owner"));
  const resp = await stub.fetch(`https://fugle-stream.local/ticks?symbols=${encodeURIComponent(symbols.join(","))}`);
  return new Response(resp.body, { status: resp.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
