# Collaborative University Planner — initial scheduling core

A TypeScript/Node.js scheduling core and loopback HTTP API for managing study sessions with half-open interval (`[start, end)`) conflict detection and optimistic concurrency version checks.

> **Current Scope**: This initial milestone is **not yet collaborative or production-ready**. Storage is in-memory (`Map`), and no React frontend, authentication/authorization, PostgreSQL persistence, calendar sync, or WebSockets are implemented yet. The demo server binds strictly to `127.0.0.1` and must not be exposed externally. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the API contract and [`ROADMAP.md`](ROADMAP.md) for the multi-month progression.

## Run & Verify (Node 22.13+)

```sh
npm ci
npm run typecheck
npm test
npm start
```

Local loopback curl walkthrough:

```sh
curl -X POST http://127.0.0.1:3000/sessions \
  -H 'Content-Type: application/json' \
  -d '{"title":"Math study","start":1800000000000,"end":1800003600000}'
curl http://127.0.0.1:3000/sessions
curl http://127.0.0.1:3000/health
```

- `PUT /sessions/:id` requires the full session fields plus the current `version`; `DELETE /sessions/:id` requires `{"version": 1}` (matching the current version). Stale versions or overlapping half-open intervals return `409 Conflict`.
- Request payloads exceeding `16,384` bytes return `413 Payload Too Large`.

## Next Milestones

1. PostgreSQL migrations and transaction-safe version and interval conflict enforcement.
2. Authentication, per-user isolation, authorization guards, and privacy/security tests before any deployment.
3. React calendar UI, accessible session editor, study-group membership, and invitations.
4. WebSocket live updates with reconnection/conflict handling and consent-gated calendar export.
