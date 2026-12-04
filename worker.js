/**
 * Santa sleigh tracker – a live map for a community Santa sleigh, float or parade.
 * Originally built for Cranleigh & District Lions Club (cranleighlions.org).
 * Cloudflare Worker: serves the public map page and a small JSON proxy to Traccar.
 * See README.md for setup.
 *
 *   GET /           -> the map page (this is what the WordPress iframe shows)
 *   GET /api/santa  -> JSON for the map: tour status, last contact, Santa's position, route
 *
 * Settings, added in the Cloudflare dashboard (Worker -> Settings -> Variables and Secrets):
 *   TRACCAR_URL    Text    The address you log in to Traccar at, starting https://
 *                          It must be a hostname, not an IP address (Workers can't fetch IP addresses).
 *                          No trailing slash.
 *   TRACCAR_TOKEN  Secret  Your Traccar API token.
 *
 * Privacy: outside the schedule below, the Worker never asks Traccar for positions, so the
 * sleigh's location is only ever public during a tour slot. Only latitude, longitude and
 * time are passed to the public: no device names, IMEIs or other account data.
 */

// ============================================================================
// CONFIG – edit this block, then click Deploy.
// ============================================================================
const CONFIG = {
  // Tour slots in UK local time. Dates are YYYY-MM-DD, times are 24-hour HH:MM.
  // Add test slots with  test: true  – they turn tracking on, but are never
  // announced on the map as Santa's "next visit".
  //
  // Santa stops (optional): add  stops: [ ... ]  to a slot. They appear on the map
  // from the start of that day until the slot ends. "time" is optional.
  //   { date: "2026-12-06", start: "16:45", end: "20:00", stops: [
  //       { name: "Village Green", time: "17:15", lat: 51.14123, lon: -0.48765 },
  //       { name: "Church Lane", time: "18:00", lat: 51.13987, lon: -0.49012 },
  //   ] },
  // EXAMPLE DATES – replace with your own.
  schedule: [
    { date: "2026-12-03", start: "18:00", end: "20:00", stops: [
        { name: "Village Green", time: "17:15", lat: 51.14123, lon: -0.48765 },
        { name: "Church Lane", time: "18:00", lat: 51.13987, lon: -0.49012 },
    ] },
    // Example test slot:
    // { date: "2026-11-20", start: "19:00", end: "21:00", test: true },
  ],

  // Your town or village, used in the map's messages ("Thank you, Cranleigh!").
  placeName: "Cranleigh",

  // Widen every slot, e.g. if the sleigh may set off early or run late.
  minutesBefore: 0,
  minutesAfter: 0,

  // Lost-contact thresholds. The trackers report every 10 seconds.
  delayedAfterSeconds: 30, // banner turns amber after this long without contact
  lostAfterSeconds: 90,    // banner turns red ("lost contact") after this long

  pollSeconds: 5,  // how often each viewer's map asks for an update
  cacheSeconds: 5, // how long the Worker reuses one Traccar answer for all viewers

  // Map centre when there's no position to show. ASSUMPTION: approximate centre of Cranleigh.
  mapCentre: [51.1405, -0.4875],
  mapZoom: 14,

  // Websites allowed to show the map in an iframe.
  allowedEmbedders: ["https://cranleighlions.org", "https://www.cranleighlions.org"],
};
// ============================================================================

const ROUTE_POINT_SPACING_MS = 8000; // keep at most one route point per ~8 s across both trackers
const ROUTE_GAP_MS = 60000;          // a gap longer than this is drawn as a dashed line
const LONDON = "Europe/London";

// ---------- time helpers (UK local time -> UTC) ----------
function londonOffsetMs(utcMs) {
  const t = Math.floor(utcMs / 1000) * 1000;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: LONDON, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(t));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - t;
}

function londonToUtcMs(dateStr, timeStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - londonOffsetMs(guess);
  const second = guess - londonOffsetMs(t); // correct for a clock change between guess and t
  if (second !== t) t = second;
  return t;
}

