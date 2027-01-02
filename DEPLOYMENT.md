# Staging Deployment & Consenting Student Pilot Guide

This repository is prepared for scale-to-zero staging deployment on **Google Cloud Run** using **Workload Identity Federation (WIF)** from GitHub Actions.

> **Cost Protection & Truthful Status**: No billable cloud infrastructure has been provisioned automatically, and no real student accounts or fabricated user testimonials exist in this repository. `.github/workflows/deploy.yml` stays skipped until you review the cost table below and explicitly set `ENABLE_CLOUD_RUN_DEPLOY=true`.

---

## 1. Container & Runtime Hardening (`Dockerfile`, `src/server.ts`)

- **Multi-stage Non-Root Image (`Dockerfile`)**:
  - Builds TypeScript API (`dist/src/`) and Vite React SPA (`dist/public/`) on `node:22-alpine`, strips `devDependencies` (`npm ci --omit=dev`), and runs as unprivileged user `node`.
  - Runs strictly on `127.0.0.1:3000` in local development; the container sets `HOST=0.0.0.0`, `PORT=8080`, and `TRUST_PROXY=true` exclusively behind Cloud Run TLS termination.
- **Health & Graceful Shutdown**:
  - `GET /health` and `GET /healthz` execute a bounded 2-second PostgreSQL connectivity check (`SELECT 1`), returning `200 OK` or `503 Service Unavailable` without leaking database internals.
  - Handles `SIGINT`/`SIGTERM` by closing active WebSocket connections (`1001 Server shutting down`), draining the HTTP server, and closing the `pg.Pool`.
- **Rate Limiting & Slowloris Protection**:
  - Enforces bounded-memory token-bucket limits (`15` auth requests/min, `300` API requests/min, `30` WebSocket upgrades/min per client IP) with `X-RateLimit-*` and `Retry-After` headers.
  - `X-Forwarded-For` is ignored unless `TRUST_PROXY=true` is explicitly set.
  - Configures HTTP `headersTimeout=10s`, `requestTimeout=30s`, and `keepAliveTimeout=5s`.
- **Privacy & Retention Controls**:
  - Users configure personal session retention (`7..=1095` days, default `365`) via `GET/PUT /privacy/preferences`, export all personal data as JSON (`GET /privacy/data-export`), purge expired records (`POST /privacy/purge-expired`), or permanently erase their account with password confirmation (`DELETE /account`).

---

## 2. Expected Monthly Staging Cost Breakdown

| Component | Staging Configuration | Idle Cost | Small Student Pilot (~20 students, ~50k req/mo) | Notes |
| --- | --- | ---: | ---: | --- |
| **Cloud Run (`university-planner`)** | `min-instances=0`, `max-instances=2`, 1 vCPU, 512 MiB RAM, request-scoped CPU | **$0.00 / mo** | **$0.00 / mo** | Covered by Cloud Run free tier (2M requests, 180k vCPU-sec, 360k GiB-sec/mo) |
| **Artifact Registry** | Single Docker image (~135 MB Alpine Node image) | **$0.00 / mo** | **$0.00 / mo** | Covered by 0.5 GB free tier |
| **PostgreSQL Option A ($0 Staging)** | External scale-to-zero PostgreSQL with `btree_gist` (e.g., Neon Free Tier or Supabase Free Tier) over TLS | **$0.00 / mo** | **$0.00 / mo** | Verify `CREATE EXTENSION btree_gist` is permitted |
| **PostgreSQL Option B (Managed GCP)** | Cloud SQL for PostgreSQL (`db-f1-micro`) | **~$9.37–$15.00 / mo** | **~$9.37–$15.00 / mo** | Always-on instance; do not provision for a $0 idle footprint |
| **Secret Manager** | 1 secret (`PLANNER_DATABASE_URL`) | **$0.00 / mo** | **$0.00 / mo** | Covered by 6 active secret versions free tier |

---

## 3. Enabling Keyless WIF Deployment

Configure the GitHub OIDC Workload Identity Pool & Provider restricted to `assertion.repository == 'colinsohn/collaborative-university-planner' && assertion.ref == 'refs/heads/main'`, store `PLANNER_DATABASE_URL` in Secret Manager, and set these GitHub repository variables:

- `ENABLE_CLOUD_RUN_DEPLOY=true`
- `GCP_PROJECT_ID`, `GCP_REGION`, `GCP_ARTIFACT_REPO`, `GCP_CLOUD_RUN_SERVICE`
- `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT`, `GCP_RUNTIME_SERVICE_ACCOUNT`

---

## 4. Consenting Student Pilot Feedback Protocol

Before inviting consenting classmates to a staging deployment:
1. Keep `--no-allow-unauthenticated` or a private invite-only staging URL until TLS, backups, and incident contact email are verified.
2. Inform pilot participants in writing that staging stores their email address and study-session titles/times, that `.ics` export is opt-in, and that they can download (`GET /privacy/data-export`) or permanently delete (`DELETE /account`) their data at any time.
3. Track real usability findings (keyboard navigation, mobile calendar readability, conflict error clarity, group invite friction) in GitHub Issues tagged `pilot-feedback` rather than logging session contents or personal analytics.
