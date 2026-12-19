// TickerTone Live Market-Data Backend Proxy
// Serves WebSocket (/ws), SSE (/events), snapshot (/snapshot), and health (/health)
// Supports Alpaca IEX (free real-time WS, <=30 symbols) and Polygon.io / Massive
// as first-class primary or fallback providers. API keys are read strictly from env.

import http from "node:http";
import { WebSocketServer } from "ws";
import { MarketNormalizer, DESKS, ALL_SYMBOLS } from "./normalizer.mjs";
import { PolygonProvider } from "./providers/polygon.mjs";
import { AlpacaProvider } from "./providers/alpaca.mjs";
import { YahooGlobal, sanitizeSymbols, REGION_KEYS, MAX_QUOTE_SYMBOLS } from "./yahoo-global.mjs";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://tickertone.app",
  "https://www.tickertone.app",
];

export function isOriginAllowed(origin, extraAllowed = []) {
  if (!origin) return true; // non-browser / curl / healthcheck
  if (DEFAULT_ALLOWED_ORIGINS.includes(origin)) return true;
  if (extraAllowed.includes(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  return false;
}

export class ProviderOrchestrator {
  constructor({
    normalizer,
    polygon,
    alpaca,
    primaryPreference = (process.env.PRIMARY_PROVIDER || "auto").toLowerCase(),
  }) {
    this.normalizer = normalizer;
    this.polygon = polygon;
    this.alpaca = alpaca;
    this.primaryPreference = primaryPreference; // "auto" | "alpaca" | "polygon"
    this.activeProvider = null;
    this.failoverCount = 0;

    this.polygon.onUnavailable = (reason) => this.handlePolygonUnavailable(reason);
    this.alpaca.onUnavailable = (reason) => this.handleAlpacaUnavailable(reason);
  }

  async start() {
    // "alpaca" prefers Alpaca IEX first; "polygon" or "auto" prefers Polygon/Massive if configured, else Alpaca
    const order =
      this.primaryPreference === "alpaca"
        ? ["alpaca", "polygon"]
        : ["polygon", "alpaca"];

    for (const name of order) {
      const provider = name === "alpaca" ? this.alpaca : this.polygon;
      if (provider.isConfigured()) {
        this.activeProvider = name;
        await provider.start();
        return this.activeProvider;
      }
    }

    this.activeProvider = "unconfigured";
    this.normalizer.setSource("unconfigured");
    this.normalizer.setEvent("Proxy online — waiting for ALPACA_API_KEY/ALPACA_SECRET_KEY or POLYGON_API_KEY");
    return this.activeProvider;
  }

  async handlePolygonUnavailable(reason) {
    if (this.activeProvider !== "polygon") return;
    this.polygon.stop();
    if (this.alpaca.isConfigured() && this.failoverCount < 2) {
      this.failoverCount += 1;
      this.activeProvider = "alpaca";
      this.normalizer.setSource("alpaca");
      this.normalizer.setEvent(`Polygon/Massive unavailable (${reason}) — failing over to Alpaca IEX`);
      await this.alpaca.start();
    } else {
      this.activeProvider = "degraded";
      this.normalizer.setSource("degraded");
      this.normalizer.setEvent(`Polygon/Massive unavailable (${reason}) — no fallback configured`);
    }
  }

  async handleAlpacaUnavailable(reason) {
    if (this.activeProvider !== "alpaca") return;
    this.alpaca.stop();
    if (this.primaryPreference === "alpaca" && this.polygon.isConfigured() && this.failoverCount < 2) {
      this.failoverCount += 1;
      this.activeProvider = "polygon";
      this.normalizer.setSource("polygon");
      this.normalizer.setEvent(`Alpaca unavailable (${reason}) — failing over to Polygon/Massive`);
      await this.polygon.start();
    } else {
      this.activeProvider = "degraded";
      this.normalizer.setSource("degraded");
      this.normalizer.setEvent(`Alpaca stream unavailable (${reason})`);
    }
  }

  stop() {
    this.polygon.stop();
    this.alpaca.stop();
  }

  status() {
    return {
      activeProvider: this.activeProvider,
      primaryPreference: this.primaryPreference,
      failoverCount: this.failoverCount,
      providers: {
        polygon: this.polygon.status(),
        alpaca: this.alpaca.status(),
      },
    };
  }
}

export function createProxyServer({
  port = Number(process.env.PORT || 8787),
  host = process.env.HOST || "0.0.0.0",
  broadcastMs = Number(process.env.BROADCAST_MS || 250),
  allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  normalizer = new MarketNormalizer(),
  polygon = null,
  alpaca = null,
  primaryPreference = (process.env.PRIMARY_PROVIDER || "auto").toLowerCase(),
  yahooGlobal = null,
  enableYahooGlobal = true,
} = {}) {
  const polygonProvider = polygon || new PolygonProvider({ normalizer });
  const alpacaProvider = alpaca || new AlpacaProvider({ normalizer });
  const orchestrator = new ProviderOrchestrator({
    normalizer,
    polygon: polygonProvider,
    alpaca: alpacaProvider,
    primaryPreference,
  });

  const sseClients = new Set();
  const wsClients = new Set();
  const startedAt = Date.now();
  let broadcastTimer = null;

  // Yahoo public global/multi-asset quotes (additive; independent of Alpaca streaming).
  const yahoo = yahooGlobal || (enableYahooGlobal ? new YahooGlobal() : null);

  function applyCors(req, res) {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, allowedOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    } else if (!origin) {
      res.setHeader("Access-Control-Allow-Origin", "https://tickertone.app");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }

  const server = http.createServer((req, res) => {
    applyCors(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (url.pathname === "/health" || url.pathname === "/") {
      const snap = normalizer.snapshot();
      const body = JSON.stringify({
        ok: true,
        service: "tickertone-proxy",
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        live: snap.live,
        symbolsTracked: ALL_SYMBOLS.length,
        symbolsActive: snap.symbolsActive,
        desks: DESKS.length,
        clients: {
          ws: wsClients.size,
          sse: sseClients.size,
        },
        ...orchestrator.status(),
        ...(yahoo ? { yahooGlobal: yahoo.summary() } : {}),
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(body);
      return;
    }

    if (url.pathname === "/api/global") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      if (!yahoo) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Yahoo global data disabled" }));
        return;
      }
      const region = (url.searchParams.get("region") || "all").toLowerCase();
      if (!REGION_KEYS.includes(region)) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid region", regions: REGION_KEYS }));
        return;
      }
      yahoo
        .getGlobal(region)
        .then((body) => {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=15" });
          res.end(JSON.stringify(body));
        })
        .catch((err) => {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "yahoo unavailable", detail: String(err?.message || err), source: "yahoo_public" }));
        });
      return;
    }

    if (url.pathname === "/api/quotes") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      if (!yahoo) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Yahoo global data disabled" }));
        return;
      }
      const { symbols, rejected } = sanitizeSymbols(url.searchParams.get("symbols") || "", MAX_QUOTE_SYMBOLS);
      if (!symbols.length) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "symbols required (comma-separated, up to 10)", rejected }));
        return;
      }
      yahoo
        .getQuotes(symbols, { ttl: 15_000 })
        .then((quotes) => {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=15" });
          res.end(JSON.stringify({
            quotes,
            count: quotes.length,
            rejected,
            source: "yahoo_public",
            delayed: true,
            updatedAt: new Date().toISOString(),
          }));
        })
        .catch((err) => {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "yahoo unavailable", detail: String(err?.message || err), source: "yahoo_public" }));
        });
      return;
    }

    if (url.pathname === "/api/search") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      if (!yahoo) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Yahoo global data disabled" }));
        return;
      }
      yahoo
        .search(url.searchParams.get("q") || "")
        .then((results) => {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" });
          res.end(JSON.stringify(results));
        })
        .catch((err) => {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "yahoo search unavailable", detail: String(err?.message || err), source: "yahoo_public" }));
        });
      return;
    }

    if (url.pathname === "/snapshot") {
      const snap = normalizer.snapshot();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(snap));
      return;
    }

    if (url.pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(`: connected tickertone-proxy\n\n`);
      res.write(`data: ${JSON.stringify(normalizer.snapshot())}\n\n`);
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not found", endpoints: ["/health", "/snapshot", "/events", "/ws", "/api/global", "/api/quotes", "/api/search"] }));
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const origin = req.headers.origin;
    if (url.pathname !== "/ws" || (origin && !isOriginAllowed(origin, allowedOrigins))) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    wsClients.add(ws);
    try {
      ws.send(JSON.stringify(normalizer.snapshot()));
    } catch {}
    ws.on("close", () => wsClients.delete(ws));
    ws.on("error", () => wsClients.delete(ws));
  });

  function broadcast() {
    if (wsClients.size === 0 && sseClients.size === 0) return;
    const payload = JSON.stringify(normalizer.snapshot());
    for (const ws of wsClients) {
      if (ws.readyState === 1) {
        try {
          ws.send(payload);
        } catch {}
      }
    }
    const sseFrame = `data: ${payload}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(sseFrame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function start() {
    await orchestrator.start();
    if (yahoo) {
      try {
        yahoo.start();
      } catch {}
    }
    broadcastTimer = setInterval(broadcast, broadcastMs);
    await new Promise((resolve) => server.listen(port, host, resolve));
    const addr = server.address();
    return { port: typeof addr === "object" && addr ? addr.port : port, host };
  }

  async function stop() {
    if (broadcastTimer) {
      clearInterval(broadcastTimer);
      broadcastTimer = null;
    }
    if (yahoo) yahoo.stop();
    orchestrator.stop();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    for (const ws of wsClients) {
      try {
        ws.close();
      } catch {}
    }
    wsClients.clear();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, wss, normalizer, orchestrator, start, stop, yahoo };
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (isMain) {
  const proxy = createProxyServer();
  proxy.start().then(({ port, host }) => {
    console.log(`[tickertone-proxy] listening on http://${host}:${port} (provider=${proxy.orchestrator.activeProvider})`);
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      proxy.stop().finally(() => process.exit(0));
    });
  }
}
