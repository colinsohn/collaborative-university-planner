# Roadmap (`collaborative-university-planner`)

## Phase 1 — Initial Scheduling Core, Pinned Typecheck & CI (Completed Nov 27, 2026)
- [x] Domain scheduling engine (`src/planner.ts`): input validation, half-open interval overlap detection, optimistic concurrency versioning, and defensive copy returns.
- [x] Loopback-only Node HTTP API (`src/server.ts`) with 16 KiB body cap, `Cache-Control: no-store`, and `/health` + `/sessions` CRUD routes.
- [x] Pinned TypeScript (`5.7.3`) and `@types/node` (`22.13.4`) with whole-project strict typechecking (`tsconfig.json`, `npm run typecheck`) and lockfile (`package-lock.json`).
- [x] Domain and HTTP integration test suite (`test/planner.test.ts`, `test/server.test.ts`), API contract documentation (`ARCHITECTURE.md`), and GitHub Actions CI (`.github/workflows/ci.yml`).

## Phase 2 — Persistent Planner MVP Release (Target Dec 20, 2026)
- [ ] PostgreSQL schema migrations and transaction-safe version/conflict enforcement (`SERIALIZABLE` / exclusion constraint or row-locked interval checks).
- [ ] User authentication, per-user calendar isolation, authorization guards, and security regression tests.

## Phase 3 — Long-Term Sustained Flagship Development (Dec 2026 – Mar 2027)
- [ ] **Month 1 (Dec–Jan)**: React calendar UI, accessible keyboard-navigable session editor, authentication, and PostgreSQL persistence.
- [ ] **Month 2 (Jan–Feb)**: Multi-user study-group membership, invitations, WebSocket live updates with reconnection/conflict resolution, and consent-gated iCal/Google Calendar export.
- [ ] **Month 3 (Feb–Mar)**: Reliability hardening, privacy controls, accessibility audit, staging deployment, and iterative improvements from real consenting student feedback.
