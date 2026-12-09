# Collaborative University Planner — Phase 2 persistent authenticated planner API

A TypeScript/Node.js study-session scheduling engine and authenticated HTTP API backed by PostgreSQL (`btree_gist` exclusion constraints for half-open `[start, end)` non-overlap enforcement), `scrypt` password hashing, SHA-256 hashed bearer tokens, per-user calendar isolation, and optimistic concurrency versioning.

> **Current Scope**: Phase 2 delivers persistent PostgreSQL storage, idempotent advisory-locked SQL migrations, user authentication and token revocation, per-user calendar isolation, and concurrent conflict enforcement verified against PostgreSQL 16/18. A React calendar UI, shared multi-user study groups, and WebSocket live updates are scheduled in Phase 3 (`ROADMAP.md`). The server binds to `127.0.0.1` by default and should sit behind TLS before external exposure.

## Run & Verify (Node 20.11+ / PostgreSQL 16+)

```sh
npm ci
npm run typecheck
npm run build
npm test
# Full PostgreSQL integration + concurrency suite using an ephemeral local Postgres cluster:
npm run test:pg -- --ephemeral-pg
# Or against an existing PostgreSQL database:
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm run migrate
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm test
```

Local authenticated walkthrough (defaults to in-memory store; set `DATABASE_URL` to enable PostgreSQL):

```sh
npm start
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

## Security & Concurrency Guarantees ([`ARCHITECTURE.md`](ARCHITECTURE.md))

- **PostgreSQL exclusion constraints**: `study_sessions` enforces `EXCLUDE USING gist (user_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)` so concurrent overlapping writes for the same user fail atomically with `409 Conflict` while touching endpoints and other users' calendars are unaffected.
- **Atomic optimistic versioning**: `PUT /sessions/:id` and `DELETE /sessions/:id` execute compare-and-swap SQL filtered by `id`, `user_id`, and `version`, returning `409` on stale versions and `404` on missing or unowned IDs (preventing cross-user session enumeration).
- **Hardened authentication**: Salted `crypto.scrypt` (`N=16384, r=8, p=1`) + `timingSafeEqual` with dummy verification for unknown emails, 32-byte CSPRNG bearer tokens stored exclusively as SHA-256 hashes with TTL and `/auth/logout` revocation, `16 KiB` JSON body cap (`413`), and `no-store` / `nosniff` / `DENY` headers.

## Reproducible PostgreSQL HTTP Benchmark ([`reports/planner_benchmark.json`](reports/planner_benchmark.json))

Measured on Apple Silicon (`darwin/arm64`, Node `v20.20.2`, PostgreSQL `18.3` with `btree_gist` exclusion constraints and bearer-token auth on every request):

- **Authenticated `POST /sessions` (`200` non-overlapping sessions)**: `179.26 ops/sec` (`p50 = 4.718 ms`, `p95 = 10.646 ms`, `p99 = 16.613 ms`)
- **Authenticated optimistic `PUT /sessions/:id` (`200` versioned updates)**: `204.85 ops/sec` (`p50 = 4.414 ms`, `p95 = 8.772 ms`, `p99 = 12.097 ms`)
- **Authenticated `GET /sessions` (`50` lists of `200` rows)**: `129.02 ops/sec` (`p50 = 5.589 ms`, `p95 = 16.342 ms`)
- **16-way concurrent overlapping `POST` race**: `1` created (`201`), `15` rejected (`409 Conflict`) in `224.377 ms`

## Next Milestones (Phase 3)

1. React calendar UI and accessible keyboard-navigable session editor.
2. Multi-user study-group membership, invitations, and WebSocket live updates with reconnection/conflict handling.
3. Consent-gated iCal/Google Calendar export, accessibility audit, and staging deployment.
