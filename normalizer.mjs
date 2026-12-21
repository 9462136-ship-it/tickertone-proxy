// TickerTone live market-data normalizer
// Produces snapshots matching the exact schema expected by TickerTone's
// in-browser Web Audio engine (AudioEngine.applySnapshot) and UI readouts.

import { surgeFromMinuteBars, emptySurge, SURGE_RATIO } from "./volume-surge.mjs";

export const DESKS = [
  { id: "tech", index: 1, name: "Tech & AI Momentum", short: "Tech", pan: 0.28, color: "#7ec8e3" },
  { id: "energy", index: 2, name: "Energy, Weather & Commodities", short: "Energy", pan: 0, color: "#d4a574" },
  { id: "rates", index: 3, name: "Rates, Credit & Fed Policy", short: "Rates", pan: 0, color: "#c4b5a0" },
  { id: "macro", index: 4, name: "Macro & Breaking News", short: "Macro", pan: 0.04, color: "#e0c36a" },
  { id: "labor", index: 5, name: "Labor & Economic Data", short: "Labor", pan: -0.06, color: "#b08968" },
  { id: "earnings", index: 6, name: "Earnings & Guidance", short: "Earnings", pan: -0.22, color: "#e8dcc8" },
  { id: "biotech", index: 7, name: "Biotech & Healthcare Catalysts", short: "Biotech", pan: 0.18, color: "#b7a6e0" },
  { id: "smallcap", index: 8, name: "Small-Cap, Space & Thematic Growth", short: "Small-cap", pan: -0.32, color: "#8fbf9f" },
  { id: "orderflow", index: 9, name: "Order Flow, Level 2 & Options Tape", short: "Tape", pan: 0.08, color: "#9ad0c2" },
  { id: "breadth", index: 10, name: "Sector Rotation & Market Breadth", short: "Breadth", pan: 0, color: "#d7a0a8" },
];

export const BENCHMARK_SYMBOL = "SPY";
export const VIX_INDEX_SYMBOL = "I:VIX";
export const VIX_PROXY_ETF = "VIXY";

export const DESK_SYMBOLS = {
  tech: ["QQQ", "XLK", "NVDA"],
  energy: ["XLE", "USO", "GLD"],
  rates: ["TLT", "IEF", "HYG"],
  macro: ["SPY", "DIA", "UUP"],
  labor: ["XLI", "XLY", "XLP"],
  earnings: ["XLF", "AAPL", "MSFT"],
  biotech: ["XBI", "XLV"],
  smallcap: ["IWM", "ARKK", "RKLB"],
  orderflow: ["SPY", "QQQ"],
  breadth: ["XLK", "XLE", "XLF", "XLV", "XLI", "XLY", "XLP", "XLU", "XLB", "XLRE", "XLC", "IWM"],
};

export const BREADTH_SYMBOLS = DESK_SYMBOLS.breadth;
export const SECTOR_ETFS = BREADTH_SYMBOLS;

export const ALL_SYMBOLS = Array.from(
  new Set([
    BENCHMARK_SYMBOL,
    VIX_PROXY_ETF,
    ...Object.values(DESK_SYMBOLS).flat(),
  ])
);

// Typical full-day SPY share volume baseline for RVOL estimation when provider omits avgVolume
const DEFAULT_SPY_DAILY_VOLUME = 65_000_000;

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

// Exact TickerTone BPM formula from index-CKZ2qYes.js (capped at 138 BPM)
export function baseBpm(rvol) {
  const t = clamp(rvol, 0.4, 4.2);
  if (t <= 1) return lerp(60, 72, (t - 0.4) / 0.6);
  if (t <= 1.8) return lerp(88, 108, (t - 1) / 0.8);
  return Math.min(138, lerp(118, 138, (t - 1.8) / 1.6));
}

export function computeBpm(rvol, atr, vix) {
  const s = baseBpm(rvol);
  const i = clamp((atr - 0.9) / 2.4, 0, 1) * 14;
  const a = clamp((vix - 15) / 22, 0, 1) * 10;
  return Math.min(138, s + i + a);
}

