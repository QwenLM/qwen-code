// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../../ManagedAgentWebShell';
import { ManagedStandaloneApp } from '../../ManagedStandaloneApp';

vi.mock('./WorkspaceBindingCreator', () => ({
  WorkspaceBindingCreator: () => <input data-draft />,
}));

const BOOT_OPTIONS = {
  productScope: 'sidebar-update-test',
  agentId: 'agent',
  enableWorkspaceBinding: true,
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('keeps the real ManagedStandaloneSidebar update button mounted across fold/unfold and renders DaemonUpdateStatusRow in the ops dialog', async () => {
  let updatePolls = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/managed/boot')) {
      return Response.json({
        ...BOOT_OPTIONS,
        mode: 'managed',
        managedOnly: true,
        localOpsAvailable: true,
        localUpdateAvailable: true,
      });
    }
    if (url.endsWith('/daemon/update')) {
      updatePolls += 1;
      return Response.json({
        state: 'ready',
        currentVersion: '0.31.0',
        latestVersion: '0.32.0',
        canInstall: true,
      });
    }
    if (url.endsWith('/managed/local/ops/status')) {
      return Response.json({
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
      });
    }
    if (url.endsWith('/workspaces/query')) {
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [],
      });
    }
    if (url.endsWith('/sessions/query')) {
      return Response.json({ data: [] });
    }
    return Response.json({});
  });

  await act(async () =>
    root.render(
      <ManagedStandaloneApp daemonToken="local-upd-tok">
        {() => null}
      </ManagedStandaloneApp>,
    ),
  );
  await vi.waitFor(() => {
    expect(
      host.querySelector<HTMLButtonElement>('aside [data-web-shell-update]'),
    ).not.toBeNull();
  });

  const initialBtn = host.querySelector<HTMLButtonElement>(
    'aside [data-web-shell-update]',
  );
  expect(initialBtn).not.toBeNull();
  expect(initialBtn?.closest('.hidden')).toBeNull();
  expect(updatePolls).toBe(1);

  // Fold and unfold: button stays visible outside `.hidden` and never remounts/re-polls.
  const collapseToggle = host.querySelector<HTMLButtonElement>(
    'aside [data-web-shell-sidebar-collapse]',
  )!;
  await act(async () => collapseToggle.click());
  const foldedBtn = host.querySelector<HTMLButtonElement>(
    'aside [data-web-shell-update]',
  );
  expect(foldedBtn).not.toBeNull();
  expect(foldedBtn?.closest('.hidden')).toBeNull();
  expect(updatePolls).toBe(1);

  // Open ops dialog -> DaemonUpdateStatusRow is rendered inside the dialog.
  const opsButton = Array.from(
    host.querySelectorAll<HTMLButtonElement>(
      'aside [aria-label="Local service status"]',
    ),
  ).find((btn) => !btn.closest('.hidden'))!;
  await act(async () => opsButton.click());
  await vi.waitFor(() => {
    const dialog = document.querySelector('[role="dialog"]');
    expect(
      dialog?.querySelector('[data-managed-local-ops-update="true"]'),
    ).not.toBeNull();
  });
});
