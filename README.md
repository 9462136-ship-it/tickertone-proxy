# TickerTone Live Market-Data Proxy

Lightweight Node.js backend proxy for [tickertone.app](https://tickertone.app). Holds market-data API keys strictly server-side, connects to **Polygon.io** (primary) with automatic failover to **Alpaca Market Data** (fallback), normalizes live quotes, trades, volume, VIX, and 11 SPDR sector ETFs into TickerTone's exact 10-desk telemetry snapshot shape, and streams updates to the browser over WebSocket (`/ws`) and SSE (`/events`).

## Environment Variables (Server-Side Only)

| Variable | Required | Description |
|---|---|---|
| `POLYGON_API_KEY` | Primary | Polygon.io API key (never put in frontend code) |
| `POLYGON_WS_URL` | Optional | Default `wss://socket.polygon.io/stocks` (or `wss://delayed.polygon.io/stocks`) |
| `ALPACA_API_KEY` | Fallback | Alpaca Market Data API key (`APCA_API_KEY_ID` also accepted) |
| `ALPACA_SECRET_KEY` | Fallback | Alpaca Market Data secret (`APCA_API_SECRET_KEY` also accepted) |
| `ALPACA_DATA_FEED` | Optional | `iex` (default) or `sip` |
| `PORT` | Optional | Listen port (default `8787`) |
| `BROADCAST_MS` | Optional | Snapshot broadcast interval in ms (default `500`) |
| `CORS_ORIGINS` | Optional | Comma-separated extra allowed origins (`https://tickertone.app` and `http://localhost:*` are allowed by default) |

## Endpoints

- `GET /health` — service status, active provider, connected client counts, current session/regime
- `GET /snapshot` — latest normalized TickerTone snapshot JSON
- `GET /events` — Server-Sent Events (SSE) live snapshot stream
- `WS /ws` — WebSocket live snapshot stream

## Local Run & Tests

```bash
npm install
npm test
POLYGON_API_KEY=your_key npm start
```

## Hosting Separately from GitHub Pages

Deploy this directory as a standalone container/Node web service on **Render**, **Fly.io**, or **Railway** (WebSockets supported natively over HTTPS/WSS):

- **Docker:** `docker build -t tickertone-proxy . && docker run -p 8787:8787 -e POLYGON_API_KEY=... tickertone-proxy`
- **Render / Railway / Fly.io:** Connect a repo containing this directory, set `POLYGON_API_KEY` (and optional Alpaca fallback keys) as encrypted environment secrets, and expose port `8787`.
- Point the TickerTone frontend to the deployed proxy via `?proxy=https://<your-proxy-host>` or the frontend's default proxy constant.
