# Work Log (`collaborative-university-planner`)

## November 27, 2026 — Initial Scheduling Core Import, Whole-Project Typecheck & CI Verification

- Imported initial TypeScript scheduling domain module and loopback Node HTTP server from `AGY_HANDOFF_2026-11-26.md` (`portfolio-bootstrap`).
- Pinned `typescript@5.7.3` and `@types/node@22.13.4` in `package.json`, created `tsconfig.json` covering both `src/**/*.ts` and `test/**/*.ts` under `--strict`, and generated `package-lock.json`.
- Expanded `test/server.test.ts` to verify `/health`, non-object JSON payload rejection (`400`), 16 KiB payload size cap (`413`), and unknown route handling (`404`) alongside the original 7 domain and HTTP lifecycle tests.
- Added `ARCHITECTURE.md` (API contract and domain invariants), `ROADMAP.md`, `AGENTS.md`, and `.github/workflows/ci.yml`.

## December 8, 2026 — Phase 2 Persistent Planner MVP: PostgreSQL Migrations, `btree_gist` Exclusion Constraints, Auth & Security Tests

- Added idempotent PostgreSQL migration runner (`src/db/migrate.ts` with `pg_advisory_xact_lock`) and initial schema (`db/migrations/001_initial_schema.sql`) creating `users`, `auth_tokens`, and `study_sessions` with per-user half-open interval non-overlap enforcement (`EXCLUDE USING gist (user_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)`).
- Implemented authentication and security controls (`src/auth.ts`): `crypto.scrypt` (`N=16384, r=8, p=1`) salted password hashing with `timingSafeEqual` and constant-cost dummy verification on unknown emails, 32-byte CSPRNG bearer tokens persisted only as SHA-256 hashes with TTL and `/auth/logout` revocation, and `no-store`/`nosniff`/`DENY` response headers.
- Implemented `PlannerStore` abstraction (`src/store.ts`), `MemoryPlannerStore` (`src/memory_store.ts`), and `PostgresPlannerStore` (`src/pg_store.ts`) with atomic `WHERE id = $4 AND user_id = $5 AND version = $6` optimistic updates/deletes and strict `404` responses on cross-user access attempts; added `tsconfig.build.json` (`rewriteRelativeImportExtensions`) for clean warning-free builds on Node 20 and Node 22+.
- Updated `.github/workflows/ci.yml` with a `postgres:16` service container and verified `npm run typecheck`, `npm run build`, and `13/13` unit, auth, HTTP security, and PostgreSQL concurrency tests (`12`-way overlapping `POST` race, `8`-way optimistic `PUT` race, server restart persistence, cross-user isolation) against PostgreSQL 18.3 (`npm run test:pg -- --ephemeral-pg`).
- Saved reproducible PostgreSQL HTTP benchmark `reports/planner_benchmark.json`: `179.26` authenticated `POST` ops/sec (`p50 = 4.718 ms`), `204.85` optimistic `PUT` ops/sec (`p50 = 4.414 ms`), `129.02` 200-row `GET` lists/sec (`p50 = 5.589 ms`), and `16`-way overlap race `1`x`201` + `15`x`409` in `224.377 ms`.
