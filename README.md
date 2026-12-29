# Collaborative University Planner — Phase 3 Full-Stack React Calendar UI & PostgreSQL API

A full-stack TypeScript/Node.js study-session scheduling platform: an authenticated HTTP API backed by PostgreSQL (`btree_gist` exclusion constraints for half-open `[start, end)` non-overlap enforcement), `scrypt` password hashing, SHA-256 hashed bearer tokens, per-user calendar isolation, and optimistic concurrency versioning — paired with an accessible React 19 + Vite weekly calendar UI and keyboard-navigable session editor served under strict Content-Security-Policy headers.

> **Current Scope**: Phase 3 Month 1 delivers the full single-user calendar UI (`web/src/`), WAI-ARIA `role="grid"` roving-tabindex keyboard navigation, live half-open conflict preview, optimistic stale-version conflict recovery (`Reload latest sessions`), strict CSP static asset serving, and PostgreSQL `btree_gist` persistence verified against PostgreSQL 16/18. Multi-user study-group membership, invitations, WebSocket live updates, and consent-gated iCal/Google Calendar export remain scheduled in Phase 3 Months 2–3 (`ROADMAP.md`). The server binds to `127.0.0.1` by default and should sit behind TLS before external exposure.

## Run & Verify (Node 20.11+ / PostgreSQL 16+)

```sh
npm ci
npm run typecheck
npm run build
npm test
# Full PostgreSQL integration, concurrency, React UI & static CSP audit using an ephemeral local Postgres cluster:
npm run test:pg -- --ephemeral-pg --ui-audit-report reports/ui_accessibility_audit.json
# Or against an existing PostgreSQL database:
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm run migrate
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm test
```

Local full-stack walkthrough (defaults to in-memory store; set `DATABASE_URL` to enable PostgreSQL):

```sh
npm start
# Open http://127.0.0.1:3000/ in a browser to use the React weekly calendar UI, or run Vite dev mode:
npm run dev:web
```

API smoke check:

```sh
# Register and receive a bearer token:
curl -X POST http://127.0.0.1:3000/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"student@ucla.edu","password":"StrongPassword123!"}'
# Create and list sessions using the returned token:
curl -X POST http://127.0.0.1:3000/sessions \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <TOKEN>' \
  -d '{"title":"Math study","start":1800000000000,"end":1800003600000}'
curl http://127.0.0.1:3000/sessions -H 'Authorization: Bearer <TOKEN>'
curl http://127.0.0.1:3000/health
```

## Security, Accessibility & Concurrency Guarantees ([`ARCHITECTURE.md`](ARCHITECTURE.md))

- **Accessible React Calendar UI & Keyboard Navigation (`web/src/`)**: 7-day Monday-anchored WAI-ARIA `role="grid"` with roving `tabIndex` (`Arrow` keys, `Home`/`End`, `PageUp`/`PageDown`, `Enter`/`Space` to create/edit slots), global shortcuts (`N`, `T`, `[`, `]`), Agenda List toggle, live half-open `[start, end)` overlap preview, and one-click **Reload latest sessions** recovery on `409 Stale version` responses.
- **Strict Static SPA Security (`src/server.ts`)**: Built Vite assets (`dist/public/`) are served with `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; ...`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and fail-closed `404` path-traversal guards.
- **PostgreSQL exclusion constraints**: `study_sessions` enforces `EXCLUDE USING gist (user_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)` so concurrent overlapping writes for the same user fail atomically with `409 Conflict` while touching endpoints and other users' calendars are unaffected.
- **Atomic optimistic versioning**: `PUT /sessions/:id` and `DELETE /sessions/:id` execute compare-and-swap SQL filtered by `id`, `user_id`, and `version`, returning `409` on stale versions and `404` on missing or unowned IDs (preventing cross-user session enumeration).
- **Hardened authentication**: Salted `crypto.scrypt` (`N=16384, r=8, p=1`) + `timingSafeEqual` with dummy verification for unknown emails, 32-byte CSPRNG bearer tokens stored exclusively as SHA-256 hashes with TTL and `/auth/logout` revocation, and `16 KiB` JSON body cap (`413`).

## Reproducible Benchmarks & Audits

### PostgreSQL HTTP Benchmark ([`reports/planner_benchmark.json`](reports/planner_benchmark.json))

Measured on Apple Silicon (`darwin/arm64`, Node `v20.20.2`, PostgreSQL `18.3` with `btree_gist` exclusion constraints and bearer-token auth on every request):

- **Authenticated `POST /sessions` (`200` non-overlapping sessions)**: `179.26 ops/sec` (`p50 = 4.718 ms`, `p95 = 10.646 ms`, `p99 = 16.613 ms`)
- **Authenticated optimistic `PUT /sessions/:id` (`200` versioned updates)**: `204.85 ops/sec` (`p50 = 4.414 ms`, `p95 = 8.772 ms`, `p99 = 12.097 ms`)
- **Authenticated `GET /sessions` (`50` lists of `200` rows)**: `129.02 ops/sec` (`p50 = 5.589 ms`, `p95 = 16.342 ms`)
- **16-way concurrent overlapping `POST` race**: `1` created (`201`), `15` rejected (`409 Conflict`) in `224.377 ms`

### React Bundle, Static CSP & Full-Stack Flow Audit ([`reports/ui_accessibility_audit.json`](reports/ui_accessibility_audit.json))

Measured on Apple Silicon (`darwin/arm64`, Node `v20.20.2`, PostgreSQL `18.3`, Vite `6.4.6` + React `19.1.0`):

- **Production web bundle**: `213,747 B` raw (`67,212 B` gzip across JS `65,400 B` + CSS `1,812 B`) plus `494 B` `index.html`
- **HTTP static & security gates**: `GET /` `200` (`49.002 ms`), `GET /assets/*.js` `200` (`19.243 ms`, `immutable`), `GET /assets/%2e%2e/%2e%2e/package.json` `404`
- **Authenticated PostgreSQL full client flow** (`health -> register -> create -> update -> list -> delete -> logout`): `312.514 ms`

## Next Milestones (Phase 3)

1. Multi-user study-group membership, invitations, and WebSocket live updates with reconnection/conflict handling.
2. Consent-gated iCal/Google Calendar export, accessibility audit, and staging deployment.
