import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { solveMinCostAssignment } from '../src/dispatch/hungarian.js';
import { createSeededRng } from '../src/geo/benchmark.js';

/**
 * Exhaustive exact brute-force solver for small R x C matrices (R <= 6, C <= 7)
 * used as a mathematical oracle to prove Hungarian optimality.
 */
function bruteForceOptimalCost(matrix: number[][]): { maxMatched: number; minCost: number } {
  const R = matrix.length;
  const C = matrix[0]?.length ?? 0;
  let bestMatched = 0;
  let bestCost = Infinity;
  const usedCols = new Uint8Array(C);

  function dfs(row: number, matched: number, cost: number): void {
    const remainingRows = R - row;
    if (matched + remainingRows < bestMatched) {
      return;
    }
    if (row === R) {
      if (matched > bestMatched || (matched === bestMatched && cost < bestCost)) {
        bestMatched = matched;
        bestCost = cost;
      }
      return;
    }

    // Try assigning row to each available finite column
    for (let c = 0; c < C; c++) {
      const val = matrix[row]![c]!;
      if (usedCols[c] === 0 && Number.isFinite(val)) {
        usedCols[c] = 1;
        dfs(row + 1, matched + 1, cost + val);
        usedCols[c] = 0;
      }
    }
    // Or leave row unassigned
    dfs(row + 1, matched, cost);
  }

  dfs(0, 0, 0);
  return { maxMatched: bestMatched, minCost: bestMatched === 0 ? 0 : bestCost };
}

describe('Hungarian (Kuhn-Munkres) Optimal Bipartite Assignment', () => {
  it('finds global optimum on tricky matrices where greedy fails severely', () => {
    // Closest-pair-first greedy picks (row 1, col 0) = 9, forcing (row 0, col 1) = 100 -> 109.
    // Global optimum is (0, 0)=10 + (1, 1)=11 = 21.
    const trap2x2 = [
      [10, 100],
      [9, 11],
    ];
    const res2 = solveMinCostAssignment(trap2x2);
    assert.equal(res2.totalCost, 21);
    assert.deepEqual(
      res2.assignments.map((a) => [a.row, a.col]),
      [
        [0, 0],
        [1, 1],
      ],
    );

    // Classic 3x3 asymmetric matrix
    const mat3x3 = [
      [82, 83, 69],
      [77, 37, 49],
      [11, 69, 5],
    ];
    const res3 = solveMinCostAssignment(mat3x3);
    // Optimal: (0,2)=69, (1,1)=37, (2,0)=11 -> 117
    assert.equal(res3.totalCost, 117);
  });

  it('matches exhaustive brute-force oracle across 25 randomized square & rectangular matrices', () => {
    const rng = createSeededRng(202604);
    const shapes: Array<[number, number]> = [
      [4, 4],
      [5, 5],
      [6, 6],
      [4, 7], // more drivers than riders
      [6, 4], // more riders than drivers
    ];

    for (let trial = 0; trial < 25; trial++) {
      const [R, C] = shapes[trial % shapes.length]!;
      const matrix: number[][] = [];
      for (let r = 0; r < R; r++) {
        const row: number[] = [];
        for (let c = 0; c < C; c++) {
          // Inject ~15% prohibited Infinity edges
          row.push(rng() < 0.15 ? Infinity : Number((rng() * 50 + 0.5).toFixed(2)));
        }
        matrix.push(row);
      }

      const hungarian = solveMinCostAssignment(matrix);
      const oracle = bruteForceOptimalCost(matrix);

      assert.equal(
        hungarian.assignments.length,
        oracle.maxMatched,
        `Trial ${trial} (${R}x${C}): cardinality mismatch`,
      );
      assert.ok(
        Math.abs(hungarian.totalCost - oracle.minCost) < 1e-6,
        `Trial ${trial} (${R}x${C}): Hungarian ${hungarian.totalCost} != Oracle ${oracle.minCost}`,
      );

      // Verify unique rows and columns in assignments
      const seenRows = new Set(hungarian.assignments.map((a) => a.row));
      const seenCols = new Set(hungarian.assignments.map((a) => a.col));
      assert.equal(seenRows.size, hungarian.assignments.length);
      assert.equal(seenCols.size, hungarian.assignments.length);
    }
  });

  it('handles rectangular matrices cleanly when R < C and R > C', () => {
    // 2 riders x 4 drivers
    const wide = [
      [8, 2, 10, 4],
      [7, 3, 1, 9],
    ];
    const wideRes = solveMinCostAssignment(wide);
    assert.equal(wideRes.assignments.length, 2);
    assert.equal(wideRes.totalCost, 3); // (0,1)=2 + (1,2)=1
    assert.deepEqual(wideRes.unassignedRows, []);
    assert.deepEqual(wideRes.unassignedCols, [0, 3]);

    // 4 riders x 2 drivers
    const tall = [
      [15, 20],
      [3, 12],
      [18, 4],
      [9, 11],
    ];
    const tallRes = solveMinCostAssignment(tall);
    assert.equal(tallRes.assignments.length, 2);
    assert.equal(tallRes.totalCost, 7); // (1,0)=3 + (2,1)=4
    assert.deepEqual(tallRes.unassignedRows, [0, 3]);
    assert.deepEqual(tallRes.unassignedCols, []);
  });

  it('respects prohibited (Infinity) edges and maximizes feasible match cardinality', () => {
    const matrix = [
      [1, Infinity, Infinity],
      [2, Infinity, Infinity],
      [Infinity, 5, 4],
    ];
    const res = solveMinCostAssignment(matrix);
    // Row 0 & Row 1 compete for Col 0; Row 0 wins (1 < 2), Row 1 stays unassigned, Row 2 takes Col 2 (4).
    assert.equal(res.assignments.length, 2);
    assert.equal(res.totalCost, 5);
    assert.deepEqual(res.unassignedRows, [1]);
    assert.deepEqual(res.unassignedCols, [1]);
  });

  it('handles negative finite costs accurately', () => {
    const matrix = [
      [-5, -1, 0],
      [-4, -10, -2],
    ];
    const res = solveMinCostAssignment(matrix);
    assert.equal(res.totalCost, -15); // (0,0)=-5 + (1,1)=-10
  });

  it('handles empty, all-prohibited, and ragged matrices gracefully', () => {
    assert.deepEqual(solveMinCostAssignment([]), {
      assignments: [],
      totalCost: 0,
      unassignedRows: [],
      unassignedCols: [],
    });

    const allInf = solveMinCostAssignment([
      [Infinity, Infinity],
      [Infinity, Infinity],
    ]);
    assert.equal(allInf.assignments.length, 0);
    assert.deepEqual(allInf.unassignedRows, [0, 1]);
    assert.deepEqual(allInf.unassignedCols, [0, 1]);

    assert.throws(() => solveMinCostAssignment([[1, 2], [3]]));
  });
});
