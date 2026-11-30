# Contributing to GeoDispatch

Thank you for your interest in contributing to **GeoDispatch**!

## Development Setup

### Prerequisites
- **Node.js** `>= 20.0.0` (Node 22 LTS recommended)
- **npm** `>= 10.0.0`

### Local Workflow
```bash
git clone https://github.com/amirabuhajer/geodispatch.git
cd geodispatch
npm install
npm run build
npm test
npm run bench
npm start
```

Open `http://localhost:3000` to view the live interactive Toronto dispatch dashboard.

## Coding Standards
- **Strict TypeScript ESM**: Keep `tsconfig.json` strict settings passing with zero compiler warnings (`npm run build`).
- **Zero third-party geospatial / optimization libraries**: Core algorithms (`src/geo/`, `src/dispatch/`, `src/pricing/`) are intentionally implemented from scratch so their mathematical and algorithmic behavior remains transparent and auditable.
- **Deterministic tests & benchmarks**: Seed any randomized test or benchmark via `createSeededRng(seed)` so CI runs are 100% reproducible.
- **Frontend accessibility & security**: Avoid `innerHTML` with dynamic data (use `textContent` / DOM creation), maintain `light-dark()` + `prefers-color-scheme` support, and keep data tables semantically structured.

## Pull Request Checklist
1. Add or update unit/integration tests in `tests/*.test.ts`.
2. Verify `npm run build`, `npm test`, and `npm run bench` all pass locally.
3. Keep pull requests focused on a single feature, algorithm improvement, or bug fix with a clear summary of trade-offs and measured benchmark impact (if performance-related).

## License
By contributing, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
