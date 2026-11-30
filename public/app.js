/**
 * GeoDispatch Live Interactive Dashboard Client
 * - Zero third-party libraries
 * - Adapts Canvas palette live via matchMedia('(prefers-color-scheme: dark)') + change listener
 * - Strict DOM safety (uses textContent / createElement only, zero innerHTML)
 */

const ROUTE_PRESETS = {
  'union-yorkville': {
    label: 'Union Station → Yorkville',
    pickup: { lat: 43.6453, lon: -79.3806 },
    dropoff: { lat: 43.6709, lon: -79.3933 },
  },
  'cntower-uoft': {
    label: 'CN Tower → U of T',
    pickup: { lat: 43.6426, lon: -79.3871 },
    dropoff: { lat: 43.6629, lon: -79.3957 },
  },
  'liberty-distillery': {
    label: 'Liberty Village → Distillery',
    pickup: { lat: 43.6380, lon: -79.4200 },
    dropoff: { lat: 43.6503, lon: -79.3596 },
  },
  'highpark-eaton': {
    label: 'High Park → Eaton Centre',
    pickup: { lat: 43.6465, lon: -79.4637 },
    dropoff: { lat: 43.6544, lon: -79.3807 },
  },
};

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

function clientEncodeGeohash(lat, lon, precision = 6) {
  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let isEven = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < precision) {
    if (isEven) {
      const mid = (lonMin + lonMax) * 0.5;
      if (lon >= mid) {
        ch = (ch << 1) | 1;
        lonMin = mid;
      } else {
        ch <<= 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) * 0.5;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch <<= 1;
        latMax = mid;
      }
    }
    isEven = !isEven;
    bit++;
    if (bit === 5) {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

// Color scheme media query with live change listener (Modern Web Guidance)
const darkModeQuery = window.matchMedia('(prefers-color-scheme: dark)');
let isDarkMode = darkModeQuery.matches;

function getCanvasPalette() {
  if (isDarkMode) {
    return {
      bg: '#0c1527',
      water: '#0a1f3a',
      waterStroke: '#1e3a5f',
      grid: 'rgba(148, 163, 184, 0.11)',
      roadMajor: 'rgba(148, 163, 184, 0.22)',
      landmarkDot: '#cbd5e1',
      landmarkText: '#cbd5e1',
      pickupLine: 'rgba(251, 191, 36, 0.72)',
      tripLine: 'rgba(56, 189, 248, 0.78)',
      driverIdle: '#34d399',
      driverEnRoute: '#fbbf24',
      driverOnTrip: '#38bdf8',
      riderWaiting: '#fb7185',
      badgeBg: 'rgba(15, 23, 42, 0.85)',
      badgeText: '#f8fafc',
    };
  }
  return {
    bg: '#f1f5fa',
    water: '#dbeafe',
    waterStroke: '#93c5fd',
    grid: 'rgba(51, 65, 85, 0.09)',
    roadMajor: 'rgba(71, 85, 105, 0.2)',
    landmarkDot: '#334155',
    landmarkText: '#1e293b',
    pickupLine: 'rgba(217, 119, 6, 0.78)',
    tripLine: 'rgba(2, 132, 199, 0.78)',
    driverIdle: '#059669',
    driverEnRoute: '#d97706',
    driverOnTrip: '#0284c7',
    riderWaiting: '#e11d48',
    badgeBg: 'rgba(255, 255, 255, 0.9)',
    badgeText: '#0f172a',
  };
}

// DOM Elements
const canvas = document.getElementById('dispatch-canvas');
const ctx = canvas.getContext('2d');
const connectionPill = document.getElementById('connection-pill');
const connectionLabel = document.getElementById('connection-label');
const btnGreedy = document.getElementById('btn-strategy-greedy');
const btnOptimal = document.getElementById('btn-strategy-optimal');
const btnPause = document.getElementById('btn-pause');
const btnSurge = document.getElementById('btn-surge');
const btnReset = document.getElementById('btn-reset');
const demandSlider = document.getElementById('demand-slider');
const demandValue = document.getElementById('demand-value');
const tierSelect = document.getElementById('tier-select');
const routePreset = document.getElementById('route-preset');
const btnEstimate = document.getElementById('btn-estimate');
const btnCompare = document.getElementById('btn-compare');
const btnSpatialBench = document.getElementById('btn-spatial-bench');
const cursorReadout = document.getElementById('map-cursor-readout');
const spawnFeedback = document.getElementById('spawn-feedback');

const kpiFleet = document.getElementById('kpi-fleet');
const kpiFleetMeta = document.getElementById('kpi-fleet-meta');
const kpiEta = document.getElementById('kpi-eta');
const kpiEtaMeta = document.getElementById('kpi-eta-meta');
const kpiSurge = document.getElementById('kpi-surge');
const kpiSurgeMeta = document.getElementById('kpi-surge-meta');
const kpiCompleted = document.getElementById('kpi-completed');
const kpiRevenue = document.getElementById('kpi-revenue');
const kpiSpeedup = document.getElementById('kpi-speedup');
const kpiQtMeta = document.getElementById('kpi-qt-meta');

const ridesCountBadge = document.getElementById('rides-count-badge');
const surgeCountBadge = document.getElementById('surge-count-badge');
const ridesTableBody = document.getElementById('rides-table-body');
const surgeTableBody = document.getElementById('surge-table-body');

let latestSnapshot = null;
let socket = null;
let reconnectTimer = null;
let animFrameId = null;

// Approximate Lake Ontario shoreline points inside Toronto bounds
const LAKE_ONTARIO_SHORE = [
  { lat: 43.600, lon: -79.520 },
  { lat: 43.604, lon: -79.485 },
  { lat: 43.626, lon: -79.465 },
  { lat: 43.631, lon: -79.420 },
  { lat: 43.635, lon: -79.382 },
  { lat: 43.643, lon: -79.350 },
  { lat: 43.662, lon: -79.315 },
  { lat: 43.678, lon: -79.280 },
  { lat: 43.600, lon: -79.280 },
];

function geoToCanvas(lat, lon, bounds, width, height) {
  const pad = 28;
  const usableW = width - pad * 2;
  const usableH = height - pad * 2;
  const x = pad + ((lon - bounds.minLon) / (bounds.maxLon - bounds.minLon)) * usableW;
  const y = pad + ((bounds.maxLat - lat) / (bounds.maxLat - bounds.minLat)) * usableH;
  return { x, y };
}

function canvasToGeo(clientX, clientY) {
  if (!latestSnapshot) return null;
  const rect = canvas.getBoundingClientRect();
  const relX = ((clientX - rect.left) / rect.width) * canvas.width;
  const relY = ((clientY - rect.top) / rect.height) * canvas.height;
  const pad = 28;
  const usableW = canvas.width - pad * 2;
  const usableH = canvas.height - pad * 2;
  const b = latestSnapshot.bounds;
  const lon = b.minLon + ((relX - pad) / usableW) * (b.maxLon - b.minLon);
  const lat = b.maxLat - ((relY - pad) / usableH) * (b.maxLat - b.minLat);

  return {
    lat: Math.max(b.minLat, Math.min(b.maxLat, lat)),
    lon: Math.max(b.minLon, Math.min(b.maxLon, lon)),
  };
}

function renderMap() {
  if (!latestSnapshot) return;
  const palette = getCanvasPalette();
  const { width, height } = canvas;
  const b = latestSnapshot.bounds;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle lat/lon coordinate grid
  ctx.strokeStyle = palette.grid;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 8; i++) {
    const lon = b.minLon + (i / 8) * (b.maxLon - b.minLon);
    const pTop = geoToCanvas(b.maxLat, lon, b, width, height);
    const pBot = geoToCanvas(b.minLat, lon, b, width, height);
    ctx.beginPath();
    ctx.moveTo(pTop.x, pTop.y);
    ctx.lineTo(pBot.x, pBot.y);
    ctx.stroke();
  }
  for (let i = 0; i <= 6; i++) {
    const lat = b.minLat + (i / 6) * (b.maxLat - b.minLat);
    const pLeft = geoToCanvas(lat, b.minLon, b, width, height);
    const pRight = geoToCanvas(lat, b.maxLon, b, width, height);
    ctx.beginPath();
    ctx.moveTo(pLeft.x, pLeft.y);
    ctx.lineTo(pRight.x, pRight.y);
    ctx.stroke();
  }

  // Lake Ontario shoreline backdrop
  ctx.beginPath();
  LAKE_ONTARIO_SHORE.forEach((pt, idx) => {
    const p = geoToCanvas(pt.lat, pt.lon, b, width, height);
    if (idx === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  });
  ctx.closePath();
  ctx.fillStyle = palette.water;
  ctx.fill();
  ctx.strokeStyle = palette.waterStroke;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Iconic Toronto arterial corridors (Yonge St & Bloor-Danforth)
  ctx.strokeStyle = palette.roadMajor;
  ctx.lineWidth = 1.25;
  const yongeS = geoToCanvas(43.640, -79.376, b, width, height);
  const yongeN = geoToCanvas(43.758, -79.413, b, width, height);
  ctx.beginPath();
  ctx.moveTo(yongeS.x, yongeS.y);
  ctx.lineTo(yongeN.x, yongeN.y);
  ctx.stroke();

  const bloorW = geoToCanvas(43.649, -79.488, b, width, height);
  const bloorE = geoToCanvas(43.688, -79.295, b, width, height);
  ctx.beginPath();
  ctx.moveTo(bloorW.x, bloorW.y);
  ctx.lineTo(bloorE.x, bloorE.y);
  ctx.stroke();

  // 1. Geohash-6 surge heatmap polygons
  const zones = latestSnapshot.surgeZones || [];
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (z.multiplier <= 1.05) continue;
    const nw = geoToCanvas(z.bounds.maxLat, z.bounds.minLon, b, width, height);
    const se = geoToCanvas(z.bounds.minLat, z.bounds.maxLon, b, width, height);
    const rectW = Math.max(2, se.x - nw.x);
    const rectH = Math.max(2, se.y - nw.y);

    const intensity = Math.min(1, (z.multiplier - 1.0) / 1.8);
    ctx.fillStyle = `rgba(244, 63, 94, ${(0.12 + intensity * 0.34).toFixed(3)})`;
    ctx.strokeStyle = `rgba(244, 63, 94, ${(0.28 + intensity * 0.48).toFixed(3)})`;
    ctx.lineWidth = 1;
    ctx.fillRect(nw.x, nw.y, rectW, rectH);
    ctx.strokeRect(nw.x, nw.y, rectW, rectH);

    if (z.multiplier >= 1.35) {
      const center = geoToCanvas(z.center.lat, z.center.lon, b, width, height);
      ctx.font = '700 10px ui-monospace, monospace';
      ctx.fillStyle = palette.badgeText;
      ctx.textAlign = 'center';
      ctx.fillText(`${z.multiplier.toFixed(1)}x`, center.x, center.y + 3);
    }
  }

  // Map drivers by ID for dispatch route lines
  const driverMap = new Map();
  for (const d of latestSnapshot.drivers) {
    driverMap.set(d.id, d);
  }

  // 2. Active pickup & trip lines
  for (const ride of latestSnapshot.rides) {
    if (ride.status === 'matched' && ride.driverId) {
      const drv = driverMap.get(ride.driverId);
      if (drv) {
        const p1 = geoToCanvas(drv.lat, drv.lon, b, width, height);
        const p2 = geoToCanvas(ride.pickup.lat, ride.pickup.lon, b, width, height);
        ctx.save();
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = palette.pickupLine;
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
        ctx.restore();
      }
    } else if (ride.status === 'in_progress' && ride.driverId) {
      const drv = driverMap.get(ride.driverId);
      if (drv) {
        const p1 = geoToCanvas(drv.lat, drv.lon, b, width, height);
        const p2 = geoToCanvas(ride.dropoff.lat, ride.dropoff.lon, b, width, height);
        ctx.strokeStyle = palette.tripLine;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();

        // Dropoff destination diamond
        ctx.fillStyle = palette.tripLine;
        ctx.beginPath();
        ctx.arc(p2.x, p2.y, 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // 3. Landmarks
  ctx.font = '600 10.5px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'left';
  for (const lm of latestSnapshot.landmarks) {
    const p = geoToCanvas(lm.lat, lm.lon, b, width, height);
    ctx.fillStyle = palette.landmarkDot;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = palette.landmarkText;
    ctx.fillText(lm.shortName, p.x + 5, p.y + 3);
  }

  // 4. Waiting / matched riders
  const pulse = (Math.sin(performance.now() / 220) + 1) * 0.5;
  for (const ride of latestSnapshot.rides) {
    if (ride.status !== 'waiting' && ride.status !== 'matched') continue;
    const p = geoToCanvas(ride.pickup.lat, ride.pickup.lon, b, width, height);
    if (ride.status === 'waiting') {
      ctx.strokeStyle = `rgba(244, 63, 94, ${(0.25 + pulse * 0.55).toFixed(2)})`;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 5.5 + pulse * 4.5, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = palette.riderWaiting;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 4.2, 0, Math.PI * 2);
    ctx.fill();
  }

  // 5. Drivers
  for (const drv of latestSnapshot.drivers) {
    const p = geoToCanvas(drv.lat, drv.lon, b, width, height);
    const fill =
      drv.status === 'idle'
        ? palette.driverIdle
        : drv.status === 'en_route'
          ? palette.driverEnRoute
          : palette.driverOnTrip;

    if (drv.tier !== 'standard') {
      ctx.strokeStyle = drv.tier === 'ev' ? '#10b981' : '#8b5cf6';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 6.2, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3.8, 0, Math.PI * 2);
    ctx.fill();
  }
}

function updateUI(snapshot) {
  latestSnapshot = snapshot;
  const m = snapshot.metrics;

  // KPIs
  kpiFleet.textContent = `${m.idleDrivers} / ${m.totalDrivers}`;
  kpiFleetMeta.textContent = `${m.enRouteDrivers} en-route · ${m.onTripDrivers} on-trip`;

  kpiEta.textContent = m.avgPickupEtaMin > 0 ? `${m.avgPickupEtaMin.toFixed(2)} min` : '—';
  kpiEtaMeta.textContent = `Strategy: ${snapshot.strategy} (${m.lastMatchComputeMs.toFixed(2)} ms)`;

  kpiSurge.textContent = `${m.peakSurgeMultiplier.toFixed(2)}×`;
  kpiSurgeMeta.textContent = `${m.activeSurgeZones} elevated Geohash-6 zones`;

  kpiCompleted.textContent = String(m.completedTrips);
  kpiRevenue.textContent = `Gross fare: $${m.totalRevenueCad.toFixed(2)} CAD`;

  kpiQtMeta.textContent = `Depth ${m.quadtreeDepth} · ${m.quadtreeNodes} nodes`;

  // Strategy & pause sync
  const isGreedy = snapshot.strategy === 'greedy';
  btnGreedy.classList.toggle('is-active', isGreedy);
  btnGreedy.setAttribute('aria-pressed', String(isGreedy));
  btnOptimal.classList.toggle('is-active', !isGreedy);
  btnOptimal.setAttribute('aria-pressed', String(!isGreedy));

  btnPause.textContent = snapshot.paused ? 'Resume' : 'Pause';
  demandSlider.value = String(snapshot.demandRatePerMin);
  demandValue.textContent = `${snapshot.demandRatePerMin} req/min`;

  renderRidesTable(snapshot);
  renderSurgeTable(snapshot);
  renderMap();
}

function createTextCell(tag, text, className) {
  const el = document.createElement(tag);
  if (tag === 'th') el.setAttribute('scope', 'row');
  if (className) el.className = className;
  el.textContent = text;
  return el;
}

function renderRidesTable(snapshot) {
  const combined = [...snapshot.rides, ...snapshot.recentCompletions].slice(0, 18);
  ridesCountBadge.textContent = `${snapshot.rides.length} active · ${snapshot.metrics.completedTrips} done`;

  const frag = document.createDocumentFragment();
  for (const ride of combined) {
    const tr = document.createElement('tr');
    tr.appendChild(createTextCell('th', ride.id));
    tr.appendChild(createTextCell('td', ride.tier.toUpperCase()));

    const statusTd = document.createElement('td');
    const chip = document.createElement('span');
    chip.className = `status-chip status-${ride.status}`;
    chip.textContent = ride.status.replace('_', ' ');
    statusTd.appendChild(chip);
    tr.appendChild(statusTd);

    tr.appendChild(createTextCell('td', ride.pickupGeohash));
    tr.appendChild(
      createTextCell(
        'td',
        ride.pickupEtaMin !== null ? `${ride.pickupEtaMin.toFixed(1)} min` : 'Pending',
      ),
    );
    tr.appendChild(createTextCell('td', `${ride.surgeMultiplier.toFixed(2)}×`));
    tr.appendChild(createTextCell('td', `$${ride.estimatedFareCad.toFixed(2)}`));
    frag.appendChild(tr);
  }

  ridesTableBody.replaceChildren(frag);
}

function renderSurgeTable(snapshot) {
  const zones = snapshot.surgeZones.slice(0, 16);
  surgeCountBadge.textContent = `${snapshot.surgeZones.length} active zones`;

  const frag = document.createDocumentFragment();
  for (const z of zones) {
    const tr = document.createElement('tr');
    tr.appendChild(createTextCell('th', z.geohash));
    tr.appendChild(createTextCell('td', `${z.supply} (${z.smoothedSupply.toFixed(1)})`));
    tr.appendChild(createTextCell('td', `${z.demand.toFixed(1)} (${z.smoothedDemand.toFixed(1)})`));
    tr.appendChild(createTextCell('td', `${z.multiplier.toFixed(2)}×`));

    const levelTd = document.createElement('td');
    const chip = document.createElement('span');
    chip.className = `status-chip status-${z.level}`;
    chip.textContent = z.level;
    levelTd.appendChild(chip);
    tr.appendChild(levelTd);

    frag.appendChild(tr);
  }

  surgeTableBody.replaceChildren(frag);
}

function showFareEstimate(estimate) {
  const b = estimate.breakdown;
  document.getElementById('fare-dist').textContent =
    `${estimate.estimatedRoadDistanceKm.toFixed(2)} km · ${estimate.estimatedDurationMin.toFixed(0)} min` +
    (estimate.estimatedPickupEtaMin !== null
      ? ` (ETA ${estimate.estimatedPickupEtaMin.toFixed(1)}m)`
      : '');
  document.getElementById('fare-surge').textContent =
    `${estimate.pickupGeohash} · ${estimate.surgeMultiplier.toFixed(2)}× (${estimate.surgeLevel})`;
  document.getElementById('fare-base').textContent =
    `$${(b.baseFare + b.distanceCharge + b.timeCharge + b.tierAdjustment + b.minimumFareAdjustment).toFixed(2)}`;
  document.getElementById('fare-fees').textContent =
    `+$${b.surgeCharge.toFixed(2)} surge · $${b.bookingFee.toFixed(2)} fee`;
  document.getElementById('fare-hst').textContent = `$${b.hstAmount.toFixed(2)}`;
  document.getElementById('fare-total').textContent = `$${b.total.toFixed(2)} CAD`;
}

async function fetchFareEstimate(pickup, dropoff, tier) {
  const res = await fetch('/api/rides/estimate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pickup, dropoff, tier }),
  });
  if (!res.ok) return;
  const estimate = await res.json();
  showFareEstimate(estimate);
}

async function sendConfig(payload) {
  const res = await fetch('/api/sim/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    const json = await res.json();
    if (json.state) updateUI(json.state);
  }
}

function setConnectionState(state, label) {
  connectionPill.classList.remove('is-live', 'is-error');
  if (state === 'live') connectionPill.classList.add('is-live');
  if (state === 'error') connectionPill.classList.add('is-error');
  connectionLabel.textContent = label;
}

function connectWebSocket() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${proto}//${window.location.host}/ws`);

  socket.addEventListener('open', () => {
    setConnectionState('live', 'Live WS · 400ms');
  });

  socket.addEventListener('message', (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'snapshot' && msg.data) {
        updateUI(msg.data);
      }
    } catch {
      // Ignore malformed frame
    }
  });

  socket.addEventListener('close', () => {
    setConnectionState('error', 'Reconnecting…');
    reconnectTimer = setTimeout(connectWebSocket, 1500);
  });

  socket.addEventListener('error', () => {
    setConnectionState('error', 'WS Error');
  });
}

