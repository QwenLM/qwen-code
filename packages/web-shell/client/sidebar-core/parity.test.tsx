// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared-interaction parity gate for the two real sidebar consumers:
 *
 * - Daemon: the real WebShellSidebar (mounted with the shared sidebarHarness
 *   mocked-daemon skeleton, same shape as the WebShellSidebar.* suites).
 * - Managed: the real ManagedSessionNavigationRow (the row the standalone
 *   Managed nav renders in host-slot mode).
 *
 * At this base the shared surface is the WebShellSidebar.module.css row
 * vocabulary + SessionDetailsTooltip + sessionTitleScroll; sidebar-core
 * production files have not landed yet. This suite pins the shared contract
 * both consumers already honor, and pins the remaining divergences EXPLICITLY
 * as documented pre-integration differences (see
 * docs/design/sidebar-core-parity-gates.md). A slice that converges or changes
 * any of them must update this file in the same change — that is the
 * anti-divergence ratchet.
 *
 * Real-layout geometry (desktop/mobile viewports, light/dark themes) is
 * exercised by client/e2e/visuals/sidebar-core-parity.spec.ts; jsdom performs
 * no layout, so nothing here asserts pixel geometry.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../test/sidebarHarness';
import type { ManagedAgentSessionSummary } from '../components/managed/managed-agent-provider';

const mocks = createSidebarMocks();
const {
  connection,
  workspace,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../i18n');
const { WebShellSidebar } = await import(
  '../components/sidebar/WebShellSidebar'
);
const { ManagedSessionNavigationRow } = await import(
  '../components/managed/ManagedSessionNavigationRow'
);

installSidebarDomShims();

const RUNNING_TITLE = 'Parity running session';
const IDLE_TITLE = 'Parity idle session';
const EPOCH = Date.parse('2026-10-16T08:00:00Z');

function managedSummary(
  sessionId: string,
  title: string,
  phase: ManagedAgentSessionSummary['phase'],
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title,
    workspace: { workspaceId: 'workspace-one', cwdRelative: '.' },
    phase,
    createdAt: EPOCH,
    admittedAt: EPOCH,
    updatedAt: EPOCH,
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
  };
}

interface ParityRig {
  readonly name: 'daemon' | 'managed';
  rowByTitle(title: string): HTMLElement;
  readonly selectSpy: ReturnType<typeof vi.fn>;
  readonly portal: HTMLElement;
}

let daemonRoot: Root;
let managedRoot: Root;
let daemonContainer: HTMLDivElement;
let managedContainer: HTMLDivElement;
let daemonPortal: HTMLDivElement;
let managedPortal: HTMLDivElement;
let managedSelect: ReturnType<typeof vi.fn>;
let rigs: ParityRig[];

function findByClass(root: HTMLElement, className: string): HTMLElement {
  const found = Array.from(root.querySelectorAll<HTMLElement>('*')).find(
    (element) => element.classList.contains(className),
  );
  if (!found) {
    throw new Error(`No element with class "${className}" under the rig root.`);
  }
  return found;
}

function rowByTitleIn(container: HTMLElement, title: string): HTMLElement {
  const titleNode = Array.from(
    container.querySelectorAll<HTMLElement>('[data-web-shell-session-title]'),
  ).find((node) => node.textContent === title);
  if (!titleNode) throw new Error(`No session row titled "${title}".`);
  const row = titleNode.closest<HTMLElement>('[role="button"]');
  if (!row) throw new Error(`Row for "${title}" has no role="button" carrier.`);
  return row;
}

