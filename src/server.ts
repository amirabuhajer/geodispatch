import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type { Coordinates, MatchingStrategy, VehicleTier } from './types.js';
import { runSpatialBenchmark } from './geo/benchmark.js';
import { CitySimulator, type SimulatorOptions } from './sim/simulator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const SERVICE_VERSION = '1.0.0';

function isValidCoordinate(value: unknown): value is Coordinates {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj['lat'] === 'number' &&
    typeof obj['lon'] === 'number' &&
    Number.isFinite(obj['lat']) &&
    Number.isFinite(obj['lon']) &&
    obj['lat'] >= -90 &&
    obj['lat'] <= 90 &&
    obj['lon'] >= -180 &&
    obj['lon'] <= 180
  );
}

function isValidTier(value: unknown): value is VehicleTier {
  return value === 'standard' || value === 'ev' || value === 'xl';
}

function isValidStrategy(value: unknown): value is MatchingStrategy {
  return value === 'greedy' || value === 'batch_optimal';
}

export interface GeoDispatchServerOptions {
  port?: number;
  host?: string;
  autoStartSim?: boolean;
  simulator?: SimulatorOptions;
}

export interface GeoDispatchServerHandle {
  app: Express;
  server: http.Server;
  wss: WebSocketServer;
  simulator: CitySimulator;
  listen: () => Promise<{ port: number; host: string; url: string }>;
  close: () => Promise<void>;
}

