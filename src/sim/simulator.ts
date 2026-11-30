import type {
  BoundingBox,
  Coordinates,
  DriverLocation,
  FareEstimate,
  Landmark,
  MatchingStrategy,
  RideRequest,
  SimulatorMetrics,
  SimulatorSnapshot,
  VehicleTier,
} from '../types.js';
import { encode } from '../geo/geohash.js';
import {
  destinationPoint,
  haversineDistanceKm,
  initialBearingDeg,
} from '../geo/haversine.js';
import { GeoQuadtree } from '../geo/quadtree.js';
import { createSeededRng } from '../geo/benchmark.js';
import { isTierCompatible, RideMatcher } from '../dispatch/matcher.js';
import { SurgePricingEngine } from '../pricing/surge.js';

/**
 * Greater Toronto Area / City of Toronto simulation bounding box.
 */
export const TORONTO_BOUNDS: BoundingBox = {
  minLat: 43.60,
  maxLat: 43.76,
  minLon: -79.52,
  maxLon: -79.28,
};

export const TORONTO_LANDMARKS: Landmark[] = [
  { name: 'Union Station', shortName: 'Union Stn', lat: 43.6453, lon: -79.3806 },
  { name: 'CN Tower / Rogers Centre', shortName: 'CN Tower', lat: 43.6426, lon: -79.3871 },
  { name: 'Scotiabank Arena', shortName: 'Scotiabank', lat: 43.6435, lon: -79.3791 },
  { name: 'Financial District', shortName: 'Financial Dist', lat: 43.6487, lon: -79.3817 },
  { name: 'Eaton Centre', shortName: 'Eaton Ctr', lat: 43.6544, lon: -79.3807 },
  { name: 'University of Toronto', shortName: 'U of T', lat: 43.6629, lon: -79.3957 },
  { name: 'Yorkville', shortName: 'Yorkville', lat: 43.6709, lon: -79.3933 },
  { name: 'Distillery District', shortName: 'Distillery', lat: 43.6503, lon: -79.3596 },
  { name: 'Liberty Village', shortName: 'Liberty Vlg', lat: 43.6380, lon: -79.4200 },
  { name: 'High Park', shortName: 'High Park', lat: 43.6465, lon: -79.4637 },
  { name: 'North York Centre', shortName: 'North York', lat: 43.7520, lon: -79.4111 },
  { name: 'Danforth / East York', shortName: 'Danforth', lat: 43.6860, lon: -79.3090 },
  { name: 'Etobicoke / Mimico', shortName: 'Etobicoke', lat: 43.6215, lon: -79.4920 },
];

const DRIVER_NAMES = [
  'Maya', 'Liam', 'Noah', 'Amir', 'Priya', 'Devon', 'Sofia', 'Tariq',
  'Chloe', 'Marcus', 'Nadia', 'Lucas', 'Hana', 'Omar', 'Elena', 'Kenji',
  'Zara', 'Mateo', 'Aisha', 'Caleb', 'Sienna', 'Rohan', 'Freya', 'Samir',
];

const RIDER_NAMES = [
  'Alex', 'Jordan', 'Taylor', 'Morgan', 'Casey', 'Riley', 'Avery', 'Quinn',
  'Jamie', 'Skyler', 'Reese', 'Parker', 'Rowan', 'Sage', 'Drew', 'Emery',
];

export interface SimulatorOptions {
  driverCount?: number;
  strategy?: MatchingStrategy;
  demandRatePerMin?: number;
  tickIntervalMs?: number;
  simSecondsPerTick?: number;
  seed?: number;
}

export class CitySimulator {
  private readonly bounds: BoundingBox = { ...TORONTO_BOUNDS };
  private readonly quadtree: GeoQuadtree<DriverLocation>;
  private readonly matcher: RideMatcher;
  private readonly surgeEngine: SurgePricingEngine;
  private readonly rng: () => number;
  private readonly tickIntervalMs: number;
  private readonly simSecondsPerTick: number;
  private readonly initialDriverCount: number;

  private readonly drivers = new Map<string, DriverLocation>();
  private readonly rides = new Map<string, RideRequest>();
  private recentCompletions: RideRequest[] = [];

