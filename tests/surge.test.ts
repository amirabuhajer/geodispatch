import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SurgePricingEngine } from '../src/pricing/surge.js';
import { decode, encode, neighborsList } from '../src/geo/geohash.js';

describe('Dynamic Geohash Surge & Ontario Fare Estimator', () => {
  it('clamps surge multipliers smoothly between 1.0x and 3.0x', () => {
    const engine = new SurgePricingEngine({ precision: 6 });
    const union = { lat: 43.6453, lon: -79.3806 };

    // Abundant supply, zero demand -> 1.0x
    const idleDrivers = Array.from({ length: 10 }, () => ({
      lat: union.lat,
      lon: union.lon,
      status: 'idle' as const,
    }));
    engine.updateFromFleet(idleDrivers, []);
    assert.equal(engine.getMultiplierAt(union).multiplier, 1.0);

    // Extreme demand spike (40 waiting riders, 0 drivers) -> clamped strictly at 3.0x
    const extremeDemand = Array.from({ length: 40 }, () => ({
      pickup: union,
      status: 'waiting' as const,
    }));
    engine.updateFromFleet([], extremeDemand);
    const peak = engine.getMultiplierAt(union);
    assert.equal(peak.multiplier, 3.0);
    assert.equal(peak.level, 'peak');
  });

  it('applies 8-neighbor spatial smoothing across Geohash-6 borders', () => {
    const engine = new SurgePricingEngine({ precision: 6, selfWeight: 0.6 });
    const hotspot = { lat: 43.6435, lon: -79.3791 };
    const hotspotHash = encode(hotspot.lat, hotspot.lon, 6);

    // Put heavy demand exclusively inside the center cell
    const riders = Array.from({ length: 12 }, () => ({
      pickup: hotspot,
      status: 'waiting' as const,
    }));
    engine.updateFromFleet([], riders);

    const centerMult = engine.getMultiplierAt(hotspot).multiplier;
    const neighborHashes = neighborsList(hotspotHash);
    const firstNeighborCenter = decode(neighborHashes[0]!);
    const neighborMult = engine.getMultiplierAt(firstNeighborCenter).multiplier;

    assert.ok(centerMult > 1.8, `Expected elevated center surge, got ${centerMult}`);
    assert.ok(
      neighborMult > 1.0 && neighborMult < centerMult,
      `Neighbor surge (${neighborMult}) should feather smoothly between 1.0 and center (${centerMult})`,
    );
  });

  it('applies manual surge events and decays them smoothly over ticks', () => {
    const engine = new SurgePricingEngine({ precision: 6 });
    const arena = { lat: 43.6435, lon: -79.3791 };

    engine.applySurgeEvent(arena, 1.0);
    const initial = engine.getMultiplierAt(arena).multiplier;
    assert.ok(initial >= 1.9, `Expected >=1.9x immediately after surge event, got ${initial}`);

    for (let i = 0; i < 40; i++) {
      engine.decayManualBoosts(0.92);
    }
    engine.updateFromFleet([], []);
    const decayed = engine.getMultiplierAt(arena).multiplier;
    assert.ok(decayed < initial, `Expected surge to decay from ${initial}, got ${decayed}`);
  });

  it('computes exact transparent Ontario fare breakdowns including 13% HST across tiers', () => {
    const engine = new SurgePricingEngine();
    const pickup = { lat: 43.6453, lon: -79.3806 }; // Union Station
    const dropoff = { lat: 43.6709, lon: -79.3933 }; // Yorkville (~3 km straight-line)

    const std = engine.estimateFare({ pickup, dropoff, tier: 'standard', surgeMultiplier: 1.5 });
    const ev = engine.estimateFare({ pickup, dropoff, tier: 'ev', surgeMultiplier: 1.5 });
    const xl = engine.estimateFare({ pickup, dropoff, tier: 'xl', surgeMultiplier: 1.5 });

    for (const quote of [std, ev, xl]) {
      const b = quote.breakdown;
      const lineSum = Number(
        (
          b.baseFare +
          b.distanceCharge +
          b.timeCharge +
          b.tierAdjustment +
          b.minimumFareAdjustment +
          b.surgeCharge +
          b.bookingFee
        ).toFixed(2),
      );
      assert.equal(lineSum, b.subtotal, `Line items must sum exactly to subtotal for ${quote.tier}`);
      assert.equal(b.hstRate, 0.13);
      assert.equal(b.hstAmount, Number((b.subtotal * 0.13).toFixed(2)));
      assert.equal(b.total, Number((b.subtotal + b.hstAmount).toFixed(2)));
      assert.equal(quote.currency, 'CAD');
    }

    assert.ok(std.breakdown.total < ev.breakdown.total);
    assert.ok(ev.breakdown.total < xl.breakdown.total);
  });

  it('applies minimum fare adjustment cleanly on ultra-short trips', () => {
    const engine = new SurgePricingEngine({ minimumRideFare: 8.5 });
    const pickup = { lat: 43.6453, lon: -79.3806 };
    const dropoff = { lat: 43.6455, lon: -79.3807 }; // ~25 meters away

    const quote = engine.estimateFare({ pickup, dropoff, tier: 'standard', surgeMultiplier: 1.0 });
    assert.ok(
      quote.breakdown.minimumFareAdjustment > 0,
      'Ultra-short trip should trigger minimum fare adjustment',
    );
    const b = quote.breakdown;
    const sum = Number(
      (
        b.baseFare +
        b.distanceCharge +
        b.timeCharge +
        b.tierAdjustment +
        b.minimumFareAdjustment +
        b.surgeCharge +
        b.bookingFee
      ).toFixed(2),
    );
    assert.equal(sum, b.subtotal);
  });
});
