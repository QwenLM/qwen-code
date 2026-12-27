// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentWebShellProps } from './ManagedAgentWebShell';
import { ManagedStandaloneApp } from './ManagedStandaloneApp';

const probe = vi.hoisted(() => ({
  collapsed: false,
  setCollapsed: null as ((value: boolean) => void) | null,
  showOps: false,
  setShowOps: null as ((value: boolean) => void) | null,
}));

vi.mock('./ManagedAgentWebShell', async () => {
  const { useContext, useState } = await import('react');
  const { ManagedLocalOpsContext, ManagedLocalUpdateContext } = await import(
    './components/managed/ManagedStandaloneSidebar'
  );
  const { I18nProvider } = await import('./i18n');

  function UpdateProbe() {
    const renderLocalOps = useContext(ManagedLocalOpsContext);
    const renderLocalUpdate = useContext(ManagedLocalUpdateContext);
    const [collapsed, setCollapsed] = useState(probe.collapsed);
    const [showOps, setShowOps] = useState(probe.showOps);
    probe.setCollapsed = setCollapsed;
    probe.setShowOps = setShowOps;
    return (
      <I18nProvider language="en">
        <div
          data-testid="managed-update-probe"
          data-has-local-ops={String(Boolean(renderLocalOps))}
          data-has-local-update={String(Boolean(renderLocalUpdate))}
        />
        <div data-testid="sidebar-update-host">
          {renderLocalUpdate?.({ collapsed })}
        </div>
        {showOps && renderLocalOps && (
          <div data-testid="ops-card-host">{renderLocalOps()}</div>
        )}
      </I18nProvider>
    );
  }

  return {
    ManagedAgentWebShell: (_props: ManagedAgentWebShellProps) => (
      <UpdateProbe />
    ),
  };
});

const BOOT = {
  mode: 'managed',
  managedOnly: true,
  productScope: 'local:test',
  agentId: 'qwen-code',
  enableWorkspaceBinding: true,
  modelPresets: [],
};

const HEALTHY_OPS = {
  schemaVersion: 1,
  generatedAt: '2026-12-22T00:00:00.000Z',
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
    checkedAt: '2026-12-22T00:00:00.000Z',
    latencyMs: 7,
  },
  harness: {
    status: 'ok',
    pid: 4202,
    pidAlive: true,
    instanceId: 'managed-local',
    state: 'ACCEPTING',
    pollStatus: 'ok',
    startedAt: '2026-12-22T00:00:00.000Z',
    lastPollAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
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
    startedAt: '2026-12-22T00:00:00.000Z',
    uptimeMs: 65_000,
    writerLeaseDurationMs: 60_000,
    leaseTakeoverRemainingMs: 0,
    leaseTakeoverActive: false,
    phase: 'steady',
    adoptableWorkers: 0,
  },
  logs: { sources: [] },
};

let host: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  probe.collapsed = false;
  probe.showOps = false;
  probe.setCollapsed = null;
  probe.setShowOps = null;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  window.history.replaceState(null, '', '/');
  delete (window as { __TAURI__?: unknown }).__TAURI__;
});

afterEach(async () => {
  delete (window as { __TAURI__?: unknown }).__TAURI__;
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
});

