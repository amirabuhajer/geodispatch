import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createGeoDispatchServer, type GeoDispatchServerHandle } from '../src/server.js';

describe('GeoDispatch Express REST API & WebSocket Server', () => {
  let handle: GeoDispatchServerHandle;
  let baseUrl: string;

  before(async () => {
    handle = createGeoDispatchServer({
      host: '127.0.0.1',
      port: 0, // Ephemeral OS-assigned port
      autoStartSim: true,
      simulator: {
        driverCount: 60,
        tickIntervalMs: 120,
        seed: 2026,
      },
    });
    const info = await handle.listen();
    baseUrl = info.url;
  });

  after(async () => {
    await handle.close();
  });

  it('serves GET /api/health with status ok and fleet telemetry', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body['status'], 'ok');
    assert.equal(body['service'], 'geodispatch');
    assert.equal(body['driversCount'], 60);
  });

  it('serves the interactive dashboard HTML at GET / with color-scheme metadata', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('<meta name="color-scheme" content="light dark">'));
    assert.ok(html.includes('id="dispatch-canvas"'));
  });

  it('computes Ontario fare quotes on POST /api/rides/estimate and validates bad input', async () => {
    const res = await fetch(`${baseUrl}/api/rides/estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pickup: { lat: 43.6453, lon: -79.3806 },
        dropoff: { lat: 43.6709, lon: -79.3933 },
        tier: 'ev',
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      currency: string;
      tier: string;
      breakdown: { hstRate: number; total: number };
    };
    assert.equal(body.currency, 'CAD');
    assert.equal(body.tier, 'ev');
    assert.equal(body.breakdown.hstRate, 0.13);
    assert.ok(body.breakdown.total > 10);

    const bad = await fetch(`${baseUrl}/api/rides/estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pickup: { lat: 999, lon: 0 }, dropoff: { lat: 43.65, lon: -79.38 } }),
    });
    assert.equal(bad.status, 400);
  });

  it('spawns and dispatches a ride on POST /api/rides/request', async () => {
    const res = await fetch(`${baseUrl}/api/rides/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pickup: { lat: 43.6487, lon: -79.3817 },
        tier: 'standard',
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      ride: { id: string; pickupGeohash: string };
      fareEstimate: { breakdown: { total: number } };
      matched: boolean;
    };
    assert.ok(body.ride.id.startsWith('RD-'));
    assert.equal(body.ride.pickupGeohash.length, 6);
    assert.ok(body.fareEstimate.breakdown.total > 0);
  });

  it('runs Greedy vs Hungarian comparison and Spatial Benchmark via REST', async () => {
    const cmpRes = await fetch(`${baseUrl}/api/dispatch/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riderCount: 24, driverCount: 32, seed: 1337 }),
    });
    assert.equal(cmpRes.status, 200);
    const cmp = (await cmpRes.json()) as {
      greedy: { matchedCount: number };
      batchOptimal: { matchedCount: number; totalCost: number };
      savings: { avgEtaSavingsPct: number };
    };
    assert.ok(cmp.greedy.matchedCount > 0);
    assert.ok(cmp.batchOptimal.matchedCount >= cmp.greedy.matchedCount);
    assert.equal(typeof cmp.savings.avgEtaSavingsPct, 'number');

    const benchRes = await fetch(`${baseUrl}/api/benchmarks/spatial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverCounts: [500, 2000], queriesPerScale: 20, k: 5 }),
    });
    assert.equal(benchRes.status, 200);
    const bench = (await benchRes.json()) as {
      results: Array<{ driverCount: number; parityVerified: boolean; speedupFactor: number }>;
    };
    assert.equal(bench.results.length, 2);
    assert.equal(bench.results[0]!.parityVerified, true);
    assert.equal(bench.results[1]!.parityVerified, true);
  });

  it('configures simulation via POST /api/sim/config and streams ticks over WS /ws', async () => {
    const cfgRes = await fetch(`${baseUrl}/api/sim/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy: 'greedy', demandRate: 24, triggerSurge: true }),
    });
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as {
      ok: boolean;
      surgeEvent: { spawnedRides: number } | null;
      state: { strategy: string; demandRatePerMin: number };
    };
    assert.equal(cfg.ok, true);
    assert.equal(cfg.state.strategy, 'greedy');
    assert.equal(cfg.state.demandRatePerMin, 24);
    assert.ok((cfg.surgeEvent?.spawnedRides ?? 0) > 0);

    // Connect WebSocket and verify at least 2 live snapshot frames arrive
    const wsUrl = `${baseUrl.replace('http', 'ws')}/ws`;
    const frames = await new Promise<Array<{ type: string; data: { tick: number } }>>(
      (resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const received: Array<{ type: string; data: { tick: number } }> = [];
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error('Timed out waiting for WebSocket frames'));
        }, 4000);

        ws.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString()) as { type: string; data: { tick: number } };
          received.push(parsed);
          if (received.length >= 2) {
            clearTimeout(timeout);
            ws.close();
            resolve(received);
          }
        });
        ws.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      },
    );

    assert.equal(frames.length, 2);
    assert.equal(frames[0]!.type, 'snapshot');
    assert.ok(frames[1]!.data.tick >= frames[0]!.data.tick);
  });
});
