import type { BoundingBox, Coordinates, GeoPoint, GeoSearchResult } from '../types.js';
import {
  assertValidCoordinates,
  boxContainsPoint,
  haversineDistanceKm,
  minDistanceToBoxKm,
} from './haversine.js';

export interface QuadtreeOptions {
  bounds?: BoundingBox;
  capacity?: number;
  maxDepth?: number;
}

export interface QuadtreeStats {
  size: number;
  nodeCount: number;
  leafCount: number;
  maxDepthReached: number;
  capacity: number;
  maxDepth: number;
}

const WORLD_BOUNDS: BoundingBox = {
  minLat: -90,
  maxLat: 90,
  minLon: -180,
  maxLon: 180,
};

class QuadNode<T extends GeoPoint> {
  readonly bounds: BoundingBox;
  readonly midLat: number;
  readonly midLon: number;
  readonly depth: number;
  readonly parent: QuadNode<T> | null;
  points: T[] = [];
  children: [QuadNode<T>, QuadNode<T>, QuadNode<T>, QuadNode<T>] | null = null;
  count = 0;

  constructor(bounds: BoundingBox, depth: number, parent: QuadNode<T> | null) {
    this.bounds = bounds;
    this.midLat = (bounds.minLat + bounds.maxLat) * 0.5;
    this.midLon = (bounds.minLon + bounds.maxLon) * 0.5;
    this.depth = depth;
    this.parent = parent;
  }

  get isLeaf(): boolean {
    return this.children === null;
  }

  childIndex(lat: number, lon: number): 0 | 1 | 2 | 3 {
    const north = lat >= this.midLat ? 2 : 0;
    const east = lon >= this.midLon ? 1 : 0;
    return (north | east) as 0 | 1 | 2 | 3;
  }
}

interface HeapEntry<T extends GeoPoint> {
  node: QuadNode<T>;
  minDistKm: number;
}

/**
 * Lightweight binary min-heap for best-first Quadtree k-NN traversal.
 */
class NodeMinHeap<T extends GeoPoint> {
  private readonly data: HeapEntry<T>[] = [];

  get length(): number {
    return this.data.length;
  }

