import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  adjacent,
  decode,
  decodeBounds,
  encode,
  neighbors,
  neighborsList,
} from '../src/geo/geohash.js';
import { createSeededRng } from '../src/geo/benchmark.js';

describe('Base32 Geohash (From Scratch)', () => {
  it('matches known canonical Geohash reference vectors', () => {
    // Classic Wikipedia test vector: (42.6, -5.6) -> ezs42
    assert.equal(encode(42.6, -5.6, 5), 'ezs42');
    const decodedEz = decode('ezs42');
    assert.ok(Math.abs(decodedEz.lat - 42.605) < 0.025);
    assert.ok(Math.abs(decodedEz.lon - -5.603) < 0.025);

    // Toronto CN Tower -> starts with dpz83
    const cnHash = encode(43.6426, -79.3871, 7);
    assert.equal(cnHash.slice(0, 5), 'dpz83');

    // San Francisco -> starts with 9q8yy
    assert.equal(encode(37.7749, -122.4194, 5), '9q8yy');

    // London -> starts with gcpvj
    assert.equal(encode(51.5074, -0.1278, 5), 'gcpvj');
  });

  it('satisfies exact encode -> decode bounding box invariants globally', () => {
    const rng = createSeededRng(12345);
    for (let i = 0; i < 150; i++) {
      const lat = -85 + rng() * 170;
      const lon = -179 + rng() * 358;
      const precision = 1 + (i % 10);
      const hash = encode(lat, lon, precision);
      assert.equal(hash.length, precision);

      const decoded = decode(hash);
      assert.ok(lat >= decoded.bounds.minLat - 1e-12 && lat <= decoded.bounds.maxLat + 1e-12);
      assert.ok(lon >= decoded.bounds.minLon - 1e-12 && lon <= decoded.bounds.maxLon + 1e-12);
      assert.ok(Math.abs(decoded.lat - lat) <= decoded.error.lat + 1e-12);
      assert.ok(Math.abs(decoded.lon - lon) <= decoded.error.lon + 1e-12);
    }
  });

  it('computes all 8 geometrically adjacent neighbors accurately', () => {
    const samples = [
      encode(43.6453, -79.3806, 6), // Union Station (even length)
      encode(43.6629, -79.3957, 7), // U of T (odd length)
      encode(43.6503, -79.3596, 5), // Distillery District (odd length)
      'dpz83z', // border character test
      'dpz830', // border character test
    ];

    for (const centerHash of samples) {
      const center = decode(centerHash);
      const cellHeight = center.bounds.maxLat - center.bounds.minLat;
      const cellWidth = center.bounds.maxLon - center.bounds.minLon;
      const n = neighbors(centerHash);
      const list = neighborsList(centerHash);

      assert.equal(new Set(list).size, 8, `Expected 8 unique neighbors for ${centerHash}`);
      assert.equal(list.includes(centerHash), false);

      // Verify every direction matches encoding the stepped coordinate
      assert.equal(
        n.n,
        encode(center.lat + cellHeight, center.lon, centerHash.length),
      );
      assert.equal(
        n.s,
        encode(center.lat - cellHeight, center.lon, centerHash.length),
      );
      assert.equal(
        n.e,
        encode(center.lat, center.lon + cellWidth, centerHash.length),
      );
      assert.equal(
        n.w,
        encode(center.lat, center.lon - cellWidth, centerHash.length),
      );
      assert.equal(
        n.ne,
        encode(center.lat + cellHeight, center.lon + cellWidth, centerHash.length),
      );
      assert.equal(
        n.sw,
        encode(center.lat - cellHeight, center.lon - cellWidth, centerHash.length),
      );

      // Symmetry: north of south == center, east of west == center
      assert.equal(adjacent(n.s, 'n'), centerHash);
      assert.equal(adjacent(n.w, 'e'), centerHash);
    }
  });

  it('handles case-insensitive decoding cleanly', () => {
    const upper = decodeBounds('DPZ83D');
    const lower = decodeBounds('dpz83d');
    assert.deepEqual(upper, lower);
  });

  it('rejects invalid coordinates, precisions, and Base32 characters', () => {
    assert.throws(() => encode(91, 0, 6), RangeError);
    assert.throws(() => encode(0, -181, 6), RangeError);
    assert.throws(() => encode(43.65, -79.38, 0), RangeError);
    assert.throws(() => encode(43.65, -79.38, 13), RangeError);
    assert.throws(() => decode(''));
    assert.throws(() => decode('dpz83a')); // 'a' is excluded from Base32
    assert.throws(() => decode('dpz83i')); // 'i' is excluded from Base32
    assert.throws(() => decode('dpz83l')); // 'l' is excluded from Base32
    assert.throws(() => decode('dpz83o')); // 'o' is excluded from Base32
  });
});
