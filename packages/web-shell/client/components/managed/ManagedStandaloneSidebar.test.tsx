// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ManagedStandaloneApp } from '../../ManagedStandaloneApp';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import styles from '../sidebar/WebShellSidebar.module.css';

vi.mock('./WorkspaceBindingCreator', () => ({
  WorkspaceBindingCreator: () => <input data-draft />,
}));

const options = {
  productScope: 'sidebar-test',
  agentId: 'agent',
  enableWorkspaceBinding: true,
};
let host: HTMLDivElement;
let root: Root;
const queries: { archiveState: string; titleQuery?: string }[] = [];

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  queries.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/managed/boot'))
      return Response.json({ ...options, mode: 'managed', managedOnly: true });
    if (url.endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [{ workspaceId: 'project', displayName: 'My project' }],
      });
    const current = {
      sessionId: 'current',
      status: 'active',
      title: 'Current task',
      workspace: { workspaceId: 'project', cwdRelative: '.' },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      lastSequence: 0,
      capabilities: { rename: true },
    };
    if (url.endsWith('/sessions/get'))
      return Response.json({ ...current, title: 'Selected detail' });
    if (url.endsWith('/transcript/query'))
      return Response.json({
        items: [],
        events: [],
        coveredSequence: 0,
        hasMore: false,
      });
    if (!url.endsWith('/sessions/query')) throw new Error(url);
    const request = JSON.parse(String(init.body));
    queries.push(request);
    const archived = request.archiveState === 'archived';
    const session = archived
      ? { ...current, sessionId: 'old', status: 'archived', title: 'Old task' }
      : current;
    return Response.json({
      data:
        request.titleQuery && !session.title.includes(request.titleQuery)
          ? []
          : [session],
      hasMore: false,
    });
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function boot() {
  await act(async () =>
    root.render(<ManagedStandaloneApp>{() => null}</ManagedStandaloneApp>),
  );
}

it('groups gateway sessions, keeps the draft mounted and queries archives only on demand', async () => {
  await boot();
  const aside = host.querySelector('aside')!;
  expect(
    aside.querySelector('[data-managed-workspace="project"]')?.textContent,
  ).toContain('My project');
  expect(
    aside.querySelector('[data-managed-session-id="current"]'),
  ).not.toBeNull();
  expect(queries.map((q) => q.archiveState)).toEqual(['unarchived']);
  const draft = host.querySelector('[data-draft]');
  expect(draft).not.toBeNull();
  const toggle = aside.querySelector<HTMLButtonElement>(
    '[data-web-shell-sidebar-collapse]',
  )!;
  await act(async () => toggle.click());
  expect(aside.classList.contains(styles.collapsed)).toBe(true);
  await act(async () => toggle.click());
  await act(async () =>
    Array.from(aside.querySelectorAll('button'))
      .find((button) => button.textContent === 'Archived')!
      .click(),
  );
  expect(queries.at(-1)?.archiveState).toBe('archived');
  expect(aside.querySelector('[data-managed-session-id="old"]')).not.toBeNull();
  expect(aside.querySelector('[data-managed-session-id="current"]')).toBeNull();
  await act(async () =>
    aside.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')!.click(),
  );
  expect(queries.map((q) => q.archiveState)).toEqual([
    'unarchived',
    'archived',
    'archived',
  ]);
  await act(async () =>
    aside
      .querySelector<HTMLButtonElement>('[aria-label="Search session titles"]')!
      .click(),
  );
  const dialog = host.querySelector('[data-web-shell-dialog]')!;
  const input = dialog.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Old');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(queries.at(-1)).toMatchObject({
    archiveState: 'archived',
    titleQuery: 'Old',
  });
  expect(
    dialog.querySelector('[data-managed-session-id="old"]'),
  ).not.toBeNull();
  expect(host.querySelector('[data-draft]')).toBe(draft);
});

it('opens a compact drawer, isolates the conversation and returns focus on Escape', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-controls][aria-expanded="false"]',
  )!;
  await act(async () => trigger.click());
  expect(
    host.querySelector(
      'aside[data-compact][data-action-sheet] [aria-haspopup="dialog"]',
    ),
  ).not.toBeNull();
  expect(
    host.querySelector('aside [data-managed-session-id]')?.textContent,
  ).toContain('Created');
  expect(trigger.parentElement?.inert).toBe(true);
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(trigger.parentElement?.inert).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it('dismisses the drawer from a focused row menu trigger, except during IME composition', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-controls][aria-expanded="false"]',
  )!;
  await act(async () => trigger.click());
  const more = host.querySelector<HTMLButtonElement>(
    'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
  )!;
  const escape = (init: KeyboardEventInit) =>
    act(async () => {
      more.focus();
      more.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    });
  await escape({ isComposing: true });
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  await escape({ keyCode: 229 });
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  await escape({});
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
});

