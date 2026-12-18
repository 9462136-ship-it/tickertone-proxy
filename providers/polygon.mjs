// Polygon.io primary market-data provider
// Connects to Polygon Stocks WebSocket (trades, quotes, per-second aggregates)
// and polls REST snapshots + VIX index for baseline prevClose, VWAP, volume, and VIX.
// Reads API key strictly from options/process.env (never hardcoded or logged).

import WebSocket from "ws";
import { ALL_SYMBOLS, VIX_INDEX_SYMBOL } from "../normalizer.mjs";

const DEFAULT_WS_URL = "wss://socket.polygon.io/stocks";
const DEFAULT_REST_URL = "https://api.polygon.io";

export class PolygonProvider {
  constructor({
    apiKey = process.env.POLYGON_API_KEY || process.env.MASSIVE_API_KEY,
    wsUrl = process.env.POLYGON_WS_URL || DEFAULT_WS_URL,
    restUrl = process.env.POLYGON_REST_URL || DEFAULT_REST_URL,
    symbols = ALL_SYMBOLS,
    normalizer,
    pollIntervalMs = 15_000,
    maxConsecutiveErrors = 3,
    onUnavailable = null,
    WebSocketImpl = WebSocket,
    fetchImpl = globalThis.fetch,
  }) {
    this.name = "polygon";
    this.apiKey = apiKey || "";
    this.wsUrl = wsUrl;
    this.restUrl = restUrl.replace(/\/+$/, "");
    this.symbols = symbols;
    this.normalizer = normalizer;
    this.pollIntervalMs = pollIntervalMs;
    this.maxConsecutiveErrors = maxConsecutiveErrors;
    this.onUnavailable = onUnavailable;
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;

    this.ws = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.stopped = true;
    this.connected = false;
    this.authenticated = false;
    this.consecutiveErrors = 0;
    this.lastError = null;
    this.vixIndexForbidden = false;
    this.lastMessageAt = null;
  }

