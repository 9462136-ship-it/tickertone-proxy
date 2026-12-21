import test from "node:test";
import assert from "node:assert/strict";
import {
  surgeFromMinuteBars, yahooVolumeSurge, decumulateIfNeeded, directionOf, emptySurge, SURGE_RATIO,
} from "../volume-surge.mjs";
import { parseChart } from "../yahoo-global.mjs";
import { MarketNormalizer } from "../normalizer.mjs";
import { AlpacaProvider } from "../providers/alpaca.mjs";

const T0 = Date.UTC(2026, 11, 21, 15, 0, 0) / 1000; // minute-aligned
const NOW = (T0 + 12 * 60 + 20) * 1000;

function bars(vols, { start = T0, o = 100, c = 100 } = {}) {
  return vols.map((v, i) => ({ t: start + i * 60, v, o, c }));
}

function chart(vols, { closes, opens, start = T0, price } = {}) {
  const ts = vols.map((_, i) => start + i * 60);
  const close = closes || vols.map(() => 100);
  return {
    chart: {
      result: [{
        meta: { regularMarketPrice: price ?? close[close.length - 1], previousClose: 99, instrumentType: "EQUITY", currency: "USD" },
        timestamp: ts,
        indicators: { quote: [{ volume: vols, close, open: opens || close }] },
      }],
      error: null,
    },
  };
}

test("surgeFromMinuteBars: flags >= 2.5x the prior 20 non-zero bars", () => {
  const s = surgeFromMinuteBars(bars([...Array(25).fill(1000), 3000]), { nowMs: NOW });
  assert.equal(s.ratio, 3);
  assert.equal(s.active, true);
  assert.equal(s.vol1m, 3000);
  assert.equal(s.avgVol20m, 1000);
  assert.equal(s.baselineBars, 20);
  assert.equal(s.ts, new Date((T0 + 25 * 60) * 1000).toISOString());
  const below = surgeFromMinuteBars(bars([...Array(25).fill(1000), 2400]), { nowMs: NOW });
  assert.equal(below.ratio, 2.4);
  assert.equal(below.active, false);
  const edge = surgeFromMinuteBars(bars([...Array(25).fill(1000), 2500]), { nowMs: NOW });
  assert.equal(edge.active, true);
  assert.equal(SURGE_RATIO, 2.5);
});

test("surgeFromMinuteBars: needs >= 5 baseline bars, skips zero bars, uses latest non-zero", () => {
  const thin = surgeFromMinuteBars(bars([1000, 1000, 1000, 9000]), { nowMs: NOW });
  assert.equal(thin.active, false);
  assert.equal(thin.reason, "insufficient_baseline");
  const five = surgeFromMinuteBars(bars([1000, 1000, 1000, 1000, 1000, 9000]), { nowMs: NOW });
  assert.equal(five.active, true);
  // crypto-style zeros between prints don't count toward the baseline; trailing zero ignored
  const crypto = surgeFromMinuteBars(bars([500, 0, 0, 500, 0, 500, 0, 500, 0, 0, 500, 2000, 0]), { nowMs: NOW });
  assert.equal(crypto.baselineBars, 5);
  assert.equal(crypto.ratio, 4);
  assert.equal(crypto.active, true);
  assert.deepEqual(surgeFromMinuteBars(bars([0, 0, 0]), { nowMs: NOW }).reason, "no_volume");
  assert.equal(emptySurge().active, false);
});

test("surgeFromMinuteBars: stale bar (older than 15 min) is not active", () => {
  const s = surgeFromMinuteBars(bars([...Array(25).fill(1000), 5000]), { nowMs: NOW + 3 * 3600_000 });
  assert.equal(s.ratio, 5);
  assert.equal(s.active, false);
  assert.equal(s.stale, true);
});

