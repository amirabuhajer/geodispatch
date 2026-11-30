import { runSpatialBenchmark } from './geo/benchmark.js';
import { RideMatcher } from './dispatch/matcher.js';
import { CitySimulator } from './sim/simulator.js';

function pad(value: string, width: number, align: 'left' | 'right' = 'right'): string {
  return align === 'right' ? value.padStart(width) : value.padEnd(width);
}

function runBenchmarks(): void {
  console.log('========================================================================');
  console.log(' GeoDispatch — Spatial Indexing & Optimal Dispatch Benchmarks');
  console.log('========================================================================\n');

  // 1. Quadtree vs Brute-Force O(N) Spatial k-NN Benchmark
  const spatial = runSpatialBenchmark({
    driverCounts: [1000, 5000, 10000, 25000],
    queriesPerScale: 150,
    k: 5,
    seed: 20260401,
  });

  console.log(`1) Spatial Quadtree vs. Brute-Force O(N) k-NN (k=${spatial.k}, ${spatial.queriesPerScale} queries/scale, seed=${spatial.seed})\n`);
  console.log(
    `| ${pad('Drivers', 8)} | ${pad('Build (ms)', 10)} | ${pad('Quad Avg (ms)', 13)} | ${pad('Quad P95 (ms)', 13)} | ${pad('Brute Avg (ms)', 14)} | ${pad('Speedup', 9)} | ${pad('Parity', 6)} |`,
  );
  console.log(
    `|-${'-'.repeat(8)}-|-${'-'.repeat(10)}-|-${'-'.repeat(13)}-|-${'-'.repeat(13)}-|-${'-'.repeat(14)}-|-${'-'.repeat(9)}-|-${'-'.repeat(6)}-|`,
  );

  for (const row of spatial.results) {
    console.log(
      `| ${pad(row.driverCount.toLocaleString('en-US'), 8)} | ${pad(row.quadtreeBuildMs.toFixed(2), 10)} | ${pad(row.quadtreeAvgMs.toFixed(4), 13)} | ${pad(row.quadtreeP95Ms.toFixed(4), 13)} | ${pad(row.bruteForceAvgMs.toFixed(4), 14)} | ${pad(`${row.speedupFactor.toFixed(2)}x`, 9)} | ${pad(row.parityVerified ? 'PASS' : 'FAIL', 6)} |`,
    );
  }

  console.log('\n');

  // 2. Greedy FIFO vs Hungarian Batch-Optimal Fleet Dispatch Benchmark
  const sim = new CitySimulator({ driverCount: 100, seed: 2026 });
  const matcher = new RideMatcher({ maxPickupRadiusKm: 10.0 });
  const scenarios = [
    { label: 'Balanced Burst (20x30)', riders: 20, drivers: 30, trials: 12 },
    { label: 'Peak Rush (40x50)', riders: 40, drivers: 50, trials: 12 },
    { label: 'Tight Supply (50x55)', riders: 50, drivers: 55, trials: 12 },
    { label: 'Downtown Event (60x75)', riders: 60, drivers: 75, trials: 12 },
  ];

  console.log('2) Greedy FIFO vs. Hungarian (Kuhn-Munkres) Batch-Optimal Dispatch (12-trial average)\n');
  console.log(
    `| ${pad('Scenario', 24, 'left')} | ${pad('Greedy ETA', 10)} | ${pad('Hung. ETA', 10)} | ${pad('Avg ETA Saved', 13)} | ${pad('Max ETA Saved', 13)} | ${pad('Dist Saved', 10)} | ${pad('Solve (ms)', 10)} |`,
  );
  console.log(
    `|-${'-'.repeat(24)}-|-${'-'.repeat(10)}-|-${'-'.repeat(10)}-|-${'-'.repeat(13)}-|-${'-'.repeat(13)}-|-${'-'.repeat(10)}-|-${'-'.repeat(10)}-|`,
  );

  for (let s = 0; s < scenarios.length; s++) {
    const sc = scenarios[s]!;
    let greedyEtaSum = 0;
    let hungEtaSum = 0;
    let greedyMaxEtaSum = 0;
    let hungMaxEtaSum = 0;
    let greedyDistSum = 0;
    let hungDistSum = 0;
    let solveMsSum = 0;

    for (let t = 0; t < sc.trials; t++) {
      const { requests, drivers } = sim.generateComparisonScenario(
        sc.riders,
        sc.drivers,
        90000 + s * 1000 + t * 37,
      );
      const cmp = matcher.compareStrategies(requests, drivers);
      greedyEtaSum += cmp.greedy.avgEtaMin;
      hungEtaSum += cmp.batchOptimal.avgEtaMin;
      greedyMaxEtaSum += cmp.greedy.maxEtaMin;
      hungMaxEtaSum += cmp.batchOptimal.maxEtaMin;
      greedyDistSum += cmp.greedy.totalPickupKm;
      hungDistSum += cmp.batchOptimal.totalPickupKm;
      solveMsSum += cmp.batchOptimal.computeTimeMs;
    }

    const greedyAvgEta = greedyEtaSum / sc.trials;
    const hungAvgEta = hungEtaSum / sc.trials;
    const avgEtaPct = greedyAvgEta > 0 ? ((greedyAvgEta - hungAvgEta) / greedyAvgEta) * 100 : 0;

    const greedyMaxEta = greedyMaxEtaSum / sc.trials;
    const hungMaxEta = hungMaxEtaSum / sc.trials;
    const maxEtaPct = greedyMaxEta > 0 ? ((greedyMaxEta - hungMaxEta) / greedyMaxEta) * 100 : 0;

    const distPct = greedyDistSum > 0 ? ((greedyDistSum - hungDistSum) / greedyDistSum) * 100 : 0;
    const avgSolveMs = solveMsSum / sc.trials;

    console.log(
      `| ${pad(sc.label, 24, 'left')} | ${pad(`${greedyAvgEta.toFixed(2)}m`, 10)} | ${pad(`${hungAvgEta.toFixed(2)}m`, 10)} | ${pad(`${avgEtaPct.toFixed(1)}%`, 13)} | ${pad(`${maxEtaPct.toFixed(1)}%`, 13)} | ${pad(`${distPct.toFixed(1)}%`, 10)} | ${pad(avgSolveMs.toFixed(2), 10)} |`,
    );
  }

  console.log('\nDone.');
}

runBenchmarks();
