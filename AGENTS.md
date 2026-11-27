# Persistent Agent Guidelines (`AGENTS.md`)

- **Truthful Scope & Safety**: Do not claim multi-user collaboration, database persistence, authentication, or external deployment readiness until implemented and verified. Keep the demo server bound strictly to `127.0.0.1`.
- **Verification Gate**: Every change must pass `npm run typecheck` (whole-project strict `tsc --noEmit`) and `npm test`.
- **Commit Identity**: Commit as `Colin Sohn <183441695+colinsohn@users.noreply.github.com>` and never commit `node_modules/`.
