import test from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeSymbols,
  aggregateRegion,
  regimeFromChange,
  parseChart,
  YahooGlobal,
  TRACKED_SYMBOLS,
  REGIONS,
} from "../yahoo-global.mjs";

test("sanitizeSymbols: uppercases, keeps allowed chars, drops junk, dedupes, caps at 10", () => {
  const r = sanitizeSymbols("btc-usd, eth-usd,^n225,GC=F,eurusd=x,BRK.B,000001.SS");
  assert.deepEqual(r.symbols, ["BTC-USD", "ETH-USD", "^N225", "GC=F", "EURUSD=X", "BRK.B", "000001.SS"]);
  assert.deepEqual(r.rejected, []);

  const bad = sanitizeSymbols("AAPL,<script>,NVDA;DROP,ok symbol,BTC-USD,btc-usd,%5EGSPC");
  assert.deepEqual(bad.symbols, ["AAPL", "BTC-USD", "^GSPC"]);
  assert.equal(bad.rejected.length, 3);

  const many = sanitizeSymbols(Array.from({ length: 14 }, (_, i) => "S" + i).join(","));
  assert.equal(many.symbols.length, 10);
  assert.equal(many.rejected.length, 4);

  assert.deepEqual(sanitizeSymbols("").symbols, []);
  assert.deepEqual(sanitizeSymbols(null).symbols, []);
  assert.equal(sanitizeSymbols("A".repeat(25)).symbols.length, 0);
});

test("regional aggregation: averages, regime dead-band, missing symbols", () => {
  assert.equal(regimeFromChange(0.5), "up");
  assert.equal(regimeFromChange(-0.5), "down");
  assert.equal(regimeFromChange(0.05), "static");
  assert.equal(regimeFromChange(null), "static");

  const up = aggregateRegion("asia", [
    { symbol: "^N225", price: 1, changePct: 1.2, velocity60sPct: 0.02, marketState: "closed" },
    { symbol: "^HSI", price: 1, changePct: 0.6, velocity60sPct: -0.01, marketState: "closed" },
    { symbol: "000001.SS", price: null },
  ]);
  assert.equal(up.regime, "up");
  assert.ok(Math.abs(up.changePct - 0.9) < 1e-9);
  assert.equal(up.symbolsActive, 2);
  assert.equal(up.symbolsTotal, 3);
  assert.equal(up.marketState, "closed");

  const flat = aggregateRegion("crypto", [
    { symbol: "BTC-USD", price: 1, changePct: 0.2, velocity60sPct: 0, marketState: "open" },
    { symbol: "ETH-USD", price: 1, changePct: -0.1, velocity60sPct: 0, marketState: "open" },
  ]);
  assert.equal(flat.regime, "static");
  assert.equal(flat.marketState, "open");

  const down = aggregateRegion("europe", [{ symbol: "^FTSE", price: 1, changePct: -0.8, velocity60sPct: 0, marketState: "open" }]);
  assert.equal(down.regime, "down");
});

function fakeChart(symbol, price, prevClose, closes, startTs = 1_700_000_000) {
  return {
    chart: {
      result: [
        {
          meta: {
            symbol,
            instrumentType: symbol.endsWith("-USD") ? "CRYPTOCURRENCY" : "INDEX",
            regularMarketPrice: price,
            previousClose: prevClose,
            regularMarketTime: startTs + closes.length * 60,
            currency: "USD",
            currentTradingPeriod: { regular: { start: startTs, end: startTs + 6 * 3600 } },
          },
          timestamp: closes.map((_, i) => startTs + i * 60),
          indicators: { quote: [{ close: closes }] },
        },
      ],
      error: null,
    },
  };
}

test("parseChart: price, changePct, velocity60sPct", () => {
  const q = parseChart("BTC-USD", fakeChart("BTC-USD", 101, 100, [99, 100, 100.5]), 1_700_000_300_000);
  assert.equal(q.price, 101);
  assert.equal(q.prevClose, 100);
  assert.equal(q.changePct, 1);
  assert.ok(Math.abs(q.velocity60sPct - 0.5) < 1e-6);
  assert.equal(q.marketState, "open");
  assert.equal(q.source, "yahoo_public");
  assert.throws(() => parseChart("X", { chart: { result: null, error: { code: "Not Found", description: "No data" } } }));
});

