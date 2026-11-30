import { performance } from 'node:perf_hooks';
import type {
  BoundingBox,
  Coordinates,
  GeoPoint,
  GeoSearchResult,
  SpatialBenchmarkEntry,
  SpatialBenchmarkReport,
} from '../types.js';
import { haversineDistanceKm } from './haversine.js';
import { GeoQuadtree } from './quadtree.js';

export const GTA_BENCHMARK_BOUNDS: BoundingBox = {
  minLat: 43.58,
  maxLat: 43.82,
  minLon: -79.62,
  maxLon: -79.18,
};

/**
 * Deterministic Mulberry32 PRNG for reproducible spatial benchmarks.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Linear O(N) brute-force k-Nearest-Neighbors baseline for parity verification
 * and latency benchmarking against GeoQuadtree.
 */
export function bruteForceKNearest<T extends GeoPoint>(
  items: readonly T[],
  lat: number,
  lon: number,
  k: number,
  maxRadiusKm = Infinity,
  predicate?: (item: T) => boolean,
): GeoSearchResult<T>[] {
  if (k <= 0 || items.length === 0 || maxRadiusKm < 0) {
    return [];
  }

  const origin: Coordinates = { lat, lon };
  const matches: GeoSearchResult<T>[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (predicate && !predicate(item)) {
      continue;
    }
    const distanceKm = haversineDistanceKm(origin, item);
    if (distanceKm <= maxRadiusKm) {
      matches.push({ item, distanceKm });
    }
  }

  matches.sort((a, b) => {
    if (a.distanceKm !== b.distanceKm) {
      return a.distanceKm - b.distanceKm;
    }
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });

  return matches.slice(0, k);
}

export interface SpatialBenchmarkOptions {
  driverCounts?: number[];
  queriesPerScale?: number;
  k?: number;
  seed?: number;
  bounds?: BoundingBox;
}

function generateSyntheticPoints(
  count: number,
  bounds: BoundingBox,
  rng: () => number,
): GeoPoint[] {
  // Realistic city distribution: 45% clustered near Toronto downtown core, 55% metro-wide.
  const coreLat = 43.6532;
  const coreLon = -79.3832;
  const latSpan = bounds.maxLat - bounds.minLat;
  const lonSpan = bounds.maxLon - bounds.minLon;

  const points: GeoPoint[] = new Array(count);
  for (let i = 0; i < count; i++) {
    let lat: number;
    let lon: number;
    if (rng() < 0.45) {
      // Box-Muller approximate Gaussian cluster around downtown core.
      const u1 = Math.max(1e-7, rng());
      const u2 = rng();
      const mag = Math.sqrt(-2 * Math.log(u1));
      const z0 = mag * Math.cos(2 * Math.PI * u2);
      const z1 = mag * Math.sin(2 * Math.PI * u2);
      lat = Math.min(bounds.maxLat, Math.max(bounds.minLat, coreLat + z0 * 0.025));
      lon = Math.min(bounds.maxLon, Math.max(bounds.minLon, coreLon + z1 * 0.035));
    } else {
      lat = bounds.minLat + rng() * latSpan;
      lon = bounds.minLon + rng() * lonSpan;
    }

    points[i] = {
      id: `drv-${i.toString().padStart(5, '0')}`,
      lat,
      lon,
    };
  }
  return points;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

/**
 * Runs reproducible Quadtree vs Brute-Force O(N) k-NN latency benchmarks
 * across multiple fleet scales (default: 1k, 5k, 10k, 25k drivers) and
 * verifies 100% result parity on sample queries.
 */
export function runSpatialBenchmark(
  options: SpatialBenchmarkOptions = {},
): SpatialBenchmarkReport {
  const driverCounts = options.driverCounts ?? [1000, 5000, 10000, 25000];
  const queriesPerScale = options.queriesPerScale ?? 100;
  const k = options.k ?? 5;
  const seed = options.seed ?? 20260401;
  const bounds = options.bounds ?? GTA_BENCHMARK_BOUNDS;

  const results: SpatialBenchmarkEntry[] = [];

  for (let s = 0; s < driverCounts.length; s++) {
    const driverCount = driverCounts[s]!;
    const rng = createSeededRng(seed + s * 9973);
    const points = generateSyntheticPoints(driverCount, bounds, rng);
    const queries = generateSyntheticPoints(queriesPerScale, bounds, rng);

    const buildStart = performance.now();
    const quadtree = new GeoQuadtree<GeoPoint>({ bounds, capacity: 16, maxDepth: 18 });
    for (let i = 0; i < points.length; i++) {
      quadtree.insert(points[i]!);
    }
    const quadtreeBuildMs = performance.now() - buildStart;

    // Warm up V8 JIT thoroughly before timing queries.
    const warmupCount = s === 0 ? Math.min(80, queries.length) : Math.min(15, queries.length);
    for (let i = 0; i < warmupCount; i++) {
      const q = queries[i]!;
      quadtree.kNearest(q.lat, q.lon, k);
      bruteForceKNearest(points, q.lat, q.lon, k);
    }

    const quadLatencies: number[] = new Array(queries.length);
    const bruteLatencies: number[] = new Array(queries.length);
    let parityVerified = true;

    for (let i = 0; i < queries.length; i++) {
      const q = queries[i]!;

      const t0 = performance.now();
      const qRes = quadtree.kNearest(q.lat, q.lon, k);
      quadLatencies[i] = performance.now() - t0;

      const t1 = performance.now();
      const bRes = bruteForceKNearest(points, q.lat, q.lon, k);
      bruteLatencies[i] = performance.now() - t1;

      if (i < 15) {
        if (qRes.length !== bRes.length) {
          parityVerified = false;
        } else {
          for (let j = 0; j < qRes.length; j++) {
            if (qRes[j]!.item.id !== bRes[j]!.item.id) {
              parityVerified = false;
              break;
            }
          }
        }
      }
    }

    const quadTotalMs = quadLatencies.reduce((acc, v) => acc + v, 0);
    const bruteTotalMs = bruteLatencies.reduce((acc, v) => acc + v, 0);
    const quadAvgMs = quadTotalMs / queries.length;
    const bruteAvgMs = bruteTotalMs / queries.length;

    const quadSorted = [...quadLatencies].sort((a, b) => a - b);
    const bruteSorted = [...bruteLatencies].sort((a, b) => a - b);

    results.push({
      driverCount,
      queries: queries.length,
      k,
      quadtreeBuildMs: Number(quadtreeBuildMs.toFixed(3)),
      quadtreeAvgMs: Number(quadAvgMs.toFixed(4)),
      quadtreeP95Ms: Number(percentile(quadSorted, 95).toFixed(4)),
      quadtreeQps: Math.round(1000 / Math.max(quadAvgMs, 1e-6)),
      bruteForceAvgMs: Number(bruteAvgMs.toFixed(4)),
      bruteForceP95Ms: Number(percentile(bruteSorted, 95).toFixed(4)),
      bruteForceQps: Math.round(1000 / Math.max(bruteAvgMs, 1e-6)),
      speedupFactor: Number((bruteAvgMs / Math.max(quadAvgMs, 1e-6)).toFixed(2)),
      parityVerified,
    });
  }

  return {
    timestamp: new Date().toISOString(),
    seed,
    k,
    queriesPerScale,
    results,
  };
}
