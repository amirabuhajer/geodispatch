import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  boundingBox,
  boxContainsPoint,
  destinationPoint,
  haversineDistanceKm,
  initialBearingDeg,
  minDistanceToBoxKm,
} from '../src/geo/haversine.js';
import { createSeededRng } from '../src/geo/benchmark.js';

describe('Haversine & Spherical Geometry', () => {
  it('returns 0 distance for identical coordinates', () => {
    const unionStation = { lat: 43.6453, lon: -79.3806 };
    assert.equal(haversineDistanceKm(unionStation, unionStation), 0);
  });

  it('matches known real-world geodesic distances accurately', () => {
    // CN Tower to Union Station (~0.60 km)
    const cnTower = { lat: 43.6426, lon: -79.3871 };
    const unionStation = { lat: 43.6453, lon: -79.3806 };
    const downtownDist = haversineDistanceKm(cnTower, unionStation);
    assert.ok(downtownDist > 0.55 && downtownDist < 0.65, `Expected ~0.60 km, got ${downtownDist}`);

    // Toronto to Montreal (~504 km)
    const toronto = { lat: 43.6532, lon: -79.3832 };
    const montreal = { lat: 45.5017, lon: -73.5673 };
    const corridorDist = haversineDistanceKm(toronto, montreal);
    assert.ok(
      Math.abs(corridorDist - 504.2) < 2.0,
      `Expected ~504.2 km, got ${corridorDist}`,
    );

    // 1 degree along equator (~111.195 km)
    const eqDist = haversineDistanceKm({ lat: 0, lon: 0 }, { lat: 0, lon: 1 });
    assert.ok(Math.abs(eqDist - 111.195) < 0.05, `Expected ~111.195 km, got ${eqDist}`);
  });

  it('computes cardinal initial bearings accurately', () => {
    const origin = { lat: 43.65, lon: -79.38 };
    assert.ok(Math.abs(initialBearingDeg(origin, { lat: 44.65, lon: -79.38 }) - 0) < 0.01);
    assert.ok(Math.abs(initialBearingDeg(origin, { lat: 42.65, lon: -79.38 }) - 180) < 0.01);
    const eastBearing = initialBearingDeg(origin, { lat: 43.65, lon: -79.37 });
    assert.ok(Math.abs(eastBearing - 90) < 0.1, `Expected ~90 deg, got ${eastBearing}`);
    const westBearing = initialBearingDeg(origin, { lat: 43.65, lon: -79.39 });
    assert.ok(Math.abs(westBearing - 270) < 0.1, `Expected ~270 deg, got ${westBearing}`);
  });

  it('round-trips destinationPoint projection with distance and bearing', () => {
    const origin = { lat: 43.6532, lon: -79.3832 };
    const bearings = [0, 45, 90, 137.5, 225, 315];
    for (const bearing of bearings) {
      const dest = destinationPoint(origin, 12.5, bearing);
      const dist = haversineDistanceKm(origin, dest);
      const calcBearing = initialBearingDeg(origin, dest);
      assert.ok(Math.abs(dist - 12.5) < 1e-6, `Distance drift ${dist} for bearing ${bearing}`);
      assert.ok(
        Math.abs(calcBearing - bearing) < 1e-4,
        `Bearing drift ${calcBearing} vs ${bearing}`,
      );
    }
  });

  it('guarantees boundingBox enclosure and exact minDistanceToBoxKm lower bound', () => {
    const center = { lat: 43.6532, lon: -79.3832 };
    const radiusKm = 5.0;
    const box = boundingBox(center, radiusKm);

    for (let deg = 0; deg < 360; deg += 5) {
      const edge = destinationPoint(center, radiusKm * 0.9999, deg);
      assert.equal(boxContainsPoint(box, edge), true, `Edge at ${deg} deg must lie in bbox`);
    }

    // Verify lower bound across 250 randomized points and boxes (including high latitudes)
    const rng = createSeededRng(777);
    for (let i = 0; i < 250; i++) {
      const minLat = -70 + rng() * 130;
      const maxLat = Math.min(85, minLat + 0.1 + rng() * 5);
      const minLon = -170 + rng() * 320;
      const maxLon = Math.min(179, minLon + 0.1 + rng() * 8);
      const testBox = { minLat, maxLat, minLon, maxLon };

      const query = { lat: -75 + rng() * 150, lon: -175 + rng() * 350 };
      const lowerBound = minDistanceToBoxKm(query, testBox);

      const insidePt = {
        lat: minLat + rng() * (maxLat - minLat),
        lon: minLon + rng() * (maxLon - minLon),
      };
      const actualDist = haversineDistanceKm(query, insidePt);
      assert.ok(
        lowerBound <= actualDist + 1e-9,
        `Lower bound ${lowerBound} exceeded actual distance ${actualDist}`,
      );
    }
  });
});