// Event Handlers
darkModeQuery.addEventListener('change', (e) => {
  isDarkMode = e.matches;
  renderMap();
});

btnGreedy.addEventListener('click', () => void sendConfig({ strategy: 'greedy' }));
btnOptimal.addEventListener('click', () => void sendConfig({ strategy: 'batch_optimal' }));
btnPause.addEventListener('click', () => {
  const nextPaused = latestSnapshot ? !latestSnapshot.paused : true;
  void sendConfig({ paused: nextPaused });
});
btnSurge.addEventListener('click', async () => {
  btnSurge.disabled = true;
  try {
    await sendConfig({ triggerSurge: true });
    spawnFeedback.hidden = false;
    spawnFeedback.textContent =
      'Surge event triggered around Scotiabank Arena / Union Station — 14 ride requests injected and Geohash-6 heatmap updated.';
  } finally {
    btnSurge.disabled = false;
  }
});
btnReset.addEventListener('click', () => void sendConfig({ reset: true }));

demandSlider.addEventListener('input', () => {
  demandValue.textContent = `${demandSlider.value} req/min`;
});
demandSlider.addEventListener('change', () => {
  void sendConfig({ demandRate: Number(demandSlider.value) });
});

btnEstimate.addEventListener('click', () => {
  const preset = ROUTE_PRESETS[routePreset.value];
  if (preset) {
    void fetchFareEstimate(preset.pickup, preset.dropoff, tierSelect.value);
  }
});

