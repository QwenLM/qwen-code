/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
} from './test/app-fixture';

describe('sub_sessions tab persistence wiring', () => {
  it('restores a valid persisted overview tab and prunes one from another session', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: '/tmp/project',
    } as typeof mockWorkspace.capabilities;
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'sub-sessions:session-1',
          tabs: [
            {
              id: 'sub-sessions:session-1',
              kind: 'sub_sessions',
              title: 'Sub-sessions',
              sessionId: 'session-1',
              workspaceCwd: '/tmp/project',
            },
            {
              id: 'sub-sessions:other-session',
              kind: 'sub_sessions',
              title: 'Sub-sessions',
              sessionId: 'other-session',
              workspaceCwd: '/tmp/project',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();

    expect(
      container.querySelector(
        '[data-testid="parent-sub-session-overview-tab"]',
      ),
    ).not.toBeNull();
    const tabs = Array.from(
      container.querySelectorAll<HTMLElement>('[role="tab"]'),
    ).filter((tab) => tab.textContent?.includes('Sub-sessions'));
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
  });
});
