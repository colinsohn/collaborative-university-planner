# Architecture & API Contract (`collaborative-university-planner`)

## 1. Current Scope (Phase 3 Months 1–3 Complete — Hardened Collaborative Study Planner)

This repository implements an **authenticated, multi-user collaborative study-session planner**: a TypeScript/Node.js HTTP + RFC 6455 WebSocket server backed by PostgreSQL (`btree_gist` exclusion constraints for personal and shared study-group non-overlap enforcement), bounded-memory token-bucket rate limiting, privacy/retention & self-service account erasure controls, paired with a **WCAG 2.1 AA-audited React 19 + Vite weekly calendar & collaboration UI** served under strict Content-Security-Policy headers, plus scale-to-zero Cloud Run staging templates (`Dockerfile`, `.github/workflows/deploy.yml`, `DEPLOYMENT.md`).

> **Truthful Status**: Phase 3 Months 1–3 code, automated PostgreSQL/WebSocket/WCAG/rate-limit audits, and container/staging templates are implemented and verified in CI. No live cloud service has been provisioned without user authorization, and no real student pilot has been conducted yet (no fabricated users or feedback). The server defaults to loopback (`127.0.0.1:3000`) with `TRUST_PROXY=false` and must sit behind TLS before external exposure.

## 2. Domain, Collaboration & Concurrency Invariants (`src/planner.ts`, `db/migrations/`, `src/pg_store.ts`)

1. **Input Validation**:
   - `title` / `name`: non-empty string after trimming whitespace, length `1..=120` characters.
   - `start`, `end`: non-negative safe integers (`Number.isSafeInteger`) representing Unix epoch milliseconds with `end > start`.
   - `email`: trimmed, lowercased, `3..=254` chars matching valid email syntax.
   - `password`: `10..=128` characters.
   - `sessionRetentionDays`: safe integer `7..=1095` (default `365`).
   - Violations return `PlannerError(400, ...)`.
2. **Database-Enforced Half-Open Interval Conflict Detection (`[start, end)`)**:
   - Personal calendars (`study_sessions`) enforce `EXCLUDE USING gist (user_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)`.
   - Shared study-group calendars (`group_sessions`) enforce `EXCLUDE USING gist (group_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)`.
   - Concurrent overlapping writes within the same scope fail atomically with SQLSTATE `23P01` -> `409 Conflict`.
3. **Atomic Optimistic Concurrency Control & Anti-Enumeration**:
   - Personal and group session updates/deletes execute atomic compare-and-swap SQL filtered by `(id, scope_id, version)`, returning `409 Stale version` on version mismatch and `404` on missing or unauthorized resources.
   - Only active `group_members` can view or mutate a study group's sessions (`404` for non-members); only `role = 'owner'` members may issue or revoke invitations (`403` for non-owner members, `404` for non-members).

## 3. Authentication, Rate Limiting, Privacy & WebSocket Controls (`src/auth.ts`, `src/rate_limit.ts`, `src/ws.ts`, `src/ical.ts`, `src/wcag.ts`, `src/server.ts`)

