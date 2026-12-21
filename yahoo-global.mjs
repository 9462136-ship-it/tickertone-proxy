// Yahoo Finance public market-data module for TickerTone.
// Uses Yahoo's public chart endpoint (no API key). Serves global indices
// (Asia / Europe / US) and multi-asset instruments (futures, commodities,
// 24/7 crypto, FX) as delayed public quotes. Fully independent of the
// Alpaca IEX streaming path: failures here never affect the live tape.

import { yahooVolumeSurge } from "./volume-surge.mjs";

export const YAHOO_SOURCE = "yahoo_public";
export const YAHOO_CHART_BASE = "https://query1.finance.yahoo.com/v8/finance/chart/";
export const YAHOO_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

export const REGIONS = {
  asia: ["^N225", "^HSI", "000001.SS"],
  europe: ["^FTSE", "^GDAXI", "^STOXX50E"],
  us: ["^GSPC", "ES=F", "NQ=F"],
  commodities: ["GC=F", "SI=F", "CL=F"],
  crypto: ["BTC-USD", "ETH-USD"],
  fx: ["EURUSD=X", "USDJPY=X"],
};

export const TRACKED_SYMBOLS = [
  ...REGIONS.asia,
  ...REGIONS.europe,
  ...REGIONS.us,
  ...REGIONS.commodities,
  ...REGIONS.crypto,
  ...REGIONS.fx,
];

export const REGION_KEYS = ["all", "asia", "europe", "us", "commodities", "crypto", "fx"];

const SYMBOL_RE = /^[A-Z0-9^=.\-/]{1,20}$/;
export const MAX_QUOTE_SYMBOLS = 10;

// Parse + sanitize a comma-separated symbols query. Returns { symbols, rejected }.
export function sanitizeSymbols(raw, max = MAX_QUOTE_SYMBOLS) {
  const symbols = [];
  const rejected = [];
  const seen = new Set();
  const parts = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    let s = part;
    try {
      s = decodeURIComponent(part);
    } catch {}
    s = s.trim().toUpperCase();
    if (!SYMBOL_RE.test(s)) {
      rejected.push(part.slice(0, 32));
      continue;
    }
    if (seen.has(s)) continue;
    if (symbols.length >= max) {
      rejected.push(s);
      continue;
    }
    seen.add(s);
    symbols.push(s);
  }
  return { symbols, rejected };
}