  isConfigured() {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  status() {
    return {
      provider: this.name,
      configured: this.isConfigured(),
      connected: this.connected,
      authenticated: this.authenticated,
      consecutiveErrors: this.consecutiveErrors,
      lastError: this.lastError,
      lastMessageAt: this.lastMessageAt,
    };
  }

  async start() {
    if (!this.isConfigured()) {
      this.lastError = "POLYGON_API_KEY not configured";
      this.onUnavailable?.(this.lastError);
      return false;
    }
    this.stopped = false;
    this.consecutiveErrors = 0;
    this.normalizer.setSource("polygon");
    this.normalizer.setEvent("Connecting to Polygon.io live market stream...");

    // Seed baseline snapshots immediately via REST (non-fatal if rate-limited)
    await this.pollRestSnapshots().catch(() => {});
    this.pollTimer = setInterval(() => {
      this.pollRestSnapshots().catch(() => {});
    }, this.pollIntervalMs);

    this.connectWs();
    return true;
  }

  stop() {
    this.stopped = true;
    this.connected = false;
    this.authenticated = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners?.();
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  connectWs() {
    if (this.stopped) return;
    try {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;

      ws.on("open", () => {
        this.connected = true;
        ws.send(JSON.stringify({ action: "auth", params: this.apiKey }));
      });

      ws.on("message", (raw) => {
        this.lastMessageAt = new Date().toISOString();
        let events;
        try {
          events = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!Array.isArray(events)) events = [events];
        for (const ev of events) {
          this.handleWsEvent(ev);
        }
      });

      ws.on("error", (err) => {
        this.recordError(`Polygon WebSocket error: ${err?.message || "connection error"}`);
      });

      ws.on("close", () => {
        this.connected = false;
        this.authenticated = false;
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      this.recordError(`Polygon WebSocket init failed: ${err?.message || err}`);
      this.scheduleReconnect();
    }
  }

  handleWsEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    if (ev.ev === "status") {
      if (ev.status === "auth_success") {
        this.authenticated = true;
        this.consecutiveErrors = 0;
        this.lastError = null;
        this.normalizer.setSource("polygon");
        this.normalizer.setEvent("Live Polygon.io stream connected — real market tape active");
        const params = this.symbols
          .flatMap((s) => [`T.${s}`, `Q.${s}`, `A.${s}`])
          .join(",");
        this.ws?.send(JSON.stringify({ action: "subscribe", params }));
      } else if (ev.status === "auth_failed" || ev.status === "max_connections") {
        this.recordError(`Polygon auth/status failure: ${ev.message || ev.status}`, true);
      }
      return;
    }

    if (ev.ev === "T") {
      this.normalizer.ingestTrade({
        symbol: ev.sym,
        price: ev.p,
        size: ev.s,
        ts: ev.t || Date.now(),
      });
    } else if (ev.ev === "Q") {
      this.normalizer.ingestQuote({
        symbol: ev.sym,
        bid: ev.bp,
        ask: ev.ap,
        bidSize: ev.bs,
        askSize: ev.as,
        ts: ev.t || Date.now(),
      });
    } else if (ev.ev === "A" || ev.ev === "AM") {
      this.normalizer.ingestAggregate({
        symbol: ev.sym,
        open: ev.o,
        high: ev.h,
        low: ev.l,
        close: ev.c,
        volume: ev.av ?? ev.v,
        vwap: ev.a ?? ev.vw,
        ts: ev.e || Date.now(),
      });
    }
  }

  async pollRestSnapshots() {
    if (this.stopped || !this.isConfigured()) return;

    // 1. Stock snapshots for all desk + breadth symbols
    const tickers = encodeURIComponent(this.symbols.join(","));
    const stockUrl = `${this.restUrl}/v2/snapshot/locale/us/markets/stocks/tickers?tickers=${tickers}`;
    const stockRes = await this.fetchImpl(stockUrl, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });

    if (stockRes.status === 401 || stockRes.status === 403) {
      this.recordError(`Polygon REST auth error (${stockRes.status})`, true);
      return;
    }
    if (stockRes.ok) {
      const data = await stockRes.json();
      const rows = Array.isArray(data?.tickers) ? data.tickers : [];
      for (const row of rows) {
        this.normalizer.ingestSnapshot({
          symbol: row.ticker,
          price: row.lastTrade?.p ?? row.min?.c ?? row.day?.c ?? row.prevDay?.c,
          prevClose: row.prevDay?.c,
          open: row.day?.o,
          high: row.day?.h,
          low: row.day?.l,
          volume: row.day?.v,
          vwap: row.day?.vw ?? row.min?.vw,
          bid: row.lastQuote?.p,
          ask: row.lastQuote?.P,
          bidSize: row.lastQuote?.s,
          askSize: row.lastQuote?.S,
          ts: Date.now(),
        });
      }
    }

    // 2. VIX index snapshot (optional entitlement; silently falls back to VIXY ETF if 401/403)
    if (!this.vixIndexForbidden) {
      const vixUrl = `${this.restUrl}/v3/snapshot/indices?ticker.any_of=${encodeURIComponent(VIX_INDEX_SYMBOL)}`;
      const vixRes = await this.fetchImpl(vixUrl, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (vixRes.status === 401 || vixRes.status === 403) {
        this.vixIndexForbidden = true;
      } else if (vixRes.ok) {
        const vixData = await vixRes.json();
        const item = Array.isArray(vixData?.results) ? vixData.results[0] : null;
        const val = item?.value ?? item?.session?.close ?? item?.session?.previous_close;
        if (Number.isFinite(val) && val > 0) {
          this.normalizer.ingestVix({ value: val, source: "index" });
        }
      }
    }
  }

  recordError(message, fatal = false) {
    this.lastError = message;
    this.consecutiveErrors += fatal ? this.maxConsecutiveErrors : 1;
    if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
      this.onUnavailable?.(message);
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 1500 * 2 ** Math.min(this.consecutiveErrors, 4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWs();
    }, delayMs);
  }
}