- **Password Hashing & Bearer Tokens**: Salted `crypto.scrypt` (`N=16384, r=8, p=1, keylen=64`) with `timingSafeEqual` and dummy verification for unknown emails; 32-byte CSPRNG bearer tokens stored exclusively as SHA-256 digests (`auth_tokens.token_hash`) with TTL and `/auth/logout` revocation.
- **Bounded-Memory Token-Bucket Rate Limiting (`src/rate_limit.ts`)**:
  - Separate buckets for `auth` (`15/min`), `api` (`300/min`), and `wsUpgrade` (`30/min`) per client IP, capped at `maxKeys = 4,096` with idle/oldest eviction against IP-spray memory exhaustion.
  - Emits `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on HTTP `429` (and `429` on WebSocket upgrade).
  - Ignores `X-Forwarded-For` unless `trustProxy: true` (`TRUST_PROXY=true`) is explicitly enabled behind a trusted TLS proxy.
- **Reliability & Health Probes (`src/server.ts`)**:
  - `GET /health` and `GET /healthz` wrap `store.ping()` in a bounded 2-second timeout so stalled database connections fail fast with `503`.
  - Sets HTTP slowloris bounds (`headersTimeout = 10s`, `requestTimeout = 30s`, `keepAliveTimeout = 5s`), attaches sanitized `X-Request-Id` correlation headers, and gracefully closes WebSockets, HTTP server, and PostgreSQL pool on `SIGINT`/`SIGTERM`.
- **Privacy, Retention & Account Erasure (`db/migrations/003_privacy_and_retention.sql`)**:
  - `GET/PUT /privacy/preferences`: configures per-user `sessionRetentionDays` (`7..=1095`).
  - `GET /privacy/data-export`: returns caller-scoped JSON portability bundle excluding `password_hash` and `token_hash`.
  - `POST /privacy/purge-expired`: deletes the caller's past personal sessions older than `now - sessionRetentionDays` and prunes revoked/expired tokens.
  - `DELETE /account`: requires current password re-verification, deletes pending invitations and cascades all user-owned database rows, and terminates active WebSocket connections (`1008`).
- **RFC 6455 WebSocket Transport & Consent-Gated `.ics` Export**:
  - Single-use 30-second `/ws/ticket` upgrades, RFC 6455 client masking and `16 KiB` frame caps, authorized member-only fan-out, and `?sinceSeq=N` replay / `resync_required`.
  - `GET /export/calendar.ics` fails closed (`403`) until explicit opt-in via `PUT /export/consent`, conforming to RFC 5545 CRLF and 75-octet UTF-8 folding.
- **WCAG 2.1 AA Verification (`src/wcag.ts`)**:
  - Verifies exact sRGB relative luminance contrast (`>= 4.5:1` text, `>= 3.0:1` UI controls/focus rings), `:focus-visible`, `prefers-reduced-motion`, `<html lang="en">`, skip link, and rendered DOM landmark/label/grid/dialog invariants.

## 4. HTTP & WebSocket API Contract (`src/server.ts`, `src/ws.ts`)

| Method & Path | Auth | Request Body | Success Response | Error Statuses |
| --- | --- | --- | --- | --- |
| `GET /health`, `GET /healthz` | Public | None | `200 OK` `{"status":"ok","storage":"memory"\|"postgres"}` | `503` |
| `POST /auth/register`, `/auth/login` | Public (Auth RL) | `{"email", "password"}` | `201` / `200` `{"user", "token", "expiresAt"}` | `400`, `401`, `409`, `413`, `429` |
| `POST /auth/logout`, `GET /auth/me` | Bearer | None | `204` / `200` `User` | `401`, `429` |
| `POST /ws/ticket` | Bearer | None | `200 OK` `{"ticket": string, "expiresAt": string}` | `401`, `429` |
| `GET /ws?ticket=...[&sinceSeq=N]` | Ticket or Bearer | WebSocket Upgrade (`RFC 6455`) | `101 Switching Protocols` -> ordered JSON events | `400`, `401`, `429` |
| `GET/POST /sessions`, `PUT/DELETE /sessions/:id` | Bearer | Personal `SessionInput` (+ `version`) | `200` / `201` / `204` | `400`, `401`, `404`, `409`, `413`, `429` |
| `GET/POST /groups`, `POST /groups/:id/leave` | Bearer | `{"name": string}` / None | `200` / `201` / `204` | `400`, `401`, `404`, `413`, `429` |
| `POST/DELETE /groups/:id/invitations[/:invId]` | Bearer (Owner) | `{"email": string}` / None | `201` / `204` | `400`, `401`, `403`, `404`, `409`, `429` |
| `GET /invitations`, `POST /invitations/:id/{accept,decline}` | Bearer (Invitee) | None | `200 OK` | `401`, `404`, `409`, `429` |
| `GET/POST/PUT/DELETE /groups/:id/sessions[/:sid]` | Bearer (Member) | Group `SessionInput` (+ `version`) | `200` / `201` / `204` | `400`, `401`, `404`, `409`, `413`, `429` |
| `GET/PUT /export/consent`, `GET /export/calendar.ics` | Bearer (+ Consent) | Consent toggles / None | `200 OK` JSON / `text/calendar` | `400`, `401`, `403`, `429` |
| `GET/PUT /privacy/preferences` | Bearer | `{"sessionRetentionDays": int}` | `200 OK` `PrivacyPreferences` | `400`, `401`, `429` |
| `GET /privacy/data-export` | Bearer | None | `200 OK` `UserDataExport` JSON | `401`, `429` |
| `POST /privacy/purge-expired` | Bearer | None | `200 OK` `{"deletedSessions", "prunedTokens"}` | `401`, `429` |
| `DELETE /account` | Bearer + Password | `{"password": string}` | `204 No Content` | `400`, `401`, `429` |
