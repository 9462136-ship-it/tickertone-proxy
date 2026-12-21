// TickerTone per-ticker volume surge detection (shared by the Yahoo and Alpaca paths).
//
// A surge = the latest completed 1-minute volume is >= SURGE_RATIO x the rolling average of the
// prior (up to BASELINE_WINDOW) non-zero minute bars, with at least MIN_BASELINE baseline bars.
// Direction = "up" / "down" from the 60s price move, then the latest bar close vs open, then
// price vs VWAP; "flat" only when price is literally unchanged.

export const SURGE_RATIO = 2.5;
export const BASELINE_WINDOW = 20;
export const MIN_BASELINE = 5;
// A surge whose minute bar is older than this is no longer "current" (e.g. Friday close on Monday).
export const MAX_BAR_AGE_SEC = 15 * 60;

function round(n, d = 2) {
  if (!Number.isFinite(n)) return null;
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

export function emptySurge(reason = "no_volume") {
  return { ratio: null, active: false, direction: "flat", vol1m: null, avgVol20m: null, ts: null, baselineBars: 0, reason };
}

// Detect a cumulative (running-total) volume series and convert it to per-bar increments.
// Yahoo occasionally reports crypto volume as a cumulative counter; a cumulative series is
// (almost) monotonically non-decreasing and its last value dwarfs a typical increment.
export function decumulateIfNeeded(vols) {
  const v = vols.filter((x) => Number.isFinite(x) && x > 0);
  if (v.length < 8) return { vols, cumulative: false };
  let nondec = 0;
  for (let i = 1; i < v.length; i++) if (v[i] >= v[i - 1]) nondec++;
  const frac = nondec / (v.length - 1);
  const incs = [];
  for (let i = 1; i < v.length; i++) if (v[i] > v[i - 1]) incs.push(v[i] - v[i - 1]);
  incs.sort((a, b) => a - b);
  const medInc = incs.length ? incs[Math.floor(incs.length / 2)] : 0;
  if (frac < 0.9 || !(medInc > 0) || v[v.length - 1] < medInc * 8) return { vols, cumulative: false };
  const out = new Array(vols.length).fill(null);
  let prev = null;
  for (let i = 0; i < vols.length; i++) {
    const x = vols[i];
    if (!Number.isFinite(x) || x <= 0) continue;
    if (prev == null) out[i] = null; // first cumulative reading has no increment
    else out[i] = x >= prev ? x - prev : x; // counter reset -> treat as fresh increment
    prev = x;
  }
  return { vols: out, cumulative: true };
}

export function directionOf({ velocity60sPct, barOpen, barClose, price, vwap } = {}) {
  const eps = 1e-9;
  if (Number.isFinite(velocity60sPct) && Math.abs(velocity60sPct) > 0.0005) return velocity60sPct > 0 ? "up" : "down";
  if (Number.isFinite(barOpen) && Number.isFinite(barClose) && Math.abs(barClose - barOpen) > eps) return barClose > barOpen ? "up" : "down";
  if (Number.isFinite(price) && Number.isFinite(vwap) && vwap > 0 && Math.abs(price - vwap) > eps) return price > vwap ? "up" : "down";
  if (Number.isFinite(velocity60sPct) && Math.abs(velocity60sPct) > eps) return velocity60sPct > 0 ? "up" : "down";
  return "flat";
}

// Core ratio computation over a chronological list of { t (sec), v, o, c } minute bars.
// opts.skipForming: ignore the final bar when it is the still-forming current minute.
export function surgeFromMinuteBars(bars, { nowMs = Date.now(), direction = {}, maxAgeSec = MAX_BAR_AGE_SEC, threshold = SURGE_RATIO } = {}) {
  const clean = (bars || []).filter((b) => b && Number.isFinite(b.v) && b.v >= 0);
  if (!clean.length) return emptySurge("no_volume");
  const dec = decumulateIfNeeded(clean.map((b) => b.v));
  const series = clean.map((b, i) => ({ ...b, v: dec.vols[i] }));
  // Latest non-zero bar.
  let li = -1;
  for (let i = series.length - 1; i >= 0; i--) {
    if (Number.isFinite(series[i].v) && series[i].v > 0) { li = i; break; }
  }
  if (li < 0) return emptySurge("no_volume");
  const latest = series[li];
  const base = [];
  for (let i = li - 1; i >= 0 && base.length < BASELINE_WINDOW; i--) {
    if (Number.isFinite(series[i].v) && series[i].v > 0) base.push(series[i].v);
  }
  const tsIso = Number.isFinite(latest.t) ? new Date(latest.t * 1000).toISOString() : null;
  if (base.length < MIN_BASELINE) {
    return { ...emptySurge("insufficient_baseline"), vol1m: round(latest.v, 2), ts: tsIso, baselineBars: base.length };
  }
  const avg = base.reduce((a, b) => a + b, 0) / base.length;
  const ratio = avg > 0 ? latest.v / avg : null;
  const ageSec = Number.isFinite(latest.t) ? (nowMs / 1000 - latest.t) : 0;
  const stale = ageSec > maxAgeSec;
  const dir = directionOf({
    velocity60sPct: direction.velocity60sPct,
    barOpen: Number.isFinite(direction.barOpen) ? direction.barOpen : latest.o,
    barClose: Number.isFinite(direction.barClose) ? direction.barClose : latest.c,
    price: direction.price,
    vwap: direction.vwap,
  });
  return {
    ratio: round(ratio, 2),
    active: Number.isFinite(ratio) && ratio >= threshold && !stale,
    direction: dir,
    vol1m: round(latest.v, 2),
    avgVol20m: round(avg, 2),
    ts: tsIso,
    baselineBars: base.length,
    ...(stale ? { stale: true } : {}),
    ...(dec.cumulative ? { cumulativeFixed: true } : {}),
  };
}

// Yahoo v8 chart payload -> volumeSurge.
export function yahooVolumeSurge(payload, { nowMs = Date.now(), velocity60sPct } = {}) {
  const result = payload && payload.chart && Array.isArray(payload.chart.result) ? payload.chart.result[0] : null;
  if (!result) return emptySurge("no_data");
  const ts = Array.isArray(result.timestamp) ? result.timestamp : [];
  const q = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
  const vols = Array.isArray(q.volume) ? q.volume : [];
  if (!vols.length || !ts.length) return emptySurge("no_volume");
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const v = vols[i];
    bars.push({ t: ts[i], v: Number.isFinite(v) ? v : null, o: q.open ? q.open[i] : null, c: q.close ? q.close[i] : null });
  }
  // Drop bars with no volume reading at all (null) but keep zeros (they mark no-trade minutes).
  const kept = bars.filter((b) => b.v != null);
  // The final bar can be a partial "live" print (timestamp not on a minute boundary, e.g. :09).
  // If it is still forming (started < 60s ago) drop it; otherwise keep it as a completed bar.
  if (kept.length >= 2) {
    const last = kept[kept.length - 1];
    const prev = kept[kept.length - 2];
    const offGrid = last.t % 60 !== 0 || last.t - prev.t < 60;
    if (offGrid && nowMs / 1000 - last.t < 60) kept.pop();
  }
  return surgeFromMinuteBars(kept, { nowMs, direction: { velocity60sPct } });
}
