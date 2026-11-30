# GeoDispatch

[![CI](https://github.com/amirabuhajer/geodispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/amirabuhajer/geodispatch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7%20Strict%20ESM-3178C6.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20%20%7C%2022-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/Tests-36%20Passing-brightgreen.svg)](#testing)

**GeoDispatch** is a real-time geospatial ride-matching engine and live Greater Toronto Area (GTA) dispatch simulator built in **strict TypeScript** — implementing spatial Quadtree indexing, Base32 Geohash, Hungarian bipartite matching, and dynamic surge pricing from scratch.

## Why I Built This

During my co-op at **PocketRide**, I worked on automated ride-matching and fare estimation using real-time GPS data. After shipping those features, I kept wondering how much faster spatial indexing actually gets at city scale and how much pickup wait time you can save when you batch-match riders optimally instead of greedily grabbing the closest car one by one. I built GeoDispatch from scratch—no third-party geo or optimization libraries—so I could benchmark Quadtree KNN against linear scans and watch greedy vs. Hungarian matching play out live on a Toronto map.

---

## Key Engineering Highlights

| Subsystem | From-Scratch Implementation | Why It Matters |
| :--- | :--- | :--- |
| **Spherical Geometry** | [`src/geo/haversine.ts`](./src/geo/haversine.ts) | Numerically clamped Haversine distance, forward azimuth, spherical projection, exact enclosing bounding boxes, and an exact meridian geodesic lower bound for branch-and-bound pruning. |
| **Base32 Geohash** | [`src/geo/geohash.ts`](./src/geo/geohash.ts) | Bit-interleaved WGS84 `encode`, `decode`, `decodeBounds`, and all 8 surrounding `neighbors` using border/parity lookup tables. |
| **Spatial Quadtree Index** | [`src/geo/quadtree.ts`](./src/geo/quadtree.ts) | Dynamic 2D Quadtree with $O(1)$ in-cell vehicle updates, hysteresis subtree collapse, exact geodesic `queryRadius`, and binary min-heap best-first `kNearest` delivering **up to 484× speedup** over linear scans at 25,000 drivers. |
| **Hungarian Assignment** | [`src/dispatch/hungarian.ts`](./src/dispatch/hungarian.ts) | $O(\min(R, C)^2 \cdot \max(R, C))$ Kuhn-Munkres shortest-augmenting-path solver supporting rectangular matrices ($R \neq C$) and prohibited (`Infinity`) edges while maximizing valid match cardinality first. |
| **Switchable Ride Matcher** | [`src/dispatch/matcher.ts`](./src/dispatch/matcher.ts) | Live toggling and head-to-head benchmarking between **FIFO Greedy KNN** and **Hungarian Batch-Optimal** matching combining pickup ETA, driver rating, and vehicle tier (`standard`, `ev`, `xl`). |
| **Dynamic Surge & Ontario Fares** | [`src/pricing/surge.ts`](./src/pricing/surge.ts) | Geohash precision-6 supply/demand bucketing with 8-neighbor spatial smoothing (`1.0×`–`3.0×`), event spikes, and transparent CAD fare quotes including **13% Ontario HST**. |
| **Live City Dashboard** | [`public/`](./public) | Zero-dependency HTML5 Canvas Toronto dispatch map streamed over WebSocket (`/ws` every 400 ms), click-to-spawn ride requests, live algorithm benchmark lab, automatic light/dark mode (`light-dark()` + `prefers-color-scheme`), and accessible container-query tables. |

---

## System Architecture

```mermaid
flowchart LR
    subgraph Sim["Toronto City Simulator (src/sim/simulator.ts)"]
        Fleet["Moving Fleet (60–200 Drivers)"]
        Riders["Stochastic & Click-Spawned Requests"]
    end

    subgraph Geo["Spatial Core (src/geo/)"]
        QT["GeoQuadtree Index (O(1) In-Cell Updates & Min-Heap k-NN)"]
        GH["Base32 Geohash-6 Encoder & 8-Neighbor Lookup"]
    end

    subgraph Engine["Dispatch & Pricing (src/dispatch/ & src/pricing/)"]
        Matcher["RideMatcher: Greedy KNN vs. Hungarian Optimal"]
        Surge["SurgePricingEngine: Neighbor-Smoothed Multiplier & 13% HST Quotes"]
    end

    subgraph API["Transport Layer (src/server.ts)"]
        REST["Express REST API (/api/*)"]
        WS["WebSocket Broadcaster (/ws @ 400ms)"]
    end

    UI["Interactive Canvas Dashboard & Benchmark Lab (public/)"]

    Fleet -->|Position updates| QT
    Fleet -->|Idle supply| GH
    Riders -->|Pickup demand| GH
    Riders -->|Waiting batch| Matcher
    QT -->|Top-K idle candidates| Matcher
    GH -->|Smoothed zone ratios| Surge
    Matcher -->|Assignments & ETA telemetry| Sim
    Surge -->|Live multipliers & CAD quotes| Sim
    Sim --> REST
    Sim --> WS
    REST <--> UI
    WS -->|Live snapshots| UI
```

---

## Measured Benchmarks

All benchmarks below were captured directly via `npm run bench` on Node.js v22.20.0 (Apple Silicon, deterministic PRNG seed `20260401`). Every Quadtree benchmark run verifies **100% exact k-NN parity** against the linear brute-force baseline.

### 1. Spatial Quadtree vs. Brute-Force $O(N)$ k-NN (`k = 5`, 150 queries/scale)

| Fleet Size (Drivers) | Quadtree Build | Quadtree Avg | Quadtree P95 | Brute-Force Avg | Speedup | Exact Parity |
| ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **1,000** | 0.95 ms | 0.0107 ms | 0.0197 ms | 0.1415 ms | **13.19×** | PASS |
| **5,000** | 1.87 ms | 0.0071 ms | 0.0208 ms | 0.9135 ms | **128.08×** | PASS |
| **10,000** | 2.31 ms | 0.0086 ms | 0.0141 ms | 1.8142 ms | **211.84×** | PASS |
| **25,000** | 6.02 ms | **0.0121 ms** | **0.0170 ms** | 5.8662 ms | **484.42×** | PASS |

> **Why is Quadtree pruning 100% exact on a sphere?**  
> On a curved Earth, clamping latitude to a bounding box does not always yield the true minimum geodesic distance to a meridian at high/mid latitudes (like Toronto at 43.65°N). `minDistanceToBoxKm` in [`src/geo/haversine.ts`](./src/geo/haversine.ts) evaluates the exact spherical meridian extremum $\varphi^* = \operatorname{atan2}(\tan \varphi_0, \cos \Delta\lambda)$ clamped to the box, guaranteeing a strict geodesic lower bound so branch-and-bound pruning never drops a true nearest neighbor.

### 2. Greedy FIFO vs. Hungarian (Kuhn-Munkres) Batch-Optimal Dispatch (12-trial average)

| Toronto Rush Scenario | Greedy Avg ETA | Hungarian Avg ETA | Avg ETA Saved | Max ETA Saved | Fleet Distance Saved | Solve Latency |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Balanced Burst (20×30)** | 6.25 min | 5.80 min | **7.2%** | **9.0%** | 2.9% | 0.44 ms |
| **Peak Rush (40×50)** | 5.20 min | 4.68 min | **10.1%** | **11.0%** | 4.0% | 0.55 ms |
| **Tight Supply (50×55)** | 5.37 min | 4.90 min | **8.7%** | **12.4%** | 3.5% | 0.52 ms |
| **Downtown Event (60×75)** | 4.93 min | 4.49 min | **9.0%** | **3.2%** | 4.8% | 0.60 ms |

---

## Quickstart

### Local Development
```bash
git clone https://github.com/amirabuhajer/geodispatch.git
cd geodispatch
npm install
npm run build
npm start
```

Open **http://localhost:3000** to explore the live Toronto dispatch map:
- **Click anywhere on the canvas** to spawn a ride request (`Standard`, `EV`, or `XL`), receive an instant Ontario fare breakdown (including surge and 13% HST), and watch the nearest/optimal driver dispatch to pick up the rider.
- Toggle **Greedy KNN** vs. **Hungarian Optimal** dispatch in real time.
- Click **Trigger Surge Event** to inject a 14-rider rush around Scotiabank Arena / Union Station and watch Geohash-6 neighbor smoothing ripple across the heatmap.
- Run live **Greedy vs. Hungarian Comparisons** and **1k–25k Spatial Index Benchmarks** directly from the UI.

### Docker & Docker Compose
```bash
docker compose up --build
```
Or build and run the multi-stage Alpine image directly:
```bash
docker build -t geodispatch .
docker run --rm -p 3000:3000 geodispatch
```

---

## REST & WebSocket API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Service health check, uptime, active strategy, and fleet count. |
| `GET` | `/api/state` | Full current snapshot of drivers, rides, Geohash-6 surge zones, and KPIs. |
| `POST` | `/api/rides/estimate` | Computes Ontario CAD fare quote (base, km, min, tier, surge, booking fee, 13% HST) and nearest idle driver ETA. |
| `POST` | `/api/rides/request` | Spawns a live ride request into the simulator and dispatches immediately. |
| `POST` | `/api/dispatch/compare` | Runs head-to-head Greedy vs. Hungarian batch comparison on $N$ riders × $M$ drivers and returns ETA/distance savings %. |
| `POST` | `/api/benchmarks/spatial` | Runs live Quadtree vs. Brute-Force $O(N)$ k-NN benchmark across configurable fleet sizes. |
| `POST` | `/api/sim/config` | Switches `strategy` (`greedy` \| `batch_optimal`), toggles `paused`, adjusts `demandRate`, triggers a surge event (`triggerSurge: true`), or resets (`reset: true`). |
| `WS` | `/ws` | Streams live JSON simulation snapshots (`{ "type": "snapshot", "data": ... }`) every ~400 ms. |

### Example Requests

```bash
# 1. Estimate a Union Station -> Yorkville EV fare (CAD incl. 13% HST)
curl -s -X POST http://localhost:3000/api/rides/estimate \
  -H 'Content-Type: application/json' \
  -d '{
    "pickup": { "lat": 43.6453, "lon": -79.3806 },
    "dropoff": { "lat": 43.6709, "lon": -79.3933 },
    "tier": "ev"
  }' | jq

# 2. Run a Greedy vs. Hungarian dispatch comparison (40 riders x 50 drivers)
curl -s -X POST http://localhost:3000/api/dispatch/compare \
  -H 'Content-Type: application/json' \
  -d '{ "riderCount": 40, "driverCount": 50, "seed": 2026 }' | jq '.savings'

# 3. Trigger a live surge event and switch strategy
curl -s -X POST http://localhost:3000/api/sim/config \
  -H 'Content-Type: application/json' \
  -d '{ "strategy": "batch_optimal", "triggerSurge": true }' | jq '.surgeEvent'
```

---

## Testing

GeoDispatch uses Node.js's built-in `node:test` and `node:assert/strict` runner with zero external test framework overhead:

```bash
npm test       # Compiles strict TypeScript & runs all 36 tests (~230ms)
npm run bench  # Reproduces Spatial Quadtree & Hungarian dispatch benchmarks
```

Test coverage spans **7 suites / 36 tests**:
- [`tests/haversine.test.ts`](./tests/haversine.test.ts) — Geodesic accuracy, bearings, projection round-trips, spherical bbox enclosure, and randomized `minDistanceToBoxKm` lower-bound verification.
- [`tests/geohash.test.ts`](./tests/geohash.test.ts) — Canonical Base32 vectors (`ezs42`, Toronto, SF, London), global round-trip bounds, 8-neighbor geometry across border characters, and input validation.
- [`tests/quadtree.test.ts`](./tests/quadtree.test.ts) — Insert/update/relocate/collapse lifecycle and 100% exact `queryRadius` & `kNearest` (with and without predicates) parity against brute force across 2,000 points.
- [`tests/hungarian.test.ts`](./tests/hungarian.test.ts) — Greedy traps, rectangular $R < C$ and $R > C$ matrices, prohibited `Infinity` edges, negative costs, and exhaustive brute-force oracle verification across 25 randomized matrices.
- [`tests/matcher.test.ts`](./tests/matcher.test.ts) — Vehicle tier rules, spatial greedy trap savings, multi-scenario optimality guarantees, and pickup radius enforcement.
- [`tests/surge.test.ts`](./tests/surge.test.ts) — `[1.0x, 3.0x]` clamping, 8-neighbor border smoothing, manual event decay, minimum fare adjustments, and exact 13% Ontario HST accounting.
- [`tests/server.test.ts`](./tests/server.test.ts) — End-to-end HTTP REST and WebSocket (`/ws`) integration tests on an ephemeral server port.

---

## Project Structure

```text
geodispatch/
├── .github/workflows/ci.yml   # GitHub Actions CI (Node 20 & 22: build, test, bench)
├── Dockerfile                 # Multi-stage node:22-alpine production container
├── docker-compose.yml         # One-command containerized launch
├── public/                    # Interactive Toronto Canvas Dashboard (HTML/CSS/JS)
├── src/
│   ├── geo/
│   │   ├── haversine.ts       # Spherical geometry & exact meridian bbox lower bound
│   │   ├── geohash.ts         # From-scratch Base32 Geohash + 8 neighbors
│   │   ├── quadtree.ts        # Dynamic Spatial Quadtree + min-heap k-NN
│   │   └── benchmark.ts       # Seeded Quadtree vs. Brute-Force O(N) bench harness
│   ├── dispatch/
│   │   ├── hungarian.ts       # From-scratch Kuhn-Munkres min-cost bipartite solver
│   │   └── matcher.ts         # Switchable Greedy KNN & Hungarian Batch matcher
│   ├── pricing/
│   │   └── surge.ts           # Geohash-6 neighbor-smoothed surge & Ontario HST quotes
│   ├── sim/
│   │   └── simulator.ts       # Real-time GTA/Toronto fleet & demand simulator
│   ├── bench.ts               # CLI benchmark runner (`npm run bench`)
│   ├── server.ts              # Express REST API + WebSocket `/ws` server
│   ├── types.ts               # Strict domain types
│   └── index.ts               # Public library barrel exports
└── tests/                     # 7 suites / 36 automated tests (node:test)
```

---

## License

MIT © 2026 [Amir Abu Hajer](https://github.com/amirabuhajer)
