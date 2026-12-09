# Architecture & API Contract (`collaborative-university-planner`)

## 1. Current Scope (Phase 2 Persistent Planner MVP Release Complete)

This repository implements an **authenticated, per-user isolated TypeScript/Node.js study-session scheduling API backed by PostgreSQL (`btree_gist` exclusion constraints)** alongside a zero-setup in-memory store (`MemoryPlannerStore`) for offline development and unit tests.

> **Truthful Status**: Phase 2 delivers persistent PostgreSQL storage, idempotent schema migrations, `scrypt` password hashing, SHA-256 hashed bearer tokens with revocation and TTL, per-user calendar isolation, and concurrent conflict enforcement. A React calendar UI, multi-user shared study groups, and WebSocket live updates remain scheduled in Phase 3. The server defaults to loopback (`127.0.0.1`) and must sit behind TLS before any external exposure.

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
