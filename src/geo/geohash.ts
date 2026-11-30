import type { BoundingBox } from '../types.js';

/**
 * Standard Geohash Base32 alphabet (excludes 'a', 'i', 'l', 'o').
 */
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

const BASE32_LOOKUP = new Map<string, number>(
  Array.from(BASE32).map((ch, idx) => [ch, idx]),
);

export type CardinalDirection = 'n' | 's' | 'e' | 'w';

export interface DecodedGeohash {
  lat: number;
  lon: number;
  error: {
    lat: number;
    lon: number;
  };
  bounds: BoundingBox;
}

export interface GeohashNeighbors {
  n: string;
  ne: string;
  e: string;
  se: string;
  s: string;
  sw: string;
  w: string;
  nw: string;
}

const NEIGHBOR_TABLE: Record<CardinalDirection, { even: string; odd: string }> = {
  n: {
    even: 'p0r21436x8zb9dcf5h7kjnmqesgutwvy',
    odd: 'bc01fg45238967deuvhjyznpkmstqrwx',
  },
  s: {
    even: '14365h7k9dcfesgujnmqp0r2twvyx8zb',
    odd: '238967debc01fg45kmstqrwxuvhjyznp',
  },
  e: {
    even: 'bc01fg45238967deuvhjyznpkmstqrwx',
    odd: 'p0r21436x8zb9dcf5h7kjnmqesgutwvy',
  },
  w: {
    even: '238967debc01fg45kmstqrwxuvhjyznp',
    odd: '14365h7k9dcfesgujnmqp0r2twvyx8zb',
  },
};

const BORDER_TABLE: Record<CardinalDirection, { even: string; odd: string }> = {
  n: { even: 'prxz', odd: 'bcfguvyz' },
  s: { even: '028b', odd: '0145hjnp' },
  e: { even: 'bcfguvyz', odd: 'prxz' },
  w: { even: '0145hjnp', odd: '028b' },
};

/**
 * Encodes a WGS84 latitude/longitude coordinate into a Base32 Geohash string
 * from scratch by bit-interleaving longitude (even bits) and latitude (odd bits).
 */
export function encode(lat: number, lon: number, precision = 7): string {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new RangeError(`Latitude must be in [-90, 90], got ${lat}`);
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RangeError(`Longitude must be in [-180, 180], got ${lon}`);
  }
  if (!Number.isInteger(precision) || precision < 1 || precision > 12) {
    throw new RangeError(`Precision must be an integer in [1, 12], got ${precision}`);
  }

  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;

  let isEvenBit = true;
  let bitCount = 0;
  let charIndex = 0;
  let hash = '';

  while (hash.length < precision) {
    if (isEvenBit) {
      const mid = (lonMin + lonMax) * 0.5;
      if (lon >= mid) {
        charIndex = (charIndex << 1) | 1;
        lonMin = mid;
      } else {
        charIndex <<= 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) * 0.5;
      if (lat >= mid) {
        charIndex = (charIndex << 1) | 1;
        latMin = mid;
      } else {
        charIndex <<= 1;
        latMax = mid;
      }
    }

    isEvenBit = !isEvenBit;
    bitCount++;

    if (bitCount === 5) {
      hash += BASE32[charIndex]!;
      bitCount = 0;
      charIndex = 0;
    }
  }

  return hash;
}

/**
 * Decodes a Base32 Geohash string into its exact latitude/longitude bounding box.
 */
export function decodeBounds(hash: string): BoundingBox {
  const normalized = hash.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new Error('Geohash must be a non-empty string');
  }

  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let isEvenBit = true;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    const value = BASE32_LOOKUP.get(ch);
    if (value === undefined) {
      throw new Error(`Invalid Base32 Geohash character "${ch}" at index ${i}`);
    }

    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isEvenBit) {
        const mid = (lonMin + lonMax) * 0.5;
        if ((value & mask) !== 0) {
          lonMin = mid;
        } else {
          lonMax = mid;
        }
      } else {
        const mid = (latMin + latMax) * 0.5;
        if ((value & mask) !== 0) {
          latMin = mid;
        } else {
          latMax = mid;
        }
      }
      isEvenBit = !isEvenBit;
    }
  }

  return {
    minLat: latMin,
    maxLat: latMax,
    minLon: lonMin,
    maxLon: lonMax,
  };
}

/**
 * Decodes a Base32 Geohash into its center point, half-width error margins,
 * and full bounding box.
 */
export function decode(hash: string): DecodedGeohash {
  const bounds = decodeBounds(hash);
  return {
    lat: (bounds.minLat + bounds.maxLat) * 0.5,
    lon: (bounds.minLon + bounds.maxLon) * 0.5,
    error: {
      lat: (bounds.maxLat - bounds.minLat) * 0.5,
      lon: (bounds.maxLon - bounds.minLon) * 0.5,
    },
    bounds,
  };
}

/**
 * Computes the adjacent Geohash cell in one of the four cardinal directions.
 */
export function adjacent(hash: string, direction: CardinalDirection): string {
  const normalized = hash.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new Error('Geohash must be a non-empty string');
  }

  const lastChar = normalized[normalized.length - 1]!;
  if (!BASE32_LOOKUP.has(lastChar)) {
    throw new Error(`Invalid Base32 Geohash character "${lastChar}"`);
  }

  let parent = normalized.slice(0, -1);
  const parity: 'even' | 'odd' = normalized.length % 2 === 0 ? 'even' : 'odd';

  if (BORDER_TABLE[direction][parity].includes(lastChar) && parent.length > 0) {
    parent = adjacent(parent, direction);
  }

  const neighborIndex = NEIGHBOR_TABLE[direction][parity].indexOf(lastChar);
  return parent + BASE32[neighborIndex]!;
}

/**
 * Computes all 8 surrounding Geohash cells (N, NE, E, SE, S, SW, W, NW).
 */
export function neighbors(hash: string): GeohashNeighbors {
  const n = adjacent(hash, 'n');
  const s = adjacent(hash, 's');
  const e = adjacent(hash, 'e');
  const w = adjacent(hash, 'w');

  return {
    n,
    ne: adjacent(n, 'e'),
    e,
    se: adjacent(s, 'e'),
    s,
    sw: adjacent(s, 'w'),
    w,
    nw: adjacent(n, 'w'),
  };
}

/**
 * Returns the 8 surrounding Geohash cells as a flat deduplicated array.
 */
export function neighborsList(hash: string): string[] {
  const n = neighbors(hash);
  return [n.n, n.ne, n.e, n.se, n.s, n.sw, n.w, n.nw];
}