test("decumulateIfNeeded: converts cumulative counters to increments, leaves normal series alone", () => {
  const cum = [];
  let run = 0;
  for (const inc of [100, 120, 90, 110, 130, 100, 95, 105, 115, 125]) { run += inc; cum.push(run); }
  const d = decumulateIfNeeded(cum);
  assert.equal(d.cumulative, true);
  assert.deepEqual(d.vols.slice(1), [120, 90, 110, 130, 100, 95, 105, 115, 125]);
  const normal = decumulateIfNeeded([100, 90, 130, 80, 500, 120, 110, 95, 105]);
  assert.equal(normal.cumulative, false);
  // cumulative series with a surge at the end is detected after decumulation
  const cum2 = [];
  run = 0;
  for (const inc of [100, 120, 90, 110, 130, 100, 95, 105, 115, 400]) { run += inc; cum2.push(run); }
  const s = surgeFromMinuteBars(bars(cum2), { nowMs: NOW });
  assert.equal(s.cumulativeFixed, true);
  assert.ok(s.ratio > 3.5 && s.active, JSON.stringify(s));
});

test("directionOf: 60s velocity, then bar close vs open, then VWAP, flat only if unchanged", () => {
  assert.equal(directionOf({ velocity60sPct: 0.2 }), "up");
  assert.equal(directionOf({ velocity60sPct: -0.2 }), "down");
  assert.equal(directionOf({ velocity60sPct: 0, barOpen: 10, barClose: 10.5 }), "up");
  assert.equal(directionOf({ velocity60sPct: 0, barOpen: 10, barClose: 9.5 }), "down");
  assert.equal(directionOf({ velocity60sPct: 0, barOpen: 10, barClose: 10, price: 10, vwap: 9.9 }), "up");
  assert.equal(directionOf({ velocity60sPct: 0, barOpen: 10, barClose: 10, price: 10, vwap: 10.1 }), "down");
  assert.equal(directionOf({ velocity60sPct: 0, barOpen: 10, barClose: 10, price: 10, vwap: 10 }), "flat");
});

test("yahooVolumeSurge + parseChart: surge with direction from velocity; partial live bar dropped", () => {
  const vols = [...Array(24).fill(1000), 4200, 0];
  const closes = vols.map((_, i) => 100 + i * 0.1);
  const p = chart(vols, { closes });
  const q = parseChart("AAPL", p, (T0 + 25 * 60 + 30) * 1000);
  assert.ok(q.volumeSurge, "parseChart exposes volumeSurge");
  assert.equal(q.volumeSurge.ratio, 4.2);
  assert.equal(q.volumeSurge.active, true);
  assert.equal(q.volumeSurge.direction, "up");

  // Down move
  const downCloses = vols.map((_, i) => 100 - i * 0.1);
  const qd = parseChart("AAPL", chart(vols, { closes: downCloses }), (T0 + 25 * 60 + 30) * 1000);
  assert.equal(qd.volumeSurge.direction, "down");

  // Off-grid partial bar still forming (9s after previous) is dropped
  const p2 = chart([...Array(24).fill(1000), 4200]);
  p2.chart.result[0].timestamp.push(T0 + 24 * 60 + 9);
  p2.chart.result[0].indicators.quote[0].volume.push(50);
  p2.chart.result[0].indicators.quote[0].close.push(102);
  p2.chart.result[0].indicators.quote[0].open.push(102);
  const s = yahooVolumeSurge(p2, { nowMs: (T0 + 24 * 60 + 10) * 1000, velocity60sPct: 0.1 });
  assert.equal(s.vol1m, 4200);
  assert.equal(s.active, true);
});

test("yahooVolumeSurge: FX/index with all-zero volume -> inactive no_volume", () => {
  const s = yahooVolumeSurge(chart(Array(30).fill(0)), { nowMs: NOW });
  assert.equal(s.active, false);
  assert.equal(s.reason, "no_volume");
  assert.equal(yahooVolumeSurge(null).active, false);
});

