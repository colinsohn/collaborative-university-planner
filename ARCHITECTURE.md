# Architecture & API Contract (`collaborative-university-planner`)

## 1. Current Scope (Phase 3 Month 2 — Multi-User Study Groups, Real-Time WebSockets & Consent-Gated iCal Export)

This repository implements an **authenticated, multi-user collaborative study-session planner**: a TypeScript/Node.js HTTP + RFC 6455 WebSocket server backed by PostgreSQL (`btree_gist` exclusion constraints for personal and shared study-group non-overlap enforcement), paired with an **accessible React 19 + Vite weekly calendar & collaboration UI** served from the same origin under strict Content-Security-Policy headers, plus a zero-setup in-memory store (`MemoryPlannerStore`) for offline development and unit tests.

> **Truthful Status**: Phase 3 Months 1–2 deliver the accessible React calendar UI (`web/src/`), authentication (`scrypt` + SHA-256 hashed bearer tokens), PostgreSQL `btree_gist` persistence for personal and study-group sessions, owner-managed study-group invitations, dependency-free RFC 6455 WebSocket live updates with single-use tickets and `sinceSeq` catch-up, and consent-gated RFC 5545 `.ics` export. Reliability hardening, rate limiting, full WCAG audit, and staging deployment remain scheduled in Phase 3 Month 3 (`ROADMAP.md`). The server defaults to loopback (`127.0.0.1`) and must sit behind TLS before any external exposure.

## 2. Domain, Collaboration & Concurrency Invariants (`src/planner.ts`, `db/migrations/`, `src/pg_store.ts`)

1. **Input Validation**:
   - `title` / `name`: non-empty string after trimming whitespace, length `1..=120` characters.
   - `start`, `end`: non-negative safe integers (`Number.isSafeInteger`) representing Unix epoch milliseconds with `end > start`.
   - `email`: trimmed, lowercased, `3..=254` chars matching valid email syntax.
   - `password`: `10..=128` characters.
   - Violations return `PlannerError(400, ...)`.
2. **Database-Enforced Half-Open Interval Conflict Detection (`[start, end)`)**:
   - Two sessions $A = [s_A, e_A)$ and $B = [s_B, e_B)$ in the same calendar scope overlap if and only if $s_A < e_B \land s_B < e_A$. Touching endpoints ($e_A = s_B$) are valid.
   - Personal calendars (`study_sessions`) enforce `EXCLUDE USING gist (user_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)`.
   - Shared study-group calendars (`group_sessions`) enforce `EXCLUDE USING gist (group_id WITH =, int8range(start_ms, end_ms, '[)') WITH &&)`.
   - Concurrent overlapping writes within the same scope fail atomically with SQLSTATE `23P01` -> `409 Conflict`.
3. **Atomic Optimistic Concurrency Control & Anti-Enumeration**:
   - Personal and group session updates/deletes execute atomic compare-and-swap SQL filtered by `(id, scope_id, version)`, returning `409 Stale version` on version mismatch and `404` on missing or unauthorized resources so cross-user/cross-group IDs cannot be enumerated.
   - Only active `group_members` can view or mutate a study group's sessions (`404 Study group not found` for non-members).
   - Only `role = 'owner'` members may issue or revoke invitations (`403` for non-owner members, `404` for non-members). Partial unique index `group_invitations_pending_unique` rejects duplicate pending invitations (`409`).
   - Invitations may only be accepted or declined by the matching `invited_email` user (`404` for any other user).

## 3. Authentication, WebSockets & Privacy Controls (`src/auth.ts`, `src/ws.ts`, `src/ical.ts`, `src/server.ts`)