function round(n, d = 4) {
  if (!Number.isFinite(n)) return null;
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function inferMarketState(meta, nowSec) {
  const type = String(meta.instrumentType || "").toUpperCase();
  if (type === "CRYPTOCURRENCY") return "open";
  const reg = meta.currentTradingPeriod && meta.currentTradingPeriod.regular;
  if (!reg || !Number.isFinite(reg.start) || !Number.isFinite(reg.end)) return "unknown";
  if (nowSec >= reg.start && nowSec <= reg.end) return "open";
  if (nowSec > reg.end) return "closed";
  const pre = meta.currentTradingPeriod.pre;
  if (pre && nowSec >= pre.start && nowSec < reg.start && pre.start < reg.start) return "pre";
  return "closed";
}

// Convert a Yahoo v8 chart payload into our compact quote shape.
export function parseChart(symbol, payload, nowMs = Date.now()) {
  const result = payload && payload.chart && Array.isArray(payload.chart.result) ? payload.chart.result[0] : null;
  if (!result || !result.meta) {
    const err = payload && payload.chart && payload.chart.error;
    throw new Error(err ? `${err.code || "yahoo_error"}: ${err.description || ""}` : "empty chart result");
  }
  const meta = result.meta;
  const ts = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = result.indicators && result.indicators.quote && result.indicators.quote[0] && Array.isArray(result.indicators.quote[0].close)
    ? result.indicators.quote[0].close
    : [];

  let price = Number(meta.regularMarketPrice);
  let lastIdx = -1;
  for (let i = closes.length - 1; i >= 0; i--) {
    if (Number.isFinite(closes[i])) {
      lastIdx = i;
      break;
    }
  }
  if (!Number.isFinite(price) && lastIdx >= 0) price = closes[lastIdx];
  if (!Number.isFinite(price)) throw new Error("no price in chart result");

  let prevClose = Number(meta.previousClose);
  if (!Number.isFinite(prevClose)) prevClose = Number(meta.chartPreviousClose);
  if (!Number.isFinite(prevClose) || prevClose === 0) prevClose = null;

  const changePct = prevClose ? ((price - prevClose) / prevClose) * 100 : null;

  // velocity60sPct: % change from the bar ~60s before the latest bar to the latest bar.
  let velocity60sPct = 0;
  if (lastIdx >= 0 && ts.length === closes.length) {
    const lastT = ts[lastIdx];
    let refIdx = -1;
    for (let i = lastIdx - 1; i >= 0; i--) {
      if (!Number.isFinite(closes[i])) continue;
      refIdx = i;
      if (lastT - ts[i] >= 60) break;
    }
    if (refIdx >= 0 && closes[refIdx]) velocity60sPct = ((closes[lastIdx] - closes[refIdx]) / closes[refIdx]) * 100;
  }

  const marketTime = Number(meta.regularMarketTime);
  return {
    symbol,
    price: round(price, 6),
    prevClose: prevClose == null ? null : round(prevClose, 6),
    changePct: round(changePct, 4),
    velocity60sPct: round(velocity60sPct, 5),
    marketState: inferMarketState(meta, Math.floor(nowMs / 1000)),
    currency: meta.currency || null,
    name: meta.shortName || meta.longName || null,
    volumeSurge: yahooVolumeSurge(payload, { nowMs, velocity60sPct }),
    marketTime: Number.isFinite(marketTime) ? new Date(marketTime * 1000).toISOString() : null,
    updatedAt: new Date(nowMs).toISOString(),
    source: YAHOO_SOURCE,
  };
}

// Regime from average % change: up / down / static (dead-band default 0.1%).
export function regimeFromChange(avgChangePct, deadband = 0.1) {
  if (!Number.isFinite(avgChangePct)) return "static";
  if (avgChangePct > deadband) return "up";
  if (avgChangePct < -deadband) return "down";
  return "static";
}

function mean(nums) {
  const v = nums.filter((n) => Number.isFinite(n));
  if (!v.length) return null;
  return v.reduce((a, b) => a + b, 0) / v.length;
}

export function aggregateRegion(region, quotes, deadband = 0.1) {
  const have = quotes.filter((q) => q && Number.isFinite(q.price));
  const avgChange = mean(have.map((q) => q.changePct));
  const avgVel = mean(have.map((q) => q.velocity60sPct));
  const openCount = have.filter((q) => q.marketState === "open").length;
  let marketState = "unknown";
  if (have.length) marketState = openCount === have.length ? "open" : openCount > 0 ? "mixed" : "closed";
  return {
    region,
    regime: regimeFromChange(avgChange, deadband),
    changePct: round(avgChange, 4),
    velocity60sPct: round(avgVel, 5),
    marketState,
    symbolsActive: have.length,
    symbolsTotal: quotes.length,
    symbols: quotes,
  };
}

export const YAHOO_SEARCH_BASE = "https://query1.finance.yahoo.com/v1/finance/search";
export const MAX_SEARCH_RESULTS = 8;

// Normalize a search query: trim, collapse whitespace, cap length, drop control chars.
export function normalizeSearchQuery(raw) {
  const q = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return q;
}

export function parseSearch(payload, max = MAX_SEARCH_RESULTS) {
  const quotes = payload && Array.isArray(payload.quotes) ? payload.quotes : [];
  const out = [];
  const seen = new Set();
  for (const q of quotes) {
    if (!q || typeof q.symbol !== "string") continue;
    const symbol = q.symbol.trim().toUpperCase();
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push({
      symbol,
      name: q.shortname || q.longname || q.shortName || q.longName || symbol,
      type: q.quoteType || q.typeDisp || null,
      exchange: q.exchDisp || q.exchange || null,
    });
    if (out.length >= max) break;
  }
  return out;
}

export class YahooGlobal {
  constructor({
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    cacheTtlMs = 20_000,
    pollIntervalMs = 30_000,
    batchSize = 4,
    batchGapMs = 1_500,
    timeoutMs = 10_000,
    maxCustomSymbols = 60,
    deadband = 0.1,
    searchTtlMs = 300_000,
    searchCacheMax = 200,
    logger = console,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.cacheTtlMs = cacheTtlMs;
    this.pollIntervalMs = pollIntervalMs;
    this.batchSize = batchSize;
    this.batchGapMs = batchGapMs;
    this.timeoutMs = timeoutMs;
    this.maxCustomSymbols = maxCustomSymbols;
    this.deadband = deadband;
    this.searchTtlMs = searchTtlMs;
    this.searchCacheMax = searchCacheMax;
    this.searchCache = new Map(); // query(lower) -> { results, at }
    this.searchInflight = new Map();
    this.logger = logger;
    this.cache = new Map(); // symbol -> { quote, fetchedAt }
    this.errors = new Map(); // symbol -> { error, at }
    this.inflight = new Map();
    this.customSeen = new Map(); // symbol -> lastRequestedAt
    this.timer = null;
    this.polling = false;
    this.lastPollAt = null;
    this.lastError = null;
    this.backoffUntil = 0;
  }

  start() {
    if (this.timer) return;
    this.pollOnce().catch(() => {});
    this.timer = setInterval(() => this.pollOnce().catch(() => {}), this.pollIntervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  isFresh(symbol, ttl = this.cacheTtlMs) {
    const e = this.cache.get(symbol);
    return !!e && this.now() - e.fetchedAt < ttl;
  }

  async fetchSymbol(symbol) {
    if (this.inflight.has(symbol)) return this.inflight.get(symbol);
    const p = (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const url = `${YAHOO_CHART_BASE}${encodeURIComponent(symbol)}?interval=1m&range=1d`;
        const res = await this.fetchImpl(url, {
          headers: { "User-Agent": YAHOO_USER_AGENT, Accept: "application/json" },
          signal: ctrl.signal,
        });
        if (res.status === 429) {
          this.backoffUntil = this.now() + 60_000;
          throw new Error("yahoo rate limited (429)");
        }
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        if (!res.ok && !(json && json.chart)) throw new Error(`yahoo http ${res.status}`);
        const quote = parseChart(symbol, json, this.now());
        this.cache.set(symbol, { quote, fetchedAt: this.now() });
        this.errors.delete(symbol);
        return quote;
      } catch (err) {
        const msg = err && err.name === "AbortError" ? "timeout" : String((err && err.message) || err);
        this.errors.set(symbol, { error: msg, at: this.now() });
        this.lastError = `${symbol}: ${msg}`;
        throw err;
      } finally {
        clearTimeout(t);
      }
    })();
    this.inflight.set(symbol, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(symbol);
    }
  }

  // Return quotes for symbols, fetching any that are stale/missing (bounded concurrency).
  async getQuotes(symbols, { ttl = this.cacheTtlMs } = {}) {
    const out = [];
    const need = [];
    for (const s of symbols) {
      if (!TRACKED_SYMBOLS.includes(s)) this.customSeen.set(s, this.now());
      if (this.isFresh(s, ttl)) continue;
      need.push(s);
    }
    const canFetch = this.now() >= this.backoffUntil;
    for (let i = 0; i < need.length && canFetch; i += this.batchSize) {
      const batch = need.slice(i, i + this.batchSize);
      await Promise.allSettled(batch.map((s) => this.fetchSymbol(s)));
    }
    for (const s of symbols) {
      const e = this.cache.get(s);
      if (e) {
        const stale = this.now() - e.fetchedAt >= ttl;
        out.push({ ...e.quote, stale, ageSec: Math.round((this.now() - e.fetchedAt) / 1000) });
      } else {
        const er = this.errors.get(s);
        out.push({ symbol: s, price: null, error: er ? er.error : "unavailable", source: YAHOO_SOURCE });
      }
    }
    return out;
  }

  async pollOnce() {
    if (this.polling) return;
    if (this.now() < this.backoffUntil) return;
    this.polling = true;
    try {
      // Drop custom symbols not requested in the last 10 minutes.
      for (const [s, at] of this.customSeen) if (this.now() - at > 600_000) this.customSeen.delete(s);
      while (this.customSeen.size > this.maxCustomSymbols) {
        const oldest = [...this.customSeen.entries()].sort((a, b) => a[1] - b[1])[0];
        if (!oldest) break;
        this.customSeen.delete(oldest[0]);
      }
      const list = [...TRACKED_SYMBOLS, ...[...this.customSeen.keys()].filter((s) => !TRACKED_SYMBOLS.includes(s))];
      for (let i = 0; i < list.length; i += this.batchSize) {
        const batch = list.slice(i, i + this.batchSize).filter((s) => !this.isFresh(s, this.cacheTtlMs * 0.75));
        if (batch.length) await Promise.allSettled(batch.map((s) => this.fetchSymbol(s)));
        if (this.now() < this.backoffUntil) break;
        if (i + this.batchSize < list.length && this.batchGapMs > 0) {
          await new Promise((r) => {
            const t = setTimeout(r, this.batchGapMs);
            if (typeof t.unref === "function") t.unref();
          });
        }
      }
      this.lastPollAt = new Date(this.now()).toISOString();
    } finally {
      this.polling = false;
    }
  }

  regionSymbols(region) {
    if (region === "all") return TRACKED_SYMBOLS;
    return REGIONS[region] || null;
  }

  async getGlobal(region = "all") {
    const r = String(region || "all").toLowerCase();
    if (!REGION_KEYS.includes(r)) return { error: "invalid region", regions: REGION_KEYS };
    const syms = this.regionSymbols(r);
    const quotes = await this.getQuotes(syms, { ttl: 30_000 });
    const base = { source: YAHOO_SOURCE, delayed: true, updatedAt: new Date(this.now()).toISOString() };
    if (r !== "all") return { ...aggregateRegion(r, quotes, this.deadband), ...base };
    const regions = {};
    for (const key of Object.keys(REGIONS)) {
      regions[key] = aggregateRegion(
        key,
        REGIONS[key].map((s) => quotes.find((q) => q.symbol === s) || { symbol: s, price: null }),
        this.deadband,
      );
    }
    const overall = aggregateRegion("all", quotes, this.deadband);
    return { ...overall, regions, ...base };
  }

  // Autocomplete search (company/asset name -> symbol). Cached 5 minutes.
  async search(rawQuery) {
    const q = normalizeSearchQuery(rawQuery);
    if (!q) return [];
    const key = q.toLowerCase();
    const hit = this.searchCache.get(key);
    if (hit && this.now() - hit.at < this.searchTtlMs) return hit.results;
    if (this.searchInflight.has(key)) return this.searchInflight.get(key);
    const p = (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const url = YAHOO_SEARCH_BASE + "?q=" + encodeURIComponent(q) + "&quotesCount=" + MAX_SEARCH_RESULTS + "&newsCount=0";
        const res = await this.fetchImpl(url, {
          headers: { "User-Agent": YAHOO_USER_AGENT, Accept: "application/json" },
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error("yahoo search http " + res.status);
        const results = parseSearch(JSON.parse(await res.text()));
        if (this.searchCache.size >= this.searchCacheMax) {
          const oldest = this.searchCache.keys().next().value;
          if (oldest !== undefined) this.searchCache.delete(oldest);
        }
        this.searchCache.delete(key);
        this.searchCache.set(key, { results, at: this.now() });
        return results;
      } catch (err) {
        if (hit) return hit.results; // serve stale on failure
        throw err;
      } finally {
        clearTimeout(t);
      }
    })();
    this.searchInflight.set(key, p);
    try {
      return await p;
    } finally {
      this.searchInflight.delete(key);
    }
  }

  summary() {
    const active = TRACKED_SYMBOLS.filter((s) => {
      const e = this.cache.get(s);
      return e && Number.isFinite(e.quote.price);
    }).length;
    return {
      configured: true,
      activeSymbols: active,
      totalSymbols: TRACKED_SYMBOLS.length,
      lastPollAt: this.lastPollAt,
      lastError: active === TRACKED_SYMBOLS.length ? null : this.lastError,
    };
  }
}
