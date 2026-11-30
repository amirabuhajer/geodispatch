import type {
  Coordinates,
  DriverLocation,
  FareEstimate,
  RideRequest,
  SurgeLevel,
  SurgeZone,
  VehicleTier,
} from '../types.js';
import { decode, encode, neighborsList } from '../geo/geohash.js';
import { assertValidCoordinates, haversineDistanceKm } from '../geo/haversine.js';

export interface SurgePricingConfig {
  /** Geohash cell precision for surge bucketing (default 6 ≈ 1.2 km × 0.61 km in Toronto). */
  precision?: number;
  /** Weight of the cell itself vs. its 8 surrounding neighbors (default 0.6). */
  selfWeight?: number;
  /** Minimum surge multiplier (default 1.0). */
  minMultiplier?: number;
  /** Maximum surge multiplier (default 3.0). */
  maxMultiplier?: number;
  /** Base fare in CAD (default 3.25). */
  baseFare?: number;
  /** Distance charge per km in CAD (default 1.25). */
  perKmRate?: number;
  /** Time charge per minute in CAD (default 0.32). */
  perMinRate?: number;
  /** Platform booking fee in CAD (default 2.75). */
  bookingFee?: number;
  /** Minimum ride charge before surge and booking fee in CAD (default 7.50). */
  minimumRideFare?: number;
  /** Ontario Harmonized Sales Tax rate (default 0.13 = 13%). */
  hstRate?: number;
  /** Road tortuosity multiplier over straight-line Haversine distance (default 1.25). */
  roadFactor?: number;
  /** Average urban Toronto trip speed in km/h (default 28). */
  averageTripSpeedKmh?: number;
}

export interface FareEstimateInput {
  pickup: Coordinates;
  dropoff: Coordinates;
  tier?: VehicleTier;
  /** Optional explicit surge override; otherwise looked up from live zone state. */
  surgeMultiplier?: number;
  /** Optional estimated pickup ETA (minutes) from nearest available driver. */
  estimatedPickupEtaMin?: number | null;
}

const DEFAULT_CONFIG: Required<SurgePricingConfig> = {
  precision: 6,
  selfWeight: 0.6,
  minMultiplier: 1.0,
  maxMultiplier: 3.0,
  baseFare: 3.25,
  perKmRate: 1.25,
  perMinRate: 0.32,
  bookingFee: 2.75,
  minimumRideFare: 7.5,
  hstRate: 0.13,
  roadFactor: 1.25,
  averageTripSpeedKmh: 28,
};

export const VEHICLE_TIER_MULTIPLIERS: Record<VehicleTier, number> = {
  standard: 1.0,
  ev: 1.15,
  xl: 1.45,
};

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function classifySurgeLevel(multiplier: number): SurgeLevel {
  if (multiplier >= 2.2) return 'peak';
  if (multiplier >= 1.6) return 'high';
  if (multiplier >= 1.2) return 'elevated';
  return 'normal';
}

/**
 * Dynamic Geospatial Surge & Ontario/Toronto Fare Estimation Engine.
 *
 * Buckets active supply (idle drivers) and demand (pending + recent requests)
 * by Base32 Geohash precision-6 zones and applies 8-neighbor spatial smoothing
 * so surge transitions gradually across zone boundaries without cliff jumps.
 */
export class SurgePricingEngine {
  private readonly config: Required<SurgePricingConfig>;
  private readonly supplyByZone = new Map<string, number>();
  private readonly demandByZone = new Map<string, number>();
  private readonly manualBoostByZone = new Map<string, number>();
  private cachedZones = new Map<string, SurgeZone>();