it('does not reopen a dismissed touch sheet after a desktop round trip', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const show = () =>
    act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-controls][aria-expanded="false"]',
        )!
        .click();
    });
  const resize = (width: number) =>
    act(async () => {
      vi.stubGlobal('innerWidth', width);
      window.dispatchEvent(new Event('resize'));
    });
  const sheet = '[data-web-shell-session-action-sheet][data-state="open"]';
  await show();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(
        'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
      )!
      .click(),
  );
  expect(host.querySelector(sheet)).not.toBeNull();
  await resize(1280);
  expect(host.querySelector(sheet)).toBeNull();
  await resize(390);
  await show();
  expect(
    host.querySelector(
      'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
    ),
  ).not.toBeNull();
  expect(host.querySelector(sheet)).toBeNull();
});

it('closes the drawer and releases the conversation on session selection', async () => {
  vi.stubGlobal('innerWidth', 390);
  const url = location.href;
  try {
    await boot();
    const trigger = host.querySelector<HTMLButtonElement>(
      'button[aria-controls][aria-expanded="false"]',
    )!;
    await act(async () => trigger.click());
    expect(trigger.parentElement?.inert).toBe(true);
    const row = host.querySelector<HTMLElement>(
      'aside [data-managed-session-id="current"]',
    )!;
    await act(async () => row.click());
    expect(new URL(location.href).searchParams.get('managedSession')).toBe(
      'current',
    );
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.parentElement?.inert).toBe(false);
    expect(trigger.parentElement?.contains(document.activeElement)).toBe(true);
  } finally {
    history.replaceState(null, '', url);
  }
});

it('keeps the selected detail out of nonmatching gateway search results', async () => {
  const url = location.href;
  try {
    await boot();
    await act(async () =>
      host
        .querySelector<HTMLElement>(
          'aside [data-managed-session-id="current"]',
        )!
        .click(),
    );
    expect(
      host.querySelector('aside [data-managed-session-id="current"]')
        ?.textContent,
    ).toContain('Selected detail');
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          'aside [aria-label="Search session titles"]',
        )!
        .click(),
    );
    const dialog = host.querySelector('[data-web-shell-dialog]')!;
    const input = dialog.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Unrelated');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(queries.at(-1)?.titleQuery).toBe('Unrelated');
    expect(dialog.textContent).toContain('No sessions found');
    expect(dialog.querySelector('[data-managed-session-id]')).toBeNull();
  } finally {
    history.replaceState(null, '', url);
  }
});

it('leaves a directly embedded shell on its original inline navigation', async () => {
  await act(async () =>
    root.render(
      <ManagedAgentWebShell {...options} baseUrl={window.location.origin} />,
    ),
  );
  expect(host.querySelector('nav')?.textContent).toContain('Current task');
  expect(host.querySelector('aside')).toBeNull();
  expect(host.querySelector('input[type="search"]')).not.toBeNull();
});

it('keeps font-size switching in the header instead of a persistent bottom card when expanded', async () => {
  window.localStorage.removeItem('qwen-code-web-shell-font-scale');
  try {
    await boot();
    const aside = host.querySelector('aside')!;
    expect(
      aside.querySelector('[data-web-shell-font-scale-switcher="full"]'),
    ).toBeNull();
    const headerSwitcher = aside.querySelector(
      `.${styles.topRowActions} [data-web-shell-font-scale-switcher="compact"] button`,
    ) as HTMLButtonElement | null;
    expect(headerSwitcher).not.toBeNull();
    expect(headerSwitcher?.textContent).toBe('Aa');

    await act(async () => headerSwitcher!.click());
    expect(window.localStorage.getItem('qwen-code-web-shell-font-scale')).toBe(
      'large',
    );

    const toggle = aside.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-collapse]',
    )!;
    await act(async () => toggle.click());
    expect(aside.classList.contains(styles.collapsed)).toBe(true);
    expect(
      aside.querySelector(
        `.${styles.topRowActions} [data-web-shell-font-scale-switcher="compact"]`,
      ),
    ).toBeNull();
    expect(
      aside.querySelector('[data-web-shell-font-scale-switcher="compact"]'),
    ).not.toBeNull();
  } finally {
    window.localStorage.removeItem('qwen-code-web-shell-font-scale');
  }
});