// Exact TickerTone intensity formula from index-CKZ2qYes.js
export function computeIntensity({ rvol, atr, vix, breadth, gapActive, gapPct }) {
  return clamp(
    0.18 +
      (rvol - 0.6) * 0.22 +
      (atr - 0.8) * 0.16 +
      (vix - 14) * 0.012 +
      Math.abs(breadth) * 0.12 +
      (gapActive ? Math.abs(gapPct) * 0.08 : 0),
    0.08,
    1
  );
}

// Convert Date / epoch ms to America/New_York session classification & clock label
const etFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function classifySession(nowMs = Date.now()) {
  const parts = etFormatter.formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const weekday = map.weekday;
  const hour = Number(map.hour === "24" ? 0 : map.hour);
  const minute = Number(map.minute);
  const mins = hour * 60 + minute;
  const hhmm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

  const isWeekend = weekday === "Sat" || weekday === "Sun";
  if (isWeekend) {
    return {
      session: "overnight",
      clockLabel: `${hhmm} ET · Overnight`,
      regularMinutesElapsed: 0,
    };
  }
  if (mins >= 9 * 60 + 30 && mins < 16 * 60) {
    return {
      session: "regular",
      clockLabel: `${hhmm} ET · Regular session`,
      regularMinutesElapsed: Math.max(1, mins - (9 * 60 + 30)),
    };
  }
  if (mins >= 4 * 60 && mins < 9 * 60 + 30) {
    return {
      session: "premarket",
      clockLabel: `${hhmm} ET · Pre-market`,
      regularMinutesElapsed: 0,
    };
  }
  return {
    session: "overnight",
    clockLabel: `${hhmm} ET · Overnight`,
    regularMinutesElapsed: 0,
  };
}

// Exact TickerTone regime detection thresholds
export function detectRegime({ session, price, vwap, breadth, breakdownShock = 0 }) {
  if (session !== "regular") return "overnight";
  if (breakdownShock > 0.2) return "falling";
  if (!vwap || vwap <= 0) return "sideways";
  const diff = (price - vwap) / vwap;
  if (diff > 0.0018 && breadth > 0.12 && price >= vwap) return "bullish";
  if (diff < -0.0016 && breadth < -0.1) return "falling";
  if (Math.abs(diff) < 0.0012 && Math.abs(breadth) < 0.22) return "sideways";
  return price >= vwap ? "bullish" : "falling";
}

function createSymbolState(symbol) {
  return {
    symbol,
    price: 0,
    prevClose: 0,
    open: 0,
    high: 0,
    low: 0,
    vwap: 0,
    cumPV: 0,
    cumVol: 0,
    volume: 0,
    avgVolume: symbol === BENCHMARK_SYMBOL ? DEFAULT_SPY_DAILY_VOLUME : 0,
    bid: 0,
    ask: 0,
    bidSize: 0,
    askSize: 0,
    tradeCount: 0,
    lastPrice: 0,
    ewmaTickVol: 0,
    lastUpdateMs: 0,
  };
}

export class MarketNormalizer {
  constructor({ nowFn = () => Date.now() } = {}) {
    this.nowFn = nowFn;
    this.startedAtMs = nowFn();
    this.symbols = new Map();
    for (const sym of ALL_SYMBOLS) {
      this.symbols.set(sym, createSymbolState(sym));
    }

    this.vix = 15.4;
    this.vixSource = "default";
    this.vixUpdatedMs = 0;

    // Smoothed macro metrics
    this.rvol = 0.92;
    this.atr = 1.15;
    this.breadth = 0.0;
    this.imbalance = 0.0;
    this.gapPct = 0;
    this.gapActive = false;
    this.breakdownShock = 0;
    this.lastRegime = "sideways";
    this.lastEvent = "Waiting for live market feed...";
    this.source = "unconfigured";

    // Smoothed per-desk conviction/signal
    this.deskState = new Map();
    for (const d of DESKS) {
      this.deskState.set(d.id, { conviction: 0.22, signal: 0 });
    }
  }

  setSource(source) {
    this.source = source;
  }

  setEvent(text) {
    if (text) this.lastEvent = text;
  }

  getSymbol(symbol) {
    const sym = String(symbol || "").toUpperCase();
    if (!sym) return null;
    let st = this.symbols.get(sym);
    if (!st) {
      st = createSymbolState(sym);
      this.symbols.set(sym, st);
    }
    return st;
  }

