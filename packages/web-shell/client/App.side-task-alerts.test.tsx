/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  clickSubmit,
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { getSessionCatalogStore } from './session-catalog/session-catalog-store';
import { TOAST_REQUEST_EVENT } from './components/ToastHost';

function setupSideTaskCatalog() {
  mockConnection.capabilities.features = [
    ...mockConnection.capabilities.features,
    'session_side_task',
    'workspace_session_live_state',
  ];
  mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(async () => ({
    sessions: [
      {
        sessionId: 'child-1',
        isArchived: false,
        workspaceCwd: '/tmp/project',
        displayName: 'Side child',
      },
    ],
  }));
}

async function publishApproval(
  store: ReturnType<typeof getSessionCatalogStore>,
) {
  const base = {
    sessionId: 'child-1',
    clientCount: 1,
    hasActivePrompt: true,
    activeWorkState: 'active' as const,
    hasTurnError: false,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
  };
  act(() => {
    store.applyLiveState('/tmp/project', [base], performance.now() + 1000);
  });
  await flush();
  act(() => {
    store.applyLiveState(
      '/tmp/project',
      [{ ...base, isWaitingForPermission: true }],
      performance.now() + 2000,
    );
  });
  await flush();
}

describe('App side task alerts', () => {
  it('keeps an open docked panel alert on a sidebar page', async () => {
    setupSideTaskCatalog();
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    const store = getSessionCatalogStore(
      mockWorkspace.client as unknown as DaemonClient,
    );
    try {
      act(() => {
        store.applyLiveState(
          '/tmp/project',
          [
            {
              sessionId: 'child-1',
              clientCount: 1,
              hasActivePrompt: true,
              activeWorkState: 'active',
              hasTurnError: false,
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
            },
          ],
          performance.now() + 500,
        );
      });
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      act(() => {
        store.applyLiveState(
          '/tmp/project',
          [
            {
              sessionId: 'child-1',
              clientCount: 1,
              hasActivePrompt: true,
              activeWorkState: 'active',
              hasTurnError: false,
              isWaitingForPermission: true,
              isWaitingForUserQuestion: false,
            },
          ],
          performance.now() + 1500,
        );
      });
      await flush();
      const alertHost = testState.toastHosts.find((host) =>
        host.toasts.some(
          ({ message }) =>
            message.includes('Side child') &&
            message.includes('Waiting for approval'),
        ),
      );
      expect(alertHost?.className).toContain('sideTaskToastBelowAppHeader');
      const inlineEnd = alertHost?.style?.[
        '--side-task-toast-inline-end'
      ] as string;
      const panelWidth = Number(
        container
          .querySelector('[role="separator"]')
          ?.getAttribute('aria-valuenow'),
      );
      expect(inlineEnd).toBe(`${panelWidth + 16}px`);
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).not.toBeNull();
    } finally {
      act(() => {
        store.markWorkspaceLiveStateUnavailable('/tmp/project');
      });
    }
  });

  it('renders floating drawer alerts in the panel banner flow', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    setupSideTaskCatalog();
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    await flush();
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    const store = getSessionCatalogStore(
      mockWorkspace.client as unknown as DaemonClient,
    );
    try {
      await publishApproval(store);
      const alertHost = testState.toastHosts.find((host) =>
        host.toasts.some(
          ({ message }) =>
            message.includes('Side child') &&
            message.includes('Waiting for approval'),
        ),
      );
      expect(alertHost?.className).toContain('sideTaskToastInFlow');
      const hostElement = document.querySelector(
        'aside[aria-label="Right panel"] [data-testid="toast-host"][data-toast-class*="sideTaskToastInFlow"]',
      );
      expect(hostElement).not.toBeNull();
      const emptyActions = document.querySelector(
        '[data-testid="right-panel-empty-actions"]',
      );
      expect(emptyActions).not.toBeNull();
      expect(emptyActions?.parentElement?.contains(hostElement!)).toBe(false);
      const header = hostElement!
        .closest('aside[aria-label="Right panel"]')
        ?.querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )?.parentElement?.parentElement;
      expect(header).not.toBeNull();
      expect(header!.contains(hostElement!)).toBe(false);
      expect(
        header!.compareDocumentPosition(hostElement!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        hostElement!.compareDocumentPosition(emptyActions!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      act(() => {
        store.markWorkspaceLiveStateUnavailable('/tmp/project');
      });
      await flush();
      const retainedHost = testState.toastHosts.find((host) =>
        host.className?.includes('sideTaskToastInFlow'),
      );
      expect(retainedHost).toBeDefined();
      expect(retainedHost?.toasts).toEqual([]);
    } finally {
      act(() => {
        store.markWorkspaceLiveStateUnavailable('/tmp/project');
      });
    }
  });

  it('keeps generic toasts inside the floating drawer banner flow', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    await flush();
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(TOAST_REQUEST_EVENT, {
          detail: { tone: 'error', message: 'Drawer generic toast' },
        }),
      );
    });
    await flush();
    const toastHost = testState.toastHosts.find((host) =>
      host.toasts.some((toast) => toast.message === 'Drawer generic toast'),
    );
    expect(toastHost?.className).toContain('sideTaskToastInFlow');
    expect(
      document.querySelector(
        'aside[aria-label="Right panel"] [data-testid="toast-host"][data-toast-class*="sideTaskToastInFlow"]',
      ),
    ).not.toBeNull();
    expect(testState.latestToastHostToasts).toEqual([]);
  });

  it('renders docked fullscreen alerts in the panel banner flow', async () => {
    setupSideTaskCatalog();
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    await flush();
    await flush();
    expect(
      document.querySelector('[role="dialog"][aria-label="Right panel"]'),
    ).not.toBeNull();
    const store = getSessionCatalogStore(
      mockWorkspace.client as unknown as DaemonClient,
    );
    try {
      await publishApproval(store);
      expect(testState.latestToastHostToasts).toEqual([]);
      const alertHost = testState.toastHosts.find((host) =>
        host.toasts.some(
          ({ message }) =>
            message.includes('Side child') &&
            message.includes('Waiting for approval'),
        ),
      );
      expect(alertHost?.className).toContain('sideTaskToastInFlow');
      const hostElement = document.querySelector(
        '[role="dialog"][aria-label="Right panel"] [data-testid="toast-host"][data-toast-class*="sideTaskToastInFlow"]',
      );
      expect(hostElement).not.toBeNull();
      const emptyActions = document.querySelector(
        '[data-testid="right-panel-empty-actions"]',
      );
      expect(emptyActions).not.toBeNull();
      expect(emptyActions?.parentElement?.contains(hostElement!)).toBe(false);
      const header = hostElement!
        .closest('aside[aria-label="Right panel"]')
        ?.querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )?.parentElement?.parentElement;
      expect(header).not.toBeNull();
      expect(header!.contains(hostElement!)).toBe(false);
      expect(
        header!.compareDocumentPosition(hostElement!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        hostElement!.compareDocumentPosition(emptyActions!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    } finally {
      act(() => {
        store.markWorkspaceLiveStateUnavailable('/tmp/project');
      });
    }
  });
});
