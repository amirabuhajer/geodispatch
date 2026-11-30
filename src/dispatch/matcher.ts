import { performance } from 'node:perf_hooks';
import type {
  DispatchAssignment,
  DispatchComparisonResult,
  DriverLocation,
  MatchingStrategy,
  RideRequest,
  StrategyMetrics,
  VehicleTier,
} from '../types.js';
import { haversineDistanceKm } from '../geo/haversine.js';
import { GeoQuadtree } from '../geo/quadtree.js';
import { solveMinCostAssignment } from './hungarian.js';

export interface MatcherConfig {
  /** Maximum straight-line pickup radius (km) allowed for matching. */
  maxPickupRadiusKm?: number;
  /** Default urban road speed (km/h) if a driver has no speed set. */
  defaultSpeedKmh?: number;
  /** Road tortuosity factor multiplying straight-line Haversine distance. */
  roadFactor?: number;
  /** Weight (in ETA-minute equivalents) applied per missing rating star below 5.0. */
  ratingPenaltyWeight?: number;
  /** Candidate pool size per rider queried from the Quadtree in batch mode. */
  candidatesPerRider?: number;
}

const DEFAULT_CONFIG: Required<MatcherConfig> = {
  maxPickupRadiusKm: 8.0,
  defaultSpeedKmh: 30,
  roadFactor: 1.25,
  ratingPenaltyWeight: 0.75,
  candidatesPerRider: 18,
};

/**
 * Checks whether a driver's vehicle tier can fulfill a rider's requested tier.
 * - `standard` riders can be served by `standard`, `ev`, or `xl` (with mild preference for exact match).
 * - `ev` riders strictly require an `ev` vehicle.
 * - `xl` riders strictly require an `xl` vehicle.
 */
export function isTierCompatible(requested: VehicleTier, driverTier: VehicleTier): boolean {
  if (requested === driverTier) {
    return true;
  }
  if (requested === 'standard') {
    return true;
  }
  return false;
}

function tierMismatchPenalty(requested: VehicleTier, driverTier: VehicleTier): number {
  if (requested === driverTier) {
    return 0;
  }
  if (requested === 'standard' && driverTier === 'ev') {
    return 0.15;
  }
  if (requested === 'standard' && driverTier === 'xl') {
    return 0.85;
  }
  return Infinity;
}

export class RideMatcher {
  private readonly config: Required<MatcherConfig>;