function slots() {
  return CONFIG.schedule.map((s) => {
    const start = londonToUtcMs(s.date, s.start);
    const end = londonToUtcMs(s.date, s.end);
    return {
      date: s.date, test: !!s.test,
      startText: s.start, endText: s.end,
      start, end,
      openFrom: start - CONFIG.minutesBefore * 60000,
      openUntil: end + CONFIG.minutesAfter * 60000,
      dayStart: londonToUtcMs(s.date, "00:00"),
      stops: cleanStops(s),
    };
  });
}

function cleanStops(slot) {
  if (!Array.isArray(slot.stops)) return [];
  const ok = [];
  for (const p of slot.stops) {
    const valid = p && p.name && typeof p.lat === "number" && typeof p.lon === "number" &&
      Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && (!p.time || /^\d{1,2}:\d{2}$/.test(p.time));
    if (valid) ok.push({ name: String(p.name), time: p.time || null, lat: p.lat, lon: p.lon });
    else console.error(`Ignoring invalid stop on ${slot.date}: ${JSON.stringify(p)}`);
  }
  return ok;
}

// ---------- Traccar ----------
class UpstreamError extends Error {}

async function traccar(env, path) {
  const base = String(env.TRACCAR_URL || "").replace(/\/+$/, "");
  let res;
  try {
    res = await fetch(base + path, {
      headers: { Authorization: `Bearer ${env.TRACCAR_TOKEN}`, Accept: "application/json" },
    });
  } catch (e) {
    throw new UpstreamError(`fetch failed for ${path}: ${e.message}`);
  }
  if (!res.ok) throw new UpstreamError(`Traccar returned HTTP ${res.status} for ${path}`);
  return res.json();
}

function usablePosition(p) {
  if (p.valid === false) return false;
  if (typeof p.latitude !== "number" || typeof p.longitude !== "number") return false;
  if (p.latitude === 0 && p.longitude === 0) return false;
  return true;
}

const round5 = (n) => Math.round(n * 1e5) / 1e5; // ~1 m