it('hides the local service status entry on external gateways and opens ManagedLocalOpsCard inside Dialog when localOpsAvailable is true', async () => {
  await boot();
  expect(
    host.querySelector('aside [aria-label="Local service status"]'),
  ).toBeNull();

  let opsAuthHeader: string | null = null;
  let opsCalls = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/managed/boot')) {
      return Response.json({
        ...options,
        mode: 'managed',
        managedOnly: true,
        localOpsAvailable: true,
      });
    }
    if (url.endsWith('/managed/local/ops/status')) {
      opsCalls++;
      opsAuthHeader = new Headers(init?.headers).get('Authorization');
      return Response.json({
        schemaVersion: 1,
        generatedAt: '2026-12-18T00:00:00.000Z',
        overallStatus: 'ok',
        dataDirectory: '/private/managed-local',
        java: {
          status: 'up',
          ready: true,
          httpStatus: 200,
          pid: 4201,
          pidAlive: true,
          actuatorStatus: 'UP',
          components: { readinessState: 'UP' },
          checkedAt: '2026-12-18T00:00:00.000Z',
          latencyMs: 7,
        },
        harness: {
          status: 'ok',
          pid: 4202,
          pidAlive: true,
          instanceId: 'managed-local',
          state: 'ACCEPTING',
          pollStatus: 'ok',
          startedAt: '2026-12-18T00:00:00.000Z',
          lastPollAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
          stale: false,
        },
        storage: {
          status: 'ok',
          dataDirectoryBytes: 2048,
          dataDirectoryBytesTruncated: false,
          databaseBytes: 1024,
          logsBytes: 512,
          diskFreeBytes: 4096,
          diskTotalBytes: 8192,
          diskUsedPercent: 50,
        },
        workers: {
          status: 'ok',
          total: 0,
          alive: 0,
          ready: 0,
          retiring: 0,
          retired: 0,
          stale: 0,
          truncated: false,
          itemsTruncated: false,
          items: [],
        },
        takeover: {
          startedAt: '2026-12-18T00:00:00.000Z',
          uptimeMs: 65_000,
          writerLeaseDurationMs: 60_000,
          leaseTakeoverRemainingMs: 0,
          leaseTakeoverActive: false,
          phase: 'steady',
          adoptableWorkers: 0,
        },
        logs: {
          sources: [
            {
              source: 'server',
              available: true,
              sizeBytes: 512,
              updatedAt: '2026-12-18T00:00:00.000Z',
            },
            {
              source: 'harness',
              available: true,
              sizeBytes: 256,
              updatedAt: '2026-12-18T00:00:00.000Z',
            },
          ],
        },
      });
    }
    if (url.endsWith('/workspaces/query')) {
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [{ workspaceId: 'project', displayName: 'My project' }],
      });
    }
    if (url.endsWith('/sessions/query')) {
      return Response.json({ data: [], hasMore: false });
    }
    throw new Error(url);
  });

  await act(async () =>
    root.render(
      <ManagedStandaloneApp daemonToken="local-ops-tok">
        {() => null}
      </ManagedStandaloneApp>,
    ),
  );

  const opsButton = host.querySelector<HTMLButtonElement>(
    'aside [aria-label="Local service status"]',
  );
  expect(opsButton).not.toBeNull();
  expect(opsCalls).toBe(0);

  await act(async () => opsButton!.click());
  expect(opsCalls).toBe(1);
  expect(opsAuthHeader).toBe('Bearer local-ops-tok');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain('Local Managed runtime');
  expect(dialog?.textContent).toContain('Ready (UP)');
  expect(dialog?.textContent).toContain('Accepting work');

  // Close the dialog, collapse the sidebar, and verify the visible folded rail icon reopens it.
  const closeButton = Array.from(
    dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [],
  ).find((btn) => btn.textContent?.trim() === 'Close');
  expect(closeButton).toBeDefined();
  await act(async () => closeButton!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  const collapseToggle = host.querySelector<HTMLButtonElement>(
    'aside [data-web-shell-sidebar-collapse]',
  )!;
  await act(async () => collapseToggle.click());
  const visibleFoldedButtons = Array.from(
    host.querySelectorAll<HTMLButtonElement>(
      'aside [aria-label="Local service status"]',
    ),
  ).filter((btn) => !btn.closest('.hidden'));
  expect(visibleFoldedButtons).toHaveLength(1);
  await act(async () => visibleFoldedButtons[0]!.click());
  expect(opsCalls).toBe(2);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'Ready (UP)',
  );
});
