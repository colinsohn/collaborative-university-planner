# Architecture & API Contract (`collaborative-university-planner`)

## 1. Current Scope (Phase 3 Month 1 — Full-Stack React Calendar UI + PostgreSQL Backend)

This repository implements an **authenticated, per-user isolated full-stack study-session planner**: a TypeScript/Node.js HTTP API backed by PostgreSQL (`btree_gist` exclusion constraints for half-open `[start, end)` non-overlap enforcement), paired with an **accessible React 19 + Vite weekly calendar UI and keyboard-navigable session editor** served from the same origin under strict Content-Security-Policy headers, plus a zero-setup in-memory store (`MemoryPlannerStore`) for offline development and unit tests.

> **Truthful Status**: Phase 3 Month 1 delivers the full single-user calendar UI (`web/src/`), WAI-ARIA `role="grid"` roving-tabindex keyboard navigation, live half-open conflict preview, optimistic stale-version conflict recovery (`Reload latest sessions`), authentication (`scrypt` + SHA-256 hashed bearer tokens), strict CSP static serving, and PostgreSQL `btree_gist` persistence. Multi-user study-group membership, invitations, WebSocket live updates, and consent-gated iCal/Google Calendar export remain scheduled in Phase 3 Months 2–3 (`ROADMAP.md`). The server defaults to loopback (`127.0.0.1`) and must sit behind TLS before any external exposure.

## 2. Domain & Concurrency Invariants (`src/planner.ts`, `db/migrations/001_initial_schema.sql`, `src/pg_store.ts`)

1. **Input Validation**:
   - `title`: non-empty string after trimming whitespace, length `1..=120` characters.
   - `start`, `end`: non-negative safe integers (`Number.isSafeInteger`) representing Unix epoch milliseconds with `end > start`.
   - `email`: trimmed, lowercased, `3..=254` chars matching valid email syntax.
   - `password`: `10..=128` characters.
   - Violations return `PlannerError(400, ...)`.
2. **Database-Enforced Half-Open Interval Conflict Detection (`[start, end)`)**:
   - Two sessions $A = [s_A, e_A)$ and $B = [s_B, e_B)$ for the **same user** overlap if and only if $s_A < e_B \land s_B < e_A$.
   - Touching endpoints ($e_A = s_B$) are valid and non-overlapping.
   - In PostgreSQL (`study_sessions`), this invariant is enforced atomically across concurrent transactions via a GiST exclusion constraint:
     ```sql
     CONSTRAINT study_sessions_no_overlap_per_user
       EXCLUDE USING gist (
         user_id WITH =,
         int8range(start_ms, end_ms, '[)') WITH &&
       )
     ```
   - Different users may schedule overlapping intervals independently (`user_id WITH =`). Overlapping writes for the same user raise SQLSTATE `23P01` and return `409 Conflict`.
3. **Atomic Optimistic Concurrency Control & Per-User Isolation**:
   - New sessions start at `version = 1`.
   - Updates execute `UPDATE study_sessions SET ..., version = version + 1 WHERE id = $4 AND user_id = $5 AND version = $6 RETURNING ...`; deletes execute `DELETE FROM study_sessions WHERE id = $1 AND user_id = $2 AND version = $3 RETURNING id`.
   - On 0 affected rows, the store checks `SELECT 1 FROM study_sessions WHERE id = $1 AND user_id = $2`: if the row exists for the caller, it returns `409 Stale version`; if missing or owned by another user, it returns `404 Session not found` so cross-user session IDs cannot be enumerated.

## 3. Authentication & Security Controls (`src/auth.ts`, `src/server.ts`)

