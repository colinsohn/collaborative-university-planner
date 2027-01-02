import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Window } from 'happy-dom';
import pg from 'pg';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { runMigrations } from '../src/db/migrate.ts';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { PostgresPlannerStore } from '../src/pg_store.ts';
import { createPlannerServer } from '../src/server.ts';
import type { AuthResult, PlannerStore, PurgeResult, UserDataExport } from '../src/store.ts';
import { auditCssContrast, auditDomAccessibility } from '../src/wcag.ts';
import { RealtimeHub } from '../src/ws.ts';
import { TestWsClient } from '../test/ws_client.ts';
import { App } from '../web/src/App.tsx';
import { PlannerApiClient } from '../web/src/api.ts';

function parseArg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function installHappyDom(): { cleanup: () => void; win: Window } {
  const win = new Window({ url: 'http://127.0.0.1/' });
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prev: Record<string, unknown> = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    sessionStorage: globalThis.sessionStorage,
  };
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    sessionStorage: win.sessionStorage,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: win.navigator,
    configurable: true,
    writable: true,
  });
  return {
    win,
    cleanup: () => {
      win.close();
      Object.assign(globalThis, prev);
      if (prevNavDesc) {
        Object.defineProperty(globalThis, 'navigator', prevNavDesc);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for DOM state in hardening audit');
}

async function main(): Promise<void> {
  const reportPath = parseArg('--report', '');
  const databaseUrl = parseArg('--database-url', process.env.DATABASE_URL ?? '');

  // 1. Static WCAG 2.1 AA CSS & HTML audit.
  const cssText = readFileSync(resolve(process.cwd(), 'web/src/styles.css'), 'utf8');
  const htmlText = readFileSync(resolve(process.cwd(), 'web/index.html'), 'utf8');
  const cssAudit = auditCssContrast(cssText);
  const htmlHasLangEn = /<html[^>]*\blang="en"/.test(htmlText);
  const htmlHasSkipLink = /class="skip-link"[^>]*href="#main-content"/.test(htmlText);

  let store: PlannerStore;
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    await pool.query(
      'TRUNCATE privacy_preferences, calendar_export_consents, group_sessions, group_invitations, group_members, study_groups, auth_tokens, study_sessions, users RESTART IDENTITY CASCADE',
    );
    store = new PostgresPlannerStore(pool);
  } else {
    store = new MemoryPlannerStore();
  }

  const hub = new RealtimeHub({ heartbeatIntervalMs: 0 });
  const server = createPlannerServer(store, {
    realtimeHub: hub,
    trustProxy: false,
    rateLimits: {
      auth: { capacity: 4, windowMs: 60_000 },
      api: { capacity: 60, windowMs: 60_000 },
      wsUpgrade: { capacity: 2, windowMs: 60_000 },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Unexpected server address');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 2. Live /healthz verification.
    const healthzRes = await fetch(`${base}/healthz`, {
      headers: { 'X-Request-Id': 'hardening-audit-01' },
    });

    // 3. Live rate-limit verification (auth bucket burst + X-Forwarded-For anti-spoofing + WS limit).
    const tRl0 = performance.now();
    const authStatuses: number[] = [];
    let authUser: AuthResult | null = null;
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${base}/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `203.0.113.${i + 10}`,
        },
        body: JSON.stringify({
          email: `audit${i}@ucla.edu`,
          password: 'AuditStrongPassword123!',
        }),
      });
      authStatuses.push(res.status);
      if (i === 0 && res.status === 201) {
        authUser = (await res.json()) as AuthResult;
      }
    }
    const rateLimitDurationMs = Number((performance.now() - tRl0).toFixed(3));
    if (!authUser) throw new Error('Expected initial audit user registration to succeed');

    // WebSocket upgrade rate-limit verification (2 allowed, 3rd returns 429).
    let wsUpgradesAllowed = 0;
    let wsUpgradesRateLimited = 0;
    for (let i = 0; i < 3; i += 1) {
      const { ticket } = (await (
        await fetch(`${base}/ws/ticket`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${authUser.token}` },
        })
      ).json()) as { ticket: string };
      try {
        const ws = await TestWsClient.connect(addr.port, `/ws?ticket=${encodeURIComponent(ticket)}`);
        await ws.waitForEvent((e) => e.type === 'connected');
        wsUpgradesAllowed += 1;
        ws.close();
      } catch (err) {
        if (err instanceof Error && /429/.test(err.message)) {
          wsUpgradesRateLimited += 1;
        } else {
          throw err;
        }
      }
    }

    // 4. Live privacy, retention purge & account erasure audit.
    const tPriv0 = performance.now();
    await fetch(`${base}/privacy/preferences`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authUser.token}`,
      },
      body: JSON.stringify({ sessionRetentionDays: 30 }),
    });
    const oldStart = Date.now() - 45 * 86_400_000;
    await fetch(`${base}/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authUser.token}`,
      },
      body: JSON.stringify({ title: 'Expired Term Block', start: oldStart, end: oldStart + 3_600_000 }),
    });
    const freshStart = Date.now() + 3_600_000;
    await fetch(`${base}/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authUser.token}`,
      },
      body: JSON.stringify({ title: 'Active Week Block', start: freshStart, end: freshStart + 3_600_000 }),
    });
    const exportBundle = (await (
      await fetch(`${base}/privacy/data-export`, {
        headers: { Authorization: `Bearer ${authUser.token}` },
      })
    ).json()) as UserDataExport;
    const purgeResult = (await (
      await fetch(`${base}/privacy/purge-expired`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authUser.token}` },
      })
    ).json()) as PurgeResult;

    // 5. Rendered React DOM WCAG 2.1 AA audit across 3 live views.
    const domAudits = [];
    const { cleanup } = installHappyDom();
    try {
      const container = globalThis.document.createElement('div');
      globalThis.document.body.appendChild(container);
      const root = createRoot(container);
      const apiClient = new PlannerApiClient({ baseUrl: base, fetchImpl: globalThis.fetch });
      const noopWsFactory = () => ({
        readyState: 1,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      });

      // View A: Unauthenticated AuthPanel
      root.render(
        React.createElement(App, {
          key: 'unauthenticated',
          apiClient,
          initialToken: null,
          wsFactory: noopWsFactory,
        }),
      );
      await waitFor(() => Boolean(globalThis.document.querySelector('form')));
      domAudits.push(auditDomAccessibility(globalThis.document, 'unauthenticated_auth_panel'));

      // View B: Authenticated workspace with calendar grid, study groups, export & privacy controls
      root.render(
        React.createElement(App, {
          key: 'authenticated',
          apiClient,
          initialToken: authUser.token,
          wsFactory: noopWsFactory,
        }),
      );
      await waitFor(() => Boolean(globalThis.document.querySelector('[role="grid"]')));
      domAudits.push(
        auditDomAccessibility(globalThis.document, 'authenticated_workspace_and_privacy'),
      );

      // View C: Open SessionEditorDialog modal
      const newBtn = [...globalThis.document.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('New Session'),
      );
      if (!newBtn) throw new Error('New Session button missing');
      newBtn.click();
      await waitFor(() => Boolean(globalThis.document.querySelector('[role="dialog"]')));
      domAudits.push(auditDomAccessibility(globalThis.document, 'session_editor_modal_dialog'));

      root.unmount();
    } finally {
      cleanup();
    }

    // Complete self-service account erasure check.
    const deleteRes = await fetch(`${base}/account`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authUser.token}`,
      },
      body: JSON.stringify({ password: 'AuditStrongPassword123!' }),
    });
    const postDeleteMeStatus = (
      await fetch(`${base}/auth/me`, {
        headers: { Authorization: `Bearer ${authUser.token}` },
      })
    ).status;
    const privacyLatencyMs = Number((performance.now() - tPriv0).toFixed(3));

    const minTextRatio = Math.min(
      ...cssAudit.contrastChecks.filter((c) => c.minRequired >= 4.5).map((c) => c.ratio),
    );
    const minNonTextRatio = Math.min(
      ...cssAudit.contrastChecks.filter((c) => c.minRequired < 4.5).map((c) => c.ratio),
    );

    const report = {
      audit: 'collaborative-university-planner-hardening-privacy-wcag',
      storage: store.storageType,
      node_version: process.version,
      health_and_reliability: {
        healthz_status: healthzRes.status,
        request_id_echoed: healthzRes.headers.get('x-request-id') === 'hardening-audit-01',
        slowloris_timeouts_ms: {
          headers_timeout: server.headersTimeout,
          request_timeout: server.requestTimeout,
          keep_alive_timeout: server.keepAliveTimeout,
        },
        staging_artifacts_present: {
          dockerfile: existsSync(resolve(process.cwd(), 'Dockerfile')),
          dockerignore: existsSync(resolve(process.cwd(), '.dockerignore')),
          deploy_workflow_wif: existsSync(resolve(process.cwd(), '.github/workflows/deploy.yml')),
          deployment_guide: existsSync(resolve(process.cwd(), 'DEPLOYMENT.md')),
        },
      },
      rate_limiting: {
        auth_burst_statuses: authStatuses,
        auth_allowed_count: authStatuses.filter((s) => s === 201).length,
        auth_throttled_429_count: authStatuses.filter((s) => s === 429).length,
        xff_spoofing_blocked: authStatuses.filter((s) => s === 429).length === 2,
        ws_upgrades_allowed: wsUpgradesAllowed,
        ws_upgrades_throttled_429: wsUpgradesRateLimited,
        duration_ms: rateLimitDurationMs,
      },
      privacy_and_retention: {
        retention_days_configured: exportBundle.privacyPreferences.sessionRetentionDays,
        data_export_sessions: exportBundle.personalSessions.length,
        purge_deleted_expired_sessions: purgeResult.deletedSessions,
        account_delete_status: deleteRes.status,
        post_delete_auth_status: postDeleteMeStatus,
        lifecycle_duration_ms: privacyLatencyMs,
      },
      wcag_2_1_aa: {
        overall_passed:
          cssAudit.passed &&
          htmlHasLangEn &&
          htmlHasSkipLink &&
          domAudits.every((d) => d.passed),
        html_lang_en: htmlHasLangEn,
        skip_to_main_link: htmlHasSkipLink,
        css_focus_visible: cssAudit.hasFocusVisibleRule,
        css_prefers_reduced_motion: cssAudit.hasReducedMotionRule,
        min_text_contrast_ratio: minTextRatio,
        min_nontext_contrast_ratio: minNonTextRatio,
        contrast_checks_passed: cssAudit.contrastChecks.filter((c) => c.passed).length,
        contrast_checks_total: cssAudit.contrastChecks.length,
        contrast_checks: cssAudit.contrastChecks,
        dom_views: domAudits,
      },
    };

    if (!report.wcag_2_1_aa.overall_passed) {
      throw new Error('WCAG 2.1 AA audit failed');
    }

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (reportPath) {
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(reportPath, json, 'utf8');
    }
    process.stdout.write(json);
  } finally {
    hub.closeAll();
    server.close();
    await once(server, 'close');
    await store.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