canvas.addEventListener('mousemove', (e) => {
  const pt = canvasToGeo(e.clientX, e.clientY);
  if (!pt) return;
  const gh = clientEncodeGeohash(pt.lat, pt.lon, 6);
  cursorReadout.textContent = `Lat ${pt.lat.toFixed(4)} · Lon ${pt.lon.toFixed(4)} · Geohash-6: ${gh}`;
});

canvas.addEventListener('click', async (e) => {
  const pt = canvasToGeo(e.clientX, e.clientY);
  if (!pt) return;

  const tier = tierSelect.value;
  const res = await fetch('/api/rides/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pickup: pt, tier }),
  });

  if (!res.ok) return;
  const result = await res.json();
  showFareEstimate(result.fareEstimate);

  spawnFeedback.hidden = false;
  const statusText = result.matched
    ? `Matched to ${result.ride.driverId} (ETA ${result.ride.pickupEtaMin?.toFixed(1)} min)`
    : 'Queued for next available driver';
  spawnFeedback.textContent =
    `Spawned ${result.ride.id} (${tier.toUpperCase()}) at ${result.ride.pickupGeohash} · ${statusText} · Est. $${result.fareEstimate.breakdown.total.toFixed(2)} CAD (${result.fareEstimate.surgeMultiplier.toFixed(2)}× surge)`;
});