test("cache TTL: fresh quotes served from cache, refetch after TTL", async () => {
  let clock = 1_000_000;
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const sym = decodeURIComponent(url.split("/chart/")[1].split("?")[0]);
    return { ok: true, status: 200, text: async () => JSON.stringify(fakeChart(sym, 100 + calls, 100, [100, 101])) };
  };
  const y = new YahooGlobal({ fetchImpl, now: () => clock, batchGapMs: 0 });
  let q = await y.getQuotes(["BTC-USD"], { ttl: 15_000 });
  assert.equal(calls, 1);
  assert.equal(q[0].price, 101);
  clock += 10_000;
  q = await y.getQuotes(["BTC-USD"], { ttl: 15_000 });
  assert.equal(calls, 1, "within TTL -> cached");
  clock += 6_000;
  q = await y.getQuotes(["BTC-USD"], { ttl: 15_000 });
  assert.equal(calls, 2, "after TTL -> refetch");
  assert.equal(q[0].price, 102);
});

test("resilience: fetch failure keeps last good quote and never throws", async () => {
  let clock = 1_000_000;
  let fail = false;
  const fetchImpl = async (url) => {
    if (fail) throw new Error("network down");
    const sym = decodeURIComponent(url.split("/chart/")[1].split("?")[0]);
    return { ok: true, status: 200, text: async () => JSON.stringify(fakeChart(sym, 50, 40, [40, 50])) };
  };
  const y = new YahooGlobal({ fetchImpl, now: () => clock, batchGapMs: 0 });
  await y.getQuotes(["ETH-USD"]);
  fail = true;
  clock += 60_000;
  const q = await y.getQuotes(["ETH-USD"]);
  assert.equal(q[0].price, 50);
  assert.equal(q[0].stale, true);
  const missing = await y.getQuotes(["NOPE"]);
  assert.equal(missing[0].price, null);
  assert.match(y.summary().lastError, /network down/);
});

test("getGlobal: all regions present with source + delayed flags", async () => {
  const fetchImpl = async (url) => {
    const sym = decodeURIComponent(url.split("/chart/")[1].split("?")[0]);
    return { ok: true, status: 200, text: async () => JSON.stringify(fakeChart(sym, 110, 100, [100, 110])) };
  };
  const y = new YahooGlobal({ fetchImpl, now: () => 1_700_000_300_000, batchGapMs: 0 });
  const all = await y.getGlobal("all");
  assert.equal(all.source, "yahoo_public");
  assert.equal(all.delayed, true);
  assert.equal(all.regime, "up");
  assert.deepEqual(Object.keys(all.regions).sort(), Object.keys(REGIONS).sort());
  assert.equal(all.symbolsTotal, TRACKED_SYMBOLS.length);
  const asia = await y.getGlobal("asia");
  assert.equal(asia.region, "asia");
  assert.deepEqual(asia.symbols.map((s) => s.symbol), REGIONS.asia);
  assert.ok((await y.getGlobal("mars")).error);
  const s = y.summary();
  assert.equal(s.configured, true);
  assert.equal(s.activeSymbols, TRACKED_SYMBOLS.length);
});

test("search: maps results, caps at 8, caches 5 minutes", async () => {
  const { parseSearch, normalizeSearchQuery } = await import("../yahoo-global.mjs");
  assert.equal(normalizeSearchQuery("  Home \u0000 Depot  "), "Home Depot");
  const quotes = Array.from({ length: 12 }, (_, i) => ({ symbol: "s" + i, shortname: "Name " + i, quoteType: "EQUITY", exchDisp: "NYSE" }));
  assert.equal(parseSearch({ quotes }).length, 8);
  assert.deepEqual(parseSearch({ quotes: [{ symbol: "hd", longname: "The Home Depot, Inc.", quoteType: "EQUITY", exchDisp: "NYSE" }] }), [
    { symbol: "HD", name: "The Home Depot, Inc.", type: "EQUITY", exchange: "NYSE" },
  ]);

  let clock = 0;
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    assert.match(url, /\/v1\/finance\/search\?q=Home%20Depot&quotesCount=8&newsCount=0/);
    return { ok: true, status: 200, text: async () => JSON.stringify({ quotes: [{ symbol: "HD", shortname: "Home Depot, Inc. (The)", quoteType: "EQUITY", exchDisp: "NYSE" }] }) };
  };
  const y = new YahooGlobal({ fetchImpl, now: () => clock });
  assert.deepEqual(await y.search(""), []);
  const a = await y.search("Home Depot");
  assert.equal(a[0].symbol, "HD");
  await y.search("home depot");
  assert.equal(calls, 1, "cached within 5 min, case-insensitive");
  clock += 299_000;
  await y.search("Home Depot");
  assert.equal(calls, 1);
  clock += 2_000;
  await y.search("Home Depot");
  assert.equal(calls, 2, "refetch after 5 min");
});
