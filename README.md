# Collaborative University Planner — Full-Stack Hardened Collaborative Calendar Platform

A full-stack TypeScript/Node.js collaborative study-session platform: an authenticated HTTP + RFC 6455 WebSocket server backed by PostgreSQL (`btree_gist` exclusion constraints for both personal and shared study-group half-open `[start, end)` non-overlap enforcement), `scrypt` password hashing, SHA-256 hashed bearer tokens, bounded-memory token-bucket rate limiting, privacy/retention & self-service account erasure controls, consent-gated RFC 5545 `.ics` export, an accessible WCAG 2.1 AA-audited React 19 + Vite weekly calendar UI served under strict CSP headers, and scale-to-zero Cloud Run staging deployment templates.

> **Current Scope (Phase 3 Months 1–3 Complete)**: Delivers the full-stack React weekly calendar UI (`web/src/`), WAI-ARIA `role="grid"` keyboard navigation, multi-user study groups with owner-managed invitations and anti-enumeration isolation, PostgreSQL `btree_gist` shared group schedules, dependency-free RFC 6455 WebSocket live updates with single-use tickets and `sinceSeq` catch-up, consent-gated RFC 5545 `.ics` calendar export, bounded-memory token-bucket rate limiting (`429` + `Retry-After` + anti-spoofed `X-Forwarded-For`), privacy/retention & self-service `DELETE /account` erasure, automated WCAG 2.1 AA contrast & DOM audits, and non-root `Dockerfile` + WIF Cloud Run staging templates (`DEPLOYMENT.md`). No live cloud infrastructure has been provisioned without user authorization and no real student pilot has been run yet.

## Run & Verify (Node 20.11+ / PostgreSQL 16+)

```sh
npm ci
npm run typecheck
npm run build
npm audit --audit-level=moderate
npm test
# Full PostgreSQL integration, WebSocket fan-out, rate limiting, privacy lifecycle, React UI & WCAG 2.1 AA audits:
npm run test:pg -- --ephemeral-pg \
  --ui-audit-report reports/ui_accessibility_audit.json \
  --collab-audit-report reports/collaboration_ws_audit.json \
  --hardening-audit-report reports/hardening_wcag_audit.json
# Or against an existing PostgreSQL database:
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm run migrate
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/planner npm test
```

Local full-stack walkthrough (defaults to loopback `127.0.0.1:3000` with in-memory store; set `DATABASE_URL` to enable PostgreSQL):

```sh
npm start
# Open http://127.0.0.1:3000/ in a browser, or run Vite dev mode:
npm run dev:web
```

API smoke check:

```sh
# Health probe with correlation ID:
curl -i -H 'X-Request-Id: smoke-1' http://127.0.0.1:3000/healthz
# Register and receive a bearer token:
curl -X POST http://127.0.0.1:3000/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"student@ucla.edu","password":"StrongPassword123!"}'
# Configure retention window, export personal JSON data, or erase account:
curl -X PUT http://127.0.0.1:3000/privacy/preferences \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <TOKEN>' \
  -d '{"sessionRetentionDays":90}'
curl http://127.0.0.1:3000/privacy/data-export -H 'Authorization: Bearer <TOKEN>'
curl -X POST http://127.0.0.1:3000/privacy/purge-expired -H 'Authorization: Bearer <TOKEN>'
```

## Security, Reliability, Privacy & Accessibility Guarantees ([`ARCHITECTURE.md`](ARCHITECTURE.md))

