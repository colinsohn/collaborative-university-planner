# Persistent Agent Guidelines (`AGENTS.md`)

- **Truthful Scope & Safety**: Do not claim a live deployed staging environment or real student pilot feedback until explicitly authorized and verified. Keep the server bound strictly to `127.0.0.1` with `TRUST_PROXY=false` by default, keep `.github/workflows/deploy.yml` gated on `vars.ENABLE_CLOUD_RUN_DEPLOY == 'true'`, require explicit user consent for `.ics` export, require password re-verification for `DELETE /account`, and never put long-lived bearer tokens in WebSocket URLs.
- **Verification Gate**: Every change must pass `npm run typecheck` (whole-project strict `tsc --noEmit`), `npm run build`, `npm audit --audit-level=moderate`, and `npm run test:pg -- --ephemeral-pg` against PostgreSQL.
- **Commit Identity**: Commit as `Colin Sohn <183441695+colinsohn@users.noreply.github.com>` and never commit `node_modules/` or `dist/`.
