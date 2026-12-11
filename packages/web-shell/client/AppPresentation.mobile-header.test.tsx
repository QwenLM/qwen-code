// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  renderApp,
  flush,
  makePendingPermissionBlock,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import { TOUCH_COMPOSER_QUERY } from './hooks/useIsTouchComposer';

describe('App mobile new-session header', () => {
  function enableTouchComposer() {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === TOUCH_COMPOSER_QUERY || matchMedia(query).matches,
    }));
  }

  function seedPopulatedMessages() {
    testState.messages = [{ role: 'user' as const, content: 'seeded message' }];
  }

  it('hosts workspace and git mode in the empty-state header on narrow touch viewports and sets contextChipPlacement to external', async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches:
        query === TOUCH_COMPOSER_QUERY ||
        query === '(max-width: 459px)' ||
        query.includes('max-width: 639px') ||
        matchMedia(query).matches,
    }));
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    const headerContext = container.querySelector(
      '[data-web-shell-mobile-empty-header-context]',
    );
    expect(headerContext).not.toBeNull();
    expect(
      headerContext!.querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe(
      'external',
    );
    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).toBeNull();
  });

  it('shows a direct New chat button in the mobile session header and starts a new session on click', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    const newSessionBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-header-new-session"]',
    );
    expect(newSessionBtn).not.toBeNull();
    await act(async () => {
      newSessionBtn!.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalled();
  });

  it('hides the New chat header action while a tool approval is pending', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    // Starting a new session would clear the session the approval belongs to,
    // leaving the request unanswerable.
    testState.blocks = [makePendingPermissionBlock()];
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).toBeNull();
  });

  it('keeps the New chat header action off wide non-touch session headers', async () => {
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).toBeNull();
  });

  it('shows the New chat header action in a narrow non-touch window', async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === '(max-width: 459px)' || matchMedia(query).matches,
    }));
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).not.toBeNull();
  });
});
