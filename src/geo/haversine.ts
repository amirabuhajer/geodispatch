import type { BoundingBox, Coordinates } from '../types.js';

/** IUGG mean Earth radius in kilometers. */
export const EARTH_RADIUS_KM = 6371.0088;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function degToRad(deg: number): number {
  return deg * DEG_TO_RAD;
}

export function radToDeg(rad: number): number {
  return rad * RAD_TO_DEG;
}

/**
 * Normalizes longitude to the range [-180, 180].
 */
export function normalizeLongitude(lon: number): number {
  let normalized = ((lon + 180) % 360 + 360) % 360 - 180;
  if (normalized === -180 && lon > 0) {
    normalized = 180;
  }
  return normalized;
}

/**
 * Clamps latitude to [-90, 90].
 */
export function clampLatitude(lat: number): number {
  return Math.max(-90, Math.min(90, lat));
}

/**
 * Validates that a coordinate pair has finite values within WGS84 bounds.
 */
export function assertValidCoordinates(point: Coordinates, label = 'Coordinates'): void {
  if (
    !Number.isFinite(point.lat) ||
    !Number.isFinite(point.lon) ||
    point.lat < -90 ||
    point.lat > 90 ||
    point.lon < -180 ||
    point.lon > 180
  ) {
    throw new RangeError(
      `${label} out of valid WGS84 bounds: lat=${point.lat}, lon=${point.lon}`,
    );
  }
}

/**
 * Computes the great-circle distance in kilometers between two WGS84 points
 * using the numerically stable Haversine formula.
 */
export function haversineDistanceKm(a: Coordinates, b: Coordinates): number {
  if (a.lat === b.lat && a.lon === b.lon) {
    return 0;
  }

  const lat1 = degToRad(a.lat);
  const lat2 = degToRad(b.lat);
  const dLat = lat2 - lat1;
  const dLon = degToRad(b.lon - a.lon);

  const sinHalfLat = Math.sin(dLat * 0.5);
  const sinHalfLon = Math.sin(dLon * 0.5);

  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(lat1) * Math.cos(lat2) * sinHalfLon * sinHalfLon;

  const clamped = Math.min(1, Math.max(0, h));
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(clamped));
}

/**
 * Computes the initial forward azimuth (bearing) in degrees [0, 360)
 * from `from` to `to` along the great-circle path.
 */
export function initialBearingDeg(from: Coordinates, to: Coordinates): number {
  if (from.lat === to.lat && from.lon === to.lon) {
    return 0;
  }

  const lat1 = degToRad(from.lat);
  const lat2 = degToRad(to.lat);
  const dLon = degToRad(to.lon - from.lon);

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

  const bearing = radToDeg(Math.atan2(y, x));
  return (bearing + 360) % 360;
}

/**
 * Projects a destination coordinate given an origin, distance (km),
 * and initial bearing (degrees clockwise from true north).
 */
export function destinationPoint(
  origin: Coordinates,
  distanceKm: number,
  bearingDeg: number,
): Coordinates {
  if (distanceKm === 0) {
    return { lat: origin.lat, lon: origin.lon };
  }

  const angularDist = distanceKm / EARTH_RADIUS_KM;
  const bearing = degToRad(bearingDeg);
  const lat1 = degToRad(origin.lat);
  const lon1 = degToRad(origin.lon);

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAng = Math.sin(angularDist);
  const cosAng = Math.cos(angularDist);

  const sinLat2 = sinLat1 * cosAng + cosLat1 * sinAng * Math.cos(bearing);
  const lat2 = Math.asin(Math.min(1, Math.max(-1, sinLat2)));

  const y = Math.sin(bearing) * sinAng * cosLat1;
  const x = cosAng - sinLat1 * Math.sin(lat2);
  const lon2 = lon1 + Math.atan2(y, x);

  return {
    lat: clampLatitude(radToDeg(lat2)),
    lon: normalizeLongitude(radToDeg(lon2)),
  };
}

/**
 * Computes an exact spherical bounding box guaranteed to fully enclose
 * a circle of `radiusKm` centered at `center`.
 */