- **Password Hashing & Bearer Tokens**: Salted `crypto.scrypt` (`N=16384, r=8, p=1, keylen=64`) with `timingSafeEqual` and dummy verification for unknown emails; 32-byte CSPRNG bearer tokens stored exclusively as SHA-256 digests (`auth_tokens.token_hash`) with TTL and `/auth/logout` revocation.
- **RFC 6455 WebSocket Transport (`src/ws.ts`)**:
  - Upgrades on `GET /ws` require either a single-use 30-second upgrade ticket (`POST /ws/ticket`, passed as `?ticket=...` so browser URLs never carry long-lived bearer tokens) or an `Authorization: Bearer` header.
  - Enforces RFC 6455 §5.1 client masking (`1002` close on unmasked client frames), `16 KiB` max client frame size (`1009`), control-frame bounds (`<= 125 B`, unfragmented), bounded connection cap (`256` -> `429`), and server heartbeat pings.
  - Events carry monotonic sequence numbers (`seq`) and are delivered exclusively to authorized recipients (`userId` for personal events, active `group_members` for group events). Reconnecting clients pass `?sinceSeq=<N>` (or send `{ type: "sync", sinceSeq }`) to replay missed events from the bounded ring buffer or trigger `resync_required` for full REST reconciliation.
- **Consent-Gated RFC 5545 `.ics` Export (`src/ical.ts`)**:
  - `calendar_export_consents` defaults to `ical_export_enabled = false, include_group_sessions = false`.
  - `GET /export/calendar.ics` fails closed with `403` unless `ical_export_enabled === true`. Shared study-group sessions are included only when `include_group_sessions === true` and only for groups where the caller is an active member.
  - Output conforms to RFC 5545 (`\r\n` CRLF endings, `\`/`;`/`,`/`\n` escaping, 75-octet UTF-8 folding, UTC `DTSTART`/`DTEND`/`DTSTAMP`, deterministic `UID`).
- **HTTP & Static SPA Hardening**: API responses emit `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and enforce a `16 KiB` body cap (`413`). Static SPA routes (`dist/public/`) emit strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`), `Referrer-Policy: no-referrer`, and fail-closed `404` path-traversal checks.

## 4. HTTP & WebSocket API Contract (`src/server.ts`, `src/ws.ts`)

| Method & Path | Auth | Request Body | Success Response | Error Statuses |
| --- | --- | --- | --- | --- |
| `GET /health` | Public | None | `200 OK` `{"status":"ok","storage":"memory"\|"postgres"}` | `503` |
| `POST /auth/register`, `/auth/login` | Public | `{"email", "password"}` | `201` / `200` `{"user", "token", "expiresAt"}` | `400`, `401`, `409`, `413` |
| `POST /auth/logout`, `GET /auth/me` | Bearer | None | `204` / `200` `User` | `401` |
| `POST /ws/ticket` | Bearer | None | `200 OK` `{"ticket": string, "expiresAt": string}` | `401` |
| `GET /ws?ticket=...[&sinceSeq=N]` | Ticket or Bearer | WebSocket Upgrade (`RFC 6455`) | `101 Switching Protocols` -> ordered JSON events | `400`, `401`, `429` |
| `GET/POST /sessions`, `PUT/DELETE /sessions/:id` | Bearer | Personal `SessionInput` (+ `version`) | `200` / `201` / `204` | `400`, `401`, `404`, `409`, `413` |
| `GET /groups`, `POST /groups` | Bearer | `{"name": string}` | `200` `StudyGroup[]` / `201` `StudyGroup` | `400`, `401`, `413` |
| `POST /groups/:id/invitations` | Bearer (Owner) | `{"email": string}` | `201 Created` `GroupInvitation` | `400`, `401`, `403`, `404`, `409` |
| `DELETE /groups/:id/invitations/:invId` | Bearer (Owner) | None | `204 No Content` | `401`, `403`, `404`, `409` |
| `POST /groups/:id/leave` | Bearer (Member) | None | `204 No Content` | `400`, `401`, `404` |
| `GET /invitations`, `POST /invitations/:id/{accept,decline}` | Bearer (Invitee) | None | `200 OK` `GroupInvitation[]` / `GroupInvitation` | `401`, `404`, `409` |
| `GET/POST /groups/:id/sessions`, `PUT/DELETE /groups/:id/sessions/:sid` | Bearer (Member) | Group `SessionInput` (+ `version`) | `200` / `201` / `204` | `400`, `401`, `404`, `409`, `413` |
| `GET/PUT /export/consent` | Bearer | `{"icalExportEnabled": bool, "includeGroupSessions": bool}` | `200 OK` `CalendarExportConsent` | `400`, `401` |
| `GET /export/calendar.ics` | Bearer + Consent | None | `200 OK` `text/calendar; charset=utf-8` | `401`, `403` |
