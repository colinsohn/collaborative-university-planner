import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window as HappyWindow } from 'happy-dom';
import type { Root } from 'react-dom/client';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { createPlannerServer } from '../src/server.ts';
import { App } from '../web/src/App.tsx';
import { PlannerApiClient } from '../web/src/api.ts';
import type { WebSocketFactory, WebSocketLike } from '../web/src/realtime.ts';

function createControlledWsFactory(): {
  factory: WebSocketFactory;
  emit: (event: Record<string, unknown>) => void;
  urls: string[];
} {
  const sockets: WebSocketLike[] = [];
  const urls: string[] = [];
  const factory: WebSocketFactory = (url: string) => {
    urls.push(url);
    const sock: WebSocketLike = {
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      close() {
        const idx = sockets.indexOf(sock);
        if (idx !== -1) sockets.splice(idx, 1);
      },
      send() {
        // No-op in controlled DOM test transport.
      },
    };
    sockets.push(sock);
    queueMicrotask(() => {
      sock.onopen?.({});
    });
    return sock;
  };
  return {
    factory,
    urls,
    emit(event: Record<string, unknown>) {
      const data = JSON.stringify(event);
      for (const s of [...sockets]) {
        s.onmessage?.({ data });
      }
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const win = input.ownerDocument.defaultView!;
  const descriptor = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value');
  if (descriptor?.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
  const tracker = (input as unknown as { _valueTracker?: { setValue(v: string): void } })
    ._valueTracker;
  if (tracker) {
    tracker.setValue('__force_change__');
  }
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  input.dispatchEvent(new win.Event('change', { bubbles: true }));
}

async function waitFor(
  actFn: (cb: () => Promise<void>) => Promise<void>,
  predicate: () => boolean,
  description: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await actFn(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    if (predicate()) return;
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

test('server serves built React SPA with strict CSP and blocks asset path traversal', async () => {
  const staticDir = resolve(process.cwd(), 'dist/public');
  assert.ok(existsSync(resolve(staticDir, 'index.html')), 'Run npm run build:web before tests');

  const store = new MemoryPlannerStore();
  const server = createPlannerServer(store, { staticDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    const html = await htmlRes.text();
    assert.match(html, /Collaborative University Planner/);
    assert.match(html, /id="root"/);

    const assetsDir = resolve(staticDir, 'assets');
    const jsAsset = readdirSync(assetsDir).find((f) => f.endsWith('.js'));
    assert.ok(jsAsset, 'Expected compiled JS bundle in dist/public/assets');

    const assetRes = await fetch(`${base}/assets/${jsAsset}`);
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.match(assetRes.headers.get('cache-control') ?? '', /immutable/);

    // Path traversal and unknown routes must fail closed with 404.
    const traversal = await fetch(`${base}/assets/%2e%2e/%2e%2e/package.json`);
    assert.equal(traversal.status, 404);
    const unknown = await fetch(`${base}/nonexistent-route`);
    assert.equal(unknown.status, 404);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('React App end-to-end auth, keyboard grid navigation, conflict preview, stale-version recovery & logout', async () => {
  const store = new MemoryPlannerStore();
  const server = createPlannerServer(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  const domWindow = new HappyWindow({ url: base });
  const win = domWindow as unknown as Window & typeof globalThis;
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLFormElement: globalThis.HTMLFormElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    sessionStorage: globalThis.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: win.navigator,
    configurable: true,
    writable: true,
  });
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLFormElement: win.HTMLFormElement,
    Node: win.Node,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    sessionStorage: win.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  let root: Root | null = null;
  let actFn: ((cb: () => Promise<void>) => Promise<void>) | null = null;

  try {
    // Import React DOM after DOM globals are installed so React detects DOM event support.
    const { act } = await import('react');
    actFn = act;
    const { createRoot } = await import('react-dom/client');
    const apiClient = new PlannerApiClient({ baseUrl: base, fetchImpl: globalThis.fetch });
    // Fixed week anchor: Monday Jan 12, 2026 09:00 local time.
    const anchorMs = new Date(2026, 0, 12, 9, 0, 0, 0).getTime();

    const controlledWs = createControlledWsFactory();

    await act(async () => {
      root = createRoot(container);
      root.render(
        <App
          apiClient={apiClient}
          initialNowMs={anchorMs}
          initialToken={null}
          wsFactory={controlledWs.factory}
        />,
      );
    });
    await waitFor(act, () => /memory/.test(container.textContent ?? ''), 'storage health badge');

    // 1. Storage health badge rendered and AuthPanel shown.
    assert.match(container.textContent ?? '', /memory/);
    const registerTab = container.querySelector('#tab-register') as HTMLButtonElement | null;
    assert.ok(registerTab, 'Expected Create Account tab');

    await act(async () => {
      registerTab.click();
    });

    const emailInput = container.querySelector('#auth-email') as HTMLInputElement;
    const passwordInput = container.querySelector('#auth-password') as HTMLInputElement;
    const authForm = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      setInputValue(emailInput, 'bruin@ucla.edu');
      setInputValue(passwordInput, 'StrongPassword123!');
    });
    await act(async () => {
      authForm.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    });
    await waitFor(
      act,
      () => container.querySelector('[role="grid"]') !== null,
      'authenticated weekly calendar grid',
    );

    // Signed-in header and WAI-ARIA calendar grid appear.
    assert.match(container.textContent ?? '', /bruin@ucla\.edu/);
    const grid = container.querySelector('[role="grid"]');
    assert.ok(grid, 'Expected WAI-ARIA role="grid" calendar');
    const savedToken = win.sessionStorage.getItem('cup_bearer_token');
    assert.ok(savedToken && savedToken.length >= 32, 'Expected bearer token persisted in sessionStorage');

    // 2. Keyboard navigation: focus Mon 09:00 cell -> ArrowRight -> Tue 09:00 -> ArrowDown -> Tue 10:00 -> Enter opens editor.
    const mon9Cell = container.querySelector(
      '[role="gridcell"][data-day-index="0"][data-hour="9"]',
    ) as HTMLTableCellElement;
    assert.ok(mon9Cell);
    assert.equal(mon9Cell.getAttribute('tabindex'), '0');

    await act(async () => {
      mon9Cell.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    const tue9Cell = container.querySelector(
      '[role="gridcell"][data-day-index="1"][data-hour="9"]',
    ) as HTMLTableCellElement;
    assert.equal(tue9Cell.getAttribute('tabindex'), '0');

    await act(async () => {
      tue9Cell.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
    });
    const tue10Cell = container.querySelector(
      '[role="gridcell"][data-day-index="1"][data-hour="10"]',
    ) as HTMLTableCellElement;
    assert.equal(tue10Cell.getAttribute('tabindex'), '0');

    await act(async () => {
      tue10Cell.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });

    // SessionEditorDialog is open with Tue 2026-01-13 10:00–11:00 pre-filled.
    const dialog = container.querySelector('[role="dialog"]');
    assert.ok(dialog, 'Expected SessionEditorDialog to open on Enter');
    assert.equal((dialog.querySelector('#session-date') as HTMLInputElement).value, '2026-01-13');
    assert.equal((dialog.querySelector('#session-start') as HTMLInputElement).value, '10:00');
    assert.equal((dialog.querySelector('#session-end') as HTMLInputElement).value, '11:00');

    await act(async () => {
      setInputValue(dialog.querySelector('#session-title') as HTMLInputElement, 'CS 118 Lecture');
    });
    await act(async () => {
      (dialog.querySelector('form') as HTMLFormElement).dispatchEvent(
        new win.Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      act,
      () => container.querySelector('[role="dialog"]') === null && /CS 118 Lecture/.test(container.textContent ?? ''),
      'created CS 118 Lecture session in grid',
    );

    // Session appears in the calendar grid and weekly summary shows 1 session · 1h.
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.match(container.textContent ?? '', /CS 118 Lecture/);
    assert.match(container.textContent ?? '', /1 session · 1h/);

    // 3. Attempting to create an overlapping session triggers live conflict warning + server 409 alert.
    const newBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('+ New Session'),
    ) as HTMLButtonElement;
    await act(async () => {
      newBtn.click();
    });
    const conflictDialog = container.querySelector('[role="dialog"]')!;
    await act(async () => {
      setInputValue(conflictDialog.querySelector('#session-title') as HTMLInputElement, 'Overlap Test');
      setInputValue(conflictDialog.querySelector('#session-date') as HTMLInputElement, '2026-01-13');
      setInputValue(conflictDialog.querySelector('#session-start') as HTMLInputElement, '10:30');
      setInputValue(conflictDialog.querySelector('#session-end') as HTMLInputElement, '11:30');
    });
    assert.match(conflictDialog.textContent ?? '', /Local conflict preview: overlaps/);

    await act(async () => {
      (conflictDialog.querySelector('form') as HTMLFormElement).dispatchEvent(
        new win.Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      act,
      () => conflictDialog.querySelector('[role="alert"]') !== null,
      'server 409 Conflict alert',
    );
    const alertEl = conflictDialog.querySelector('[role="alert"]');
    assert.ok(alertEl, 'Expected server 409 Conflict alert');
    assert.match(alertEl.textContent ?? '', /overlaps/i);

    // Adjust to touching boundary [11:00, 12:00) -> succeeds!
    await act(async () => {
      setInputValue(conflictDialog.querySelector('#session-start') as HTMLInputElement, '11:00');
      setInputValue(conflictDialog.querySelector('#session-end') as HTMLInputElement, '12:00');
    });
    assert.doesNotMatch(conflictDialog.textContent ?? '', /Local conflict preview/);
    await act(async () => {
      (conflictDialog.querySelector('form') as HTMLFormElement).dispatchEvent(
        new win.Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      act,
      () => container.querySelector('[role="dialog"]') === null && /2 sessions · 2h/.test(container.textContent ?? ''),
      'second touching session rendered',
    );
    assert.match(container.textContent ?? '', /2 sessions · 2h/);

    // 4. Optimistic concurrency stale-version conflict recovery via Reload latest sessions button.
    const chip = [...container.querySelectorAll('.session-chip')].find((b) =>
      b.textContent?.includes('CS 118 Lecture'),
    ) as HTMLButtonElement;
    await act(async () => {
      chip.click();
    });

    // External concurrent client updates CS 118 Lecture from v1 -> v2 while editor is open on v1.
    const serverSessions = await apiClient.listSessions(savedToken);
    const target = serverSessions.find((s) => s.title === 'CS 118 Lecture')!;
    await apiClient.updateSession(savedToken, target.id, {
      title: 'CS 118 Lab (Concurrent)',
      start: target.start,
      end: target.end,
      version: target.version,
    });

    const editDialog = container.querySelector('[role="dialog"]')!;
    await act(async () => {
      setInputValue(editDialog.querySelector('#session-title') as HTMLInputElement, 'CS 118 Final Review');
    });
    await act(async () => {
      (editDialog.querySelector('form') as HTMLFormElement).dispatchEvent(
        new win.Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      act,
      () => /stale version/i.test(editDialog.querySelector('[role="alert"]')?.textContent ?? ''),
      '409 Stale version alert',
    );

    const staleAlert = editDialog.querySelector('[role="alert"]');
    assert.ok(staleAlert && /stale version/i.test(staleAlert.textContent ?? ''));
    const reloadBtn = [...editDialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Reload latest sessions'),
    ) as HTMLButtonElement;
    assert.ok(reloadBtn, 'Expected Reload latest sessions recovery button');

    await act(async () => {
      reloadBtn.click();
    });
    await waitFor(act, () => /v2/.test(editDialog.textContent ?? ''), 'synced server version v2');
    assert.match(editDialog.textContent ?? '', /v2/);

    // Now resubmit with refreshed v2 -> succeeds and updates to v3!
    await act(async () => {
      (editDialog.querySelector('form') as HTMLFormElement).dispatchEvent(
        new win.Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      act,
      () => container.querySelector('[role="dialog"]') === null && /CS 118 Final Review/.test(container.textContent ?? ''),
      'updated session CS 118 Final Review',
    );
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.match(container.textContent ?? '', /CS 118 Final Review/);

    // 5. Sign out revokes token on server and returns to AuthPanel.
    const signOutBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Sign Out'),
    ) as HTMLButtonElement;
    await act(async () => {
      signOutBtn.click();
    });
    await waitFor(act, () => container.querySelector('#tab-login') !== null, 'AuthPanel after sign out');
    assert.ok(container.querySelector('#tab-login'), 'Expected AuthPanel after sign out');
    assert.equal(win.sessionStorage.getItem('cup_bearer_token'), null);

    // Server-side revocation check: old token now returns 401.
    const postLogoutRes = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${savedToken}` },
    });
    assert.equal(postLogoutRes.status, 401);
  } finally {
    if (root && actFn) {
      await actFn(async () => {
        root!.unmount();
      });
    }
    domWindow.close();
    Object.assign(globalThis, prevGlobals);
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    server.close();
    await once(server, 'close');
  }
});

test('React App study-group invitation acceptance, shared calendar switching, and consent-gated .ics export', async () => {
  const store = new MemoryPlannerStore();
  const server = createPlannerServer(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  // Seed owner Alice + study group + pending invite for Bob + one shared session via API.
  const apiClient = new PlannerApiClient({ baseUrl: base, fetchImpl: globalThis.fetch });
  const alice = await apiClient.register('alice.ui@ucla.edu', 'AlicePassword123!');
  const bob = await apiClient.register('bob.ui@ucla.edu', 'BobPassword123!');
  const group = await apiClient.createGroup(alice.token, 'CS 161 AI Study');
  await apiClient.inviteToGroup(alice.token, group.id, 'bob.ui@ucla.edu');
  const anchorMs = new Date(2026, 0, 12, 9, 0, 0, 0).getTime();
  await apiClient.createGroupSession(alice.token, group.id, {
    title: 'Alpha-Beta Pruning Review',
    start: anchorMs + 3_600_000,
    end: anchorMs + 7_200_000,
  });

  const domWindow = new HappyWindow({ url: base });
  const win = domWindow as unknown as Window & typeof globalThis;
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLFormElement: globalThis.HTMLFormElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    sessionStorage: globalThis.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: win.navigator,
    configurable: true,
    writable: true,
  });
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLFormElement: win.HTMLFormElement,
    Node: win.Node,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    sessionStorage: win.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  let root: Root | null = null;
  let actFn: ((cb: () => Promise<void>) => Promise<void>) | null = null;
  let exportedIcs = '';

  try {
    const { act } = await import('react');
    actFn = act;
    const { createRoot } = await import('react-dom/client');

    const controlledWs = createControlledWsFactory();

    await act(async () => {
      root = createRoot(container);
      root.render(
        <App
          apiClient={apiClient}
          initialNowMs={anchorMs}
          initialToken={bob.token}
          wsFactory={controlledWs.factory}
          onExportDownloaded={(ics) => {
            exportedIcs = ics;
          }}
        />,
      );
    });

    await waitFor(
      act,
      () =>
        /Pending Invitations \(1\)/.test(container.textContent ?? '') &&
        /Live sync/.test(container.textContent ?? ''),
      'pending group invitation and live sync badge in CollaborationPanel',
    );
    assert.equal(controlledWs.urls.length >= 1, true);
    assert.match(controlledWs.urls[0], /\/ws\?ticket=/);

    // Export button must start disabled before explicit consent.
    const exportBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Export .ics Calendar'),
    ) as HTMLButtonElement;
    assert.ok(exportBtn);
    assert.equal(exportBtn.disabled, true);

    // Accept Alice's invitation -> switches automatically to CS 161 AI Study shared calendar!
    const acceptBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Accept',
    ) as HTMLButtonElement;
    await act(async () => {
      acceptBtn.click();
    });
    await waitFor(
      act,
      () => /Alpha-Beta Pruning Review/.test(container.textContent ?? ''),
      'shared group session rendered in calendar grid',
    );
    assert.match(container.textContent ?? '', /Shared Group Calendar: CS 161 AI Study/);

    // Opt in to .ics export + include group sessions, then export.
    const consentBox = container.querySelector('#consent-ical-export') as HTMLInputElement;
    await act(async () => {
      consentBox.click();
    });
    await waitFor(
      act,
      () => !(container.querySelector('#consent-include-groups') as HTMLInputElement).disabled,
      'group export checkbox enabled',
    );

    const includeGroupsBox = container.querySelector('#consent-include-groups') as HTMLInputElement;
    await act(async () => {
      includeGroupsBox.click();
    });
    await waitFor(
      act,
      () => (container.querySelector('#consent-include-groups') as HTMLInputElement).checked,
      'group export checkbox checked',
    );

    await act(async () => {
      exportBtn.click();
    });
    await waitFor(act, () => exportedIcs.length > 0, 'downloaded .ics payload');
    assert.match(exportedIcs, /BEGIN:VCALENDAR/);
    assert.match(exportedIcs, /SUMMARY:\[CS 161 AI Study\] Alpha-Beta Pruning Review/);
  } finally {
    if (root && actFn) {
      await actFn(async () => {
        root!.unmount();
      });
    }
    domWindow.close();
    Object.assign(globalThis, prevGlobals);
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    server.close();
    await once(server, 'close');
  }
});
