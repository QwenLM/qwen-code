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

describe('App side task alerts', () => {
  it('keeps alerts active on sidebar pages of the same parent', async () => {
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
    const toggles = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );
    act(() => {
      toggles[toggles.length - 1]?.click();
    });
    await flush();
    const store = getSessionCatalogStore(
      mockWorkspace.client as unknown as DaemonClient,
    );
    const base = {
      sessionId: 'child-1',
      clientCount: 1,
      hasActivePrompt: true,
      activeWorkState: 'active' as const,
      hasTurnError: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    try {
      act(() => {
        store.applyLiveState('/tmp/project', [base], performance.now() + 1000);
      });
      await flush();
      testState.prompt = '/settings';
      await clickSubmit(container);
      await flush();
      act(() => {
        store.applyLiveState(
          '/tmp/project',
          [{ ...base, isWaitingForPermission: true }],
          performance.now() + 2000,
        );
      });
      await flush();
      expect(
        testState.latestToastHostToasts.some(
          ({ message }) =>
            message.includes('Side child') &&
            message.includes('Waiting for approval'),
        ),
      ).toBe(true);
    } finally {
      act(() => {
        store.markWorkspaceLiveStateUnavailable('/tmp/project');
      });
    }
  });
});
