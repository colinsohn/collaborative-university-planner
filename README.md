# Collaborative University Planner — Phase 3 Multi-User Study Groups, Real-Time WebSockets & Consent-Gated iCal Export

A full-stack TypeScript/Node.js collaborative study-session platform: an authenticated HTTP + RFC 6455 WebSocket server backed by PostgreSQL (`btree_gist` exclusion constraints for both personal and shared study-group half-open `[start, end)` non-overlap enforcement), `scrypt` password hashing, SHA-256 hashed bearer tokens, single-use WebSocket upgrade tickets, consent-gated RFC 5545 `.ics` iCalendar export, and an accessible React 19 + Vite weekly calendar UI served under strict Content-Security-Policy headers.

> **Current Scope**: Phase 3 Months 1–2 deliver the full-stack React weekly calendar UI (`web/src/`), WAI-ARIA `role="grid"` keyboard navigation, multi-user study groups with owner-managed invitations and anti-enumeration isolation, PostgreSQL `btree_gist` shared group schedules, dependency-free RFC 6455 WebSocket live updates with exponential-backoff reconnection and `sinceSeq` catch-up, and opt-in RFC 5545 `.ics` calendar export (Google Calendar / Apple Calendar compatible). Reliability hardening, privacy/audit controls, WCAG accessibility verification, and staging deployment remain scheduled in Phase 3 Month 3 (`ROADMAP.md`). The server binds to `127.0.0.1` by default and should sit behind TLS before external exposure.

## Run & Verify (Node 20.11+ / PostgreSQL 16+)

```sh
npm ci
npm run typecheck
npm run build
npm test
# Full PostgreSQL integration, WebSocket fan-out, concurrency, React UI & static CSP audit using an ephemeral local Postgres cluster:
npm run test:pg -- --ephemeral-pg --ui-audit-report reports/ui_accessibility_audit.json --collab-audit-report reports/collaboration_ws_audit.json
# Or against an existing PostgreSQL database:
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm run migrate
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm test
```

Local full-stack walkthrough (defaults to in-memory store; set `DATABASE_URL` to enable PostgreSQL):

```sh
npm start
# Open http://127.0.0.1:3000/ in a browser to use the React weekly calendar & study-group UI, or run Vite dev mode:
npm run dev:web
```

API smoke check:

```sh
# Register and receive a bearer token:
curl -X POST http://127.0.0.1:3000/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"student@ucla.edu","password":"StrongPassword123!"}'
# Create a study group, invite a classmate, and book a shared session:
curl -X POST http://127.0.0.1:3000/groups \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <TOKEN>' \
  -d '{"name":"CS 131 Study Group"}'
# Opt in to RFC 5545 .ics calendar export (blocked with 403 until consented):
curl -X PUT http://127.0.0.1:3000/export/consent \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <TOKEN>' \
  -d '{"icalExportEnabled":true,"includeGroupSessions":true}'
curl http://127.0.0.1:3000/export/calendar.ics -H 'Authorization: Bearer <TOKEN>'
```

## Security, Collaboration, Accessibility & Concurrency Guarantees ([`ARCHITECTURE.md`](ARCHITECTURE.md))