btnCompare.addEventListener('click', async () => {
  btnCompare.disabled = true;
  btnCompare.textContent = 'Solving Hungarian Matrix…';
  try {
    const res = await fetch('/api/dispatch/compare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riderCount: 40, driverCount: 52 }),
    });
    if (!res.ok) return;
    const data = await res.json();
    const out = document.getElementById('compare-output');
    out.hidden = false;

    document.getElementById('cmp-greedy-eta').textContent = `${data.greedy.avgEtaMin.toFixed(2)} min`;
    document.getElementById('cmp-optimal-eta').textContent = `${data.batchOptimal.avgEtaMin.toFixed(2)} min`;
    document.getElementById('cmp-eta-savings').textContent =
      `${data.savings.avgEtaSavingsPct >= 0 ? '-' : '+'}${Math.abs(data.savings.avgEtaSavingsPct).toFixed(1)}%`;
    document.getElementById('cmp-dist-savings').textContent =
      `${data.savings.pickupKmSaved.toFixed(2)} km (${data.savings.pickupKmSavingsPct.toFixed(1)}%)`;
    document.getElementById('cmp-meta-note').textContent =
      `Batch: ${data.riderCount} riders × ${data.driverCount} drivers · Max ETA: ${data.greedy.maxEtaMin.toFixed(1)}m → ${data.batchOptimal.maxEtaMin.toFixed(1)}m · Solved in ${data.batchOptimal.computeTimeMs.toFixed(2)} ms.`;
  } finally {
    btnCompare.disabled = false;
    btnCompare.textContent = 'Run Greedy vs Hungarian Comparison';
  }
});

