import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GeoPoint } from '../src/types.js';
import { GeoQuadtree } from '../src/geo/quadtree.js';
import { bruteForceKNearest, createSeededRng } from '../src/geo/benchmark.js';
import { haversineDistanceKm } from '../src/geo/haversine.js';

interface TestDriver extends GeoPoint {
  status: 'idle' | 'busy';
  tier: 'standard' | 'ev' | 'xl';
}

describe('Spatial GeoQuadtree Index', () => {
  it('supports insert, in-cell update, cross-cell relocation, remove, and collapse', () => {
    const bounds = { minLat: 43.6, maxLat: 43.76, minLon: -79.52, maxLon: -79.28 };
    const qt = new GeoQuadtree<TestDriver>({ bounds, capacity: 4, maxDepth: 10 });

    const drivers: TestDriver[] = [];
    const rng = createSeededRng(99);
    for (let i = 0; i < 30; i++) {
      const drv: TestDriver = {
        id: `d-${i}`,
        lat: bounds.minLat + rng() * (bounds.maxLat - bounds.minLat),
        lon: bounds.minLon + rng() * (bounds.maxLon - bounds.minLon),
        status: 'idle',
        tier: 'standard',
      };
      drivers.push(drv);
      assert.equal(qt.insert(drv), true);
    }

    assert.equal(qt.size, 30);
    assert.ok(qt.getStats().nodeCount > 1, 'Tree should subdivide beyond capacity 4');

    // Update one driver in place and move another across the entire map
    const d0 = { ...drivers[0]!, lat: drivers[0]!.lat + 0.0001 };
    assert.equal(qt.update(d0), true);
    assert.equal(qt.get('d-0')?.lat, d0.lat);

    const d1 = { ...drivers[1]!, lat: 43.755, lon: -79.29 };
    assert.equal(qt.update(d1), true);
    assert.equal(qt.get('d-1')?.lat, 43.755);

    // Remove all drivers and ensure tree collapses cleanly back to root leaf
    for (const drv of drivers) {
      assert.equal(qt.remove(drv.id), true);
    }
    assert.equal(qt.size, 0);
    assert.equal(qt.remove('non-existent'), false);
    assert.equal(qt.getStats().nodeCount, 1);
  });

  it('matches brute-force queryRadius identically across 500 random points', () => {
    const bounds = { minLat: 43.6, maxLat: 43.76, minLon: -79.52, maxLon: -79.28 };
    const qt = new GeoQuadtree<TestDriver>({ bounds, capacity: 8, maxDepth: 14 });
    const rng = createSeededRng(2026);
    const items: TestDriver[] = [];

    for (let i = 0; i < 500; i++) {
      const item: TestDriver = {
        id: `drv-${i.toString().padStart(4, '0')}`,
        lat: bounds.minLat + rng() * (bounds.maxLat - bounds.minLat),
        lon: bounds.minLon + rng() * (bounds.maxLon - bounds.minLon),
        status: rng() < 0.7 ? 'idle' : 'busy',
        tier: 'standard',
      };
      items.push(item);
      qt.insert(item);
    }

    const radii = [0.5, 1.5, 4.0, 10.0];
    for (let q = 0; q < 20; q++) {
      const lat = bounds.minLat + rng() * (bounds.maxLat - bounds.minLat);
      const lon = bounds.minLon + rng() * (bounds.maxLon - bounds.minLon);
      const radius = radii[q % radii.length]!;

      const qtResults = qt.queryRadius(lat, lon, radius);
      const expected = items
        .map((item) => ({ item, distanceKm: haversineDistanceKm({ lat, lon }, item) }))
        .filter((r) => r.distanceKm <= radius)
        .sort((a, b) => a.distanceKm - b.distanceKm || a.item.id.localeCompare(b.item.id));

      assert.deepEqual(
        qtResults.map((r) => r.item.id),
        expected.map((r) => r.item.id),
      );
    }
  });

  it('achieves 100% exact kNearest parity with bruteForceKNearest across 2,000 points', () => {
    const bounds = { minLat: 43.58, maxLat: 43.82, minLon: -79.62, maxLon: -79.18 };
    const qt = new GeoQuadtree<TestDriver>({ bounds, capacity: 12, maxDepth: 16 });
    const rng = createSeededRng(416);
    const items: TestDriver[] = [];

    for (let i = 0; i < 2000; i++) {
      const item: TestDriver = {
        id: `d-${i.toString().padStart(5, '0')}`,
        lat: bounds.minLat + rng() * (bounds.maxLat - bounds.minLat),
        lon: bounds.minLon + rng() * (bounds.maxLon - bounds.minLon),
        status: 'idle',
        tier: 'standard',
      };
      items.push(item);
      qt.insert(item);
    }

    const ks = [1, 3, 5, 10, 25];
    for (let q = 0; q < 60; q++) {
      const lat = bounds.minLat + rng() * (bounds.maxLat - bounds.minLat);
      const lon = bounds.minLon + rng() * (bounds.maxLon - bounds.minLon);
      const k = ks[q % ks.length]!;
      const maxRadius = q % 3 === 0 ? 3.5 : Infinity;

      const qtRes = qt.kNearest(lat, lon, k, maxRadius);
      const bfRes = bruteForceKNearest(items, lat, lon, k, maxRadius);

      assert.deepEqual(
        qtRes.map((r) => r.item.id),
        bfRes.map((r) => r.item.id),
        `Parity mismatch on query ${q} (k=${k}, maxRadius=${maxRadius})`,
      );
    }
  });

  it('achieves exact kNearest parity when filtering by predicate', () => {
    const bounds = { minLat: 43.6, maxLat: 43.76, minLon: -79.52, maxLon: -79.28 };
    const qt = new GeoQuadtree<TestDriver>({ bounds, capacity: 8, maxDepth: 14 });
    const rng = createSeededRng(888);
    const items: TestDriver[] = [];
    const tiers: Array<'standard' | 'ev' | 'xl'> = ['standard', 'ev', 'xl'];

    for (let i = 0; i < 800; i++) {
      const item: TestDriver = {
        id: `flt-${i.toString().padStart(4, '0')}`,
        lat: bounds.minLat + rng() * (bounds.maxLat - bounds.minLat),
        lon: bounds.minLon + rng() * (bounds.maxLon - bounds.minLon),
        status: rng() < 0.4 ? 'idle' : 'busy',
        tier: tiers[i % 3]!,
      };
      items.push(item);
      qt.insert(item);
    }

    const predicate = (d: TestDriver) => d.status === 'idle' && d.tier === 'ev';
    for (let q = 0; q < 25; q++) {
      const lat = bounds.minLat + rng() * (bounds.maxLat - bounds.minLat);
      const lon = bounds.minLon + rng() * (bounds.maxLon - bounds.minLon);

      const qtRes = qt.kNearest(lat, lon, 7, 8.0, predicate);
      const bfRes = bruteForceKNearest(items, lat, lon, 7, 8.0, predicate);

      assert.deepEqual(
        qtRes.map((r) => r.item.id),
        bfRes.map((r) => r.item.id),
      );
    }
  });

  it('handles edge cases cleanly (empty tree, k=0, k>size, out-of-bounds insert)', () => {
    const bounds = { minLat: 43.6, maxLat: 43.76, minLon: -79.52, maxLon: -79.28 };
    const qt = new GeoQuadtree<TestDriver>({ bounds });

    assert.deepEqual(qt.kNearest(43.65, -79.38, 5), []);
    assert.deepEqual(qt.queryRadius(43.65, -79.38, 5), []);

    // Out of bounds point rejected gracefully
    assert.equal(
      qt.insert({ id: 'oob', lat: 45.5, lon: -73.5, status: 'idle', tier: 'standard' }),
      false,
    );
    assert.equal(qt.size, 0);

    qt.insert({ id: 'd1', lat: 43.65, lon: -79.38, status: 'idle', tier: 'standard' });
    qt.insert({ id: 'd2', lat: 43.66, lon: -79.39, status: 'idle', tier: 'ev' });

    assert.deepEqual(qt.kNearest(43.65, -79.38, 0), []);
    assert.equal(qt.kNearest(43.65, -79.38, 10).length, 2);
  });
});
