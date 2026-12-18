import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import {
  DESKS,
  ALL_SYMBOLS,
  BREADTH_SYMBOLS,
  MarketNormalizer,
  computeBpm,
  computeIntensity,
  classifySession,
  detectRegime,
} from "../normalizer.mjs";
import { PolygonProvider } from "../providers/polygon.mjs";
import { AlpacaProvider } from "../providers/alpaca.mjs";
import { createProxyServer, isOriginAllowed } from "../server.mjs";

const REGULAR_SESSION_MS = Date.UTC(2026, 11, 18, 16, 30, 0); // Fri Dec 18 2026 11:30 AM ET
const PREMARKET_MS = Date.UTC(2026, 11, 18, 13, 15, 0);       // Fri Dec 18 2026 08:15 AM ET

class MockWs extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    this.closed = false;
    queueMicrotask(() => this.emit("open"));
  }
  send(msg) {
    this.sent.push(JSON.parse(msg));
  }
  close() {
    this.closed = true;
    this.emit("close");
  }
}

test("BPM and intensity formulas match TickerTone spec and cap BPM at 138", () => {
  assert.ok(computeBpm(0.92, 1.15, 15.4) >= 65 && computeBpm(0.92, 1.15, 15.4) <= 80);
  assert.equal(computeBpm(4.2, 4.5, 48), 138);
  assert.equal(
    computeIntensity({ rvol: 0.4, atr: 0.4, vix: 10, breadth: 0, gapActive: false, gapPct: 0 }),
    0.08
  );
  assert.equal(
    computeIntensity({ rvol: 3.5, atr: 3.5, vix: 35, breadth: 0.9, gapActive: true, gapPct: 2.5 }),
    1
  );
});

test("Normalizer produces exact TickerTone schema with all 10 desks in bullish regime", () => {
  const norm = new MarketNormalizer({ nowFn: () => REGULAR_SESSION_MS });
  norm.setSource("polygon");
  norm.ingestSnapshot({
    symbol: "SPY",
    price: 534.2,
    prevClose: 528.0,
    open: 529.0,
    high: 535.0,
    low: 528.8,
    volume: 30_000_000,
    avgVolume: 65_000_000,
    vwap: 531.5,
    bid: 534.19,
    ask: 534.21,
    bidSize: 800,
    askSize: 200,
  });
  norm.ingestVix({ value: 14.2, source: "index" });
  for (const sym of [...BREADTH_SYMBOLS, "QQQ", "NVDA", "ARKK", "RKLB"]) {
    norm.ingestSnapshot({ symbol: sym, price: 102.0, prevClose: 100.0, volume: 1_000_000, vwap: 101.0 });
  }
  let snap;
  for (let i = 0; i < 8; i++) snap = norm.snapshot();

  assert.equal(snap.session, "regular");
  assert.equal(snap.regime, "bullish");
  assert.equal(snap.desks.length, 10);
  assert.deepEqual(snap.desks.map((d) => d.id), DESKS.map((d) => d.id));
  assert.equal(snap.price, 534.2);
  assert.equal(snap.vwap, 531.5);
  assert.ok(snap.breadth > 0.5);
  assert.ok(snap.imbalance > 0.4);
  assert.ok(snap.rvol > 1.0);
  assert.equal(snap.vix, 14.2);
  assert.ok(snap.bpm <= 138 && snap.bpm >= 60);
  assert.ok(snap.firingCount >= 3);
  assert.ok(snap.leadDeskId !== null);
  assert.equal(snap.live, true);
});

test("Normalizer detects falling, sideways, and pre-market gap regimes", () => {
  const norm = new MarketNormalizer({ nowFn: () => REGULAR_SESSION_MS });
  norm.ingestSnapshot({
    symbol: "SPY",
    price: 520.0,
    prevClose: 528.0,
    open: 527.0,
    high: 527.5,
    low: 519.5,
    vwap: 524.0,
    volume: 42_000_000,
    bidSize: 150,
    askSize: 900,
  });
  for (const sym of BREADTH_SYMBOLS) {
    norm.ingestSnapshot({ symbol: sym, price: 98.2, prevClose: 100.0 });
  }
  let snap;
  for (let i = 0; i < 6; i++) snap = norm.snapshot();
  assert.equal(snap.regime, "falling");
  assert.ok(snap.breadth < -0.5);
  assert.ok(snap.imbalance < -0.4);

  const preNorm = new MarketNormalizer({ nowFn: () => PREMARKET_MS });
  assert.equal(classifySession(PREMARKET_MS).session, "premarket");
  preNorm.ingestSnapshot({ symbol: "SPY", price: 536.0, prevClose: 528.0 });
  const preSnap = preNorm.snapshot();
  assert.equal(preSnap.session, "premarket");
  assert.equal(preSnap.regime, "overnight");
  assert.equal(preSnap.gapActive, true);
  assert.ok(preSnap.gapPct > 1.4);

  assert.equal(detectRegime({ session: "regular", price: 528.1, vwap: 528.0, breadth: 0.05 }), "sideways");
});

