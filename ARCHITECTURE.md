# Architecture & API Contract (`collaborative-university-planner`)

## 1. Current Scope (Initial Scheduling Core)

This repository currently implements a **TypeScript study-session scheduling domain engine and loopback-bound Node.js HTTP API** using half-open interval conflict detection (`[start, end)`) and optimistic concurrency version checks.

> **Truthful Status**: This initial milestone is **not yet multi-user or production-ready**. State is held in an in-memory `Map`, and no React frontend, authentication/authorization, PostgreSQL persistence, or WebSocket synchronization are implemented yet. The server binds strictly to `127.0.0.1` and must not be exposed externally.

## 2. Domain Invariants (`src/planner.ts`)

1. **Input Validation**:
   - `title`: non-empty string after trimming whitespace, length `1..=120` characters.
   - `start`, `end`: non-negative safe integers (`Number.isSafeInteger`) representing Unix epoch milliseconds with `end > start`.
   - Violations return `PlannerError(400, ...)`.
2. **Half-Open Interval Conflict Detection (`[start, end)`)**:
   - Two sessions $A = [s_A, e_A)$ and $B = [s_B, e_B)$ overlap if and only if $s_A < e_B \land s_B < e_A$.
   - Touching endpoints ($e_A = s_B$) are valid and non-overlapping.
   - Any overlap with an existing session (excluding the session being updated) is rejected with `PlannerError(409, "Session overlaps an existing session")`.
3. **Optimistic Concurrency Control (`version`)**:
   - New sessions start at `version = 1`.
   - `update(id, expectedVersion, input)` and `delete(id, expectedVersion)` require `expectedVersion === current.version`. A mismatch throws `PlannerError(409, "Stale version...")`.
   - Each successful update increments `version` by `1`.
4. **Defensive Immutability**:
   - `create`, `update`, and `list` return shallow clones (`{ ...session }`) so caller mutations cannot corrupt internal map state.

## 3. Loopback HTTP API Contract (`src/server.ts`)

All responses include `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. Request bodies are capped at `16,384` bytes (`413 Request too large`) and must parse to a non-array JSON object (`400`).

| Method & Path | Request Body | Success Response | Error Statuses |
| --- | --- | --- | --- |
| `GET /health` | None | `200 OK` `{"status":"ok"}` | — |
| `GET /sessions` | None | `200 OK` `StudySession[]` (sorted by `start`, then `id`) | — |
| `POST /sessions` | `{"title": string, "start": number, "end": number}` | `201 Created` `StudySession` | `400`, `409`, `413` |
| `PUT /sessions/:id` | `{"title": string, "start": number, "end": number, "version": number}` | `200 OK` `StudySession` (`version + 1`) | `400`, `404`, `409`, `413` |
| `DELETE /sessions/:id` | `{"version": number}` | `204 No Content` | `400`, `404`, `409`, `413` |