  ingestVix({ value, source = "index", ts = this.nowFn() }) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return;
    this.vix = clamp(num, 10, 48);
    this.vixSource = source;
    this.vixUpdatedMs = ts;
  }

  ingestSnapshot({
    symbol,
    price,
    prevClose,
    open,
    high,
    low,
    volume,
    vwap,
    avgVolume,
    bid,
    ask,
    bidSize,
    askSize,
    ts = this.nowFn(),
  }) {
    const st = this.getSymbol(symbol);
    if (!st) return;

    if (Number.isFinite(prevClose) && prevClose > 0) st.prevClose = prevClose;
    if (Number.isFinite(open) && open > 0) st.open = open;
    if (Number.isFinite(high) && high > 0) st.high = Math.max(st.high || 0, high);
    if (Number.isFinite(low) && low > 0) st.low = st.low > 0 ? Math.min(st.low, low) : low;
    if (Number.isFinite(price) && price > 0) {
      st.lastPrice = st.price || price;
      st.price = price;
      if (!st.high) st.high = price;
      if (!st.low) st.low = price;
    }
    if (Number.isFinite(volume) && volume >= 0) {
      st.volume = Math.max(st.volume, volume);
    }
    if (Number.isFinite(avgVolume) && avgVolume > 0) {
      st.avgVolume = avgVolume;
    }
    if (Number.isFinite(vwap) && vwap > 0) {
      st.vwap = vwap;
    } else if (st.price > 0 && st.vwap <= 0) {
      st.vwap = st.price;
    }
    if (Number.isFinite(bid) && bid > 0) st.bid = bid;
    if (Number.isFinite(ask) && ask > 0) st.ask = ask;
    if (Number.isFinite(bidSize) && bidSize >= 0) st.bidSize = bidSize;
    if (Number.isFinite(askSize) && askSize >= 0) st.askSize = askSize;

    st.lastUpdateMs = ts;
    this.notePrice(st, ts);

    // Fallback VIX estimation from VIXY if direct I:VIX is unavailable
    if (st.symbol === VIX_PROXY_ETF && this.vixSource !== "index" && st.price > 0 && st.prevClose > 0) {
      const vixyChgPct = ((st.price - st.prevClose) / st.prevClose) * 100;
      const estimated = clamp(16.5 * (1 + vixyChgPct / 100), 10, 48);
      this.vix = lerp(this.vix, estimated, 0.35);
      this.vixSource = "vixy-proxy";
      this.vixUpdatedMs = ts;
    }
  }

  ingestTrade({ symbol, price, size = 0, vwap, ts = this.nowFn() }) {
    const st = this.getSymbol(symbol);
    if (!st) return;
    const p = Number(price);
    const sz = Math.max(0, Number(size) || 0);
    if (!Number.isFinite(p) || p <= 0) return;

    if (st.price > 0) {
      const tickRet = Math.abs((p - st.price) / st.price);
      st.ewmaTickVol = st.ewmaTickVol === 0 ? tickRet : lerp(st.ewmaTickVol, tickRet, 0.15);
    }
    st.lastPrice = st.price || p;
    st.price = p;
    if (!st.open) st.open = p;
    st.high = st.high > 0 ? Math.max(st.high, p) : p;
    st.low = st.low > 0 ? Math.min(st.low, p) : p;

    if (sz > 0) {
      st.cumPV += p * sz;
      st.cumVol += sz;
      st.volume += sz;
    }
    if (Number.isFinite(vwap) && vwap > 0) {
      st.vwap = vwap;
    } else if (st.cumVol > 0 && st.vwap <= 0) {
      st.vwap = st.cumPV / st.cumVol;
    } else if (st.cumVol > 0) {
      // Blend live trade VWAP smoothly
      st.vwap = lerp(st.vwap, st.cumPV / st.cumVol, 0.05);
    } else if (st.vwap <= 0) {
      st.vwap = p;
    }

    st.tradeCount += 1;
    st.lastUpdateMs = ts;
    if (sz > 0) this.addMinuteVolume(st, ts, sz);
    this.notePrice(st, ts);

    if (st.symbol === BENCHMARK_SYMBOL && st.prevClose > 0 && st.lastPrice > 0) {
      const dropPct = (p - st.lastPrice) / st.lastPrice;
      if (dropPct < -0.0025) {
        this.breakdownShock = Math.min(1, this.breakdownShock + 0.5);
        this.lastEvent = `Live SPY flush ${(dropPct * 100).toFixed(2)}% — support pressure`;
      }
    }
  }

  ingestQuote({ symbol, bid, ask, bidSize, askSize, ts = this.nowFn() }) {
    const st = this.getSymbol(symbol);
    if (!st) return;
    if (Number.isFinite(bid) && bid > 0) st.bid = bid;
    if (Number.isFinite(ask) && ask > 0) st.ask = ask;
    if (Number.isFinite(bidSize) && bidSize >= 0) st.bidSize = bidSize;
    if (Number.isFinite(askSize) && askSize >= 0) st.askSize = askSize;
    if (st.price <= 0 && st.bid > 0 && st.ask > 0) {
      st.price = (st.bid + st.ask) / 2;
      if (st.vwap <= 0) st.vwap = st.price;
    }
    st.lastUpdateMs = ts;
  }

  // Rolling 1-minute volume buckets per symbol (IEX trade sizes), keyed by minute start (sec).
  addMinuteVolume(st, ts, size) {
    const t = Number.isFinite(ts) ? ts : this.nowFn();
    const minute = Math.floor(t / 60000) * 60;
    if (!st.minuteVol) st.minuteVol = new Map();
    if (!st.minuteBars) st.minuteBars = new Map();
    st.minuteVol.set(minute, (st.minuteVol.get(minute) || 0) + size);
    if (st.minuteVol.size > 40) {
      const keys = [...st.minuteVol.keys()].sort((a, b) => a - b);
      for (const k of keys.slice(0, keys.length - 40)) st.minuteVol.delete(k);
    }
  }

  // Official minute bar (Alpaca bars channel / snapshot minuteBar): { t (ms or ISO), v, o, c }.
  ingestMinuteBar({ symbol, t, v, o, c }) {
    const st = this.getSymbol(symbol);
    if (!st) return;
    const ms = typeof t === "string" ? Date.parse(t) : Number(t);
    const vol = Number(v);
    if (!Number.isFinite(ms) || !Number.isFinite(vol) || vol < 0) return;
    const minute = Math.floor(ms / 60000) * 60;
    if (!st.minuteBars) st.minuteBars = new Map();
    const prev = st.minuteBars.get(minute);
    // Keep the largest reading for a minute (a bar updates as the minute progresses).
    st.minuteBars.set(minute, { v: prev ? Math.max(prev.v, vol) : vol, o: Number.isFinite(o) ? o : prev ? prev.o : null, c: Number.isFinite(c) ? c : null });
    if (st.minuteBars.size > 40) {
      const keys = [...st.minuteBars.keys()].sort((a, b) => a - b);
      for (const k of keys.slice(0, keys.length - 40)) st.minuteBars.delete(k);
    }
  }

  // Recent price history for the 60s move fallback.
  notePrice(st, ts) {
    if (!(st.price > 0)) return;
    if (!st.priceHist) st.priceHist = [];
    const t = Number.isFinite(ts) ? ts : this.nowFn();
    const last = st.priceHist[st.priceHist.length - 1];
    if (last && t - last.t < 5000 && last.p === st.price) return;
    st.priceHist.push({ t, p: st.price });
    while (st.priceHist.length > 2 && t - st.priceHist[0].t > 180000) st.priceHist.shift();
  }

  symbolVolumeSurge(symbol, nowMs = this.nowFn()) {
    const st = this.symbols.get(String(symbol || "").toUpperCase());
    if (!st) return emptySurge("unknown_symbol");
    const nowSec = nowMs / 1000;
    const currentMinute = Math.floor(nowSec / 60) * 60;
    const minutes = new Set([...(st.minuteVol ? st.minuteVol.keys() : []), ...(st.minuteBars ? st.minuteBars.keys() : [])]);
    if (!minutes.size) return emptySurge("no_volume");
    const bars = [...minutes]
      .sort((a, b) => a - b)
      .filter((m) => m < currentMinute) // only completed minutes
      .map((m) => {
        const bar = st.minuteBars && st.minuteBars.get(m);
        const tv = st.minuteVol ? st.minuteVol.get(m) : undefined;
        // Prefer the official minute bar when present, else the trade-size bucket.
        const v = bar ? bar.v : tv || 0;
        return { t: m, v, o: bar ? bar.o : null, c: bar ? bar.c : null };
      });
    // Only evaluate minutes inside the tracked window; fill gaps between first and last as zero.
    if (bars.length) {
      const filled = [];
      for (let m = bars[0].t; m <= bars[bars.length - 1].t; m += 60) {
        const hit = bars.find((b) => b.t === m);
        filled.push(hit || { t: m, v: 0, o: null, c: null });
      }
      bars.length = 0;
      bars.push(...filled);
    }
    // Direction: live price vs VWAP, falling back to the recent 60s move.
    let velocity60sPct = null;
    const hist = st.priceHist || [];
    if (hist.length >= 2) {
      let ref = hist[0];
      for (let i = hist.length - 1; i >= 0; i--) {
        ref = hist[i];
        if (nowMs - hist[i].t >= 60000) break;
      }
      if (ref && ref.p > 0 && ref !== hist[hist.length - 1]) velocity60sPct = ((st.price - ref.p) / ref.p) * 100;
    }
    // Put VWAP ahead of the generic order by passing it as the bar body comparison.
    const haveVwap = st.vwap > 0 && st.price > 0;
    const surge = surgeFromMinuteBars(bars, {
      nowMs,
      direction: haveVwap
        ? { barOpen: st.vwap, barClose: st.price, velocity60sPct: Math.abs(st.price - st.vwap) > 1e-9 ? null : velocity60sPct, price: st.price, vwap: st.vwap }
        : { velocity60sPct },
    });
    return { ...surge, symbol: st.symbol };
  }

  ingestAggregate({ symbol, open, high, low, close, volume, vwap, ts = this.nowFn() }) {
    this.ingestSnapshot({
      symbol,
      price: close,
      open,
      high,
      low,
      volume,
      vwap,
      ts,
    });
  }

  symbolChangePct(symbol) {
    const st = this.symbols.get(symbol);
    if (!st || st.price <= 0) return 0;
    const ref = st.prevClose > 0 ? st.prevClose : st.open > 0 ? st.open : st.vwap;
    if (!ref || ref <= 0) return 0;
    return ((st.price - ref) / ref) * 100;
  }

  symbolImbalance(symbol) {
    const st = this.symbols.get(symbol);
    if (!st) return 0;
    const total = st.bidSize + st.askSize;
    if (total <= 0) return 0;
    return clamp((st.bidSize - st.askSize) / total, -1, 1);
  }

  computeBreadth() {
    let active = 0;
    let scoreSum = 0;
    for (const sym of BREADTH_SYMBOLS) {
      const st = this.symbols.get(sym);
      if (!st || st.price <= 0) continue;
      const chg = this.symbolChangePct(sym);
      // Map +-1.5% sector move into [-1, 1]
      scoreSum += clamp(chg / 1.5, -1, 1);
      active += 1;
    }
    if (active === 0) return this.breadth;
    return clamp(scoreSum / active, -1, 1);
  }

  computeOrderBookImbalance() {
    const spyImb = this.symbolImbalance("SPY");
    const qqqImb = this.symbolImbalance("QQQ");
    const spy = this.symbols.get("SPY");
    const qqq = this.symbols.get("QQQ");
    const hasSpy = spy && spy.bidSize + spy.askSize > 0;
    const hasQqq = qqq && qqq.bidSize + qqq.askSize > 0;
    if (hasSpy && hasQqq) return clamp(spyImb * 0.65 + qqqImb * 0.35, -1, 1);
    if (hasSpy) return spyImb;
    if (hasQqq) return qqqImb;
    return this.imbalance;
  }

  computeRvol(regularMinutesElapsed) {
    const spy = this.symbols.get(BENCHMARK_SYMBOL);
    if (!spy || spy.volume <= 0) return this.rvol;
    const avgDaily = spy.avgVolume > 0 ? spy.avgVolume : DEFAULT_SPY_DAILY_VOLUME;
    // Expected fraction of daily volume by time of day (minimum 4% so open isn't noisy)
    const frac = regularMinutesElapsed > 0 ? clamp(regularMinutesElapsed / 390, 0.04, 1) : 0.08;
    const expected = avgDaily * frac;
    if (expected <= 0) return this.rvol;
    return clamp(spy.volume / expected, 0.4, 4.2);
  }

  computeAtr() {
    const spy = this.symbols.get(BENCHMARK_SYMBOL);
    if (!spy || spy.price <= 0) return this.atr;
    const rangePct = spy.high > 0 && spy.low > 0 ? ((spy.high - spy.low) / spy.price) * 100 : 0;
    const tickComponent = spy.ewmaTickVol * 100 * 12;
    // Typical SPY day range ~1.1% maps to ATR ~1.15; 3.5%+ range maps near 3.8+
    const raw = Math.max(0.45, rangePct * 1.05 + tickComponent * 0.35);
    return clamp(raw, 0.4, 4.5);
  }

  computeDeskMetrics(regime) {
    const desksOut = [];
    for (const desk of DESKS) {
      const syms = DESK_SYMBOLS[desk.id] || [BENCHMARK_SYMBOL];
      let sumAbs = 0;
      let sumSigned = 0;
      let count = 0;
      for (const sym of syms) {
        const st = this.symbols.get(sym);
        if (!st || st.price <= 0) continue;
        const chg = this.symbolChangePct(sym);
        sumAbs += Math.abs(chg);
        sumSigned += chg;
        count += 1;
      }

      const avgAbs = count > 0 ? sumAbs / count : 0;
      const avgSigned = count > 0 ? sumSigned / count : 0;

      let targetConviction;
      let targetSignal;

      if (desk.id === "orderflow") {
        targetConviction = clamp(0.24 + this.rvol * 0.2 + Math.abs(this.imbalance) * 0.32, 0.08, 0.98);
        targetSignal = clamp(this.imbalance, -1, 1);
      } else if (desk.id === "breadth") {
        targetConviction = clamp(0.22 + Math.abs(this.breadth) * 0.68, 0.08, 0.96);
        targetSignal = clamp(this.breadth, -1, 1);
      } else if (desk.id === "macro") {
        const vixBoost = clamp((this.vix - 15) / 20, 0, 1) * 0.45;
        const gapBoost = this.gapActive ? clamp(Math.abs(this.gapPct) / 2, 0, 1) * 0.35 : 0;
        targetConviction = clamp(0.18 + avgAbs * 0.25 + vixBoost + gapBoost, 0.08, 0.98);
        targetSignal = clamp(avgSigned / 1.5, -1, 1);
      } else if (desk.id === "rates") {
        // Rates desk fires stronger on bond moves (TLT/IEF) or falling equity regimes
        const regimeBoost = regime === "falling" ? 0.16 : 0;
        targetConviction = clamp(0.16 + avgAbs * 0.42 + regimeBoost, 0.08, 0.96);
        targetSignal = clamp(avgSigned / 1.2, -1, 1);
      } else {
        // Sector / thematic desks: ~1.5% move drives strong conviction (>0.65)
        targetConviction = clamp(0.16 + avgAbs * 0.38, 0.06, 0.98);
        targetSignal = clamp(avgSigned / 1.8, -1, 1);
      }

      const prev = this.deskState.get(desk.id) || { conviction: 0.22, signal: 0 };
      const conviction = clamp(lerp(prev.conviction, targetConviction, 0.35), 0.04, 1);
      const signal = clamp(lerp(prev.signal, targetSignal, 0.35), -1, 1);
      this.deskState.set(desk.id, { conviction, signal });

      const fader = 0.82;
      desksOut.push({
        id: desk.id,
        conviction,
        signal,
        firing: conviction >= 0.52,
        muted: false,
        solo: false,
        fader,
        level: conviction * fader,
      });
    }
    return desksOut;
  }

  snapshot() {
    const nowMs = this.nowFn();
    const { session, clockLabel, regularMinutesElapsed } = classifySession(nowMs);
    const spy = this.symbols.get(BENCHMARK_SYMBOL);

    const price = spy && spy.price > 0 ? spy.price : 528.4;
    const prevClose = spy && spy.prevClose > 0 ? spy.prevClose : price;
    const vwap = spy && spy.vwap > 0 ? spy.vwap : price;
    const changePct = prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0;

    // Pre-market / opening gap calculation
    const gapRef = session === "premarket" ? price : spy && spy.open > 0 ? spy.open : price;
    this.gapPct = prevClose > 0 ? ((gapRef - prevClose) / prevClose) * 100 : 0;
    this.gapActive =
      (session === "premarket" && Math.abs(this.gapPct) >= 0.25) ||
      (session === "regular" && regularMinutesElapsed <= 20 && Math.abs(this.gapPct) >= 0.5);

    this.rvol = lerp(this.rvol, this.computeRvol(regularMinutesElapsed), 0.3);
    this.atr = lerp(this.atr, this.computeAtr(), 0.3);
    this.breadth = lerp(this.breadth, this.computeBreadth(), 0.35);
    this.imbalance = lerp(this.imbalance, this.computeOrderBookImbalance(), 0.35);
    this.breakdownShock = Math.max(0, this.breakdownShock - 0.04);

    if (this.vixSource === "default") {
      this.vix = clamp(13.5 + this.atr * 4.5, 10, 48);
    }

    const regime = detectRegime({
      session,
      price,
      vwap,
      breadth: this.breadth,
      breakdownShock: this.breakdownShock,
    });

    if (regime !== this.lastRegime && spy && spy.price > 0) {
      const label =
        regime === "bullish"
          ? "bullish momentum"
          : regime === "falling"
          ? "a falling market"
          : regime === "overnight"
          ? "the overnight / pre-market session"
          : "a choppy sideways market";
      this.lastEvent = `Live tape crossed into ${label}`;
      this.lastRegime = regime;
    }

    const surgeBySymbol = new Map();
    const tickerSurges = [];
    for (const [sym, st] of this.symbols) {
      if (!(st.price > 0)) continue;
      const vs = this.symbolVolumeSurge(sym, nowMs);
      surgeBySymbol.set(sym, vs);
      tickerSurges.push({ symbol: sym, price: st.price, vwap: st.vwap > 0 ? st.vwap : null, changePct: Math.round(this.symbolChangePct(sym) * 10000) / 10000, volumeSurge: vs });
    }
    tickerSurges.sort((a, b) => (b.volumeSurge.ratio || 0) - (a.volumeSurge.ratio || 0));

    const desks = this.computeDeskMetrics(regime);
    for (const d of desks) {
      const syms = DESK_SYMBOLS[d.id] || [BENCHMARK_SYMBOL];
      d.symbols = syms.map((sym) => ({ symbol: sym, volumeSurge: surgeBySymbol.get(sym) || emptySurge("no_data") }));
      // Desk badge = its strongest active surge, else its highest-ratio symbol.
      const ranked = d.symbols.slice().sort((a, b) => (Number(b.volumeSurge.active) - Number(a.volumeSurge.active)) || ((b.volumeSurge.ratio || 0) - (a.volumeSurge.ratio || 0)));
      d.volumeSurge = ranked.length ? { symbol: ranked[0].symbol, ...ranked[0].volumeSurge } : emptySurge("no_data");
    }
    const firingDesks = desks.filter((d) => d.firing && !d.muted);
    const leadDesk = firingDesks.slice().sort((a, b) => b.conviction - a.conviction)[0] ?? null;

    const intensity = computeIntensity({
      rvol: this.rvol,
      atr: this.atr,
      vix: this.vix,
      breadth: this.breadth,
      gapActive: this.gapActive,
      gapPct: this.gapPct,
    });
    const bpm = computeBpm(this.rvol, this.atr, this.vix);

    let symbolsActive = 0;
    for (const st of this.symbols.values()) {
      if (st.price > 0) symbolsActive += 1;
    }

    return {
      time: (nowMs - this.startedAtMs) / 1000,
      clockLabel,
      session,
      regime,
      autoRegime: regime,
      price,
      prevClose,
      changePct,
      vwap,
      rvol: this.rvol,
      atr: this.atr,
      vix: this.vix,
      breadth: this.breadth,
      imbalance: this.imbalance,
      gapPct: this.gapPct,
      gapActive: this.gapActive,
      intensity,
      bpm,
      desks,
      firingCount: firingDesks.length,
      leadDeskId: leadDesk ? leadDesk.id : null,
      lastEvent: this.lastEvent,
      paused: false,
      // Live pipe metadata
      live: symbolsActive > 0,
      source: this.source,
      asOf: new Date(nowMs).toISOString(),
      symbolsActive,
      // Per-ticker 1-minute volume surges (Alpaca IEX trades / minute bars).
      tickers: tickerSurges,
      surges: tickerSurges.filter((t) => t.volumeSurge && t.volumeSurge.active).map((t) => ({ symbol: t.symbol, ...t.volumeSurge })),
      surgeThreshold: SURGE_RATIO,
    };
  }
}
