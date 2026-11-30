import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DriverLocation, RideRequest, VehicleTier } from '../src/types.js';
import { isTierCompatible, RideMatcher } from '../src/dispatch/matcher.js';
import { encode } from '../src/geo/geohash.js';
import { CitySimulator } from '../src/sim/simulator.js';

function makeDriver(
  id: string,
  lat: number,
  lon: number,
  tier: VehicleTier = 'standard',
  rating = 4.9,
): DriverLocation {
  return {
    id,
    name: id,
    lat,
    lon,
    tier,
    status: 'idle',
    rating,
    headingDeg: 0,
    speedKmh: 30,
    geohash: encode(lat, lon, 6),
    activeRideId: null,
    completedTrips: 10,
  };
}

function makeRide(id: string, lat: number, lon: number, tier: VehicleTier = 'standard'): RideRequest {
  return {
    id,
    riderName: id,
    pickup: { lat, lon },
    dropoff: { lat: lat + 0.02, lon: lon + 0.02 },
    tier,
    status: 'waiting',
    pickupGeohash: encode(lat, lon, 6),
    requestedAt: Date.now(),
    matchedAt: null,
    pickedUpAt: null,
    completedAt: null,
    driverId: null,
    pickupDistanceKm: null,
    pickupEtaMin: null,
    surgeMultiplier: 1.0,
    estimatedFareCad: 15,
  };
}

describe('RideMatcher (Greedy KNN vs Hungarian Batch Optimal)', () => {
  it('enforces vehicle tier compatibility rules accurately', () => {
    assert.equal(isTierCompatible('standard', 'standard'), true);
    assert.equal(isTierCompatible('standard', 'ev'), true);
    assert.equal(isTierCompatible('standard', 'xl'), true);

    assert.equal(isTierCompatible('ev', 'ev'), true);
    assert.equal(isTierCompatible('ev', 'standard'), false);
    assert.equal(isTierCompatible('ev', 'xl'), false);

    assert.equal(isTierCompatible('xl', 'xl'), true);
    assert.equal(isTierCompatible('xl', 'standard'), false);
    assert.equal(isTierCompatible('xl', 'ev'), false);
  });

  it('outperforms FIFO greedy on a spatial trap where early selection blocks optimal fleet match', () => {
    // Rider A arrives first at (43.650, -79.380); Rider B is just east at (43.650, -79.355).
    // Driver 1 is between them, slightly closer to A at (43.650, -79.365) (1.21 km from A, 0.80 km from B).
    // Driver 2 is west of A at (43.650, -79.398) (1.45 km from A, 3.46 km from B).
    // FIFO greedy: Rider A grabs Driver 1 (1.21 km), leaving Rider B stuck with Driver 2 (3.46 km) -> total 4.67 km!
    // Hungarian: Rider A takes Driver 2 (1.45 km) + Rider B takes Driver 1 (0.80 km) -> total 2.25 km (>50% savings)!
    const drivers = [
      makeDriver('D1', 43.650, -79.365),
      makeDriver('D2', 43.650, -79.398),
    ];
    const requests = [
      makeRide('R-A', 43.650, -79.380),
      makeRide('R-B', 43.650, -79.355),
    ];

    const matcher = new RideMatcher({ maxPickupRadiusKm: 10, ratingPenaltyWeight: 0 });
    const cmp = matcher.compareStrategies(requests, drivers);

    assert.equal(cmp.greedy.matchedCount, 2);
    assert.equal(cmp.batchOptimal.matchedCount, 2);
    assert.ok(
      cmp.batchOptimal.totalPickupKm < cmp.greedy.totalPickupKm * 0.6,
      `Expected Hungarian (${cmp.batchOptimal.totalPickupKm} km) to drastically beat Greedy (${cmp.greedy.totalPickupKm} km)`,
    );
    assert.ok(cmp.savings.avgEtaSavingsPct > 40, `Expected >40% ETA savings, got ${cmp.savings.avgEtaSavingsPct}%`);
  });

  it('never produces worse total objective cost than greedy on realistic Toronto scenarios', () => {
    const sim = new CitySimulator({ driverCount: 60, seed: 42 });
    const matcher = new RideMatcher({ maxPickupRadiusKm: 12, candidatesPerRider: 60 });

    for (let s = 0; s < 5; s++) {
      const { requests, drivers } = sim.generateComparisonScenario(25, 35, 1000 + s);
      const cmp = matcher.compareStrategies(requests, drivers);

      assert.ok(cmp.batchOptimal.matchedCount >= cmp.greedy.matchedCount);
      if (cmp.batchOptimal.matchedCount === cmp.greedy.matchedCount) {
        assert.ok(
          cmp.batchOptimal.totalCost <= cmp.greedy.totalCost + 0.01,
          `Batch optimal cost ${cmp.batchOptimal.totalCost} should be <= greedy ${cmp.greedy.totalCost}`,
        );
      }
    }
  });

  it('leaves riders unmatched when no compatible driver is within maxPickupRadiusKm', () => {
    const drivers = [
      makeDriver('D-FAR', 43.75, -79.50, 'standard'), // ~15 km from Union Station
      makeDriver('D-NEAR-STD', 43.645, -79.381, 'standard'),
    ];
    const requests = [makeRide('R-XL', 43.6453, -79.3806, 'xl')];

    const matcher = new RideMatcher({ maxPickupRadiusKm: 5 });
    const cmp = matcher.compareStrategies(requests, drivers);
    assert.equal(cmp.greedy.matchedCount, 0);
    assert.equal(cmp.batchOptimal.matchedCount, 0);
  });
});