  private strategy: MatchingStrategy;
  private demandRatePerMin: number;
  private paused = false;
  private tickCount = 0;
  private rideSeq = 1;
  private completedTrips = 0;
  private totalRevenueCad = 0;
  private pickupEtaSamples: number[] = [];
  private pickupDistanceSamples: number[] = [];
  private lastMatchComputeMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(snapshot: SimulatorSnapshot) => void>();

  constructor(options: SimulatorOptions = {}) {
    this.initialDriverCount = Math.max(20, Math.min(250, options.driverCount ?? 110));
    this.strategy = options.strategy ?? 'batch_optimal';
    this.demandRatePerMin = options.demandRatePerMin ?? 16;
    this.tickIntervalMs = options.tickIntervalMs ?? 400;
    this.simSecondsPerTick = options.simSecondsPerTick ?? 8;
    this.rng = createSeededRng(options.seed ?? 416647);

    this.quadtree = new GeoQuadtree<DriverLocation>({
      bounds: this.bounds,
      capacity: 12,
      maxDepth: 14,
    });
    this.matcher = new RideMatcher({ maxPickupRadiusKm: 9.0 });
    this.surgeEngine = new SurgePricingEngine({ precision: 6 });

    this.seedFleet(this.initialDriverCount);
    this.surgeEngine.updateFromFleet(this.getDriverList(), this.getActiveRideList());
  }

  getStrategy(): MatchingStrategy {
    return this.strategy;
  }

  getQuadtree(): GeoQuadtree<DriverLocation> {
    return this.quadtree;
  }

  getMatcher(): RideMatcher {
    return this.matcher;
  }

  getSurgeEngine(): SurgePricingEngine {
    return this.surgeEngine;
  }

  getDriverList(): DriverLocation[] {
    return Array.from(this.drivers.values());
  }

  getActiveRideList(): RideRequest[] {
    return Array.from(this.rides.values());
  }