describe('ManagedStandaloneApp local self-update integration (--managed-only)', () => {
  it('rejects non-boolean localUpdateAvailable in /managed/boot and ignores URL query params', async () => {
    window.history.replaceState(null, '', '/?localUpdateAvailable=true');
    const fetchMock = vi.fn(async (input: string) => {
      if (input.endsWith('/managed/boot')) {
        return Response.json({ ...BOOT, localUpdateAvailable: 'true' });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="secret">
          {() => null}
        </ManagedStandaloneApp>,
      );
    });
    await flush();

    expect(host.textContent).toContain('invalid boot options');
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/daemon/update')),
    ).toBe(false);
  });

  it.each([undefined, false] as const)(
    'does not expose ManagedLocalUpdateContext or probe /daemon/update when localUpdateAvailable is %s',
    async (localUpdateAvailable) => {
      window.history.replaceState(null, '', '/?localUpdateAvailable=true');
      const fetchMock = vi.fn(async (input: string) => {
        if (input.endsWith('/managed/boot')) {
          return Response.json({
            ...BOOT,
            localOpsAvailable: false,
            ...(localUpdateAvailable === false
              ? { localUpdateAvailable: false }
              : {}),
          });
        }
        throw new Error(`Unexpected fetch: ${input}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(
          <ManagedStandaloneApp daemonToken="secret">
            {() => null}
          </ManagedStandaloneApp>,
        );
      });
      await flush();

      const probeEl = host.querySelector(
        '[data-testid="managed-update-probe"]',
      );
      expect(probeEl?.getAttribute('data-has-local-update')).toBe('false');
      expect(
        fetchMock.mock.calls.some(([u]) =>
          String(u).includes('/daemon/update'),
        ),
      ).toBe(false);
    },
  );

  it('hides local update controls inside desktop shell even when /managed/boot sets localUpdateAvailable: true', async () => {
    (window as { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke: vi.fn() },
    };
    const fetchMock = vi.fn(async (input: string) => {
      if (input.endsWith('/managed/boot')) {
        return Response.json({
          ...BOOT,
          localOpsAvailable: true,
          localUpdateAvailable: true,
        });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="secret">
          {() => null}
        </ManagedStandaloneApp>,
      );
    });
    await flush();

    const probeEl = host.querySelector('[data-testid="managed-update-probe"]');
    expect(probeEl?.getAttribute('data-has-local-update')).toBe('false');
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/daemon/update')),
    ).toBe(false);
  });

  it('renders UpdateControl with zero footprint when up-to-date, shows button & handles restart errors, and syncs with ManagedLocalOpsCard', async () => {
    let updateStatus: Record<string, unknown> = {
      state: 'up-to-date',
      currentVersion: '0.31.0',
      canInstall: false,
    };
    let restartFails = true;
    const requests: Array<{
      url: string;
      method: string;
      auth: string | null;
      body: string | null;
    }> = [];

    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: input,
        method: init?.method ?? 'GET',
        auth: headers.get('Authorization'),
        body: typeof init?.body === 'string' ? init.body : null,
      });
      if (input.endsWith('/managed/boot')) {
        return Response.json({
          ...BOOT,
          localOpsAvailable: true,
          localUpdateAvailable: true,
        });
      }
      if (input.endsWith('/managed/local/ops/status')) {
        return Response.json(HEALTHY_OPS);
      }
      if (input.endsWith('/daemon/update?refresh=true')) {
        updateStatus = {
          state: 'ready',
          currentVersion: '0.31.0',
          latestVersion: '0.32.0',
          canInstall: true,
        };
        return Response.json(updateStatus);
      }
      if (input.endsWith('/daemon/update')) {
        return Response.json(updateStatus);
      }
      if (input.endsWith('/daemon/update/restart')) {
        if (restartFails) {
          return Response.json(
            { error: 'Launcher verification failed' },
            { status: 500 },
          );
        }
        updateStatus = {
          state: 'restarting',
          currentVersion: '0.31.0',
          latestVersion: '0.32.0',
          canInstall: false,
        };
        return Response.json(updateStatus, { status: 202 });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="local-token">
          {() => null}
        </ManagedStandaloneApp>,
      );
    });
    await flush();

    // Up-to-date: update slot has empty:hidden and renders zero visible children.
    const slot = host.querySelector('[data-managed-local-update-slot="true"]');
    expect(slot).not.toBeNull();
    expect(slot?.className).toContain('empty:hidden');
    expect(slot?.children.length).toBe(0);

    // Open Local Service Status card -> renders DaemonUpdateStatusRow inside updateSlot.
    await act(async () => {
      probe.setShowOps?.(true);
    });
    await flush();
    const opsUpdateSlot = host.querySelector(
      '[data-managed-local-ops-update="true"]',
    );
    expect(opsUpdateSlot).not.toBeNull();

    // Clicking manual Check in DaemonUpdateStatusRow finds v0.32.0 and immediately
    // wakes up the sidebar UpdateControl button without waiting 60s.
    const checkBtn = Array.from(opsUpdateSlot!.querySelectorAll('button')).find(
      (b) => b.textContent?.toLowerCase().includes('check'),
    );
    expect(checkBtn).toBeTruthy();
    await act(async () => {
      checkBtn!.click();
    });
    await flush();

    const updateBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-update]',
    );
    expect(updateBtn).not.toBeNull();

    // Failed restart displays dismissible error alert with Bearer auth & JSON '{}'.
    await act(async () => {
      updateBtn!.click();
    });
    await flush();
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Launcher verification failed');

    const restartReq = requests.find((r) =>
      r.url.endsWith('/daemon/update/restart'),
    );
    expect(restartReq).toMatchObject({
      method: 'POST',
      auth: 'Bearer local-token',
      body: '{}',
    });

    // Folding the sidebar keeps the alert accessible (sr-only + icon trigger)
    // and keeps UpdateControl mounted without losing state.
    await act(async () => {
      probe.setCollapsed?.(true);
    });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Launcher verification failed',
    );
    expect(host.querySelector('[data-web-shell-update]')).not.toBeNull();

    // Unfolding and retrying succeeds and clears the stale error alert.
    await act(async () => {
      probe.setCollapsed?.(false);
    });
    await flush();
    restartFails = false;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-web-shell-update]')!.click();
    });
    await flush();
    expect(host.querySelector('[data-managed-local-update-error]')).toBeNull();
  });

  it('moves focus to the update button before dismissing the error alert', async () => {
    const readyStatus = {
      state: 'ready',
      currentVersion: '0.31.0',
      latestVersion: '0.32.0',
      canInstall: true,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/managed/boot')) {
          return Response.json({ ...BOOT, localUpdateAvailable: true });
        }
        if (input.endsWith('/daemon/update/restart')) {
          return Response.json(
            { error: 'Launcher verification failed' },
            { status: 500 },
          );
        }
        if (input.endsWith('/daemon/update')) {
          return Response.json(readyStatus);
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );

    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="local-token">
          {() => null}
        </ManagedStandaloneApp>,
      );
    });
    await flush();
    const updateBtn = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-update]',
    );
    expect(updateBtn).not.toBeNull();

    await act(async () => {
      updateBtn!.click();
    });
    await flush();
    expect(
      host.querySelector('[data-managed-local-update-error]'),
    ).not.toBeNull();

    const dismissBtn = host.querySelector<HTMLButtonElement>(
      '[data-managed-local-update-error] button',
    );
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn!.click();
    });
    await flush();
    expect(host.querySelector('[data-managed-local-update-error]')).toBeNull();
    expect(document.activeElement).toBe(updateBtn);
  });
});