test("normalizer: trade-size minute buckets produce per-symbol surge; price vs VWAP sets direction", () => {
  let now = T0 * 1000;
  const n = new MarketNormalizer({ nowFn: () => now });
  // 22 quiet minutes of ~1000 shares, then a 3500-share minute
  for (let m = 0; m < 22; m++) {
    for (let k = 0; k < 10; k++) {
      now = (T0 + m * 60 + k * 5) * 1000;
      n.ingestTrade({ symbol: "NVDA", price: 100 + m * 0.01, size: 100, ts: now });
    }
  }
  for (let k = 0; k < 10; k++) {
    now = (T0 + 22 * 60 + k * 5) * 1000;
    n.ingestTrade({ symbol: "NVDA", price: 101, size: 350, ts: now });
  }
  now = (T0 + 23 * 60 + 10) * 1000; // minute 22 completed
  const vs = n.symbolVolumeSurge("NVDA", now);
  assert.equal(vs.ratio, 3.5, JSON.stringify(vs));
  assert.equal(vs.active, true);
  const snap = n.snapshot();
  const nvda = snap.tickers.find((t) => t.symbol === "NVDA");
  assert.ok(nvda && nvda.volumeSurge.active);
  assert.ok(["up", "down", "flat"].includes(nvda.volumeSurge.direction));
  assert.ok(snap.surges.some((s) => s.symbol === "NVDA" && s.ratio === 3.5));
  const tech = snap.desks.find((d) => d.id === "tech");
  assert.ok(tech.symbols.some((s) => s.symbol === "NVDA"));
  assert.equal(tech.volumeSurge.symbol, "NVDA");
  assert.equal(tech.volumeSurge.active, true);
  assert.equal(snap.surgeThreshold, 2.5);
  // existing schema unchanged
  assert.ok(Array.isArray(snap.desks) && snap.desks.length === 10 && "regime" in snap && "bpm" in snap);
});

test("normalizer: direction down when price is below VWAP; forming minute excluded", () => {
  let now = T0 * 1000;
  const n = new MarketNormalizer({ nowFn: () => now });
  for (let m = 0; m < 10; m++) {
    now = (T0 + m * 60 + 1) * 1000;
    n.ingestTrade({ symbol: "XLE", price: 100, size: 1000, ts: now });
  }
  now = (T0 + 10 * 60 + 1) * 1000;
  n.ingestTrade({ symbol: "XLE", price: 98, size: 4000, ts: now });
  // still inside minute 10: not yet evaluated
  now = (T0 + 10 * 60 + 30) * 1000;
  assert.equal(n.symbolVolumeSurge("XLE", now).active, false);
  now = (T0 + 11 * 60 + 5) * 1000;
  const vs = n.symbolVolumeSurge("XLE", now);
  assert.equal(vs.ratio, 4);
  assert.equal(vs.active, true);
  assert.equal(vs.direction, "down");
  assert.equal(n.symbolVolumeSurge("NOPE", now).active, false);
});

test("normalizer: official minute bars (snapshot minuteBar) are preferred over trade buckets", () => {
  const n = new MarketNormalizer({ nowFn: () => (T0 + 40 * 60) * 1000 });
  for (let m = 0; m < 12; m++) {
    n.ingestMinuteBar({ symbol: "SPY", t: new Date((T0 + m * 60) * 1000).toISOString(), v: m === 11 ? 6000 : 2000, o: 500, c: 501 });
  }
  const vs = n.symbolVolumeSurge("SPY", (T0 + 12 * 60 + 5) * 1000);
  assert.equal(vs.ratio, 3);
  assert.equal(vs.active, true);
  assert.equal(vs.direction, "up");
});

test("Alpaca provider routes snapshot minuteBar and bar events into the surge tracker", () => {
  const calls = [];
  const normalizer = {
    ingestSnapshot() {},
    ingestAggregate() {},
    ingestMinuteBar(x) { calls.push(x); },
  };
  const p = new AlpacaProvider({ apiKey: "k", secretKey: "s", normalizer, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
  p.handleWsEvent({ T: "b", S: "QQQ", t: "2026-12-21T15:00:00Z", o: 1, h: 1, l: 1, c: 1, v: 1234, vw: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].v, 1234);
  p.stopped = false;
  p.fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ QQQ: { latestTrade: { p: 10 }, dailyBar: { v: 100, vw: 10 }, minuteBar: { t: "2026-12-21T15:01:00Z", v: 777, o: 10, c: 10.1 } } }),
  });
  return p.pollRestSnapshots().then(() => {
    assert.equal(calls.length, 2);
    assert.equal(calls[1].symbol, "QQQ");
    assert.equal(calls[1].v, 777);
  });
});
