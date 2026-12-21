// Alpaca Market Data fallback provider
// Connects to Alpaca Data WebSocket (IEX or SIP feed) and polls REST snapshots.
// Reads credentials strictly from options/process.env (never hardcoded or logged).

import WebSocket from "ws";
import { ALL_SYMBOLS } from "../normalizer.mjs";

const QUOTE_SYMBOLS = ["SPY", "QQQ"];

export class AlpacaProvider {
  constructor({
    apiKey = process.env.ALPACA_API_KEY || process.env.APCA_API_KEY_ID,
    secretKey = process.env.ALPACA_SECRET_KEY || process.env.APCA_API_SECRET_KEY,
    feed = process.env.ALPACA_DATA_FEED || "iex",
    wsUrl = process.env.ALPACA_WS_URL || null,
    restUrl = process.env.ALPACA_REST_URL || "https://data.alpaca.markets",
    symbols = ALL_SYMBOLS,
    normalizer,
    pollIntervalMs = 15_000,
    maxConsecutiveErrors = 3,
    onUnavailable = null,
    WebSocketImpl = WebSocket,
    fetchImpl = globalThis.fetch,
  }) {
    this.name = "alpaca";
    this.apiKey = apiKey || "";
    this.secretKey = secretKey || "";
    this.feed = feed;
    this.wsUrl = wsUrl || `wss://stream.data.alpaca.markets/v2/${feed}`;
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
    this.lastMessageAt = null;
  }

  isConfigured() {
    return Boolean(
      this.apiKey &&
        this.apiKey.trim().length > 0 &&
        this.secretKey &&
        this.secretKey.trim().length > 0
    );
  }

  status() {
    return {
      provider: this.name,
      configured: this.isConfigured(),
      connected: this.connected,
      authenticated: this.authenticated,
      feed: this.feed,
      consecutiveErrors: this.consecutiveErrors,
      lastError: this.lastError,
      lastMessageAt: this.lastMessageAt,
    };
  }

  async start() {
    if (!this.isConfigured()) {
      this.lastError = "ALPACA_API_KEY / ALPACA_SECRET_KEY not configured";
      this.onUnavailable?.(this.lastError);
      return false;
    }
    this.stopped = false;
    this.consecutiveErrors = 0;
    this.normalizer.setSource("alpaca");
    this.normalizer.setEvent("Connecting to Alpaca fallback market stream...");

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
        ws.send(
          JSON.stringify({
            action: "auth",
            key: this.apiKey,
            secret: this.secretKey,
          })
        );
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
        this.recordError(`Alpaca WebSocket error: ${err?.message || "connection error"}`);
      });

      ws.on("close", () => {
        this.connected = false;
        this.authenticated = false;
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      this.recordError(`Alpaca WebSocket init failed: ${err?.message || err}`);
      this.scheduleReconnect();
    }
  }

  handleWsEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    if (ev.T === "success" && ev.msg === "authenticated") {
      this.authenticated = true;
      this.consecutiveErrors = 0;
      this.lastError = null;
      this.normalizer.setSource("alpaca");
      this.normalizer.setEvent("Live Alpaca fallback stream connected — real market tape active");
      this.ws?.send(
        JSON.stringify({
          action: "subscribe",
          // Alpaca Basic (free) plan counts every channel subscription toward the
          // 30-symbol WebSocket limit, so subscribe trades for all symbols and
          // quotes only for SPY/QQQ (order-book imbalance). Bars/VWAP/volume come
          // from the 15s REST snapshot poll instead of the bars channel.
          trades: this.symbols,
          quotes: QUOTE_SYMBOLS.filter((s) => this.symbols.includes(s)),
        })
      );
      return;
    }
    if (ev.T === "error") {
      this.recordError(`Alpaca stream error (${ev.code}): ${ev.msg}`, ev.code === 401 || ev.code === 402);
      return;
    }

    if (ev.T === "t") {
      this.normalizer.ingestTrade({
        symbol: ev.S,
        price: ev.p,
        size: ev.s,
        ts: ev.t ? Date.parse(ev.t) : Date.now(),
      });
    } else if (ev.T === "q") {
      this.normalizer.ingestQuote({
        symbol: ev.S,
        bid: ev.bp,
        ask: ev.ap,
        bidSize: ev.bs,
        askSize: ev.as,
        ts: ev.t ? Date.parse(ev.t) : Date.now(),
      });
    } else if (ev.T === "b") {
      if (typeof this.normalizer.ingestMinuteBar === "function") {
        this.normalizer.ingestMinuteBar({ symbol: ev.S, t: ev.t, v: ev.v, o: ev.o, c: ev.c });
      }
      this.normalizer.ingestAggregate({
        symbol: ev.S,
        open: ev.o,
        high: ev.h,
        low: ev.l,
        close: ev.c,
        volume: ev.v,
        vwap: ev.vw,
        ts: ev.t ? Date.parse(ev.t) : Date.now(),
      });
    }
  }

  async pollRestSnapshots() {
    if (this.stopped || !this.isConfigured()) return;
    const symbolsParam = encodeURIComponent(this.symbols.join(","));
    const url = `${this.restUrl}/v2/stocks/snapshots?symbols=${symbolsParam}&feed=${encodeURIComponent(this.feed)}`;
    const res = await this.fetchImpl(url, {
      headers: {
        "APCA-API-KEY-ID": this.apiKey,
        "APCA-API-SECRET-KEY": this.secretKey,
      },
    });
    if (res.status === 401 || res.status === 403) {
      this.recordError(`Alpaca REST auth error (${res.status})`, true);
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    for (const [symbol, snap] of Object.entries(data || {})) {
      if (!snap || typeof snap !== "object") continue;
      this.normalizer.ingestSnapshot({
        symbol,
        price: snap.latestTrade?.p ?? snap.minuteBar?.c ?? snap.dailyBar?.c ?? snap.prevDailyBar?.c,
        prevClose: snap.prevDailyBar?.c,
        open: snap.dailyBar?.o,
        high: snap.dailyBar?.h,
        low: snap.dailyBar?.l,
        volume: snap.dailyBar?.v,
        vwap: snap.dailyBar?.vw ?? snap.minuteBar?.vw,
        bid: snap.latestQuote?.bp,
        ask: snap.latestQuote?.ap,
        bidSize: snap.latestQuote?.bs,
        askSize: snap.latestQuote?.as,
        ts: Date.now(),
      });
      // Latest minute bar volume feeds the per-symbol volume surge detector.
      if (snap.minuteBar && typeof this.normalizer.ingestMinuteBar === "function") {
        this.normalizer.ingestMinuteBar({ symbol, t: snap.minuteBar.t, v: snap.minuteBar.v, o: snap.minuteBar.o, c: snap.minuteBar.c });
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