btnSpatialBench.addEventListener('click', async () => {
  btnSpatialBench.disabled = true;
  btnSpatialBench.textContent = 'Benchmarking 1k–25k…';
  try {
    const res = await fetch('/api/benchmarks/spatial', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverCounts: [1000, 5000, 10000, 25000], queriesPerScale: 80, k: 5 }),
    });
    if (!res.ok) return;
    const report = await res.json();

    const out = document.getElementById('spatial-output');
    out.hidden = false;
    const tbody = document.getElementById('bench-table-body');
    const frag = document.createDocumentFragment();

    for (const row of report.results) {
      const tr = document.createElement('tr');
      tr.appendChild(createTextCell('th', row.driverCount.toLocaleString('en-US')));
      tr.appendChild(createTextCell('td', `${row.quadtreeAvgMs.toFixed(3)} ms`));
      tr.appendChild(createTextCell('td', `${row.bruteForceAvgMs.toFixed(3)} ms`));
      tr.appendChild(createTextCell('td', `${row.speedupFactor.toFixed(1)}×`));
      frag.appendChild(tr);
    }

    tbody.replaceChildren(frag);
    const maxEntry = report.results[report.results.length - 1];
    if (maxEntry) {
      kpiSpeedup.textContent = `${maxEntry.speedupFactor.toFixed(1)}×`;
    }
  } finally {
    btnSpatialBench.disabled = false;
    btnSpatialBench.textContent = 'Run Spatial Index Benchmark';
  }
});

// Subtle animation loop for waiting rider pulse beacons
function animatePulse() {
  if (latestSnapshot && latestSnapshot.metrics.waitingRides > 0) {
    renderMap();
  }
  animFrameId = requestAnimationFrame(animatePulse);
}

// Initial bootstrap
(async function init() {
  try {
    const res = await fetch('/api/state');
    if (res.ok) {
      updateUI(await res.json());
    }
  } catch {
    // WebSocket will populate on connect
  }

  const initialPreset = ROUTE_PRESETS[routePreset.value];
  if (initialPreset) {
    void fetchFareEstimate(initialPreset.pickup, initialPreset.dropoff, tierSelect.value);
  }

  connectWebSocket();
  animFrameId = requestAnimationFrame(animatePulse);
})();

window.addEventListener('beforeunload', () => {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (animFrameId) cancelAnimationFrame(animFrameId);
  if (socket) socket.close();
});