  constructor(config: SurgePricingConfig = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  get precision(): number {
    return this.config.precision;
  }

  /**
   * Applies an artificial demand boost (e.g., concert/sports game release) to a
   * Geohash cell and lightly to its immediate ring of neighbors.
   */
  applySurgeEvent(center: Coordinates, intensity = 0.85): string {
    assertValidCoordinates(center, 'Surge event center');
    const centerHash = encode(center.lat, center.lon, this.config.precision);
    this.manualBoostByZone.set(
      centerHash,
      Math.min(1.8, (this.manualBoostByZone.get(centerHash) ?? 0) + intensity),
    );
    for (const neighborHash of neighborsList(centerHash)) {
      this.manualBoostByZone.set(
        neighborHash,
        Math.min(1.2, (this.manualBoostByZone.get(neighborHash) ?? 0) + intensity * 0.45),
      );
    }
    this.recomputeZones();
    return centerHash;
  }

  /**
   * Decays manual surge event boosts smoothly each simulation tick.
   */
  decayManualBoosts(decayFactor = 0.96): void {
    for (const [hash, boost] of this.manualBoostByZone.entries()) {
      const next = boost * decayFactor;
      if (next < 0.03) {
        this.manualBoostByZone.delete(hash);
      } else {
        this.manualBoostByZone.set(hash, next);
      }
    }
  }

  clearManualBoosts(): void {
    this.manualBoostByZone.clear();
  }

  /**
   * Rebuilds the Geohash-6 supply/demand map from live fleet and request state.
   */
  updateFromFleet(
    drivers: readonly Pick<DriverLocation, 'lat' | 'lon' | 'status'>[],
    requests: readonly Pick<RideRequest, 'pickup' | 'status'>[],
  ): SurgeZone[] {
    this.supplyByZone.clear();
    this.demandByZone.clear();

    const prec = this.config.precision;

    for (let i = 0; i < drivers.length; i++) {
      const drv = drivers[i]!;
      if (drv.status !== 'idle') {
        continue;
      }
      const hash = encode(drv.lat, drv.lon, prec);
      this.supplyByZone.set(hash, (this.supplyByZone.get(hash) ?? 0) + 1);
    }

    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      if (req.status === 'waiting' || req.status === 'matched') {
        const hash = encode(req.pickup.lat, req.pickup.lon, prec);
        // Waiting riders carry full demand weight; recently matched rides carry 0.4 trailing pressure.
        const weight = req.status === 'waiting' ? 1.0 : 0.4;
        this.demandByZone.set(hash, (this.demandByZone.get(hash) ?? 0) + weight);
      }
    }

    return this.recomputeZones();
  }

  /**
   * Computes smoothed surge multiplier for any coordinate, falling back smoothly
   * to neighbor-smoothed supply/demand even if the exact cell had zero events.
   */
  getMultiplierAt(point: Coordinates): {
    geohash: string;
    multiplier: number;
    level: SurgeLevel;
  } {
    assertValidCoordinates(point, 'Surge lookup point');
    const geohash = encode(point.lat, point.lon, this.config.precision);
    const cached = this.cachedZones.get(geohash);
    if (cached) {
      return {
        geohash,
        multiplier: cached.multiplier,
        level: cached.level,
      };
    }

    const zone = this.computeZone(geohash);
    return {
      geohash,
      multiplier: zone.multiplier,
      level: zone.level,
    };
  }

  /**
   * Returns all active Geohash-6 zones sorted by surge multiplier descending.
   */
  getSurgeHeatmap(): SurgeZone[] {
    return Array.from(this.cachedZones.values()).sort((a, b) => {
      if (b.multiplier !== a.multiplier) {
        return b.multiplier - a.multiplier;
      }
      return b.demand - a.demand;
    });
  }

  /**
   * Computes a transparent Toronto/Ontario fare estimate in CAD including
   * base fare, per-km distance, per-min duration, vehicle tier multiplier,
   * live Geohash surge multiplier, booking fee, and 13% Ontario HST.
   */
  estimateFare(input: FareEstimateInput): FareEstimate {
    assertValidCoordinates(input.pickup, 'Pickup');
    assertValidCoordinates(input.dropoff, 'Dropoff');

    const tier: VehicleTier = input.tier ?? 'standard';
    const tierMultiplier = VEHICLE_TIER_MULTIPLIERS[tier];

    const straightLineDistanceKm = haversineDistanceKm(input.pickup, input.dropoff);
    const estimatedRoadDistanceKm = straightLineDistanceKm * this.config.roadFactor;
    const estimatedDurationMin = Math.max(
      3,
      (estimatedRoadDistanceKm / this.config.averageTripSpeedKmh) * 60,
    );

    const surgeInfo = this.getMultiplierAt(input.pickup);
    const surgeMultiplier =
      input.surgeMultiplier !== undefined
        ? round2(
            Math.max(
              this.config.minMultiplier,
              Math.min(this.config.maxMultiplier, input.surgeMultiplier),
            ),
          )
        : surgeInfo.multiplier;

    const baseFare = round2(this.config.baseFare);
    const distanceCharge = round2(estimatedRoadDistanceKm * this.config.perKmRate);
    const timeCharge = round2(estimatedDurationMin * this.config.perMinRate);
    const standardRideSum = round2(baseFare + distanceCharge + timeCharge);

    const tierAdjustment = round2(standardRideSum * (tierMultiplier - 1));
    const preMinimumRide = round2(standardRideSum + tierAdjustment);
    const tierMinRide = round2(this.config.minimumRideFare * tierMultiplier);
    const minimumFareAdjustment = round2(Math.max(0, tierMinRide - preMinimumRide));

    const preSurgeRide = round2(preMinimumRide + minimumFareAdjustment);
    const surgedRide = round2(preSurgeRide * surgeMultiplier);
    const surgeCharge = round2(Math.max(0, surgedRide - preSurgeRide));
    const bookingFee = round2(this.config.bookingFee);

    const subtotal = round2(preSurgeRide + surgeCharge + bookingFee);
    const hstAmount = round2(subtotal * this.config.hstRate);
    const total = round2(subtotal + hstAmount);

    return {
      currency: 'CAD',
      region: 'Toronto, ON',
      tier,
      pickupGeohash: surgeInfo.geohash,
      straightLineDistanceKm: Number(straightLineDistanceKm.toFixed(3)),
      estimatedRoadDistanceKm: Number(estimatedRoadDistanceKm.toFixed(3)),
      estimatedDurationMin: Number(estimatedDurationMin.toFixed(1)),
      estimatedPickupEtaMin:
        input.estimatedPickupEtaMin !== undefined && input.estimatedPickupEtaMin !== null
          ? Number(input.estimatedPickupEtaMin.toFixed(2))
          : null,
      surgeMultiplier,
      surgeLevel: classifySurgeLevel(surgeMultiplier),
      breakdown: {
        baseFare,
        distanceCharge,
        timeCharge,
        tierAdjustment,
        minimumFareAdjustment,
        surgeCharge,
        bookingFee,
        subtotal,
        hstRate: this.config.hstRate,
        hstAmount,
        total,
      },
    };
  }

