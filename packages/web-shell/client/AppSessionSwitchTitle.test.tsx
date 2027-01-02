// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getSessionCatalogStore,
  rememberSessionDisplayName,
} from './session-catalog/session-catalog-store';

describe('App header title during slow session switches', () => {
  afterEach(() => {
    getSessionCatalogStore(mockWorkspace.client).dispose();
  });

  it('shows a loading skeleton instead of New session when switching slowly to a session with no cached title', () => {
    mockConnection.status = 'connecting';
    mockConnection.sessionId = 'cold-session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.displayName = undefined;
    mockConnection.displayNameHint = undefined;
    mockConnection.displayNameHintSessionId = undefined;
    mockConnection.loadingTranscript = true;

    const { container, unmount } = renderApp({ sidebar: false });
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header?.textContent).not.toContain('New session');
    expect(
      container.querySelector('[data-testid="chat-header-title-skeleton"]'),
    ).not.toBeNull();
    unmount();
  });

  it('shows the switch-time displayNameHint on frame 1 while loadingTranscript is true', () => {
    mockConnection.status = 'connecting';
    mockConnection.sessionId = 'recent-session-2';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.displayName = undefined;
    mockConnection.displayNameHint = 'Fix PR title flicker';
    mockConnection.displayNameHintSessionId = 'recent-session-2';
    mockConnection.loadingTranscript = true;

    const { container, unmount } = renderApp({ sidebar: false });
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header?.textContent).toContain('Fix PR title flicker');
    expect(header?.textContent).not.toContain('New session');
    expect(
      container.querySelector('[data-testid="chat-header-title-skeleton"]'),
    ).toBeNull();
    unmount();
  });

  it('ignores a stale displayNameHint keyed to another session and shows skeleton while loading', () => {
    mockConnection.status = 'connecting';
    mockConnection.sessionId = 'session-new';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.displayName = undefined;
    mockConnection.displayNameHint = 'Previous session title';
    mockConnection.displayNameHintSessionId = 'session-old';
    mockConnection.loadingTranscript = true;

    const { container, unmount } = renderApp({ sidebar: false });
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header?.textContent).not.toContain('Previous session title');
    expect(header?.textContent).not.toContain('New session');
    expect(
      container.querySelector('[data-testid="chat-header-title-skeleton"]'),
    ).not.toBeNull();
    unmount();
  });

  it('resolves workspace-less Live sessions from remembered title memory during slow load', () => {
    rememberSessionDisplayName(
      mockWorkspace.client,
      'live-session-7',
      'Live debug thread',
      '/tmp/live',
    );
    mockConnection.status = 'connecting';
    mockConnection.sessionId = 'live-session-7';
    mockConnection.workspaceCwd = undefined;
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.displayName = undefined;
    mockConnection.loadingTranscript = true;

    const { container, unmount } = renderApp({ sidebar: false });
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header?.textContent).toContain('Live debug thread');
    expect(header?.textContent).not.toContain('New session');
    unmount();
  });

  it('falls back to Untitled session rather than New session for settled history sessions with messages', () => {
    testState.messages = [
      {
        id: 'm1',
        role: 'user',
        blocks: [{ kind: 'text', text: 'hello' }],
      } as never,
    ];
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'untitled-history-1';
    mockConnection.displayName = undefined;
    mockConnection.loadingTranscript = undefined;

    const { container, unmount } = renderApp({ sidebar: false });
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header?.textContent).toContain('Untitled session');
    expect(header?.textContent).not.toContain('New session');
    unmount();
  });
});
