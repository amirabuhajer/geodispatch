/**
 * Core domain types for GeoDispatch.
 */

export interface Coordinates {
  lat: number;
  lon: number;
}

export interface BoundingBox {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export interface GeoPoint extends Coordinates {
  id: string;
}

export type VehicleTier = 'standard' | 'ev' | 'xl';

export type DriverStatus = 'idle' | 'en_route' | 'on_trip';

export type RideStatus = 'waiting' | 'matched' | 'in_progress' | 'completed' | 'cancelled';

export type MatchingStrategy = 'greedy' | 'batch_optimal';

export interface DriverLocation extends GeoPoint {
  name: string;
  tier: VehicleTier;
  status: DriverStatus;
  rating: number;
  headingDeg: number;
  speedKmh: number;
  geohash: string;
  activeRideId: string | null;
  completedTrips: number;
}

export interface RideRequest {
  id: string;
  riderName: string;
  pickup: Coordinates;
  dropoff: Coordinates;
  tier: VehicleTier;
  status: RideStatus;
  pickupGeohash: string;
  requestedAt: number;
  matchedAt: number | null;
  pickedUpAt: number | null;
  completedAt: number | null;
  driverId: string | null;
  pickupDistanceKm: number | null;
  pickupEtaMin: number | null;
  surgeMultiplier: number;
  estimatedFareCad: number;
}

export interface GeoSearchResult<T extends GeoPoint> {
  item: T;
  distanceKm: number;
}

export interface DispatchAssignment {
  rideId: string;
  driverId: string;
  pickupDistanceKm: number;
  pickupEtaMin: number;
  cost: number;
  exactTierMatch: boolean;
}

export interface StrategyMetrics {
  strategy: MatchingStrategy;
  matchedCount: number;
  unmatchedCount: number;
  totalPickupKm: number;
  avgPickupKm: number;
  avgEtaMin: number;
  maxEtaMin: number;
  totalCost: number;
  computeTimeMs: number;
  assignments: DispatchAssignment[];
}

export interface DispatchComparisonResult {
  riderCount: number;
  driverCount: number;
  greedy: StrategyMetrics;
  batchOptimal: StrategyMetrics;
  savings: {
    pickupKmSaved: number;
    pickupKmSavingsPct: number;
    avgEtaSavedMin: number;
    avgEtaSavingsPct: number;
    maxEtaSavedMin: number;
    maxEtaSavingsPct: number;
    additionalMatches: number;
  };
}

export type SurgeLevel = 'normal' | 'elevated' | 'high' | 'peak';

export interface SurgeZone {
  geohash: string;
  bounds: BoundingBox;
  center: Coordinates;
  supply: number;
  demand: number;
  smoothedSupply: number;
  smoothedDemand: number;
  multiplier: number;
  level: SurgeLevel;
}

export interface FareEstimate {
  currency: 'CAD';
  region: 'Toronto, ON';
  tier: VehicleTier;
  pickupGeohash: string;
  straightLineDistanceKm: number;
  estimatedRoadDistanceKm: number;
  estimatedDurationMin: number;
  estimatedPickupEtaMin: number | null;
  surgeMultiplier: number;
  surgeLevel: SurgeLevel;
  breakdown: {
    baseFare: number;
    distanceCharge: number;
    timeCharge: number;
    tierAdjustment: number;
    minimumFareAdjustment: number;
    surgeCharge: number;
    bookingFee: number;
    subtotal: number;
    hstRate: number;
    hstAmount: number;
    total: number;
  };
}

export interface SpatialBenchmarkEntry {
  driverCount: number;
  queries: number;
  k: number;
  quadtreeBuildMs: number;
  quadtreeAvgMs: number;
  quadtreeP95Ms: number;
  quadtreeQps: number;
  bruteForceAvgMs: number;
  bruteForceP95Ms: number;
  bruteForceQps: number;
  speedupFactor: number;
  parityVerified: boolean;
}

export interface SpatialBenchmarkReport {
  timestamp: string;
  seed: number;
  k: number;
  queriesPerScale: number;
  results: SpatialBenchmarkEntry[];
}

export interface Landmark {
  name: string;
  shortName: string;
  lat: number;
  lon: number;
}

export interface SimulatorMetrics {
  totalDrivers: number;
  idleDrivers: number;
  enRouteDrivers: number;
  onTripDrivers: number;
  waitingRides: number;
  activeRides: number;
  completedTrips: number;
  avgPickupEtaMin: number;
  avgPickupDistanceKm: number;
  peakSurgeMultiplier: number;
  activeSurgeZones: number;
  totalRevenueCad: number;
  quadtreeNodes: number;
  quadtreeDepth: number;
  lastMatchComputeMs: number;
}

export interface SimulatorSnapshot {
  tick: number;
  timestamp: number;
  paused: boolean;
  strategy: MatchingStrategy;
  demandRatePerMin: number;
  bounds: BoundingBox;
  landmarks: Landmark[];
  drivers: DriverLocation[];
  rides: RideRequest[];
  recentCompletions: RideRequest[];
  surgeZones: SurgeZone[];
  metrics: SimulatorMetrics;
}