export function boundingBox(center: Coordinates, radiusKm: number): BoundingBox {
  assertValidCoordinates(center, 'Center');
  if (!Number.isFinite(radiusKm) || radiusKm < 0) {
    throw new RangeError(`radiusKm must be a non-negative finite number, got ${radiusKm}`);
  }

  const angularRadius = radiusKm / EARTH_RADIUS_KM;
  const deltaLatDeg = radToDeg(angularRadius);

  const minLat = center.lat - deltaLatDeg;
  const maxLat = center.lat + deltaLatDeg;

  if (minLat <= -90 || maxLat >= 90 || angularRadius >= Math.PI / 2) {
    return {
      minLat: Math.max(-90, minLat),
      maxLat: Math.min(90, maxLat),
      minLon: -180,
      maxLon: 180,
    };
  }

  const cosLat = Math.cos(degToRad(center.lat));
  const sinDeltaLon = cosLat > 1e-12 ? Math.sin(angularRadius) / cosLat : 1;

  if (sinDeltaLon >= 1) {
    return {
      minLat,
      maxLat,
      minLon: -180,
      maxLon: 180,
    };
  }

  const deltaLonDeg = radToDeg(Math.asin(sinDeltaLon));
  const minLon = center.lon - deltaLonDeg;
  const maxLon = center.lon + deltaLonDeg;

  if (minLon < -180 || maxLon > 180) {
    return {
      minLat,
      maxLat,
      minLon: -180,
      maxLon: 180,
    };
  }

  return { minLat, maxLat, minLon, maxLon };
}

/**
 * Checks whether a point lies inside (or on the boundary of) a bounding box.
 */
export function boxContainsPoint(box: BoundingBox, point: Coordinates): boolean {
  return (
    point.lat >= box.minLat &&
    point.lat <= box.maxLat &&
    point.lon >= box.minLon &&
    point.lon <= box.maxLon
  );
}

/**
 * Computes the exact geodesic minimum distance (km) from `point` to any point
 * inside `box`. Used for mathematically exact branch-and-bound pruning in the
 * Spatial Quadtree so no true nearest neighbor is ever pruned.
 *
 * On a sphere, the closest point on a meridian at longitude difference dLon
 * from (lat0, lon0) lies at latitude atan2(tan(lat0), cos(dLon)) rather than
 * simply lat0; accounting for this guarantees an exact lower bound across all
 * latitudes.
 */
export function minDistanceToBoxKm(point: Coordinates, box: BoundingBox): number {
  if (boxContainsPoint(box, point)) {
    return 0;
  }

  // Closest longitude inside [minLon, maxLon] considering 360-degree wrap.
  let closestLon: number;
  if (point.lon >= box.minLon && point.lon <= box.maxLon) {
    closestLon = point.lon;
  } else {
    const diffMin = Math.abs(normalizeLongitude(point.lon - box.minLon));
    const diffMax = Math.abs(normalizeLongitude(point.lon - box.maxLon));
    closestLon = diffMin <= diffMax ? box.minLon : box.maxLon;
  }

  const dLonRad = degToRad(Math.abs(normalizeLongitude(point.lon - closestLon)));

  // If longitude is inside the box, closest point shares point.lon and clamps lat.
  if (dLonRad === 0) {
    const clampedLat = Math.max(box.minLat, Math.min(box.maxLat, point.lat));
    return haversineDistanceKm(point, { lat: clampedLat, lon: closestLon });
  }

  // Optimal latitude on the meridian `closestLon` minimizing spherical distance.
  let bestDist = Math.min(
    haversineDistanceKm(point, { lat: box.minLat, lon: closestLon }),
    haversineDistanceKm(point, { lat: box.maxLat, lon: closestLon }),
  );

  const cosDLon = Math.cos(dLonRad);
  if (cosDLon > 1e-12 && Math.abs(point.lat) < 89.9999) {
    const optimalLat = radToDeg(Math.atan2(Math.tan(degToRad(point.lat)), cosDLon));
    if (optimalLat > box.minLat && optimalLat < box.maxLat) {
      const candidateDist = haversineDistanceKm(point, {
        lat: optimalLat,
        lon: closestLon,
      });
      if (candidateDist < bestDist) {
        bestDist = candidateDist;
      }
    }
  }

  return bestDist;
}