  constructor(config: MatcherConfig = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Computes pickup distance (km), pickup ETA (min), and composite assignment
   * cost combining ETA, driver rating bonus, and vehicle tier fit.
   */
  evaluatePair(
    request: Pick<RideRequest, 'pickup' | 'tier'>,
    driver: Pick<DriverLocation, 'lat' | 'lon' | 'tier' | 'rating' | 'speedKmh' | 'status'>,
  ): { distanceKm: number; etaMin: number; cost: number; exactTierMatch: boolean } {
    if (driver.status !== 'idle' || !isTierCompatible(request.tier, driver.tier)) {
      return {
        distanceKm: Infinity,
        etaMin: Infinity,
        cost: Infinity,
        exactTierMatch: false,
      };
    }

    const distanceKm = haversineDistanceKm(request.pickup, driver);
    if (distanceKm > this.config.maxPickupRadiusKm) {
      return {
        distanceKm,
        etaMin: Infinity,
        cost: Infinity,
        exactTierMatch: request.tier === driver.tier,
      };
    }

    const roadKm = distanceKm * this.config.roadFactor;
    const speedKmh = Math.max(12, driver.speedKmh || this.config.defaultSpeedKmh);
    const etaMin = (roadKm / speedKmh) * 60;
    const ratingPenalty = Math.max(0, 5.0 - driver.rating) * this.config.ratingPenaltyWeight;
    const tierPenalty = tierMismatchPenalty(request.tier, driver.tier);
    const cost = Math.max(0.01, etaMin + ratingPenalty + tierPenalty);

    return {
      distanceKm,
      etaMin,
      cost,
      exactTierMatch: request.tier === driver.tier,
    };
  }

  /**
   * Dispatches a batch of waiting ride requests using either `greedy` (fast FIFO
   * Quadtree KNN) or `batch_optimal` (Hungarian minimum-cost global matching).
   */
  match(
    requests: readonly RideRequest[],
    quadtree: GeoQuadtree<DriverLocation>,
    strategy: MatchingStrategy,
  ): StrategyMetrics {
    if (strategy === 'batch_optimal') {
      return this.matchBatchOptimal(requests, quadtree);
    }
    return this.matchGreedy(requests, quadtree);
  }

  /**
   * Fast FIFO nearest-available-driver dispatch via Spatial Quadtree KNN.
   */
  matchGreedy(
    requests: readonly RideRequest[],
    quadtree: GeoQuadtree<DriverLocation>,
  ): StrategyMetrics {
    const start = performance.now();
    const usedDrivers = new Set<string>();
    const assignments: DispatchAssignment[] = [];

    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      const candidates = quadtree.kNearest(
        req.pickup.lat,
        req.pickup.lon,
        5,
        this.config.maxPickupRadiusKm,
        (driver) =>
          driver.status === 'idle' &&
          !usedDrivers.has(driver.id) &&
          isTierCompatible(req.tier, driver.tier),
      );

      if (candidates.length === 0) {
        continue;
      }

      // Greedy selects the lowest immediate cost among the top-5 closest idle drivers.
      let bestDriver = candidates[0]!.item;
      let bestEval = this.evaluatePair(req, bestDriver);

      for (let c = 1; c < candidates.length; c++) {
        const drv = candidates[c]!.item;
        const evalResult = this.evaluatePair(req, drv);
        if (evalResult.cost < bestEval.cost) {
          bestDriver = drv;
          bestEval = evalResult;
        }
      }

      if (Number.isFinite(bestEval.cost)) {
        usedDrivers.add(bestDriver.id);
        assignments.push({
          rideId: req.id,
          driverId: bestDriver.id,
          pickupDistanceKm: Number(bestEval.distanceKm.toFixed(3)),
          pickupEtaMin: Number(bestEval.etaMin.toFixed(2)),
          cost: Number(bestEval.cost.toFixed(3)),
          exactTierMatch: bestEval.exactTierMatch,
        });
      }
    }

    const computeTimeMs = performance.now() - start;
    return summarizeStrategy('greedy', requests.length, assignments, computeTimeMs);
  }

  /**
   * Fleet-wide globally optimal bipartite dispatch using the Hungarian algorithm
   * over Quadtree-pruned candidate drivers.
   */
  matchBatchOptimal(
    requests: readonly RideRequest[],
    quadtree: GeoQuadtree<DriverLocation>,
  ): StrategyMetrics {
    const start = performance.now();

    if (requests.length === 0) {
      return summarizeStrategy('batch_optimal', 0, [], performance.now() - start);
    }

    // Gather a candidate driver pool per request via Quadtree KNN so even on massive
    // fleets the Hungarian cost matrix stays compact while remaining globally optimal.
    const kPool = Math.max(this.config.candidatesPerRider, requests.length + 4);
    const candidateMap = new Map<string, DriverLocation>();

    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      const nearby = quadtree.kNearest(
        req.pickup.lat,
        req.pickup.lon,
        kPool,
        this.config.maxPickupRadiusKm,
        (driver) => driver.status === 'idle' && isTierCompatible(req.tier, driver.tier),
      );

      for (let j = 0; j < nearby.length; j++) {
        const drv = nearby[j]!.item;
        if (!candidateMap.has(drv.id)) {
          candidateMap.set(drv.id, drv);
        }
      }
    }

    const candidateDrivers = Array.from(candidateMap.values());
    if (candidateDrivers.length === 0) {
      return summarizeStrategy('batch_optimal', requests.length, [], performance.now() - start);
    }

    // Construct R x C cost matrix and pre-store pair evaluations.
    const costMatrix: number[][] = new Array(requests.length);
    const evalMatrix: Array<
      Array<{ distanceKm: number; etaMin: number; cost: number; exactTierMatch: boolean }>
    > = new Array(requests.length);

    for (let r = 0; r < requests.length; r++) {
      const req = requests[r]!;
      const costRow = new Array<number>(candidateDrivers.length);
      const evalRow = new Array<{
        distanceKm: number;
        etaMin: number;
        cost: number;
        exactTierMatch: boolean;
      }>(candidateDrivers.length);

      for (let c = 0; c < candidateDrivers.length; c++) {
        const evaluated = this.evaluatePair(req, candidateDrivers[c]!);
        costRow[c] = evaluated.cost;
        evalRow[c] = evaluated;
      }

      costMatrix[r] = costRow;
      evalMatrix[r] = evalRow;
    }

