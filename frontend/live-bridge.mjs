// TickerTone Live-vs-Simulated Frontend Bridge
// Zero secrets in browser code. Connects to the separately hosted tickertone-proxy
// via WebSocket (/ws) with automatic SSE (/events) and Simulated fallback.
// Configure proxy URL via ?proxy=https://your-proxy-host or localStorage("tickertone_proxy_url").

const STORAGE_URL_KEY = "tickertone_proxy_url";
const STORAGE_MODE_KEY = "tickertone_feed_mode";
const DEFAULT_PROXY_URL = "https://tickertone-proxy.onrender.com";

function resolveProxyUrl() {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("proxy");
  if (fromQuery) {
    const cleaned = fromQuery.trim().replace(/\/+$/, "");
    try { localStorage.setItem(STORAGE_URL_KEY, cleaned); } catch {}
    return cleaned;
  }
  try {
    const saved = localStorage.getItem(STORAGE_URL_KEY);
    if (saved) return saved.replace(/\/+$/, "");
  } catch {}
  return DEFAULT_PROXY_URL;
}

function toWsUrl(httpUrl) {
  return httpUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:") + "/ws";
}

function injectStyles() {
  if (document.getElementById("tt-live-bridge-css")) return;
  const style = document.createElement("style");
  style.id = "tt-live-bridge-css";
  style.textContent = `
    .tt-feed-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 12px; padding-bottom: 12px; border-bottom: 1px solid rgba(255,255,255,0.08); }
    .tt-feed-badge { font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; padding: 4px 9px; border-radius: 999px; background: rgba(255,255,255,0.07); color: #cfd6de; border: 1px solid rgba(255,255,255,0.12); }
    .tt-feed-badge.live { background: rgba(126, 200, 227, 0.16); color: #9de1f7; border-color: rgba(126, 200, 227, 0.45); }
    .tt-feed-badge.warn { background: rgba(224, 195, 106, 0.16); color: #f0d78a; border-color: rgba(224, 195, 106, 0.45); }
    .tt-proxy-input { width: 100%; margin-top: 6px; padding: 6px 8px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.14); background: rgba(16,20,26,0.85); color: #e8edf2; font-size: 12px; }
  `;
  document.head.appendChild(style);
}

