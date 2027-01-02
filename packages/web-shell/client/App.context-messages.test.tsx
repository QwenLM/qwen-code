// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  flush,
  mockSessionActions,
  mockWorkspace,
  paneContextFixture,
  renderApp,
} from './test/app-fixture';

const emptyMessages = {
  v: 1,
  sessionId: 'session-1',
  workspaceCwd: '/tmp/project',
  snapshotRevision: 'v1:0:0:0:0',
  totalEntries: 0,
  filteredEntries: 0,
  offset: 0,
  limit: 50,
  hasMore: false,
  totalEstimatedTokens: 0,
  compressedPrefixCount: 0,
  entries: [],
};

const entry = {
  index: 0,
  role: 'user',
  kind: 'user',
  estimatedTokens: 10,
  messagesBilledTokens: 10,
  previewText: 'hello-pane',
  partCount: 1,
  parts: [
    {
      partIndex: 0,
      kind: 'text',
      label: 'Text',
      estimatedTokens: 10,
      previewText: 'hello-pane',
    },
  ],
  hasMedia: false,
};

function persistTabs(tabs: unknown[]) {
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-1': {
        open: true,
        activeTabId: 'file:README.md',
        tabs: [
          {
            id: 'file:README.md',
            kind: 'file',
            title: 'README.md',
            workspacePath: 'README.md',
          },
          ...tabs,
        ],
      },
    }),
  );
}

describe('context messages tab restoration', () => {
  it('loads the window lazily through the primary session actions without persisting content', async ({
    onTestFinished,
  }) => {
    const readMessages = vi.fn().mockResolvedValue(emptyMessages);
    Object.assign(mockSessionActions, {
      getContextUsageMessages: readMessages,
      getContextUsageItem: vi.fn(),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageMessages');
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageItem');
    });
    persistTabs([
      {
        id: 'context-messages:session-1',
        kind: 'context_messages',
        title: 'Messages',
        sessionId: 'session-1',
      },
    ]);
    const { container } = renderApp();
    await flush();
    expect(readMessages).not.toHaveBeenCalled();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="Messages"]')!
        .click();
    });
    await flush();
    expect(readMessages).toHaveBeenCalledWith({
      offset: 0,
      limit: 50,
      sort: 'order',
      filter: 'all',
    });
    expect(document.body.textContent).toContain('Messages in context');
    const saved =
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
      '';
    expect(saved).toContain('context-messages:session-1');
    expect(saved).not.toMatch(/snapshotRevision|hello-pane/);
  });

  it('translates the tab title when the inspector opens from the context usage panel', async ({
    onTestFinished,
  }) => {
    const readMessages = vi.fn().mockResolvedValue(emptyMessages);
    Object.assign(mockSessionActions, {
      getContextUsageMessages: readMessages,
      getContextUsageItem: vi.fn(),
    });
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
    onTestFinished(() => {
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageMessages');
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageItem');
    });
    persistTabs([
      {
        id: 'context-usage:session-1',
        kind: 'context_usage',
        title: 'Context Usage',
        sessionId: 'session-1',
      },
    ]);
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="Context Usage"]')!
        .click();
    });
    await flush();
    const inspect = Array.from(document.querySelectorAll('button')).find(
      (button) =>
        button.textContent?.trim() === 'Inspect' &&
        button.parentElement?.textContent?.includes('Messages'),
    );
    expect(inspect).toBeDefined();
    await act(async () => inspect!.click());
    await flush();
    expect(
      container.querySelector<HTMLButtonElement>('button[title="Messages"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[title="contextUsage.messages"]'),
    ).toBeNull();
  });

  it('binds a saved secondary owner to that session', async ({
    onTestFinished,
  }) => {
    const primaryMessages = vi.fn();
    const primaryItem = vi.fn();
    const secondaryMessages = vi.fn().mockResolvedValue({
      ...emptyMessages,
      sessionId: 'pane-session',
      totalEntries: 1,
      filteredEntries: 1,
      totalEstimatedTokens: 10,
      entries: [entry],
    });
    const secondaryItem = vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'pane-session',
      workspaceCwd: '/tmp/project',
      item: {
        category: 'messages',
        itemKey: '0',
        title: 'Message #0',
        format: 'text',
        content: 'pane-item-content',
        estimatedTokens: 10,
        byteLength: 16,
        totalBytes: 16,
        truncated: false,
      },
    });
    Object.assign(mockSessionActions, {
      getContextUsageMessages: primaryMessages,
      getContextUsageItem: primaryItem,
    });
    Object.assign(mockWorkspace.client, {
      sessionContextUsageMessages: secondaryMessages,
      sessionContextUsageItem: secondaryItem,
    });
    onTestFinished(() => {
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageMessages');
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageItem');
      Reflect.deleteProperty(
        mockWorkspace.client,
        'sessionContextUsageMessages',
      );
      Reflect.deleteProperty(mockWorkspace.client, 'sessionContextUsageItem');
    });
    persistTabs([
      {
        id: 'context-messages:pane-session',
        kind: 'context_messages',
        title: 'Messages',
        sessionId: 'pane-session',
        closeWithPane: true,
      },
    ]);
    renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    expect(secondaryMessages).not.toHaveBeenCalled();
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[title="Messages"]')!
        .click();
    });
    await flush();
    expect(secondaryMessages).toHaveBeenCalledWith('pane-session', {
      offset: 0,
      limit: 50,
      sort: 'order',
      filter: 'all',
    });
    expect(primaryMessages).not.toHaveBeenCalled();
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent?.includes('#0'))!
        .click();
    });
    await flush();
    expect(secondaryItem).toHaveBeenCalledWith('pane-session', {
      category: 'messages',
      itemKey: '0',
      snapshotRevision: 'v1:0:0:0:0',
    });
    expect(document.body.textContent).toContain('pane-item-content');
    expect(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state'),
    ).not.toMatch(/pane-item-content|snapshotRevision/);
  });

  it('clears tab readers when messages inspection capability disappears at runtime', async ({
    onTestFinished,
  }) => {
    const readMessages = vi.fn().mockResolvedValue({
      ...emptyMessages,
      totalEntries: 1,
      filteredEntries: 1,
      totalEstimatedTokens: 10,
      entries: [entry],
    });
    Object.assign(mockSessionActions, {
      getContextUsageMessages: readMessages,
      getContextUsageItem: vi.fn(),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageMessages');
      Reflect.deleteProperty(mockSessionActions, 'getContextUsageItem');
    });
    persistTabs([
      {
        id: 'context-messages:session-1',
        kind: 'context_messages',
        title: 'Messages',
        sessionId: 'session-1',
      },
    ]);
    const { container, rerender } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="Messages"]')!
        .click();
    });
    await flush();
    expect(document.body.textContent).toContain('hello-pane');

    Reflect.deleteProperty(mockSessionActions, 'getContextUsageMessages');
    rerender();
    await flush();
    expect(document.body.textContent).toContain('Message unavailable');
    expect(document.body.textContent).not.toContain('hello-pane');
  });
});