  subscribe(listener: (snapshot: SimulatorSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      if (!this.paused) {
        this.step();
      }
    }, this.tickIntervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  reset(): void {
    this.drivers.clear();
    this.rides.clear();
    this.recentCompletions = [];
    this.quadtree.clear();
    this.surgeEngine.clearManualBoosts();
    this.tickCount = 0;
    this.rideSeq = 1;
    this.completedTrips = 0;
    this.totalRevenueCad = 0;
    this.pickupEtaSamples = [];
    this.pickupDistanceSamples = [];
    this.lastMatchComputeMs = 0;
    this.seedFleet(this.initialDriverCount);
    this.surgeEngine.updateFromFleet(this.getDriverList(), this.getActiveRideList());
    this.emitSnapshot();
  }

  configure(update: {
    strategy?: MatchingStrategy;
    paused?: boolean;
    demandRatePerMin?: number;
  }): void {
    if (update.strategy === 'greedy' || update.strategy === 'batch_optimal') {
      this.strategy = update.strategy;
    }
    if (typeof update.paused === 'boolean') {
      this.paused = update.paused;
    }
    if (
      typeof update.demandRatePerMin === 'number' &&
      Number.isFinite(update.demandRatePerMin)
    ) {
      this.demandRatePerMin = Math.max(0, Math.min(80, update.demandRatePerMin));
    }
    this.emitSnapshot();
  }

  /**
   * Estimates Ontario fare & live nearest-driver pickup ETA for a pickup/dropoff pair.
   */
  estimateRide(
    pickup: Coordinates,
    dropoff: Coordinates,
    tier: VehicleTier = 'standard',
  ): FareEstimate {
    const nearest = this.quadtree.kNearest(
      pickup.lat,
      pickup.lon,
      1,
      9.0,
      (drv) => drv.status === 'idle' && isTierCompatible(tier, drv.tier),
    );

    let estimatedPickupEtaMin: number | null = null;
    if (nearest.length > 0) {
      const evalPair = this.matcher.evaluatePair({ pickup, tier }, nearest[0]!.item);
      if (Number.isFinite(evalPair.etaMin)) {
        estimatedPickupEtaMin = evalPair.etaMin;
      }
    }

    return this.surgeEngine.estimateFare({
      pickup,
      dropoff,
      tier,
      estimatedPickupEtaMin,
    });
  }

  /**
   * Spawns a ride request into the live simulator and immediately runs dispatch.
   */
  requestRide(input: {
    pickup: Coordinates;
    dropoff?: Coordinates;
    tier?: VehicleTier;
    riderName?: string;
    immediateMatch?: boolean;
  }): { ride: RideRequest; fareEstimate: FareEstimate; matched: boolean } {
    const clampedPickup = this.clampToBounds(input.pickup);
    const dropoff = input.dropoff
      ? this.clampToBounds(input.dropoff)
      : this.pickRealisticDropoff(clampedPickup);
    const tier: VehicleTier = input.tier ?? 'standard';

    const fareEstimate = this.estimateRide(clampedPickup, dropoff, tier);
    const id = `RD-${(this.rideSeq++).toString().padStart(4, '0')}`;
    const riderName =
      input.riderName ?? RIDER_NAMES[Math.floor(this.rng() * RIDER_NAMES.length)]!;

    const ride: RideRequest = {
      id,
      riderName,
      pickup: clampedPickup,
      dropoff,
      tier,
      status: 'waiting',
      pickupGeohash: encode(clampedPickup.lat, clampedPickup.lon, 6),
      requestedAt: Date.now(),
      matchedAt: null,
      pickedUpAt: null,
      completedAt: null,
      driverId: null,
      pickupDistanceKm: null,
      pickupEtaMin: null,
      surgeMultiplier: fareEstimate.surgeMultiplier,
      estimatedFareCad: fareEstimate.breakdown.total,
    };

    this.rides.set(ride.id, ride);

    if (input.immediateMatch !== false) {
      this.dispatchWaitingRides();
      this.surgeEngine.updateFromFleet(this.getDriverList(), this.getActiveRideList());
      this.emitSnapshot();
    }

    return {
      ride,
      fareEstimate,
      matched: ride.status !== 'waiting',
    };
  }

  /**
   * Simulates a high-demand Toronto surge event (e.g., Scotiabank Arena post-game rush),
   * spiking local Geohash demand and spawning a burst of riders for live demonstration.
   */
  triggerSurgeEvent(hotspot?: Coordinates): {
    hotspot: Coordinates;
    geohash: string;
    spawnedRides: number;
  } {
    const target = hotspot
      ? this.clampToBounds(hotspot)
      : { lat: 43.6435, lon: -79.3791 }; // Scotiabank Arena / Union Station

    const geohash = this.surgeEngine.applySurgeEvent(target, 1.05);
    const burstCount = 14;
    for (let i = 0; i < burstCount; i++) {
      const jitteredPickup = this.clampToBounds({
        lat: target.lat + (this.rng() - 0.5) * 0.011,
        lon: target.lon + (this.rng() - 0.5) * 0.015,
      });
      this.requestRide({
        pickup: jitteredPickup,
        tier: this.randomTier(),
        immediateMatch: false,
      });
    }

    this.surgeEngine.updateFromFleet(this.getDriverList(), this.getActiveRideList());
    this.dispatchWaitingRides();
    this.surgeEngine.updateFromFleet(this.getDriverList(), this.getActiveRideList());
    this.emitSnapshot();

    return {
      hotspot: target,
      geohash,
      spawnedRides: burstCount,
    };
  }

  /**
   * Advances the city simulation by one discrete tick.
   */
  step(): SimulatorSnapshot {
    this.tickCount++;
    const dtHours = this.simSecondsPerTick / 3600;

    // 1. Move all drivers & advance active ride lifecycles.
    for (const driver of this.drivers.values()) {
      const stepKm = driver.speedKmh * dtHours;

      if (driver.status === 'idle') {
        // Gentle wandering cruise within Toronto bounds.
        driver.headingDeg = (driver.headingDeg + (this.rng() - 0.5) * 32 + 360) % 360;
        let nextPos = destinationPoint(driver, stepKm * 0.55, driver.headingDeg);

        if (
          nextPos.lat <= this.bounds.minLat + 0.004 ||
          nextPos.lat >= this.bounds.maxLat - 0.004 ||
          nextPos.lon <= this.bounds.minLon + 0.006 ||
          nextPos.lon >= this.bounds.maxLon - 0.006
        ) {
          // Turn smoothly back toward downtown Toronto core.
          driver.headingDeg = initialBearingDeg(driver, { lat: 43.655, lon: -79.385 });
          nextPos = this.clampToBounds(destinationPoint(driver, stepKm * 0.55, driver.headingDeg));
        }

        driver.lat = nextPos.lat;
        driver.lon = nextPos.lon;
        driver.geohash = encode(driver.lat, driver.lon, 6);
        this.quadtree.update(driver);
      } else if (driver.activeRideId !== null) {
        const ride = this.rides.get(driver.activeRideId);
        if (!ride) {
          driver.status = 'idle';
          driver.activeRideId = null;
          continue;
        }

        const target = driver.status === 'en_route' ? ride.pickup : ride.dropoff;
        const distToTarget = haversineDistanceKm(driver, target);

        if (distToTarget <= stepKm + 0.06) {
          driver.lat = target.lat;
          driver.lon = target.lon;
          driver.geohash = encode(driver.lat, driver.lon, 6);
          this.quadtree.update(driver);

          if (driver.status === 'en_route') {
            driver.status = 'on_trip';
            ride.status = 'in_progress';
            ride.pickedUpAt = Date.now();
          } else {
            // Trip completed!
            ride.status = 'completed';
            ride.completedAt = Date.now();
            driver.status = 'idle';
            driver.activeRideId = null;
            driver.completedTrips++;
            this.completedTrips++;
            this.totalRevenueCad = Math.round((this.totalRevenueCad + ride.estimatedFareCad) * 100) / 100;

            this.rides.delete(ride.id);
            this.recentCompletions.unshift(ride);
            if (this.recentCompletions.length > 20) {
              this.recentCompletions.length = 20;
            }
          }
        } else {
          const bearing = initialBearingDeg(driver, target);
          driver.headingDeg = bearing;
          const nextPos = this.clampToBounds(destinationPoint(driver, stepKm, bearing));
          driver.lat = nextPos.lat;
          driver.lon = nextPos.lon;
          driver.geohash = encode(driver.lat, driver.lon, 6);
          this.quadtree.update(driver);
        }
      }
    }

    // 2. Stochastic ride arrivals proportional to demandRatePerMin.
    const expectedArrivals = (this.demandRatePerMin / 60) * this.simSecondsPerTick;
    let arrivals = Math.floor(expectedArrivals);
    if (this.rng() < expectedArrivals - arrivals) {
      arrivals++;
    }

    // Cap active waiting rides so simulation remains responsive.
    const currentWaiting = this.getWaitingRides().length;
    const maxNew = Math.max(0, 45 - currentWaiting);
    arrivals = Math.min(arrivals, maxNew);

    for (let i = 0; i < arrivals; i++) {
      const pickup = this.sampleTorontoDemandPoint();
      this.requestRide({
        pickup,
        tier: this.randomTier(),
        immediateMatch: false,
      });
    }

    // 3. Decay manual surge boosts and recompute Geohash-6 surge zones.
    this.surgeEngine.decayManualBoosts(0.975);
    this.surgeEngine.updateFromFleet(this.getDriverList(), this.getActiveRideList());

    // 4. Match waiting rides (micro-batch every tick in batch_optimal or FIFO in greedy).
    this.dispatchWaitingRides();

    // Refresh surge state after dispatch.
    this.surgeEngine.updateFromFleet(this.getDriverList(), this.getActiveRideList());

    const snapshot = this.getSnapshot();
    this.emitSnapshot(snapshot);
    return snapshot;
  }

  /**
   * Produces a serializable snapshot of the live fleet, rides, surge heatmap, and KPIs.
   */
  getSnapshot(): SimulatorSnapshot {
    const driverList = this.getDriverList();
    const activeRides = this.getActiveRideList();
    const surgeZones = this.surgeEngine.getSurgeHeatmap();

    let idleDrivers = 0;
    let enRouteDrivers = 0;
    let onTripDrivers = 0;
    for (let i = 0; i < driverList.length; i++) {
      const st = driverList[i]!.status;
      if (st === 'idle') idleDrivers++;
      else if (st === 'en_route') enRouteDrivers++;
      else onTripDrivers++;
    }

    let waitingRides = 0;
    for (let i = 0; i < activeRides.length; i++) {
      if (activeRides[i]!.status === 'waiting') {
        waitingRides++;
      }
    }

    const avgPickupEtaMin =
      this.pickupEtaSamples.length > 0
        ? this.pickupEtaSamples.reduce((a, b) => a + b, 0) / this.pickupEtaSamples.length
        : 0;
    const avgPickupDistanceKm =
      this.pickupDistanceSamples.length > 0
        ? this.pickupDistanceSamples.reduce((a, b) => a + b, 0) /
          this.pickupDistanceSamples.length
        : 0;

    let peakSurgeMultiplier = 1.0;
    let activeSurgeZones = 0;
    for (let i = 0; i < surgeZones.length; i++) {
      const z = surgeZones[i]!;
      if (z.multiplier > peakSurgeMultiplier) {
        peakSurgeMultiplier = z.multiplier;
      }
      if (z.multiplier >= 1.2) {
        activeSurgeZones++;
      }
    }

    const qtStats = this.quadtree.getStats();

    const metrics: SimulatorMetrics = {
      totalDrivers: driverList.length,
      idleDrivers,
      enRouteDrivers,
      onTripDrivers,
      waitingRides,
      activeRides: activeRides.length,
      completedTrips: this.completedTrips,
      avgPickupEtaMin: Number(avgPickupEtaMin.toFixed(2)),
      avgPickupDistanceKm: Number(avgPickupDistanceKm.toFixed(2)),
      peakSurgeMultiplier: Number(peakSurgeMultiplier.toFixed(2)),
      activeSurgeZones,
      totalRevenueCad: Number(this.totalRevenueCad.toFixed(2)),
      quadtreeNodes: qtStats.nodeCount,
      quadtreeDepth: qtStats.maxDepthReached,
      lastMatchComputeMs: Number(this.lastMatchComputeMs.toFixed(3)),
    };

    return {
      tick: this.tickCount,
      timestamp: Date.now(),
      paused: this.paused,
      strategy: this.strategy,
      demandRatePerMin: this.demandRatePerMin,
      bounds: { ...this.bounds },
      landmarks: TORONTO_LANDMARKS,
      drivers: driverList,
      rides: activeRides,
      recentCompletions: this.recentCompletions.slice(0, 12),
      surgeZones,
      metrics,
    };
  }

  /**
   * Generates a realistic synthetic Toronto dispatch scenario (N riders × M drivers)
   * for live Greedy vs. Hungarian strategy comparison benchmarks.
   */
  generateComparisonScenario(
    riderCount = 30,
    driverCount = 100,
    seed = 20260416,
  ): { requests: RideRequest[]; drivers: DriverLocation[] } {
    const rng = createSeededRng(seed);
    const drivers: DriverLocation[] = [];
    const requests: RideRequest[] = [];

    const pickTier = (): VehicleTier => {
      const r = rng();
      if (r < 0.64) return 'standard';
      if (r < 0.86) return 'ev';
      return 'xl';
    };

    for (let i = 0; i < driverCount; i++) {
      const pos = this.sampleTorontoPointWithRng(rng);
      drivers.push({
        id: `CMP-DRV-${(i + 1).toString().padStart(3, '0')}`,
        name: DRIVER_NAMES[i % DRIVER_NAMES.length]!,
        lat: pos.lat,
        lon: pos.lon,
        tier: pickTier(),
        status: 'idle',
        rating: Number((4.55 + rng() * 0.45).toFixed(2)),
        headingDeg: Math.round(rng() * 360),
        speedKmh: 26 + Math.round(rng() * 12),
        geohash: encode(pos.lat, pos.lon, 6),
        activeRideId: null,
        completedTrips: Math.floor(rng() * 80),
      });
    }

    for (let i = 0; i < riderCount; i++) {
      const pickup = this.sampleTorontoPointWithRng(rng);
      const dropoff = this.sampleTorontoPointWithRng(rng);
      requests.push({
        id: `CMP-RD-${(i + 1).toString().padStart(3, '0')}`,
        riderName: RIDER_NAMES[i % RIDER_NAMES.length]!,
        pickup,
        dropoff,
        tier: pickTier(),
        status: 'waiting',
        pickupGeohash: encode(pickup.lat, pickup.lon, 6),
        requestedAt: Date.now(),
        matchedAt: null,
        pickedUpAt: null,
        completedAt: null,
        driverId: null,
        pickupDistanceKm: null,
        pickupEtaMin: null,
        surgeMultiplier: 1.0,
        estimatedFareCad: 18.5,
      });
    }

    return { requests, drivers };
  }

  private dispatchWaitingRides(): void {
    const waiting = this.getWaitingRides();
    if (waiting.length === 0) {
      return;
    }

    const result = this.matcher.match(waiting, this.quadtree, this.strategy);
    this.lastMatchComputeMs = result.computeTimeMs;

    for (let i = 0; i < result.assignments.length; i++) {
      const assignment = result.assignments[i]!;
      const ride = this.rides.get(assignment.rideId);
      const driver = this.drivers.get(assignment.driverId);
      if (!ride || !driver || driver.status !== 'idle') {
        continue;
      }

      driver.status = 'en_route';
      driver.activeRideId = ride.id;
      driver.headingDeg = initialBearingDeg(driver, ride.pickup);

      ride.status = 'matched';
      ride.driverId = driver.id;
      ride.matchedAt = Date.now();
      ride.pickupDistanceKm = assignment.pickupDistanceKm;
      ride.pickupEtaMin = assignment.pickupEtaMin;

      this.pickupEtaSamples.push(assignment.pickupEtaMin);
      if (this.pickupEtaSamples.length > 100) {
        this.pickupEtaSamples.shift();
      }
      this.pickupDistanceSamples.push(assignment.pickupDistanceKm);
      if (this.pickupDistanceSamples.length > 100) {
        this.pickupDistanceSamples.shift();
      }
    }
  }

  private getWaitingRides(): RideRequest[] {
    const waiting: RideRequest[] = [];
    for (const ride of this.rides.values()) {
      if (ride.status === 'waiting') {
        waiting.push(ride);
      }
    }
    return waiting;
  }

  private seedFleet(count: number): void {
    for (let i = 0; i < count; i++) {
      const pos = this.sampleTorontoPointWithRng(this.rng);
      const driver: DriverLocation = {
        id: `DRV-${(i + 1).toString().padStart(3, '0')}`,
        name: DRIVER_NAMES[i % DRIVER_NAMES.length]!,
        lat: pos.lat,
        lon: pos.lon,
        tier: this.randomTier(),
        status: 'idle',
        rating: Number((4.62 + this.rng() * 0.38).toFixed(2)),
        headingDeg: Math.round(this.rng() * 360),
        speedKmh: 28 + Math.round(this.rng() * 10),
        geohash: encode(pos.lat, pos.lon, 6),
        activeRideId: null,
        completedTrips: Math.floor(this.rng() * 40),
      };
      this.drivers.set(driver.id, driver);
      this.quadtree.insert(driver);
    }
  }

  private randomTier(): VehicleTier {
    const r = this.rng();
    if (r < 0.64) return 'standard';
    if (r < 0.86) return 'ev';
    return 'xl';
  }

  private sampleTorontoDemandPoint(): Coordinates {
    return this.sampleTorontoPointWithRng(this.rng);
  }

  private sampleTorontoPointWithRng(rng: () => number): Coordinates {
    // 65% clustered around major Toronto landmarks/corridors, 35% city-wide.
    if (rng() < 0.65) {
      const hub = TORONTO_LANDMARKS[Math.floor(rng() * TORONTO_LANDMARKS.length)]!;
      const lat = hub.lat + (rng() - 0.5) * 0.024;
      const lon = hub.lon + (rng() - 0.5) * 0.032;
      return this.clampToBounds({ lat, lon });
    }
    return {
      lat: this.bounds.minLat + rng() * (this.bounds.maxLat - this.bounds.minLat),
      lon: this.bounds.minLon + rng() * (this.bounds.maxLon - this.bounds.minLon),
    };
  }

  private pickRealisticDropoff(pickup: Coordinates): Coordinates {
    for (let attempt = 0; attempt < 6; attempt++) {
      const candidate = this.sampleTorontoDemandPoint();
      if (haversineDistanceKm(pickup, candidate) >= 1.2) {
        return candidate;
      }
    }
    return this.clampToBounds(destinationPoint(pickup, 3.5, this.rng() * 360));
  }

  private clampToBounds(point: Coordinates): Coordinates {
    return {
      lat: Math.max(this.bounds.minLat, Math.min(this.bounds.maxLat, point.lat)),
      lon: Math.max(this.bounds.minLon, Math.min(this.bounds.maxLon, point.lon)),
    };
  }

  private emitSnapshot(snapshot?: SimulatorSnapshot): void {
    if (this.listeners.size === 0) {
      return;
    }
    const payload = snapshot ?? this.getSnapshot();
    for (const listener of this.listeners) {
      listener(payload);
    }
  }
}