async function renderDaemonRig(): Promise<void> {
  active.sessions = [
    makeSidebarSession('parity-running', {
      displayName: RUNNING_TITLE,
      hasActivePrompt: true,
    }),
    makeSidebarSession('parity-idle', { displayName: IDLE_TITLE }),
  ];
  active.data = active.sessions;
  connection.sessionId = 'parity-running';
  await act(async () => {
    daemonRoot.render(
      <WebShellPortalRootContext.Provider value={daemonPortal}>
        <I18nProvider language="en">
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={loadSession}
            onError={() => {}}
            currentSessionActive
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  await flushSidebar();
}

async function renderManagedRig(): Promise<void> {
  managedSelect = vi.fn();
  await act(async () => {
    managedRoot.render(
      <WebShellPortalRootContext.Provider value={managedPortal}>
        <I18nProvider language="en">
          <ManagedSessionNavigationRow
            session={managedSummary(
              'parity-running',
              RUNNING_TITLE,
              'agent_running',
            )}
            active
            onSelect={managedSelect}
          />
          <ManagedSessionNavigationRow
            session={managedSummary('parity-idle', IDLE_TITLE, 'completed')}
            active={false}
            onSelect={managedSelect}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  await flushSidebar();
}

beforeEach(async () => {
  vi.useFakeTimers();
  window.localStorage.clear();
  daemonContainer = document.createElement('div');
  managedContainer = document.createElement('div');
  daemonPortal = document.createElement('div');
  managedPortal = document.createElement('div');
  document.body.append(
    daemonContainer,
    managedContainer,
    daemonPortal,
    managedPortal,
  );
  daemonRoot = createRoot(daemonContainer);
  managedRoot = createRoot(managedContainer);
  connection.sessionId = null;
  connection.capabilities = undefined;
  workspace.capabilities = undefined;
  active.sessions = [];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  loadSession.mockReset();
  await renderDaemonRig();
  await renderManagedRig();
  rigs = [
    {
      name: 'daemon',
      rowByTitle: (title) => rowByTitleIn(daemonContainer, title),
      selectSpy: loadSession,
      portal: daemonPortal,
    },
    {
      name: 'managed',
      rowByTitle: (title) => rowByTitleIn(managedContainer, title),
      selectSpy: managedSelect,
      portal: managedPortal,
    },
  ];
});

afterEach(async () => {
  await act(async () => {
    daemonRoot.unmount();
    managedRoot.unmount();
  });
  daemonContainer.remove();
  managedContainer.remove();
  daemonPortal.remove();
  managedPortal.remove();
  window.localStorage.clear();
  vi.useRealTimers();
});

async function hoverRow(row: HTMLElement): Promise<void> {
  await act(async () => {
    row.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
  });
}

describe('sidebar shared-row parity (real Daemon and Managed consumers)', () => {
  it.each(['daemon', 'managed'] as const)(
    '%s: row is a focusable button with aria-current only on the active row',
    (name) => {
      const rig = rigs.find((candidate) => candidate.name === name)!;
      const running = rig.rowByTitle(RUNNING_TITLE);
      const idle = rig.rowByTitle(IDLE_TITLE);
      expect(running.getAttribute('role')).toBe('button');
      expect(running.getAttribute('tabindex')).toBe('0');
      expect(running.getAttribute('aria-current')).toBe('page');
      expect(idle.getAttribute('aria-current')).toBeNull();
    },
  );

  it.each(['daemon', 'managed'] as const)(
    '%s: click and Enter open the session',
    async (name) => {
      const rig = rigs.find((candidate) => candidate.name === name)!;
      const idle = rig.rowByTitle(IDLE_TITLE);
      await act(async () => {
        idle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(rig.selectSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        idle.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      expect(rig.selectSpy).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['daemon', 'managed'] as const)(
    '%s: title renders through the shared sessionText vocabulary',
    (name) => {
      const rig = rigs.find((candidate) => candidate.name === name)!;
      const row = rig.rowByTitle(RUNNING_TITLE);
      expect(row.classList.contains(styles.sessionRow)).toBe(true);
      const title = row.querySelector<HTMLElement>(
        '[data-web-shell-session-title]',
      )!;
      expect(title.classList.contains(styles.sessionText)).toBe(true);
      const inner = title.querySelector<HTMLElement>('span')!;
      expect(inner.classList.contains(styles.sessionTextInner)).toBe(true);
      expect(inner.textContent).toBe(RUNNING_TITLE);
    },
  );

  it.each(['daemon', 'managed'] as const)(
    '%s: running dot uses the shared status vocabulary; idle rows stay quiet',
    (name) => {
      const rig = rigs.find((candidate) => candidate.name === name)!;
      const running = rig.rowByTitle(RUNNING_TITLE);
      expect(running.classList.contains(styles.runningSession)).toBe(true);
      expect(running.classList.contains(styles.currentSession)).toBe(true);
      const slot = findByClass(running, styles.sessionStatusSlot);
      const dot = slot.querySelector<HTMLElement>(
        '[data-web-shell-session-running]',
      );
      expect(dot).not.toBeNull();
      expect(dot!.classList.contains(styles.sessionStatusDot)).toBe(true);
      expect(dot!.classList.contains(styles.sessionStatusDotRunning)).toBe(
        true,
      );
      const idle = rig.rowByTitle(IDLE_TITLE);
      expect(idle.querySelector('[data-web-shell-session-running]')).toBeNull();
    },
  );

  it.each(['daemon', 'managed'] as const)(
    '%s: trailing action width is reserved through the shared meta slot variable',
    (name) => {
      const rig = rigs.find((candidate) => candidate.name === name)!;
      const row = rig.rowByTitle(RUNNING_TITLE);
      const meta = findByClass(row, styles.sessionMetaSlot);
      expect(meta.style.getPropertyValue('--session-actions-width')).not.toBe(
        '',
      );
      // Running rows carry the shared right-edge loading spinner.
      expect(findByClass(row, styles.sessionLoading)).toBeTruthy();
    },
  );

  it.each(['daemon', 'managed'] as const)(
    '%s: hover surfaces the shared details tooltip with the row title',
    async (name) => {
      const rig = rigs.find((candidate) => candidate.name === name)!;
      const row = rig.rowByTitle(RUNNING_TITLE);
      await hoverRow(row);
      const dialog = rig.portal.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog!.textContent).toContain(RUNNING_TITLE);
    },
  );
});

describe('documented pre-integration divergences (sidebar-core slices must converge or re-pin consciously)', () => {
  // Divergence D1: keyboard activation. Managed accepts Space (button
  // semantics); the Daemon row only handles Enter. Convergence belongs to the
  // shared-row slice; until then both behaviors are pinned so neither side
  // drifts silently.
  it('D1: Space activates the Managed row but not the Daemon row', async () => {
    const managed = rigs.find((rig) => rig.name === 'managed')!;
    const daemon = rigs.find((rig) => rig.name === 'daemon')!;
    await act(async () => {
      managed
        .rowByTitle(IDLE_TITLE)
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
        );
    });
    expect(managed.selectSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      daemon
        .rowByTitle(IDLE_TITLE)
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
        );
    });
    expect(daemon.selectSpy).not.toHaveBeenCalled();
  });

  it('D2: both desktop rows hide the decorative running dot, not the slot', () => {
    const managed = rigs.find((rig) => rig.name === 'managed')!;
    const daemon = rigs.find((rig) => rig.name === 'daemon')!;
    const managedSlot = findByClass(
      managed.rowByTitle(RUNNING_TITLE),
      styles.sessionStatusSlot,
    );
    const daemonSlot = findByClass(
      daemon.rowByTitle(RUNNING_TITLE),
      styles.sessionStatusSlot,
    );
    for (const slot of [managedSlot, daemonSlot]) {
      expect(slot.hasAttribute('aria-hidden')).toBe(false);
      expect(
        slot
          .querySelector('[data-web-shell-session-running]')
          ?.getAttribute('aria-hidden'),
      ).toBe('true');
    }
  });
});
