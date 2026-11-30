/**
 * From-scratch Hungarian (Kuhn-Munkres) Optimal Minimum-Cost Bipartite
 * Assignment Algorithm using shortest augmenting paths with dual potentials.
 *
 * Time complexity: O(min(R, C)^2 * max(R, C))
 * Space complexity: O(R * C)
 *
 * Supports:
 * - Square and rectangular matrices (more drivers than riders or vice versa)
 * - Prohibited edges represented by `Infinity` (or non-finite values)
 * - Maximizing valid match cardinality first, then minimizing total finite cost
 */

export interface AssignmentPair {
  row: number;
  col: number;
  cost: number;
}

export interface HungarianResult {
  assignments: AssignmentPair[];
  totalCost: number;
  unassignedRows: number[];
  unassignedCols: number[];
}

/**
 * Solves the linear sum assignment problem for a rectangular `R x C` cost matrix.
 * Non-finite costs (`Infinity`, `NaN`) represent prohibited edges and are never
 * included in returned `assignments`.
 */
export function solveMinCostAssignment(
  costMatrix: readonly (readonly number[])[],
): HungarianResult {
  const numRows = costMatrix.length;
  if (numRows === 0) {
    return {
      assignments: [],
      totalCost: 0,
      unassignedRows: [],
      unassignedCols: [],
    };
  }

  const numCols = costMatrix[0]?.length ?? 0;
  for (let r = 0; r < numRows; r++) {
    if (costMatrix[r]!.length !== numCols) {
      throw new Error(
        `Cost matrix must be rectangular: row 0 has length ${numCols}, row ${r} has length ${costMatrix[r]!.length}`,
      );
    }
  }

  if (numCols === 0) {
    return {
      assignments: [],
      totalCost: 0,
      unassignedRows: Array.from({ length: numRows }, (_, i) => i),
      unassignedCols: [],
    };
  }

  // Ensure rows <= cols by transposing if necessary.
  const transposed = numRows > numCols;
  const n = transposed ? numCols : numRows;
  const m = transposed ? numRows : numCols;

  // Inspect finite cost range so prohibited edges get a strictly dominating finite penalty.
  let minFinite = Infinity;
  let maxFinite = -Infinity;
  let hasFinite = false;

  for (let r = 0; r < numRows; r++) {
    const row = costMatrix[r]!;
    for (let c = 0; c < numCols; c++) {
      const val = row[c]!;
      if (Number.isFinite(val)) {
        hasFinite = true;
        if (val < minFinite) minFinite = val;
        if (val > maxFinite) maxFinite = val;
      }
    }
  }

  if (!hasFinite) {
    return {
      assignments: [],
      totalCost: 0,
      unassignedRows: Array.from({ length: numRows }, (_, i) => i),
      unassignedCols: Array.from({ length: numCols }, (_, i) => i),
    };
  }

  // Shift negative finite values to >= 0 so prohibited penalty M strictly dominates any valid matching.
  const shift = minFinite < 0 ? -minFinite : 0;
  const maxShifted = maxFinite + shift;
  const prohibitedPenalty = Math.max(1e6, (maxShifted + 1) * (n + 1) * 10);

  // Build normalized working matrix of size n x m (n <= m).
  const matrix: Float64Array[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const rowArr = new Float64Array(m);
    for (let j = 0; j < m; j++) {
      const original = transposed ? costMatrix[j]![i]! : costMatrix[i]![j]!;
      rowArr[j] = Number.isFinite(original) ? original + shift : prohibitedPenalty;
    }
    matrix[i] = rowArr;
  }

  // 1-indexed Kuhn-Munkres dual potentials and matching vectors.
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1);
  const way = new Int32Array(m + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(m + 1).fill(Infinity);
    const used = new Uint8Array(m + 1);

    do {
      used[j0] = 1;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      const rowArr = matrix[i0 - 1]!;

      for (let j = 1; j <= m; j++) {
        if (used[j] === 0) {
          const cur = rowArr[j - 1]! - u[i0]! - v[j]!;
          if (cur < minv[j]!) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j]! < delta) {
            delta = minv[j]!;
            j1 = j;
          }
        }
      }

      for (let j = 0; j <= m; j++) {
        if (used[j] === 1) {
          const pj = p[j]!;
          u[pj] = u[pj]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }

      j0 = j1;
    } while (p[j0] !== 0);

    // Augment along the alternating path back to column 0.
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const matchedRows = new Uint8Array(numRows);
  const matchedCols = new Uint8Array(numCols);
  const assignments: AssignmentPair[] = [];
  let totalCost = 0;

  for (let j = 1; j <= m; j++) {
    const matchedI = p[j]!;
    if (matchedI === 0) {
      continue;
    }
    const origRow = transposed ? j - 1 : matchedI - 1;
    const origCol = transposed ? matchedI - 1 : j - 1;
    const origCost = costMatrix[origRow]![origCol]!;

    // Filter out any forced prohibited edge.
    if (!Number.isFinite(origCost)) {
      continue;
    }

    matchedRows[origRow] = 1;
    matchedCols[origCol] = 1;
    assignments.push({ row: origRow, col: origCol, cost: origCost });
    totalCost += origCost;
  }

  assignments.sort((a, b) => a.row - b.row);

  const unassignedRows: number[] = [];
  for (let r = 0; r < numRows; r++) {
    if (matchedRows[r] === 0) {
      unassignedRows.push(r);
    }
  }

  const unassignedCols: number[] = [];
  for (let c = 0; c < numCols; c++) {
    if (matchedCols[c] === 0) {
      unassignedCols.push(c);
    }
  }

  return {
    assignments,
    totalCost,
    unassignedRows,
    unassignedCols,
  };
}