- **Study Groups & Invitations (`db/migrations/002_collaboration_and_export.sql`, `src/pg_store.ts`)**: Owner-managed invitations with partial-unique pending guards, transactional accept/decline (`POST /invitations/:id/accept`), member leave controls, and fail-closed `404` anti-enumeration responses for non-members.
- **Database-Enforced Non-Overlap (`btree_gist`)**: Both `study_sessions` (per `user_id`) and `group_sessions` (per `group_id`) enforce `EXCLUDE USING gist (... WITH =, int8range(start_ms, end_ms, '[)') WITH &&)` alongside atomic compare-and-swap optimistic versioning (`409 Stale version`).
- **Dependency-Free RFC 6455 WebSocket Live Sync (`src/ws.ts`, `web/src/realtime.ts`)**: Authenticates upgrades via short-lived single-use tickets (`POST /ws/ticket`, never putting long-lived bearer tokens in URLs), enforces RFC 6455 client masking and `16 KiB` frame caps, broadcasts ordered events exclusively to authorized group members, and supports `sinceSeq` replay / authoritative REST resync on reconnect.
- **Consent-Gated RFC 5545 `.ics` Export (`src/ical.ts`)**: Returns `403` until explicit opt-in (`PUT /export/consent`), supports toggling shared group sessions separately, enforces RFC 5545 text escaping, CRLF endings, and 75-octet UTF-8 line folding, and immediately revokes export access on opt-out.
- **Accessible React Calendar UI & Strict CSP (`web/src/`, `src/server.ts`)**: 7-day Monday-anchored WAI-ARIA `role="grid"` with roving `tabIndex`, `CollaborationPanel` calendar switcher & invitation controls, live conflict preview, stale-version reload recovery, and strict CSP static asset serving with `404` path-traversal rejection.

## Reproducible Benchmarks & Audits

### Collaboration, WebSocket Fan-Out & iCal Export Audit ([`reports/collaboration_ws_audit.json`](reports/collaboration_ws_audit.json))

Measured on Apple Silicon (`darwin/arm64`, Node `v20.20.2`, PostgreSQL `18.3` with `btree_gist` exclusion constraints and 4 live RFC 6455 WebSocket subscribers):

- **HTTP `POST /groups/:id/sessions` + 4-subscriber TCP WebSocket fan-out (`50` publishes / `200` frames delivered)**: `161.14 publishes/sec` (`p50 = 5.965 ms`, `p95 = 8.493 ms`, `p99 = 9.693 ms`)
- **16-way concurrent overlapping group `POST` race**: `1` created (`201`), `15` rejected (`409 Conflict`) in `152.344 ms`
- **Consent-gated RFC 5545 `.ics` export**: `403` before consent, `200` after consent (`51` `VEVENT`s, `16,282 B`, `20.041 ms`, `crlf_compliant: true`)

### React Bundle, Static CSP & Full-Stack Flow Audit ([`reports/ui_accessibility_audit.json`](reports/ui_accessibility_audit.json))

Measured on Apple Silicon (`darwin/arm64`, Node `v20.20.2`, PostgreSQL `18.3`, Vite `6.4.6` + React `19.1.0`):

- **Production web bundle**: `228,792 B` raw (`70,784 B` gzip across JS `68,693 B` + CSS `2,091 B`) plus `494 B` `index.html`
- **HTTP static & security gates**: `GET /` `200` (`49.063 ms`), `GET /assets/*.js` `200` (`12.046 ms`, `immutable`), `GET /assets/%2e%2e/%2e%2e/package.json` `404`
- **Authenticated PostgreSQL full client flow** (`health -> register -> create -> update -> list -> delete -> logout`): `219.275 ms`

### PostgreSQL HTTP Benchmark ([`reports/planner_benchmark.json`](reports/planner_benchmark.json))

- **Authenticated `POST /sessions` (`200` sessions)**: `179.26 ops/sec` (`p50 = 4.718 ms`, `p95 = 10.646 ms`, `p99 = 16.613 ms`)
- **Authenticated optimistic `PUT /sessions/:id` (`200` updates)**: `204.85 ops/sec` (`p50 = 4.414 ms`, `p95 = 8.772 ms`, `p99 = 12.097 ms`)
- **16-way concurrent overlapping `POST` race**: `1` created (`201`), `15` rejected (`409 Conflict`) in `224.377 ms`

## Next Milestones (Phase 3 Month 3)

1. Reliability hardening, rate limiting, privacy controls, and full WCAG accessibility audit.
2. Staging deployment readiness (TLS reverse-proxy config, scale-to-zero deployment templates) and iterative improvements from consenting student feedback.