    const solution = solveMinCostAssignment(costMatrix);
    const assignments: DispatchAssignment[] = solution.assignments.map(({ row, col }) => {
      const req = requests[row]!;
      const drv = candidateDrivers[col]!;
      const ev = evalMatrix[row]![col]!;
      return {
        rideId: req.id,
        driverId: drv.id,
        pickupDistanceKm: Number(ev.distanceKm.toFixed(3)),
        pickupEtaMin: Number(ev.etaMin.toFixed(2)),
        cost: Number(ev.cost.toFixed(3)),
        exactTierMatch: ev.exactTierMatch,
      };
    });

    const computeTimeMs = performance.now() - start;
    return summarizeStrategy('batch_optimal', requests.length, assignments, computeTimeMs);
  }

  /**
   * Runs both `greedy` and `batch_optimal` on identical immutable snapshots of
   * ride requests and drivers, quantifying fleet-wide ETA and distance savings.
   */
  compareStrategies(
    requests: readonly RideRequest[],
    drivers: readonly DriverLocation[],
  ): DispatchComparisonResult {
    const quadtree = new GeoQuadtree<DriverLocation>({ capacity: 16, maxDepth: 18 });
    for (let i = 0; i < drivers.length; i++) {
      quadtree.insert(drivers[i]!);
    }

    const greedy = this.matchGreedy(requests, quadtree);
    const batchOptimal = this.matchBatchOptimal(requests, quadtree);

    const pickupKmSaved = greedy.totalPickupKm - batchOptimal.totalPickupKm;
    const pickupKmSavingsPct =
      greedy.totalPickupKm > 0 ? (pickupKmSaved / greedy.totalPickupKm) * 100 : 0;

    const avgEtaSavedMin = greedy.avgEtaMin - batchOptimal.avgEtaMin;
    const avgEtaSavingsPct =
      greedy.avgEtaMin > 0 ? (avgEtaSavedMin / greedy.avgEtaMin) * 100 : 0;

    const maxEtaSavedMin = greedy.maxEtaMin - batchOptimal.maxEtaMin;
    const maxEtaSavingsPct =
      greedy.maxEtaMin > 0 ? (maxEtaSavedMin / greedy.maxEtaMin) * 100 : 0;

    return {
      riderCount: requests.length,
      driverCount: drivers.length,
      greedy,
      batchOptimal,
      savings: {
        pickupKmSaved: Number(pickupKmSaved.toFixed(3)),
        pickupKmSavingsPct: Number(pickupKmSavingsPct.toFixed(2)),
        avgEtaSavedMin: Number(avgEtaSavedMin.toFixed(2)),
        avgEtaSavingsPct: Number(avgEtaSavingsPct.toFixed(2)),
        maxEtaSavedMin: Number(maxEtaSavedMin.toFixed(2)),
        maxEtaSavingsPct: Number(maxEtaSavingsPct.toFixed(2)),
        additionalMatches: batchOptimal.matchedCount - greedy.matchedCount,
      },
    };
  }
}

function summarizeStrategy(
  strategy: MatchingStrategy,
  totalRequests: number,
  assignments: DispatchAssignment[],
  computeTimeMs: number,
): StrategyMetrics {
  const matchedCount = assignments.length;
  const unmatchedCount = Math.max(0, totalRequests - matchedCount);

  let totalPickupKm = 0;
  let totalEtaMin = 0;
  let maxEtaMin = 0;
  let totalCost = 0;

  for (let i = 0; i < assignments.length; i++) {
    const a = assignments[i]!;
    totalPickupKm += a.pickupDistanceKm;
    totalEtaMin += a.pickupEtaMin;
    if (a.pickupEtaMin > maxEtaMin) {
      maxEtaMin = a.pickupEtaMin;
    }
    totalCost += a.cost;
  }

  return {
    strategy,
    matchedCount,
    unmatchedCount,
    totalPickupKm: Number(totalPickupKm.toFixed(3)),
    avgPickupKm: matchedCount > 0 ? Number((totalPickupKm / matchedCount).toFixed(3)) : 0,
    avgEtaMin: matchedCount > 0 ? Number((totalEtaMin / matchedCount).toFixed(2)) : 0,
    maxEtaMin: Number(maxEtaMin.toFixed(2)),
    totalCost: Number(totalCost.toFixed(3)),
    computeTimeMs: Number(computeTimeMs.toFixed(3)),
    assignments,
  };
}