- **Password Hashing**: Node native `crypto.scrypt` (`N=16384, r=8, p=1, keylen=64`) with 16-byte random salts and `crypto.timingSafeEqual`. Unknown login emails still perform a dummy `scrypt` derivation to reduce timing-based user enumeration.
- **Hashed Bearer Tokens**: 32-byte CSPRNG tokens (`base64url`) are returned once on `/auth/register` and `/auth/login`; only their SHA-256 hex digests (`auth_tokens.token_hash`) are stored in PostgreSQL with `expires_at` TTL and explicit `revoked_at` support via `/auth/logout`.
- **Idempotent Advisory-Locked Migrations (`src/db/migrate.ts`)**: Migrations execute inside a single transaction guarded by `pg_advisory_xact_lock`, recording applied `.sql` filenames in `schema_migrations`.
- **HTTP Hardening**: All responses emit `Content-Type: application/json; charset=utf-8`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `X-Frame-Options: DENY`. Request bodies are capped at `16,384` bytes (`413`) and must parse to a non-array JSON object (`400`).

## 4. HTTP API Contract (`src/server.ts`)

| Method & Path | Auth | Request Body | Success Response | Error Statuses |
| --- | --- | --- | --- | --- |
| `GET /health` | Public | None | `200 OK` `{"status":"ok","storage":"memory"\|"postgres"}` | `503` |
| `POST /auth/register` | Public | `{"email": string, "password": string}` | `201 Created` `{"user": {...}, "token": string, "expiresAt": string}` | `400`, `409`, `413` |
| `POST /auth/login` | Public | `{"email": string, "password": string}` | `200 OK` `{"user": {...}, "token": string, "expiresAt": string}` | `400`, `401`, `413` |
| `POST /auth/logout` | Bearer | None | `204 No Content` | `401` |
| `GET /auth/me` | Bearer | None | `200 OK` `{"id": string, "email": string}` | `401` |
| `GET /sessions` | Bearer | None | `200 OK` `StudySession[]` (caller's sessions sorted by `start`, `id`) | `401` |
| `POST /sessions` | Bearer | `{"title": string, "start": number, "end": number}` | `201 Created` `StudySession` | `400`, `401`, `409`, `413` |
| `PUT /sessions/:id` | Bearer | `{"title": string, "start": number, "end": number, "version": number}` | `200 OK` `StudySession` (`version + 1`) | `400`, `401`, `404`, `409`, `413` |
| `DELETE /sessions/:id` | Bearer | `{"version": number}` | `204 No Content` | `400`, `401`, `404`, `409`, `413` |
| `GET /`, `GET /index.html` | Public | None (when `dist/public` exists) | `200 OK` React SPA HTML (`Cache-Control: no-store`) | `404` |
| `GET /assets/:file` | Public | None (allowlisted extensions inside `dist/public/assets`) | `200 OK` immutable content-hashed JS/CSS bundle | `404` |

## 5. React Calendar UI, Accessibility & Static Serving (`web/src/`, `src/server.ts`)

- **WAI-ARIA Weekly Calendar Grid (`web/src/components/WeekCalendarGrid.tsx`, `web/src/calendar.ts`)**:
  - 7-day Monday-anchored weekly grid (`role="grid"`, `role="gridcell"`) with roving `tabIndex` keyboard navigation (`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`, `Home`/`End`, `PageUp`/`PageDown`, `Enter`/`Space` to create or edit a slot), global shortcuts (`N` new session, `T` today, `[` / `]` week stepping), and an **Agenda List** toggle for screen readers and off-grid hours.
- **Accessible Session Editor & Conflict Recovery (`web/src/components/SessionEditorDialog.tsx`)**:
  - Modal dialog (`role="dialog"`, `aria-modal="true"`, auto-focused title input, `Escape` dismissal) with real-time client-side half-open `[start, end)` overlap preview (`findConflictingSession` allowing touching boundaries) while still treating PostgreSQL `btree_gist` as authoritative.
  - On `409 Stale version` responses from concurrent edits, surfaces an accessible `role="alert"` banner with a one-click **Reload latest sessions** recovery flow that refreshes the latest server version before saving.
- **Static SPA Security Hardening (`src/server.ts`)**:
  - Serves `dist/public/index.html` and `dist/public/assets/*` with strict `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`.
  - Asset paths reject `%`-decoding errors, null bytes, backslashes, unallowed file extensions, and any resolved path outside `dist/public/assets/` (fail-closed `404`).
