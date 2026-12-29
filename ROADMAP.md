# Roadmap (`collaborative-university-planner`)

## Phase 1 — Initial Scheduling Core, Pinned Typecheck & CI (Completed Nov 27, 2026)
- [x] Domain scheduling engine (`src/planner.ts`): input validation, half-open interval overlap detection, optimistic concurrency versioning, and defensive copy returns.
- [x] Loopback-only Node HTTP API (`src/server.ts`) with 16 KiB body cap, `Cache-Control: no-store`, and `/health` + `/sessions` CRUD routes.
- [x] Pinned TypeScript (`5.7.3`) and `@types/node` (`22.13.4`) with whole-project strict typechecking (`tsconfig.json`, `npm run typecheck`) and lockfile (`package-lock.json`).
- [x] Domain and HTTP integration test suite (`test/planner.test.ts`, `test/server.test.ts`), API contract documentation (`ARCHITECTURE.md`), and GitHub Actions CI (`.github/workflows/ci.yml`).

## Phase 2 — Persistent Planner MVP Release (Completed Dec 8, 2026)
- [x] **Dec 8**: PostgreSQL schema migrations (`db/migrations/001_initial_schema.sql`, `src/db/migrate.ts` with `pg_advisory_xact_lock`) and transaction-safe version + half-open `[start, end)` conflict enforcement via `btree_gist` `EXCLUDE USING gist (user_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)` (`src/pg_store.ts`), verified under concurrent overlapping create (`12`-way) and optimistic update (`8`-way) races.
- [x] **Dec 8**: User authentication (`scrypt` salted password hashing with `timingSafeEqual` + SHA-256 hashed bearer tokens with TTL & `/auth/logout` revocation in `src/auth.ts`), strict per-user calendar isolation (`404` on cross-user access), security headers (`no-store`, `nosniff`, `DENY`), PostgreSQL CI service container, and reproducible PostgreSQL HTTP benchmark (`reports/planner_benchmark.json`).

## Phase 3 — Long-Term Sustained Flagship Development (Dec 2026 – Mar 2027)
- [x] **Month 1 (Dec 28)**: React 19 + Vite weekly calendar UI (`web/src/`), accessible WAI-ARIA `role="grid"` roving-tabindex keyboard navigation (`Arrow` keys, `Home`/`End`, `PageUp`/`PageDown`, `Enter`/`Space`, `N`/`T`/`[`/`]`), accessible `SessionEditorDialog` with live half-open `[start, end)` conflict preview and optimistic `409 Stale version` reload recovery, `AuthPanel` sign-in/register/logout wiring, strict CSP static asset serving with path-traversal protection (`src/server.ts`), 20/20 unit/UI/PostgreSQL tests, and reproducible UI/CSP audit (`reports/ui_accessibility_audit.json`).
- [ ] **Month 2 (Jan–Feb)**: Multi-user study-group membership, invitations, WebSocket live updates with reconnection/conflict resolution, and consent-gated iCal/Google Calendar export.
- [ ] **Month 3 (Feb–Mar)**: Reliability hardening, privacy controls, accessibility audit, staging deployment, and iterative improvements from real consenting student feedback.