  push(entry: HeapEntry<T>): void {
    const data = this.data;
    data.push(entry);
    let idx = data.length - 1;
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      const parent = data[parentIdx]!;
      if (parent.minDistKm <= entry.minDistKm) {
        break;
      }
      data[idx] = parent;
      data[parentIdx] = entry;
      idx = parentIdx;
    }
  }

  pop(): HeapEntry<T> | undefined {
    const data = this.data;
    if (data.length === 0) {
      return undefined;
    }
    const top = data[0]!;
    const last = data.pop()!;
    if (data.length > 0) {
      data[0] = last;
      let idx = 0;
      const len = data.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;

        if (left < len && data[left]!.minDistKm < data[smallest]!.minDistKm) {
          smallest = left;
        }
        if (right < len && data[right]!.minDistKm < data[smallest]!.minDistKm) {
          smallest = right;
        }
        if (smallest === idx) {
          break;
        }
        const tmp = data[idx]!;
        data[idx] = data[smallest]!;
        data[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

function compareGeoResults<T extends GeoPoint>(
  a: GeoSearchResult<T>,
  b: GeoSearchResult<T>,
): number {
  if (a.distanceKm !== b.distanceKm) {
    return a.distanceKm - b.distanceKm;
  }
  return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
}

/**
 * From-scratch Spatial Quadtree index for 2D WGS84 geospatial entities.
 * Supports O(log N) inserts, O(1) in-cell updates, exact geodesic radius
 * queries, and best-first branch-and-bound k-Nearest-Neighbors search.
 */
export class GeoQuadtree<T extends GeoPoint> {
  private readonly bounds: BoundingBox;
  private readonly capacity: number;
  private readonly mergeThreshold: number;
  private readonly maxDepth: number;
  private root: QuadNode<T>;
  private readonly index = new Map<string, { item: T; node: QuadNode<T> }>();

  constructor(options: QuadtreeOptions = {}) {
    this.bounds = options.bounds ? { ...options.bounds } : { ...WORLD_BOUNDS };
    this.capacity = options.capacity ?? 16;
    this.maxDepth = options.maxDepth ?? 18;

    if (!Number.isInteger(this.capacity) || this.capacity < 1) {
      throw new RangeError(`Quadtree capacity must be a positive integer, got ${this.capacity}`);
    }
    if (!Number.isInteger(this.maxDepth) || this.maxDepth < 1) {
      throw new RangeError(`Quadtree maxDepth must be a positive integer, got ${this.maxDepth}`);
    }

    // Hysteresis threshold prevents split/merge thrashing when vehicles cross seams.
    this.mergeThreshold = Math.max(1, Math.floor(this.capacity * 0.5));
    this.root = new QuadNode<T>(this.bounds, 0, null);
  }

  get size(): number {
    return this.index.size;
  }

  has(id: string): boolean {
    return this.index.has(id);
  }

  get(id: string): T | undefined {
    return this.index.get(id)?.item;
  }

  values(): T[] {
    const result: T[] = [];
    for (const entry of this.index.values()) {
      result.push(entry.item);
    }
    return result;
  }

  clear(): void {
    this.index.clear();
    this.root = new QuadNode<T>(this.bounds, 0, null);
  }

  /**
   * Inserts a geospatial item into the Quadtree. If an item with the same `id`
   * already exists, it is updated cleanly in place or relocated.
   */
  insert(item: T): boolean {
    assertValidCoordinates(item, `Item ${item.id}`);
    if (!boxContainsPoint(this.bounds, item)) {
      return false;
    }

    if (this.index.has(item.id)) {
      return this.update(item);
    }

    this.insertIntoNode(this.root, item);
    return true;
  }

  /**
   * Removes an item by its `id` in O(1) node lookup time plus upward count maintenance.
   */
  remove(id: string): boolean {
    const entry = this.index.get(id);
    if (!entry) {
      return false;
    }

    const { node } = entry;
    const pts = node.points;
    const idx = pts.findIndex((p) => p.id === id);
    if (idx !== -1) {
      const last = pts.pop()!;
      if (idx < pts.length) {
        pts[idx] = last;
      }
    }

    this.index.delete(id);

    let cursor: QuadNode<T> | null = node;
    while (cursor !== null) {
      cursor.count--;
      cursor = cursor.parent;
    }

    // Collapse sparsely populated subtrees bottom-up.
    let parent = node.parent;
    while (parent !== null) {
      if (!this.tryCollapse(parent)) {
        break;
      }
      parent = parent.parent;
    }

    return true;
  }

  /**
   * Updates an existing item's position/metadata. Fast-paths in O(1) when the
   * entity remains inside its current leaf cell (common for moving vehicles).
   */
  update(item: T): boolean {
    assertValidCoordinates(item, `Item ${item.id}`);
    if (!boxContainsPoint(this.bounds, item)) {
      return false;
    }

    const existing = this.index.get(item.id);
    if (!existing) {
      this.insertIntoNode(this.root, item);
      return true;
    }

    const { node } = existing;
    if (node.isLeaf && boxContainsPoint(node.bounds, item)) {
      const idx = node.points.findIndex((p) => p.id === item.id);
      if (idx !== -1) {
        node.points[idx] = item;
        existing.item = item;
        return true;
      }
    }

    this.remove(item.id);
    this.insertIntoNode(this.root, item);
    return true;
  }

  /**
   * Returns all entities within `radiusKm` of `(lat, lon)`, sorted by exact
   * Haversine distance ascending.
   */
  queryRadius(
    lat: number,
    lon: number,
    radiusKm: number,
    predicate?: (item: T) => boolean,
  ): GeoSearchResult<T>[] {
    const origin: Coordinates = { lat, lon };
    assertValidCoordinates(origin, 'Query origin');
    if (!Number.isFinite(radiusKm) || radiusKm < 0) {
      throw new RangeError(`radiusKm must be non-negative, got ${radiusKm}`);
    }

    const results: GeoSearchResult<T>[] = [];
    if (this.root.count === 0) {
      return results;
    }

    const stack: QuadNode<T>[] = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.count === 0) {
        continue;
      }
      if (minDistanceToBoxKm(origin, node.bounds) > radiusKm + 1e-12) {
        continue;
      }

      if (node.children !== null) {
        for (let i = 0; i < 4; i++) {
          const child = node.children[i]!;
          if (child.count > 0) {
            stack.push(child);
          }
        }
      } else {
        for (let i = 0; i < node.points.length; i++) {
          const item = node.points[i]!;
          if (predicate && !predicate(item)) {
            continue;
          }
          const dist = haversineDistanceKm(origin, item);
          if (dist <= radiusKm) {
            results.push({ item, distanceKm: dist });
          }
        }
      }
    }

    results.sort(compareGeoResults);
    return results;
  }

  /**
   * Finds the exact `k` nearest entities to `(lat, lon)` within `maxRadiusKm`
   * matching an optional `predicate`, using best-first branch-and-bound search.
   */
  kNearest(
    lat: number,
    lon: number,
    k: number,
    maxRadiusKm = Infinity,
    predicate?: (item: T) => boolean,
  ): GeoSearchResult<T>[] {
    const origin: Coordinates = { lat, lon };
    assertValidCoordinates(origin, 'Query origin');
    if (k <= 0 || this.root.count === 0 || maxRadiusKm < 0) {
      return [];
    }

    const heap = new NodeMinHeap<T>();
    const rootMinDist = minDistanceToBoxKm(origin, this.root.bounds);
    if (rootMinDist > maxRadiusKm + 1e-12) {
      return [];
    }

    heap.push({ node: this.root, minDistKm: rootMinDist });

    // Maintain a sorted top-k buffer (ascending by distanceKm, then id).
    const best: GeoSearchResult<T>[] = [];

    while (heap.length > 0) {
      const current = heap.pop()!;
      const limit =
        best.length >= k ? Math.min(maxRadiusKm, best[k - 1]!.distanceKm) : maxRadiusKm;

      if (current.minDistKm > limit + 1e-12) {
        // Every remaining node in the min-heap is strictly farther than our k-th best.
        break;
      }

      const { node } = current;
      if (node.children !== null) {
        for (let i = 0; i < 4; i++) {
          const child = node.children[i]!;
          if (child.count === 0) {
            continue;
          }
          const childDist = minDistanceToBoxKm(origin, child.bounds);
          if (childDist <= limit + 1e-12) {
            heap.push({ node: child, minDistKm: childDist });
          }
        }
      } else {
        for (let i = 0; i < node.points.length; i++) {
          const item = node.points[i]!;
          if (predicate && !predicate(item)) {
            continue;
          }
          const dist = haversineDistanceKm(origin, item);
          if (dist > maxRadiusKm) {
            continue;
          }

          const candidate: GeoSearchResult<T> = { item, distanceKm: dist };
          if (best.length < k) {
            insertSorted(best, candidate);
          } else if (compareGeoResults(candidate, best[k - 1]!) < 0) {
            best[k - 1] = candidate;
            // Bubble candidate left to preserve sorted order.
            let pos = k - 1;
            while (pos > 0 && compareGeoResults(best[pos]!, best[pos - 1]!) < 0) {
              const tmp = best[pos - 1]!;
              best[pos - 1] = best[pos]!;
              best[pos] = tmp;
              pos--;
            }
          }
        }
      }
    }

    return best;
  }

  /**
   * Returns structural diagnostics about the Quadtree.
   */
  getStats(): QuadtreeStats {
    let nodeCount = 0;
    let leafCount = 0;
    let maxDepthReached = 0;

    const stack: QuadNode<T>[] = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      nodeCount++;
      if (node.depth > maxDepthReached) {
        maxDepthReached = node.depth;
      }
      if (node.children === null) {
        leafCount++;
      } else {
        for (let i = 0; i < 4; i++) {
          stack.push(node.children[i]!);
        }
      }
    }

    return {
      size: this.size,
      nodeCount,
      leafCount,
      maxDepthReached,
      capacity: this.capacity,
      maxDepth: this.maxDepth,
    };
  }

  private insertIntoNode(startNode: QuadNode<T>, item: T): void {
    let node = startNode;

    while (true) {
      node.count++;

      if (node.children !== null) {
        node = node.children[node.childIndex(item.lat, item.lon)]!;
        continue;
      }

      node.points.push(item);
      this.index.set(item.id, { item, node });

      if (node.points.length > this.capacity && node.depth < this.maxDepth) {
        this.subdivide(node);
      }
      return;
    }
  }

  private subdivide(node: QuadNode<T>): void {
    const { minLat, maxLat, minLon, maxLon } = node.bounds;
    const midLat = node.midLat;
    const midLon = node.midLon;
    const nextDepth = node.depth + 1;

    // 0: SW, 1: SE, 2: NW, 3: NE
    const sw = new QuadNode<T>({ minLat, maxLat: midLat, minLon, maxLon: midLon }, nextDepth, node);
    const se = new QuadNode<T>({ minLat, maxLat: midLat, minLon: midLon, maxLon }, nextDepth, node);
    const nw = new QuadNode<T>({ minLat: midLat, maxLat, minLon, maxLon: midLon }, nextDepth, node);
    const ne = new QuadNode<T>({ minLat: midLat, maxLat, minLon: midLon, maxLon }, nextDepth, node);

    node.children = [sw, se, nw, ne];
    const existingPoints = node.points;
    node.points = [];

    for (let i = 0; i < existingPoints.length; i++) {
      const pt = existingPoints[i]!;
      const child = node.children[node.childIndex(pt.lat, pt.lon)]!;
      child.points.push(pt);
      child.count++;
      this.index.set(pt.id, { item: pt, node: child });
    }
  }

  private tryCollapse(node: QuadNode<T>): boolean {
    if (node.children === null || node.count > this.mergeThreshold) {
      return false;
    }
    for (let i = 0; i < 4; i++) {
      if (!node.children[i]!.isLeaf) {
        return false;
      }
    }

    const merged: T[] = [];
    for (let i = 0; i < 4; i++) {
      const child = node.children[i]!;
      for (let j = 0; j < child.points.length; j++) {
        const pt = child.points[j]!;
        merged.push(pt);
        this.index.set(pt.id, { item: pt, node });
      }
    }

    node.children = null;
    node.points = merged;
    return true;
  }
}

function insertSorted<T extends GeoPoint>(
  arr: GeoSearchResult<T>[],
  value: GeoSearchResult<T>,
): void {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareGeoResults(arr[mid]!, value) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  arr.splice(lo, 0, value);
}