export function mountLiveToggle() {
  injectStyles();
  const controls = document.querySelector(".controls");
  if (!controls || document.getElementById("feedSeg")) return;

  let proxyUrl = resolveProxyUrl();
  // Default to Live whenever a proxy URL is available, unless the visitor
  // explicitly chose Simulated (saved "sim" or ?mode=sim).
  let savedMode = null;
  try { savedMode = localStorage.getItem(STORAGE_MODE_KEY); } catch {}
  const modeParam = new URLSearchParams(window.location.search).get("mode");
  let feedMode = proxyUrl ? "live" : "sim";
  if (savedMode === "sim") feedMode = "sim";
  if (savedMode === "live" && proxyUrl) feedMode = "live";
  if (modeParam === "sim") feedMode = "sim";
  if (modeParam === "live" && proxyUrl) feedMode = "live";

  let ws = null;
  let sse = null;
  let reconnectTimer = null;
  let liveConnected = false;

  const wrapper = document.createElement("div");
  wrapper.className = "tt-feed-row";
  wrapper.innerHTML = `
    <div style="flex:1; min-width: 180px;">
      <p class="label">Market feed</p>
      <div class="seg" id="feedSeg">
        <button type="button" data-feed="sim" class="on">Simulated</button>
        <button type="button" data-feed="live">Live Tape</button>
      </div>
    </div>
    <span class="tt-feed-badge" id="feedBadge">Simulated</span>
    <input class="tt-proxy-input" id="proxyUrlInput" type="url" placeholder="Proxy URL (e.g. https://tickertone-proxy.onrender.com)" value="${proxyUrl}" aria-label="Live proxy URL" />
  `;
  controls.prepend(wrapper);

  const badge = wrapper.querySelector("#feedBadge");
  const seg = wrapper.querySelector("#feedSeg");
  const urlInput = wrapper.querySelector("#proxyUrlInput");

  function setBadge(text, cls = "") {
    if (!badge) return;
    badge.textContent = text;
    badge.className = "tt-feed-badge" + (cls ? " " + cls : "");
  }

  function markFeed(mode) {
    seg?.querySelectorAll("button").forEach((btn) => {
      btn.classList.toggle("on", btn.dataset.feed === mode);
    });
  }

  function getRuntime() {
    return window.__tickertone || null;
  }

  function applyLiveSnapshot(rawSnap) {
    const rt = getRuntime();
    if (!rt || !rt.sim) return;

    // Merge user's local mixer state (mute/solo/fader) onto live server desks
    const localDesks = rt.sim.mixer;
    let anySolo = false;
    if (localDesks) {
      for (const m of localDesks.values()) {
        if (m.solo) { anySolo = true; break; }
      }
    }
    const mergedDesks = (rawSnap.desks || []).map((d) => {
      const m = localDesks?.get(d.id) || { muted: false, solo: false, fader: 0.82 };
      const audible = m.solo || (!m.muted && !anySolo);
      return {
        ...d,
        muted: m.muted,
        solo: m.solo,
        fader: m.fader,
        level: audible ? d.conviction * m.fader : 0,
      };
    });
    const firing = mergedDesks.filter((d) => d.firing && !d.muted);
    const lead = firing.slice().sort((a, b) => b.conviction - a.conviction)[0] || null;
    const snap = {
      ...rawSnap,
      desks: mergedDesks,
      firingCount: firing.length,
      leadDeskId: lead ? lead.id : null,
    };

    // Push into simulator listeners so both Web Audio engine & UI readouts update identically
    rt.sim.paused = true;
    for (const listener of rt.sim.listeners) {
      try { listener(snap); } catch {}
    }
    const src = rawSnap.source && rawSnap.source !== "unconfigured" ? rawSnap.source : "proxy";
    setBadge(rawSnap.live ? `Live · ${src}` : `Standby · ${src}`, rawSnap.live ? "live" : "warn");
  }

  function disconnectLive() {
    liveConnected = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (sse) { try { sse.close(); } catch {} sse = null; }
    const rt = getRuntime();
    if (rt?.sim) rt.sim.paused = false;
  }

  function fallbackToSim(reason) {
    disconnectLive();
    feedMode = "sim";
    markFeed("sim");
    setBadge(`Fallback: Sim`, "warn");
    const rt = getRuntime();
    if (rt?.sim) {
      rt.sim.paused = false;
      rt.sim.lastEvent = `Live proxy unavailable (${reason}) — running simulated tape`;
    }
  }

  function connectSse(baseUrl) {
    try {
      sse = new EventSource(baseUrl + "/events");
      sse.onmessage = (ev) => {
        liveConnected = true;
        try { applyLiveSnapshot(JSON.parse(ev.data)); } catch {}
      };
      sse.onerror = () => {
        if (!liveConnected) fallbackToSim("unreachable");
      };
    } catch {
      fallbackToSim("SSE failed");
    }
  }

  function connectLive() {
    disconnectLive();
    proxyUrl = (urlInput?.value || proxyUrl || "").trim().replace(/\/+$/, "");
    if (!proxyUrl) {
      fallbackToSim("no proxy URL configured");
      return;
    }
    try { localStorage.setItem(STORAGE_URL_KEY, proxyUrl); } catch {}
    setBadge("Connecting...", "warn");

    try {
      ws = new WebSocket(toWsUrl(proxyUrl));
      const openTimeout = setTimeout(() => {
        if (!liveConnected && ws) {
          try { ws.close(); } catch {}
          connectSse(proxyUrl);
        }
      }, 4000);

      ws.onmessage = (ev) => {
        clearTimeout(openTimeout);
        liveConnected = true;
        try { applyLiveSnapshot(JSON.parse(ev.data)); } catch {}
      };
      ws.onerror = () => {
        clearTimeout(openTimeout);
        if (!liveConnected) connectSse(proxyUrl);
      };
      ws.onclose = () => {
        clearTimeout(openTimeout);
        if (feedMode === "live" && liveConnected) {
          liveConnected = false;
          setBadge("Reconnecting...", "warn");
          reconnectTimer = setTimeout(connectLive, 3000);
        }
      };
    } catch {
      connectSse(proxyUrl);
    }
  }

  seg?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button");
    const next = btn?.dataset.feed;
    if (!next) return;
    feedMode = next;
    try { localStorage.setItem(STORAGE_MODE_KEY, next); } catch {}
    markFeed(next);
    if (next === "live") {
      connectLive();
    } else {
      disconnectLive();
      setBadge("Simulated");
    }
  });

  urlInput?.addEventListener("change", () => {
    proxyUrl = urlInput.value.trim().replace(/\/+$/, "");
    try { localStorage.setItem(STORAGE_URL_KEY, proxyUrl); } catch {}
    if (feedMode === "live") connectLive();
  });

  markFeed(feedMode);
  if (feedMode === "live") connectLive();
}

// Auto-mount once TickerTone renders its control panel
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => setTimeout(mountLiveToggle, 50));
} else {
  setTimeout(mountLiveToggle, 50);
}