  private recomputeZones(): SurgeZone[] {
    const activeKeys = new Set<string>();
    for (const k of this.supplyByZone.keys()) activeKeys.add(k);
    for (const k of this.demandByZone.keys()) activeKeys.add(k);
    for (const k of this.manualBoostByZone.keys()) activeKeys.add(k);

    // Include 1-ring neighbors of demand or boosted cells so heatmap edges feather smoothly.
    const expandedKeys = new Set<string>(activeKeys);
    for (const k of this.demandByZone.keys()) {
      for (const n of neighborsList(k)) expandedKeys.add(n);
    }
    for (const k of this.manualBoostByZone.keys()) {
      for (const n of neighborsList(k)) expandedKeys.add(n);
    }

    this.cachedZones = new Map<string, SurgeZone>();
    for (const hash of expandedKeys) {
      const zone = this.computeZone(hash);
      if (zone.supply > 0 || zone.demand > 0 || zone.multiplier > 1.0) {
        this.cachedZones.set(hash, zone);
      }
    }

    return this.getSurgeHeatmap();
  }

  private computeZone(hash: string): SurgeZone {
    const rawSupply = this.supplyByZone.get(hash) ?? 0;
    const rawDemand = this.demandByZone.get(hash) ?? 0;
    const manualBoost = this.manualBoostByZone.get(hash) ?? 0;

    const ring = neighborsList(hash);
    let neighborSupplySum = 0;
    let neighborDemandSum = 0;

    for (let i = 0; i < ring.length; i++) {
      const nHash = ring[i]!;
      neighborSupplySum += this.supplyByZone.get(nHash) ?? 0;
      neighborDemandSum += this.demandByZone.get(nHash) ?? 0;
    }

    const neighborSupplyAvg = neighborSupplySum / ring.length;
    const neighborDemandAvg = neighborDemandSum / ring.length;

    const wSelf = this.config.selfWeight;
    const wNeighbors = 1 - wSelf;

    const smoothedSupply = wSelf * rawSupply + wNeighbors * neighborSupplyAvg;
    const smoothedDemand = wSelf * rawDemand + wNeighbors * neighborDemandAvg;

    const effectiveSupply = Math.max(0.5, smoothedSupply);
    const ratio = smoothedDemand / effectiveSupply;

    let rawMultiplier = this.config.minMultiplier;
    if (ratio > 0.75) {
      rawMultiplier += 0.58 * Math.log1p((ratio - 0.75) * 1.9);
    }
    rawMultiplier += manualBoost;

    const multiplier = round2(
      Math.max(this.config.minMultiplier, Math.min(this.config.maxMultiplier, rawMultiplier)),
    );

    const decoded = decode(hash);

    return {
      geohash: hash,
      bounds: decoded.bounds,
      center: { lat: decoded.lat, lon: decoded.lon },
      supply: rawSupply,
      demand: Number(rawDemand.toFixed(2)),
      smoothedSupply: Number(smoothedSupply.toFixed(2)),
      smoothedDemand: Number(smoothedDemand.toFixed(2)),
      multiplier,
      level: classifySurgeLevel(multiplier),
    };
  }
}