test("CORS allows tickertone.app and localhost, rejects unrelated origins", () => {
  assert.equal(isOriginAllowed("https://tickertone.app"), true);
  assert.equal(isOriginAllowed("https://www.tickertone.app"), true);
  assert.equal(isOriginAllowed("http://localhost:5173"), true);
  assert.equal(isOriginAllowed("http://127.0.0.1:8080"), true);
  assert.equal(isOriginAllowed("https://evil.example.com"), false);
});

test("Polygon primary fails over to Alpaca IEX and serves /health, /snapshot, /events, /ws", async () => {
  const norm = new MarketNormalizer({ nowFn: () => REGULAR_SESSION_MS });
  const polyWs = [];
  const alpacaWs = [];
  const mockFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });

  const polygon = new PolygonProvider({
    apiKey: "test-poly-key",
    normalizer: norm,
    pollIntervalMs: 60_000,
    WebSocketImpl: class extends MockWs {
      constructor(url) { super(url); polyWs.push(this); }
    },
    fetchImpl: mockFetch,
  });

  const alpaca = new AlpacaProvider({
    apiKey: "test-alpaca-key",
    secretKey: "test-alpaca-secret",
    normalizer: norm,
    pollIntervalMs: 60_000,
    WebSocketImpl: class extends MockWs {
      constructor(url) { super(url); alpacaWs.push(this); }
    },
    fetchImpl: mockFetch,
  });

  const proxy = createProxyServer({
    port: 0,
    host: "127.0.0.1",
    broadcastMs: 50,
    normalizer: norm,
    polygon,
    alpaca,
  });

  const { port } = await proxy.start();
  try {
    assert.equal(proxy.orchestrator.activeProvider, "polygon");
    await new Promise((r) => setTimeout(r, 20));
    polyWs[0].emit("message", JSON.stringify([{ ev: "status", status: "auth_failed", message: "bad key" }]));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(proxy.orchestrator.activeProvider, "alpaca");
    assert.equal(proxy.orchestrator.failoverCount, 1);

    alpacaWs[0].emit("message", JSON.stringify([{ T: "success", msg: "authenticated" }]));
    alpacaWs[0].emit("message", JSON.stringify([{ T: "t", S: "SPY", p: 531.25, s: 500 }]));

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: "https://tickertone.app" },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("access-control-allow-origin"), "https://tickertone.app");
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.activeProvider, "alpaca");
    assert.equal(JSON.stringify(health).includes("test-poly-key"), false);
    assert.equal(JSON.stringify(health).includes("test-alpaca-secret"), false);

    const wsMsg = await new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Origin: "https://tickertone.app" },
      });
      client.on("message", (raw) => { client.close(); resolve(JSON.parse(String(raw))); });
      client.on("error", reject);
    });
    assert.equal(wsMsg.price, 531.25);
    assert.equal(wsMsg.source, "alpaca");
    assert.equal(wsMsg.desks.length, 10);

    const sseRes = await fetch(`http://127.0.0.1:${port}/events`, {
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("access-control-allow-origin"), "http://localhost:5173");
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    reader.cancel();
    const chunk = new TextDecoder().decode(value);
    assert.ok(chunk.includes("data:") || chunk.includes("connected tickertone-proxy"));
  } finally {
    await proxy.stop();
  }
});

test("Alpaca IEX works as first-class primary within free 30-symbol WS limit + VIXY VIX proxy", async () => {
  assert.ok(ALL_SYMBOLS.length <= 30, `expected <= 30 symbols for free Alpaca IEX WS, got ${ALL_SYMBOLS.length}`);

  const norm = new MarketNormalizer({ nowFn: () => REGULAR_SESSION_MS });
  const mockFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const alpacaWs = [];

  const polygon = new PolygonProvider({
    apiKey: "test-poly-key",
    normalizer: norm,
    pollIntervalMs: 60_000,
    WebSocketImpl: MockWs,
    fetchImpl: mockFetch,
  });
  const alpaca = new AlpacaProvider({
    apiKey: "test-alpaca-key",
    secretKey: "test-alpaca-secret",
    normalizer: norm,
    pollIntervalMs: 60_000,
    WebSocketImpl: class extends MockWs {
      constructor(url) { super(url); alpacaWs.push(this); }
    },
    fetchImpl: mockFetch,
  });

  const proxy = createProxyServer({
    port: 0,
    host: "127.0.0.1",
    broadcastMs: 50,
    normalizer: norm,
    polygon,
    alpaca,
    primaryPreference: "alpaca",
  });

  await proxy.start();
  try {
    assert.equal(proxy.orchestrator.activeProvider, "alpaca");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(alpacaWs.length, 1);
    norm.ingestSnapshot({ symbol: "VIXY", price: 33.0, prevClose: 30.0 });
    const snap = norm.snapshot();
    assert.ok(snap.vix > 15.8, `expected elevated VIX above 15.4 baseline from +10% VIXY, got ${snap.vix}`);
  } finally {
    await proxy.stop();
  }
});