export function createGeoDispatchServer(
  options: GeoDispatchServerOptions = {},
): GeoDispatchServerHandle {
  const port = options.port ?? Number(process.env['PORT'] ?? 3000);
  const host = options.host ?? process.env['HOST'] ?? '127.0.0.1';
  const startedAt = Date.now();

  const simulator = new CitySimulator({
    driverCount: 110,
    strategy: 'batch_optimal',
    demandRatePerMin: 16,
    tickIntervalMs: 400,
    simSecondsPerTick: 8,
    ...options.simulator,
  });

  const app = express();
  app.use(express.json({ limit: '256kb' }));

  // Basic security headers for static dashboard & API.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // 1. Health check
  app.get('/api/health', (_req: Request, res: Response) => {
    const snap = simulator.getSnapshot();
    res.json({
      status: 'ok',
      service: 'geodispatch',
      version: SERVICE_VERSION,
      uptimeSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
      timestamp: new Date().toISOString(),
      strategy: snap.strategy,
      paused: snap.paused,
      driversCount: snap.metrics.totalDrivers,
      activeRides: snap.metrics.activeRides,
    });
  });

  // 2. Full current simulation state
  app.get('/api/state', (_req: Request, res: Response) => {
    res.json(simulator.getSnapshot());
  });

  // 3. Ontario/Toronto fare + surge + pickup ETA estimation
  app.post('/api/rides/estimate', (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const pickup = body?.['pickup'];
    const dropoff = body?.['dropoff'];
    const rawTier = body?.['tier'];

    if (!isValidCoordinate(pickup)) {
      res.status(400).json({
        error: 'Invalid or missing "pickup" coordinates. Expected { lat: number, lon: number }.',
      });
      return;
    }
    if (!isValidCoordinate(dropoff)) {
      res.status(400).json({
        error: 'Invalid or missing "dropoff" coordinates. Expected { lat: number, lon: number }.',
      });
      return;
    }
    if (rawTier !== undefined && !isValidTier(rawTier)) {
      res.status(400).json({
        error: 'Invalid "tier". Expected one of: "standard", "ev", "xl".',
      });
      return;
    }

    const tier: VehicleTier = rawTier ?? 'standard';
    const estimate = simulator.estimateRide(pickup, dropoff, tier);
    res.json(estimate);
  });

  // 4. Spawn & dispatch a live ride request immediately
  app.post('/api/rides/request', (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const pickup = body?.['pickup'];
    const dropoff = body?.['dropoff'];
    const rawTier = body?.['tier'];
    const riderName = typeof body?.['riderName'] === 'string' ? body['riderName'].slice(0, 40) : undefined;

    if (!isValidCoordinate(pickup)) {
      res.status(400).json({
        error: 'Invalid or missing "pickup" coordinates. Expected { lat: number, lon: number }.',
      });
      return;
    }
    if (dropoff !== undefined && !isValidCoordinate(dropoff)) {
      res.status(400).json({
        error: 'Invalid "dropoff" coordinates. Expected { lat: number, lon: number }.',
      });
      return;
    }
    if (rawTier !== undefined && !isValidTier(rawTier)) {
      res.status(400).json({
        error: 'Invalid "tier". Expected one of: "standard", "ev", "xl".',
      });
      return;
    }

    const result = simulator.requestRide({
      pickup,
      dropoff,
      tier: rawTier ?? 'standard',
      riderName,
      immediateMatch: true,
    });

    res.status(201).json(result);
  });

  // 5. Run live Greedy FIFO vs. Hungarian Batch-Optimal comparison
  app.post('/api/dispatch/compare', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const riderCount =
      typeof body['riderCount'] === 'number' && Number.isFinite(body['riderCount'])
        ? Math.max(2, Math.min(80, Math.round(body['riderCount'])))
        : 36;
    const driverCount =
      typeof body['driverCount'] === 'number' && Number.isFinite(body['driverCount'])
        ? Math.max(2, Math.min(200, Math.round(body['driverCount'])))
        : 48;
    const seed =
      typeof body['seed'] === 'number' && Number.isFinite(body['seed'])
        ? Math.round(body['seed'])
        : Math.floor(Date.now() % 1_000_000);

    const { requests, drivers } = simulator.generateComparisonScenario(
      riderCount,
      driverCount,
      seed,
    );
    const comparison = simulator.getMatcher().compareStrategies(requests, drivers);
    res.json({
      seed,
      ...comparison,
    });
  });

  // 6. Run live Spatial Quadtree vs. Brute-Force O(N) k-NN benchmark
  app.post('/api/benchmarks/spatial', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    let driverCounts = [1000, 5000, 10000, 25000];
    if (Array.isArray(body['driverCounts']) && body['driverCounts'].length > 0) {
      const parsed = body['driverCounts']
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 50 && v <= 50000)
        .map((v) => Math.round(v))
        .slice(0, 6);
      if (parsed.length > 0) {
        driverCounts = parsed;
      }
    }

    const queriesPerScale =
      typeof body['queriesPerScale'] === 'number' && Number.isFinite(body['queriesPerScale'])
        ? Math.max(10, Math.min(300, Math.round(body['queriesPerScale'])))
        : 80;

    const k =
      typeof body['k'] === 'number' && Number.isFinite(body['k'])
        ? Math.max(1, Math.min(25, Math.round(body['k'])))
        : 5;

    const seed =
      typeof body['seed'] === 'number' && Number.isFinite(body['seed'])
        ? Math.round(body['seed'])
        : 20260401;

    const report = runSpatialBenchmark({ driverCounts, queriesPerScale, k, seed });
    res.json(report);
  });

  // 7. Live simulator configuration & surge event trigger
  app.post('/api/sim/config', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (body['strategy'] !== undefined && !isValidStrategy(body['strategy'])) {
      res.status(400).json({
        error: 'Invalid "strategy". Expected "greedy" or "batch_optimal".',
      });
      return;
    }

    if (body['reset'] === true) {
      simulator.reset();
    }

    const rawDemand =
      typeof body['demandRate'] === 'number'
        ? body['demandRate']
        : typeof body['demandRatePerMin'] === 'number'
          ? body['demandRatePerMin']
          : undefined;

    simulator.configure({
      strategy: body['strategy'] as MatchingStrategy | undefined,
      paused: typeof body['paused'] === 'boolean' ? body['paused'] : undefined,
      demandRatePerMin: rawDemand,
    });

    let surgeEventResult:
      | { hotspot: Coordinates; geohash: string; spawnedRides: number }
      | undefined;

    if (body['triggerSurge'] === true || isValidCoordinate(body['triggerSurge'])) {
      const hotspot = isValidCoordinate(body['triggerSurge'])
        ? body['triggerSurge']
        : isValidCoordinate(body['surgeHotspot'])
          ? body['surgeHotspot']
          : undefined;
      surgeEventResult = simulator.triggerSurgeEvent(hotspot);
    }

    res.json({
      ok: true,
      surgeEvent: surgeEventResult ?? null,
      state: simulator.getSnapshot(),
    });
  });

  // Serve static dashboard UI from public/
  app.use(express.static(PUBLIC_DIR));

  // Fallback for root
  app.get('/', (_req: Request, res: Response) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  const unsubscribe = simulator.subscribe((snapshot) => {
    if (wss.clients.size === 0) {
      return;
    }
    const payload = JSON.stringify({ type: 'snapshot', data: snapshot });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  wss.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', data: simulator.getSnapshot() }));
  });

  const listen = async (): Promise<{ port: number; host: string; url: string }> => {
    if (options.autoStartSim !== false) {
      simulator.start();
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    const resolvedPort = typeof address === 'object' && address !== null ? address.port : port;
    return {
      port: resolvedPort,
      host,
      url: `http://${host}:${resolvedPort}`,
    };
  };

  const close = async (): Promise<void> => {
    unsubscribe();
    simulator.stop();
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
      });
    });
  };

  return {
    app,
    server,
    wss,
    simulator,
    listen,
    close,
  };
}

// Direct CLI execution entry point
const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  const handle = createGeoDispatchServer({
    host: process.env['HOST'] ?? '0.0.0.0',
    port: Number(process.env['PORT'] ?? 3000),
  });

  handle
    .listen()
    .then(({ url }) => {
      console.log(`GeoDispatch server listening on ${url}`);
      console.log(`WebSocket stream available at ${url.replace('http', 'ws')}/ws`);
    })
    .catch((err) => {
      console.error('Failed to start GeoDispatch server:', err);
      process.exitCode = 1;
    });

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}