async function buildTourData(env, slot, now) {
  const devices = await traccar(env, "/api/devices");
  const from = new Date(slot.openFrom).toISOString();
  const to = new Date(now + 60000).toISOString();

  const perDevice = await Promise.all(
    devices.map((d) =>
      traccar(env, `/api/positions?deviceId=${encodeURIComponent(d.id)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
    )
  );

  // Last contact = most recent message from any tracker (server clock).
  let lastContact = null;
  let reporting = 0;
  for (const d of devices) {
    const t = d.lastUpdate ? Date.parse(d.lastUpdate) : NaN;
    if (!Number.isNaN(t)) {
      if (lastContact === null || t > lastContact) lastContact = t;
      if (now - t <= CONFIG.lostAfterSeconds * 1000) reporting++;
    }
  }

  // Merge both trackers' fixes in GPS-time order.
  const points = perDevice
    .flat()
    .filter(usablePosition)
    .map((p) => ({ dev: p.deviceId, lat: round5(p.latitude), lon: round5(p.longitude), t: Date.parse(p.fixTime) }))
    .filter((p) => !Number.isNaN(p.t) && p.t >= slot.openFrom)
    .sort((a, b) => a.t - b.t);

  // Santa's position = the coordinates of the tracker whose position CHANGED most recently.
  // A tracker that thinks it is stationary (Teltonika Static Navigation) keeps repeating the
  // same coordinates with fresh timestamps. Picking simply the newest record made Santa flip
  // between two frozen spots up to 250 m apart (3 Dec 2026 tour). Repeated coordinates count
  // as contact, but not as movement.
  const state = new Map(); // deviceId -> { lat, lon, since, t }
  const track = [];        // selected position after each record, timestamped by that record
  for (const p of points) {
    const s = state.get(p.dev);
    if (!s || s.lat !== p.lat || s.lon !== p.lon) state.set(p.dev, { lat: p.lat, lon: p.lon, since: p.t, t: p.t });
    else s.t = p.t;
    let best = null;
    for (const c of state.values()) {
      if (!best || c.since > best.since || (c.since === best.since && c.t > best.t)) best = c;
    }
    track.push({ lat: best.lat, lon: best.lon, t: p.t });
  }

  const position = track.length ? track[track.length - 1] : null;

  // Route follows the same selection, thinned to one point per ~8 s. Timestamps keep advancing
  // while Santa's coordinates are unchanged, so the solid/dashed gap test still reflects contact.
  const route = [];
  for (const p of track) {
    const last = route[route.length - 1];
    if (!last || p.t - last[2] >= ROUTE_POINT_SPACING_MS) route.push([p.lat, p.lon, p.t]);
  }
  if (position && (!route.length || route[route.length - 1][2] !== position.t)) {
    route.push([position.lat, position.lon, position.t]);
  }

  return { lastContact, position, route, trackers: { reporting, total: devices.length } };
}

// Shared answer for all viewers served by this Worker instance.
let cached = { at: 0, slotKey: null, body: null };

async function apiResponse(env) {
  const now = Date.now();
  const all = slots();
  const current = all.find((s) => now >= s.openFrom && now <= s.openUntil);
  const next = all.filter((s) => !s.test && s.start > now).sort((a, b) => a.start - b.start)[0] || null;

  const todays = all.filter((s) => now >= s.dayStart && now <= s.openUntil);
  const laterToday = todays.filter((s) => !s.test && s.start > now).sort((a, b) => a.start - b.start)[0] || null;

  const base = {
    now,
    stops: todays.flatMap((s) => s.stops),
    today: laterToday ? { startText: laterToday.startText, endText: laterToday.endText } : null,
    thresholds: { delayed: CONFIG.delayedAfterSeconds, lost: CONFIG.lostAfterSeconds },
    pollSeconds: CONFIG.pollSeconds,
    next: next ? { date: next.date, startText: next.startText, endText: next.endText } : null,
  };

  if (!current) return json({ ...base, onTour: false });

  if (!env.TRACCAR_URL || !env.TRACCAR_TOKEN) {
    console.error("TRACCAR_URL or TRACCAR_TOKEN is not set");
    return json({ ...base, onTour: true, error: "config" }, 500);
  }

  const slotKey = `${current.date} ${current.startText}`;
  if (cached.body && cached.slotKey === slotKey && now - cached.at < CONFIG.cacheSeconds * 1000) {
    return json({ ...base, ...cached.body, onTour: true, tourEnds: current.openUntil, now });
  }

  try {
    const data = await buildTourData(env, current, now);
    cached = { at: now, slotKey, body: data };
    return json({ ...base, ...data, onTour: true, tourEnds: current.openUntil });
  } catch (e) {
    console.error(String(e && e.message ? e.message : e));
    return json({ ...base, onTour: true, error: "upstream" }, 502);
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ---------- page ----------
const SANTA_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="52" height="52" aria-hidden="true"><circle cx="32" cy="32" r="30" fill="#ffffff" stroke="#c8102e" stroke-width="3"/><g transform="translate(32 33) scale(1.12) translate(-32 -33)"><path d="M17 34 C17 47 24 57 32 57 C40 57 47 47 47 34 Z" fill="#f4f4f4" stroke="#d9d9d9" stroke-width="1"/><ellipse cx="32" cy="34" rx="11" ry="9.5" fill="#f5c7a4"/><circle cx="25.5" cy="36.5" r="2.4" fill="#ef9f92" opacity="0.8"/><circle cx="38.5" cy="36.5" r="2.4" fill="#ef9f92" opacity="0.8"/><circle cx="28" cy="33" r="1.6" fill="#2b2b2b"/><circle cx="36" cy="33" r="1.6" fill="#2b2b2b"/><path d="M32 39 C29 37 24 38 23 41 C26 42 30 42 32 40.5 C34 42 38 42 41 41 C40 38 35 37 32 39 Z" fill="#ffffff" stroke="#d9d9d9" stroke-width="0.8"/><circle cx="32" cy="37" r="2.3" fill="#e5877a"/><path d="M19 27 C19 15 28 8 38 9 C45 10 50 14 51 20 C47 19.5 45 22 45 27 Z" fill="#c8102e"/><rect x="17" y="24.5" width="30" height="6" rx="3" fill="#ffffff" stroke="#d9d9d9" stroke-width="0.8"/><circle cx="51" cy="21.5" r="4" fill="#ffffff" stroke="#d9d9d9" stroke-width="0.8"/></g></svg>`;

const STOP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" width="34" height="34" aria-hidden="true"><circle cx="18" cy="18" r="16" fill="#ffffff" stroke="#1b6e3a" stroke-width="2.5"/><rect x="10.5" y="16" width="15" height="10" rx="1.2" fill="#c8102e"/><rect x="9.5" y="12.5" width="17" height="4.5" rx="1.2" fill="#e0263f"/><rect x="16.6" y="12.5" width="2.8" height="13.5" fill="#f2c230"/><path d="M18 12.6 C15.2 7.6 11.2 8.6 12.4 11.2 C13.3 12.8 16 12.9 18 12.6 Z M18 12.6 C20.8 7.6 24.8 8.6 23.6 11.2 C22.7 12.8 20 12.9 18 12.6 Z" fill="#f2c230"/></svg>`;

function pageHtml() {
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Santa's Sleigh Tracker</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"
  integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"
  integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
<style>
  :root { --live:#1a7f37; --delayed:#b26a00; --lost:#b42318; --idle:#1d3a6e; --ink:#ffffff; }
  html, body { height:100%; margin:0; background:#e8eef5; font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }
  #wrap { position:relative; height:100%; }
  #map { position:absolute; inset:0; }
  #banner { position:absolute; z-index:1000; top:10px; left:50%; transform:translateX(-50%);
    width:min(560px, calc(100% - 24px)); box-sizing:border-box; padding:10px 14px; border-radius:10px;
    color:var(--ink); background:var(--idle); box-shadow:0 2px 8px rgba(0,0,0,.25); font-size:15px; line-height:1.35; }
  #banner.live { background:var(--live); } #banner.delayed { background:var(--delayed); }
  #banner.lost, #banner.error { background:var(--lost); }
  #banner strong { display:block; font-size:16px; }
  #age { opacity:.9; font-size:13px; }
  #follow { position:absolute; z-index:1000; left:10px; bottom:28px; display:none; padding:8px 12px; border:0; border-radius:8px;
    background:#fff; color:#1d3a6e; font:600 14px system-ui, sans-serif; box-shadow:0 1px 5px rgba(0,0,0,.3); cursor:pointer; }
  .santa-icon, .stop-icon { background:none; border:0; transition: filter .3s, opacity .3s; }
  .santa-icon.lost { filter:grayscale(1) brightness(1.05); }
  /* Glide between position updates instead of jumping. Leaflet's own 0.25 s zoom
     animation is restored while the map is zooming, or the marker would lag the map. */
  .santa-icon.glide { transition: transform 1s linear, filter .3s, opacity .3s; }
  .leaflet-zoom-anim .santa-icon.glide { transition: transform 0.25s cubic-bezier(0,0,0.25,1); }
  #status { position:absolute; z-index:1000; left:10px; bottom:76px; background:#fff; padding:4px 8px; border-radius:6px; font-size:12px; display:none; }
</style>
</head>
<body>
<div id="wrap">
  <div id="map" role="region" aria-label="Map of Santa's sleigh in Cranleigh"></div>
  <div id="banner"><div id="msg" role="status" aria-live="polite"><strong>Loading Santa's tracker…</strong></div><div id="age"></div></div>
  <button id="follow" type="button">Follow Santa</button>
  <div id="status"></div>
</div>
<script>
(function () {
  var CENTRE = ${JSON.stringify(CONFIG.mapCentre)}, ZOOM = ${CONFIG.mapZoom};
  var SANTA_SVG = ${JSON.stringify(SANTA_SVG)};
  var STOP_SVG = ${JSON.stringify(STOP_SVG)};
  var GAP_MS = ${ROUTE_GAP_MS};
  var showStatus = /[?&]status=1/.test(location.search);

  var map = L.map("map", { zoomControl: false }).setView(CENTRE, ZOOM);
  L.control.zoom({ position: "bottomright" }).addTo(map);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
  }).addTo(map);

  var icon = L.divIcon({ className: "santa-icon", html: SANTA_SVG, iconSize: [52, 52], iconAnchor: [26, 26] });
  var marker = null, routeLayer = L.layerGroup().addTo(map), stopsLayer = L.layerGroup().addTo(map);
  var stopIcon = L.divIcon({ className: "stop-icon", html: STOP_SVG, iconSize: [34, 34], iconAnchor: [17, 17], popupAnchor: [0, -16] });
  var lastStopsKey = null, userMoved = false;
  var following = true, firstFix = true, lastPosT = null, lastRouteKey = null;
  var lastData = null, fetchedAt = 0, failures = 0;

  var banner = document.getElementById("banner"), msg = document.getElementById("msg"),
      age = document.getElementById("age"), followBtn = document.getElementById("follow"),
      statusEl = document.getElementById("status");

  map.on("dragstart", function () { following = false; userMoved = true; updateFollowBtn(); });
  followBtn.addEventListener("click", function () { following = true; updateFollowBtn(); centreOnSanta(true); });
  function updateFollowBtn() { followBtn.style.display = (!following && marker) ? "block" : "none"; }

  function centreOnSanta(force) {
    if (!marker || (!following && !force)) return;
    if (firstFix) { map.setView(marker.getLatLng(), 16); firstFix = false; }
    else { map.panTo(marker.getLatLng(), { animate: true }); }
  }

  function setBanner(cls, html) {
    banner.className = cls;
    if (msg.innerHTML !== html) msg.innerHTML = html;
  }

  function ukTime(ms) {
    return new Date(ms).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "numeric", minute: "2-digit" });
  }
  function nice12(hhmm) {
    var p = hhmm.split(":"), h = +p[0], m = p[1], suf = h >= 12 ? "pm" : "am";
    h = h % 12 || 12; return h + (m === "00" ? "" : ":" + m) + suf;
  }
  function niceDate(dateStr) {
    var d = new Date(dateStr + "T12:00:00Z");
    return d.toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long" });
  }
  function agoText(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return sec + (sec === 1 ? " second" : " seconds") + " ago";
    var m = Math.floor(sec / 60); return m + (m === 1 ? " minute" : " minutes") + " ago";
  }

  function drawRoute(route) {
    routeLayer.clearLayers();
    if (!route || route.length < 2) return;
    var seg = [route[0]];
    for (var i = 1; i < route.length; i++) {
      var prev = route[i - 1], cur = route[i];
      if (cur[2] - prev[2] > GAP_MS) {
        if (seg.length > 1) L.polyline(seg.map(ll), { color: "#c8102e", weight: 5, opacity: .85 }).addTo(routeLayer);
        L.polyline([ll(prev), ll(cur)], { color: "#c8102e", weight: 4, opacity: .7, dashArray: "6 10" }).addTo(routeLayer);
        seg = [cur];
      } else { seg.push(cur); }
    }
    if (seg.length > 1) L.polyline(seg.map(ll), { color: "#c8102e", weight: 5, opacity: .85 }).addTo(routeLayer);
    function ll(p) { return [p[0], p[1]]; }
  }

  function esc(t) { return String(t).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  function drawStops(stops, onTour) {
    stops = stops || [];
    var key = JSON.stringify(stops);
    if (key === lastStopsKey) return;
    lastStopsKey = key;
    stopsLayer.clearLayers();
    stops.forEach(function (s) {
      var label = s.name + (s.time ? ", about " + nice12(s.time) : "");
      L.marker([s.lat, s.lon], { icon: stopIcon, title: "Santa stop: " + label, alt: "Santa stop: " + label })
        .bindPopup("<strong>Santa stop</strong><br>" + esc(s.name) + (s.time ? "<br>About " + nice12(s.time) : ""))
        .addTo(stopsLayer);
    });
    if (stops.length && !onTour && !userMoved) {
      map.fitBounds(L.latLngBounds(stops.map(function (s) { return [s.lat, s.lon]; })), { padding: [60, 60], maxZoom: 16 });
    }
  }

  function render() {
    var d = lastData;
    if (!d) return;
    var elapsed = (Date.now() - fetchedAt) / 1000;

    if (failures >= 2) {
      setBanner("error", "<strong>Can't reach the tracker</strong>Please check your internet connection. We'll keep trying.");
      age.textContent = ""; return;
    }

    drawStops(d.stops, d.onTour);

    if (!d.onTour) {
      if (marker) { map.removeLayer(marker); marker = null; } routeLayer.clearLayers(); lastRouteKey = null; lastPosT = null; firstFix = true; updateFollowBtn();
      var tapHint = (d.stops && d.stops.length) ? " Tap a gift on the map to see when he'll be there." : "";
      if (d.today) {
        setBanner("", "<strong>Santa's sleigh sets off today at " + nice12(d.today.startText) + "</strong>Tracking starts when he leaves." + tapHint);
      } else if (d.next) {
        setBanner("", "<strong>Santa's sleigh isn't out right now</strong>Next visit: " + niceDate(d.next.date) + ", " + nice12(d.next.startText) + " to " + nice12(d.next.endText) + ".");
      } else {
        setBanner("", "<strong>Santa has finished his rounds for this year</strong>Thank you, Cranleigh!");
      }
      age.textContent = ""; return;
    }

    if (d.error) {
      setBanner("error", "<strong>The tracking service isn't responding</strong>We're trying again. Santa is still on his way!");
      age.textContent = ""; return;
    }

    var routeKey = (d.route && d.route.length) ? d.route.length + ":" + d.route[d.route.length - 1][2] : "";
    if (routeKey !== lastRouteKey) { drawRoute(d.route); lastRouteKey = routeKey; }
    if (d.position) {
      var pos = [d.position.lat, d.position.lon];
      if (!marker) {
        marker = L.marker(pos, { icon: icon, keyboard: false, title: "Santa's sleigh", zIndexOffset: 1000 }).addTo(map);
        // Enable gliding only after the first position is drawn, so the marker doesn't swoop in from the corner.
        setTimeout(function () { var e = marker && marker.getElement(); if (e) e.classList.add("glide"); }, 100);
      }
      else { marker.setLatLng(pos); }
      if (d.position.t !== lastPosT) { lastPosT = d.position.t; centreOnSanta(false); }
      updateFollowBtn();
    }

    if (d.lastContact == null || !d.position) {
      setBanner("", "<strong>Santa's sleigh is getting ready</strong>The tracker hasn't reported yet. Please check back shortly.");
      age.textContent = ""; return;
    }

    var ageSec = (d.now - d.lastContact) / 1000 + elapsed;
    var lost = ageSec > d.thresholds.lost, delayed = ageSec > d.thresholds.delayed;
    var el = marker && marker.getElement(); if (el) el.classList.toggle("lost", lost);

    if (lost) {
      setBanner("lost", "<strong>We've lost contact with Santa's sleigh</strong>Cranleigh's mobile signal is patchy, so this usually clears in a few minutes. Last seen at " + ukTime(d.lastContact) + ".");
      age.textContent = "";
    } else if (delayed) {
      setBanner("delayed", "<strong>Santa's signal is weak</strong>Waiting for the next update.");
      age.textContent = "Last update " + agoText(ageSec);
    } else {
      setBanner("live", "<strong>Santa is on his way!</strong>");
      age.textContent = "Updated " + agoText(ageSec);
    }
    if (showStatus && d.trackers) {
      statusEl.style.display = "block";
      statusEl.textContent = d.trackers.reporting + " of " + d.trackers.total + " trackers reporting";
    }
  }

  function poll() {
    fetch("/api/santa", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        // Different Worker instances cache separately, so an answer can be older than the last one.
        // Ignore it rather than move Santa backwards.
        var older = d.onTour && d.position && lastData && lastData.onTour && lastData.position && d.position.t < lastData.position.t;
        if (!older) { lastData = d; fetchedAt = Date.now(); }
        failures = 0; render(); schedule(d.pollSeconds);
      })
      .catch(function () { failures++; render(); schedule(5); });
  }
  function schedule(s) { setTimeout(poll, Math.max(2, s || 5) * 1000); }

  setInterval(render, 1000);
  poll();
})();
</script>
</body>
</html>`;
}

function pageResponse() {
  const csp = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://unpkg.com",
    "img-src 'self' data: https://tile.openstreetmap.org https://unpkg.com",
    "connect-src 'self'",
    `frame-ancestors 'self' ${CONFIG.allowedEmbedders.join(" ")}`,
  ].join("; ");
  return new Response(pageHtml(), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    if (url.pathname === "/") return pageResponse();
    if (url.pathname === "/api/santa") return apiResponse(env);
    return new Response("Not found", { status: 404 });
  },
};