- **Rate Limiting & Slowloris Hardening (`src/rate_limit.ts`, `src/server.ts`)**: Bounded-memory token-bucket rate limiters (`15` auth/min, `300` API/min, `30` WebSocket upgrades/min) emitting `X-RateLimit-*` and `Retry-After` on `429`, ignoring `X-Forwarded-For` unless `TRUST_PROXY=true`, bounded 2-second `/healthz` DB probe timeouts, `X-Request-Id` tracing, HTTP `headersTimeout`/`requestTimeout`/`keepAliveTimeout`, and graceful `SIGINT`/`SIGTERM` shutdown.
- **Privacy, Retention & Account Erasure (`db/migrations/003_privacy_and_retention.sql`, `src/pg_store.ts`)**: Configurable `sessionRetentionDays` (`7..=1095`), full JSON data portability (`GET /privacy/data-export` with zero secret hashes), user-scoped and store-wide expired record purging (`POST /privacy/purge-expired`), and password-confirmed self-service account erasure (`DELETE /account`) cascading all rows and disconnecting active WebSockets (`1008`).
- **Automated WCAG 2.1 AA Audit (`src/wcag.ts`, `scripts/hardening_audit.ts`)**: Programmatic sRGB relative-luminance contrast verification across all 14 stylesheet foreground/background pairs plus live Happy DOM landmark, label, button name, live-region, roving-tabindex grid, and modal dialog checks across 3 rendered React views.
- **Multi-User Study Groups, RFC 6455 WebSockets & Consent-Gated `.ics` Export**: PostgreSQL `btree_gist` non-overlap exclusion constraints on both personal and group schedules, atomic compare-and-swap optimistic versioning, single-use `/ws/ticket` upgrades with `sinceSeq` replay, and opt-in RFC 5545 `.ics` export.
- **Staging Deployment Readiness (`Dockerfile`, `.github/workflows/deploy.yml`, `DEPLOYMENT.md`)**: Multi-stage non-root Alpine container, keyless Workload Identity Federation scale-to-zero Cloud Run workflow gated on `ENABLE_CLOUD_RUN_DEPLOY=true`, $0 idle cost review table, and consenting student pilot protocol.

## Reproducible Benchmarks & Audits

### Reliability, Rate Limiting, Privacy & WCAG 2.1 AA Audit ([`reports/hardening_wcag_audit.json`](reports/hardening_wcag_audit.json))

Measured on Apple Silicon (`darwin/arm64`, Node `v20.20.2`, PostgreSQL `18.3`):

- **WCAG 2.1 AA compliance**: `14/14` CSS contrast pairs passing (`min_text_contrast_ratio = 5.91:1 >= 4.5:1`, `min_nontext_contrast_ratio = 4.76:1 >= 3.0:1`), `:focus-visible`, `prefers-reduced-motion`, `<html lang="en">`, skip link, and `3/3` live React DOM views (`47` controls checked, `0` violations)
- **Rate limiting & anti-spoofing**: Auth burst `4` allowed (`201`) + `2` throttled (`429`) across spoofed `X-Forwarded-For` headers (`xff_spoofing_blocked: true`); WebSocket upgrades `2` allowed + `1` throttled (`429`)
- **Privacy lifecycle**: `sessionRetentionDays = 30`, JSON portability export (`2` sessions, `0` secret hashes), expired purge (`1` expired session deleted, upcoming session retained), `DELETE /account` `204` -> subsequent `/auth/me` `401` (`441.435 ms` total)

### Collaboration, WebSocket Fan-Out & iCal Export Audit ([`reports/collaboration_ws_audit.json`](reports/collaboration_ws_audit.json))

- **HTTP `POST /groups/:id/sessions` + 4-subscriber TCP WebSocket fan-out (`50` publishes / `200` frames)**: `154.94 publishes/sec` (`p50 = 4.253 ms`, `p95 = 22.667 ms`, `p99 = 39.907 ms`)
- **16-way concurrent overlapping group `POST` race**: `1` created (`201`), `15` rejected (`409 Conflict`) in `186.697 ms`
- **Consent-gated RFC 5545 `.ics` export**: `403` before consent, `200` after consent (`51` `VEVENT`s, `16,282 B`, `11.883 ms`, `crlf_compliant: true`)

### React Bundle, Static CSP & Full-Stack Flow Audit ([`reports/ui_accessibility_audit.json`](reports/ui_accessibility_audit.json))

- **Production web bundle**: `233,026 B` raw (`71,663 B` gzip across JS `69,443 B` + CSS `2,220 B`) plus `494 B` `index.html`
- **HTTP static & security gates**: `GET /` `200` (`25.893 ms`), `GET /assets/*.js` `200` (`6.617 ms`, `immutable`), `GET /assets/%2e%2e/%2e%2e/package.json` `404`
- **Authenticated PostgreSQL full client flow**: `151.802 ms`

### PostgreSQL HTTP Benchmark ([`reports/planner_benchmark.json`](reports/planner_benchmark.json))

- **Authenticated `POST /sessions` (`200` sessions)**: `179.26 ops/sec` (`p50 = 4.718 ms`, `p95 = 10.646 ms`, `p99 = 16.613 ms`)
- **Authenticated optimistic `PUT /sessions/:id` (`200` updates)**: `204.85 ops/sec` (`p50 = 4.414 ms`, `p95 = 8.772 ms`, `p99 = 12.097 ms`)
- **16-way concurrent overlapping `POST` race**: `1` created (`201`), `15` rejected (`409 Conflict`) in `224.377 ms`
