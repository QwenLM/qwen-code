// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  paneContextFixture,
  mockWorkspace,
  mockWorkspaceActions,
  testState,
  editorCommit,
  mockReleaseDetachedWebTerminal,
  mockReleaseWebTerminal,
  getTaskActivityKey,
  canArchiveSideTaskSummary,
  mergeMonitorTaskSnapshot,
  mergeSideTaskCatalog,
  renderOpenSource,
  renderApp,
  flush,
  clickSubmit,
  deferred,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';

import { createScheduledTaskCancellation } from './utils/scheduledTaskManualRun';

import {
  DaemonHttpError,
  type DaemonSessionArtifact,
  type DaemonSessionAttachmentReference,
  type DaemonSessionMonitorTaskStatus,
  type DaemonSessionShellTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';

import type { Message } from './adapters/types';

import type { ChatHeaderRenderInfo } from './customization';
import { getTranslator } from './i18n';

import { saveSplitSessions } from './utils/splitUrl';

import { offlineDaemon } from './daemon/availability.test-fixtures.js';

describe('canArchiveSideTaskSummary', () => {
  it.each([
    [{}, true],
    [{ activeWorkState: 'idle' as const }, true],
    [{ hasActivePrompt: true }, false],
    [{ hasRunningBackgroundTasks: true }, false],
    [{ activeWorkState: 'active' as const }, false],
    [{ activeWorkState: 'unknown' as const }, false],
    [{ activeWorkState: 'unsupported' as const }, false],
  ])(
    'classifies completed work without guessing about live work',
    (input, expected) => {
      expect(canArchiveSideTaskSummary(input)).toBe(expected);
    },
  );
});

describe('mergeSideTaskCatalog', () => {
  const listed = (sessionId: string) => ({ sessionId, title: sessionId });

  it('replaces the catalog when the parent session changes', () => {
    const next = mergeSideTaskCatalog(
      { parentSessionId: 'parent-a', items: [listed('stale')], loaded: true },
      'parent-b',
      [listed('b1')],
      new Set(['stale']),
    );
    expect(next).toEqual({
      parentSessionId: 'parent-b',
      items: [listed('b1')],
      loaded: true,
    });
  });

  it('treats a successful listing as authoritative for confirmed items', () => {
    const next = mergeSideTaskCatalog(
      {
        parentSessionId: 'parent-a',
        items: [listed('kept'), listed('deleted-elsewhere')],
        loaded: true,
      },
      'parent-a',
      [listed('kept')],
      new Set(),
    );
    expect(next.items.map((item) => item.sessionId)).toEqual(['kept']);
  });

  it('keeps a locally created draft the listing has not echoed yet', () => {
    const next = mergeSideTaskCatalog(
      {
        parentSessionId: 'parent-a',
        items: [listed('kept'), listed('draft')],
        loaded: true,
      },
      'parent-a',
      [listed('kept')],
      new Set(['draft']),
    );
    expect(next.items.map((item) => item.sessionId)).toEqual(['kept', 'draft']);
  });

  it('does not duplicate a draft once the listing confirms it', () => {
    const next = mergeSideTaskCatalog(
      { parentSessionId: 'parent-a', items: [listed('draft')], loaded: true },
      'parent-a',
      [listed('draft')],
      new Set(['draft']),
    );
    expect(next.items.map((item) => item.sessionId)).toEqual(['draft']);
  });
});

describe('task activity key', () => {
  it('includes task-bearing tool calls in any state', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'shell-call',
            toolName: 'shell',
            status: 'in_progress',
            args: { is_background: true },
          },
          {
            callId: 'agent-call',
            toolName: 'agent',
            status: 'pending',
            args: {},
            subTools: [
              {
                callId: 'nested-shell',
                toolName: 'run_shell_command',
                status: 'completed',
                args: { is_background: true },
              },
            ],
          },
          {
            callId: 'foreground-agent',
            toolName: 'agent',
            status: 'in_progress',
            args: { run_in_background: false },
          },
          {
            callId: 'completed-shell',
            toolName: 'shell',
            status: 'completed',
            args: { is_background: true },
          },
          {
            callId: 'promoted-shell',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { is_background: false },
            rawOutput: 'Promoted to background: bg_1234abcd',
          },
          {
            callId: 'monitor-call',
            toolName: 'monitor',
            status: 'completed',
            args: { command: 'npm run dev --watch' },
          },
          {
            callId: 'workflow-call',
            toolName: 'workflow',
            status: 'in_progress',
            args: {},
          },
        ],
      },
    ] satisfies Message[];

    expect(getTaskActivityKey(messages)).toBe(
      'shell-call:in_progress|agent-call:pending|nested-shell:completed|completed-shell:completed|promoted-shell:completed|monitor-call:completed|workflow-call:in_progress',
    );
  });

  it('does not regress a terminal monitor to a stale running snapshot', () => {
    const running: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    const cancelled: DaemonSessionMonitorTaskStatus = {
      ...running,
      status: 'cancelled',
      endTime: 6_000,
    };

    expect(mergeMonitorTaskSnapshot(cancelled, running)).toBe(cancelled);
    expect(mergeMonitorTaskSnapshot(running, cancelled)).toBe(cancelled);
  });

  it('keeps the legacy inline behavior when monitor correlation is unsupported', async () => {
    renderApp();
    await flush();

    expect(testState.latestMonitorDetailsOnOpen).toBeNull();
    expect(mockSessionActions.getTasks).not.toHaveBeenCalled();
  });

  it('opens environment information for /tasks without a dialog', async () => {
    const { container } = renderApp();
    await flush();
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(0);

    testState.prompt = '/tasks';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    expect(testState.latestTasksStatusProps).toBeNull();
    expect(mockSessionActions.getTasks).not.toHaveBeenCalled();
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(1);
  });

  it('does not show an attachment skeleton when the environment panel is unreachable', async () => {
    const { container } = renderApp({ header: { items: [] } });
    await flush();

    testState.prompt = '/tasks';
    await clickSubmit(container);
    await flush();

    expect(
      container.querySelector('[data-testid="environment-file-list-skeleton"]'),
    ).toBeNull();
  });

  it.each([
    { items: ['sources'] as const },
    { items: ['attachments'] as const },
    { items: ['sources', 'attachments'] as const },
  ])(
    'lists current-session attachments under Sources with $items',
    async ({ items }) => {
      mockConnection.capabilities.features = ['session_attachment_list'];
      mockSessionActions.listAttachments.mockResolvedValue([
        {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      ]);
      const { container } = renderApp({ environmentPanel: { items } });
      await flush();

      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle environment information"]',
          )
          ?.click();
      });
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      await flush();

      expect(mockSessionActions.listAttachments).toHaveBeenCalled();
      const panel = container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      );
      expect(panel?.textContent).toContain('Sources');
      expect(
        panel?.querySelectorAll('[data-testid="sources-section"]'),
      ).toHaveLength(1);
      expect(panel?.textContent).not.toContain('Attachments');
    },
  );

  it('refreshes the open source title and detail when its metadata changes', async () => {
    const { source, container, rerender } = await renderOpenSource();
    expect(
      container.querySelector('[role="tab"][title="Old source title"]'),
    ).not.toBeNull();
    mockSessionActions.listSources.mockResolvedValue({
      revision: 2,
      sources: [
        {
          ...source,
          title: 'New source title',
          description: 'Updated description',
        },
      ],
    });
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      sourcesVersion: 1,
    };
    rerender();
    await flush();
    expect(
      container.querySelector('[role="tab"][title="New source title"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('aside[aria-label="Right panel"]')?.textContent,
    ).toContain('Updated description');
    expect(container.textContent).not.toContain('Old source title');
  });

  it.each([
    { change: 'trust', background: false },
    { change: 'removal', background: false },
    { change: 'trust', background: true },
    { change: 'removal', background: true },
  ])(
    'prunes source tabs after $change and closes only an active source (background=$background)',
    async ({ change, background }) => {
      const { container, rerender } = await renderOpenSource();
      if (background) {
        await act(async () =>
          testState.latestChatEditorProps?.onAttachmentPreview?.({
            name: 'kept.txt',
            text: 'Keep open',
          }),
        );
      }
      if (change === 'trust') {
        mockWorkspace.capabilities = {
          ...mockWorkspace.capabilities,
          workspaces: [
            {
              id: 'primary',
              cwd: '/tmp/project',
              primary: true,
              trusted: false,
            },
          ],
        };
      } else {
        mockSessionActions.listSources.mockResolvedValue({
          revision: 2,
          sources: [],
        });
        testState.workspaceEventSignals = {
          ...testState.workspaceEventSignals,
          sourcesVersion: 1,
        };
      }
      rerender();
      await flush();
      expect(
        container.querySelector('[role="tab"][title="Old source title"]'),
      ).toBeNull();
      const panel = container.querySelector('aside[aria-label="Right panel"]');
      const stored = JSON.parse(
        localStorage.getItem('qwen-code-web-shell-right-panel-state') ?? '{}',
      )['/tmp/project\0session-1'];
      expect(stored.open).toBe(background);
      if (background) {
        expect(panel).not.toBeNull();
        expect(stored.activeTabId).toContain('kept.txt');
      } else {
        expect(panel).toBeNull();
        expect(stored.activeTabId).toBeNull();
      }
    },
  );

  it('opens URL sources without a workspace in a standalone session', async () => {
    mockConnection.workspaceCwd = undefined;
    mockConnection.sessionContext = { kind: 'standalone' };
    const { container } = await renderOpenSource();
    const link = container.querySelector<HTMLAnchorElement>(
      'aside[aria-label="Right panel"] a[href="https://example.com"]',
    );
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe('Open original');
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  it('keeps standalone workspace sources unavailable without reading files', async () => {
    mockConnection.workspaceCwd = undefined;
    mockConnection.sessionContext = { kind: 'standalone' };
    const { container } = await renderOpenSource({
      kind: 'file',
      workspaceCwd: '/tmp/project',
      locator: { type: 'workspace_file', workspacePath: 'secret.txt' },
    });
    expect(
      container.querySelector('aside[aria-label="Right panel"]')?.textContent,
    ).toContain('This reference is no longer available in this workspace.');
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not make an unsafe source URL clickable (standalone=%s)',
    async (standalone) => {
      if (standalone) {
        mockConnection.workspaceCwd = undefined;
        mockConnection.sessionContext = { kind: 'standalone' };
      }
      const { container } = await renderOpenSource({
        locator: { type: 'url', url: 'javascript:alert(1)' },
      });
      const panel = container.querySelector('aside[aria-label="Right panel"]');
      expect(panel?.textContent).toContain('javascript:alert(1)');
      expect(panel?.querySelector('a[href]')).toBeNull();
    },
  );

  it.each([true, false])(
    'keeps HTML source and ordinary attachment previews independent (source first=%s)',
    async (sourceFirst) => {
      mockConnection.capabilities.features = ['session_attachment_list'];
      mockSessionActions.listAttachments.mockResolvedValue([
        {
          type: 'resource',
          attachmentId: 'page.html',
          mimeType: 'text/html',
          size: 20,
        },
      ]);
      mockSessionActions.readAttachment.mockResolvedValue({
        data: btoa('<h1>Page</h1>'),
        mimeType: 'text/html',
      });
      const { container, unmount } = renderApp({
        environmentPanel: { items: ['sources'] },
      });
      await flush();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle environment information"]',
          )
          ?.click(),
      );
      await flush();
      const openSource = async () => {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        const button = container.querySelector<HTMLButtonElement>(
          '[data-testid="sources-section"] button[title="page.html"]',
        );
        expect(button).not.toBeNull();
        await act(async () => button!.click());
        await flush();
        expect(
          container.querySelector('button[aria-label="Preview"]'),
        ).toBeNull();
      };
      const openOrdinary = async () => {
        await act(async () =>
          testState.latestChatEditorProps?.onAttachmentPreview?.({
            name: 'page.html',
            attachmentId: 'page.html',
            mimeType: 'text/html',
          }),
        );
        await flush();
        expect(
          container.querySelector('button[aria-label="Preview"]'),
        ).not.toBeNull();
      };
      if (sourceFirst) {
        await openSource();
        await openOrdinary();
      } else {
        await openOrdinary();
        await openSource();
      }
      const stored = JSON.parse(
        localStorage.getItem('qwen-code-web-shell-right-panel-state') ?? '{}',
      )['/tmp/project\0session-1'];
      expect(stored.tabs).toHaveLength(2);
      expect(
        new Set(stored.tabs.map((tab: { id: string }) => tab.id)).size,
      ).toBe(2);
      await openSource();
      expect(container.querySelector('iframe')).toBeNull();
      await openOrdinary();
      expect(
        container.querySelectorAll('[role="tab"][title="page.html"]'),
      ).toHaveLength(2);
      unmount();
      const restored = renderApp();
      await flush();
      const tabs = restored.container.querySelectorAll<HTMLButtonElement>(
        '[role="tab"][title="page.html"]',
      );
      expect(tabs).toHaveLength(2);
      for (const [index, tab] of Array.from(tabs).entries()) {
        await act(async () => tab.click());
        await flush();
        expect(
          Boolean(
            restored.container.querySelector('button[aria-label="Preview"]'),
          ),
        ).toBe(!stored.tabs[index].sourcePreview);
        expect(restored.container.querySelector('iframe')).toBeNull();
      }
    },
  );

  it('opens historical HTML from Sources as text and retains that policy after reload', async () => {
    mockConnection.capabilities.features = ['session_attachment_list'];
    mockSessionActions.listAttachments.mockResolvedValue([
      {
        type: 'resource',
        attachmentId: 'historical.html',
        mimeType: 'text/html',
        size: 20,
      },
    ]);
    mockSessionActions.readAttachment.mockResolvedValue({
      data: btoa('<h1>Source only</h1>'),
      mimeType: 'text/html',
    });
    const first = renderApp({ environmentPanel: { items: ['sources'] } });
    await flush();
    act(() =>
      first.container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click(),
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    const row = first.container.querySelector<HTMLButtonElement>(
      '[data-testid="sources-section"] button[title="historical.html"]',
    );
    expect(row).not.toBeNull();
    await act(async () => row?.click());
    await flush();
    const stored = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1'];
    expect(stored?.tabs).toEqual([
      expect.objectContaining({
        kind: 'file',
        attachmentId: 'historical.html',
        sourcePreview: true,
      }),
    ]);
    expect(
      first.container.querySelector('button[aria-label="Preview"]'),
    ).toBeNull();
    expect(first.container.querySelector('iframe')).toBeNull();
    act(() => first.unmount());
    const second = renderApp();
    await flush();
    expect(mockSessionActions.readAttachment).toHaveBeenCalledTimes(2);
    expect(
      second.container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(
      second.container.querySelector('button[aria-label="Preview"]'),
    ).toBeNull();
    expect(second.container.querySelector('iframe')).toBeNull();
  });

  it('shows attachment listing failures in Sources with a working retry', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_attachment_list'];
    mockSessionActions.listAttachments.mockRejectedValue(
      new Error('Listing unavailable'),
    );
    const { container } = renderApp({
      environmentPanel: { items: ['sources'] },
    });
    await flush();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click(),
    );
    for (const delay of [0, 1_000, 0, 1_000, 0]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(mockSessionActions.listAttachments).toHaveBeenCalledTimes(3);
    const alert = container.querySelector(
      '[data-testid="sources-section"] [role="alert"]',
    );
    expect(alert?.textContent).toContain('Listing unavailable');
    mockSessionActions.listAttachments.mockResolvedValue([
      {
        type: 'resource',
        attachmentId: 'recovered.txt',
        mimeType: 'text/plain',
        size: 2,
      },
    ]);
    act(() => alert?.querySelector<HTMLButtonElement>('button')?.click());
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(container.textContent).toContain('recovered.txt');
    expect(
      container.querySelector('[data-testid="sources-section"] [role="alert"]'),
    ).toBeNull();
  });

  it('clears an attachment failure alert when the daemon goes unavailable', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_attachment_list'];
    mockSessionActions.listAttachments.mockRejectedValue(
      new TypeError('Failed to fetch'),
    );
    const { server, availability } = offlineDaemon();
    try {
      const { container } = renderApp(
        { environmentPanel: { items: ['sources'] } },
        undefined,
        false,
        false,
        availability,
      );
      await flush();
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle environment information"]',
          )
          ?.click(),
      );
      for (const delay of [0, 1_000, 0, 1_000, 0]) {
        await act(async () => vi.advanceTimersByTimeAsync(delay));
      }
      expect(
        container.querySelector(
          '[data-testid="sources-section"] [role="alert"]',
        ),
      ).not.toBeNull();
      server.healthy = false;
      await act(async () => availability.check(true));
      await flush();
      expect(
        container.querySelector(
          '[data-testid="sources-section"] [role="alert"]',
        ),
      ).toBeNull();
    } finally {
      availability.dispose();
      vi.useRealTimers();
    }
  });

  it('retries a failed first attachment listing without flashing empty', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = ['session_attachment_list'];
    mockSessionActions.listAttachments
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce([
        {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      ]);
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await act(async () => vi.advanceTimersByTimeAsync(0));

    expect(
      container.querySelector('[data-testid="environment-file-list-skeleton"]'),
    ).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await flush();

    expect(mockSessionActions.listAttachments).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('notes.txt');
  });

  it('ignores an environment image result after switching sessions', async () => {
    mockConnection.capabilities.features = ['session_attachment_list'];
    mockSessionActions.listAttachments.mockResolvedValue([
      {
        type: 'image',
        attachmentId: 'photo.png',
        mimeType: 'image/png',
        size: 3,
      },
    ]);
    const image = deferred<{ data: string; mimeType: string }>();
    mockSessionActions.readAttachment.mockReturnValueOnce(image.promise);
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    const imageRow = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('photo.png'),
    );
    expect(imageRow).toBeDefined();
    act(() => imageRow!.click());

    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    await act(async () => {
      image.resolve({ data: 'AQID', mimeType: 'image/png' });
      await image.promise;
    });

    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('waits for reconnection before listing attachments', async () => {
    mockConnection.capabilities.features = ['session_attachment_list'];
    mockConnection.status = 'disconnected';
    mockSessionActions.listAttachments.mockResolvedValue([]);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    expect(mockSessionActions.listAttachments).not.toHaveBeenCalled();

    mockConnection.status = 'connected';
    rerender();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(mockSessionActions.listAttachments).toHaveBeenCalledOnce();
  });

  it('keeps attachments visible during later refreshes', async () => {
    mockConnection.capabilities.features = ['session_attachment_list'];
    vi.useFakeTimers();
    const initial = deferred<DaemonSessionAttachmentReference[]>();
    const refresh = deferred<DaemonSessionAttachmentReference[]>();
    mockSessionActions.listAttachments
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refresh.promise);
    const { container } = renderApp();
    await flush();

    const toggle = () =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    act(toggle);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      container.querySelector('[data-testid="environment-file-list-skeleton"]'),
    ).not.toBeNull();

    await act(async () => {
      initial.resolve([
        {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      ]);
      await initial.promise;
    });
    expect(container.textContent).toContain('notes.txt');

    act(toggle);
    await flush();
    act(toggle);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(mockSessionActions.listAttachments).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('notes.txt');
    expect(
      container.querySelector('[data-testid="environment-file-list-skeleton"]'),
    ).toBeNull();

    await act(async () => {
      refresh.resolve([]);
      await refresh.promise;
    });
  });

  it('does not replace a fresh attachment listing with a stale response', async () => {
    mockConnection.capabilities.features = ['session_attachment_list'];
    vi.useFakeTimers();
    const stale = deferred<DaemonSessionAttachmentReference[]>();
    const fresh = deferred<DaemonSessionAttachmentReference[]>();
    mockSessionActions.listAttachments
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await act(async () => vi.advanceTimersByTimeAsync(0));

    mockConnection.capabilities = { ...mockConnection.capabilities };
    rerender();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    await act(async () => {
      fresh.resolve([
        {
          type: 'resource',
          attachmentId: 'new.txt',
          mimeType: 'text/plain',
          size: 3,
        },
      ]);
      await fresh.promise;
    });
    await act(async () => {
      stale.resolve([
        {
          type: 'resource',
          attachmentId: 'old.txt',
          mimeType: 'text/plain',
          size: 3,
        },
      ]);
      await stale.promise;
    });

    expect(container.textContent).toContain('new.txt');
    expect(container.textContent).not.toContain('old.txt');
  });

  it('reuses attachments when returning to a loaded session', async () => {
    mockConnection.capabilities.features = ['session_attachment_list'];
    vi.useFakeTimers();
    window.localStorage.setItem(
      'qwen-code-web-shell-environment-panel-open',
      JSON.stringify({
        '/tmp/project\0session-1': true,
        '/tmp/project\0session-2': true,
      }),
    );
    const sessionARefresh = deferred<DaemonSessionAttachmentReference[]>();
    mockSessionActions.listAttachments
      .mockResolvedValueOnce([
        {
          type: 'resource',
          attachmentId: 'session-a.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      ])
      .mockResolvedValueOnce([
        {
          type: 'resource',
          attachmentId: 'session-b.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      ])
      .mockReturnValueOnce(sessionARefresh.promise);
    const { container, rerender } = renderApp();
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain('session-a.txt');

    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(container.textContent).toContain('session-b.txt');

    mockConnection.sessionId = 'session-1';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(container.textContent).toContain('session-a.txt');
    expect(
      container.querySelector('[data-testid="environment-file-list-skeleton"]'),
    ).toBeNull();

    await act(async () => {
      sessionARefresh.resolve([]);
      await sessionARefresh.promise;
    });
  });

  it('loads persisted subagents when the environment panel opens', async () => {
    mockConnection.capabilities.features = ['session_agents'];
    mockConnection.loadingTranscript = true;
    mockWorkspace.client.sessionAgents.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 2_000,
      tasks: [
        {
          kind: 'agent',
          id: 'stored-agent',
          label: 'reviewer: inspect history',
          description: 'inspect history',
          status: 'completed',
          startTime: 1_000,
          endTime: 2_000,
          runtimeMs: 1_000,
          subagentType: 'reviewer',
          isBackgrounded: true,
        },
      ],
    });
    const { container, rerender } = renderApp();
    await flush();
    expect(mockWorkspace.client.sessionAgents).not.toHaveBeenCalled();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    expect(mockWorkspace.client.sessionAgents).not.toHaveBeenCalled();

    mockConnection.loadingTranscript = false;
    rerender();
    await flush();

    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledWith(
      'session-1',
      undefined,
      expect.any(AbortSignal),
    );
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      ).some((button) => button.textContent?.includes('Subagents')),
    ).toBe(true);
  });

  it('does not expose cached subagents after capability or session changes', async () => {
    mockConnection.capabilities.features = ['session_agents'];
    mockWorkspace.client.sessionAgents.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 2_000,
      tasks: [
        {
          kind: 'agent',
          id: 'stored-agent',
          label: 'reviewer: inspect history',
          description: 'inspect history',
          status: 'completed',
          startTime: 1_000,
          endTime: 2_000,
          runtimeMs: 1_000,
          subagentType: 'reviewer',
          isBackgrounded: true,
        },
      ],
    });
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    expect(container.textContent).toContain('inspect history');

    mockConnection.capabilities.features = [];
    rerender();
    await flush();

    expect(container.textContent).not.toContain('inspect history');

    mockConnection.capabilities.features = ['session_agents'];
    rerender();
    await flush();
    expect(container.textContent).toContain('inspect history');

    const sessionB =
      deferred<
        Awaited<ReturnType<typeof mockWorkspace.client.sessionAgents>>
      >();
    mockWorkspace.client.sessionAgents.mockReturnValueOnce(sessionB.promise);
    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    rerender();
    await flush();

    expect(container.textContent).not.toContain('inspect history');
    await act(async () => {
      sessionB.resolve({
        v: 1,
        sessionId: 'session-2',
        tasks: [],
      });
      await sessionB.promise;
    });
  });

  it('retries persisted subagents after a transient failure', async () => {
    mockConnection.capabilities.features = ['session_agents'];
    vi.useFakeTimers();
    mockWorkspace.client.sessionAgents
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue({
        v: 1,
        sessionId: 'session-1',
        tasks: [],
      });
    const { container } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledTimes(2);
  });

  it('keeps polling while a persisted subagent is paused', async () => {
    mockConnection.capabilities.features = ['session_agents'];
    vi.useFakeTimers();
    mockWorkspace.client.sessionAgents.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Paused agent',
          description: 'Waiting to resume',
          status: 'paused',
          startTime: 1_000,
          runtimeMs: 500,
          isBackgrounded: true,
        },
      ],
    });
    const { container } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledTimes(2);
  });

  it('stops polling when persisted subagents are complete', async () => {
    mockConnection.capabilities.features = ['session_agents'];
    vi.useFakeTimers();
    mockWorkspace.client.sessionAgents.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Completed agent',
          status: 'completed',
          startTime: 1_000,
          endTime: 2_000,
          runtimeMs: 1_000,
          isBackgrounded: true,
        },
      ],
    });
    const { container } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledOnce();
  });

  it('backs off repeated subagent refresh failures without repeated warnings', async () => {
    mockConnection.capabilities.features = ['session_agents'];
    vi.useFakeTimers();
    mockWorkspace.client.sessionAgents.mockRejectedValue(
      new Error('persistent failure'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { container } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    await act(async () => vi.advanceTimersByTimeAsync(12_000));

    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('refreshes artifacts when the environment panel opens', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const { container } = renderApp();
    await flush();
    expect(mockSessionActions.loadArtifacts).toHaveBeenCalledTimes(1);
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(0);

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    await flush();

    expect(mockSessionActions.loadArtifacts).toHaveBeenCalledTimes(2);
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(1);
  });

  it('shows the header artifacts entry with the session count and opens the right panel artifacts list', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const makeArtifact = (id: string): DaemonSessionArtifact => ({
      id,
      kind: 'html',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      title: id,
      workspacePath: `${id}.html`,
      clientRetained: false,
      createdAt: '2026-09-07T00:00:00.000Z',
      updatedAt: '2026-09-07T00:00:00.000Z',
    });
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [makeArtifact('report'), makeArtifact('chart')],
    });
    const { container } = renderApp();
    await flush();

    const entry = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-artifacts-entry]',
      );
    expect(entry()).not.toBeNull();
    expect(entry()!.getAttribute('aria-label')).toBe('Artifacts (2)');
    expect(entry()!.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      entry()!.click();
    });
    await flush();
    // The entry opens the right panel's artifacts list tab, not the
    // environment panel.
    const list = container.querySelector('[data-testid="artifacts-list"]');
    expect(list).not.toBeNull();
    expect(list?.textContent).toContain('report.html');
    expect(list?.textContent).toContain('chart.html');
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();
    expect(entry()!.getAttribute('aria-pressed')).toBe('true');

    // A second click toggles the right panel closed.
    await act(async () => {
      entry()!.click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list"]'),
    ).toBeNull();
    expect(entry()!.getAttribute('aria-pressed')).toBe('false');

    // A third click reopens through the upsert branch (the tab already exists):
    // exactly one artifacts tab, not a second appended duplicate.
    await act(async () => {
      entry()!.click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list"]'),
    ).not.toBeNull();
    expect(entry()!.getAttribute('aria-pressed')).toBe('true');
    expect(
      container.querySelectorAll('[role="tab"][title="Artifacts"]'),
    ).toHaveLength(1);
  });

  it('opens an artifact preview tab when a row in the artifacts list is clicked', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        {
          id: 'report',
          kind: 'html',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'report',
          workspacePath: 'report.html',
          clientRetained: false,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
      ],
    });
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')!
        .click();
    });
    await flush();
    const row = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="artifacts-list"] button',
      ),
    ).find((button) => button.textContent?.includes('report.html'));
    expect(row).toBeTruthy();
    await act(async () => {
      row!.click();
    });
    await flush();
    // The row click reaches the real preview opener: the artifacts list is
    // replaced by the clicked artifact's preview tab. The row and the tab carry
    // the same title, so only a role="tab"-qualified selector tells them apart;
    // with onOpenArtifact unwired the list would stay mounted and this fails.
    expect(
      container.querySelector('[data-testid="artifacts-list"]'),
    ).toBeNull();
    expect(
      container.querySelector('[role="tab"][title="report.html"]'),
    ).not.toBeNull();
  });

  it('restores a persisted artifacts tab without re-clicking the entry', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        {
          id: 'report',
          kind: 'html',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'report',
          workspacePath: 'report.html',
          clientRetained: false,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
      ],
    });
    // Seed a persisted artifacts tab (parse + restore arm), independent of the
    // serialize path: the app must reopen the list on load without a click.
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'artifacts:session-1',
          tabs: [
            {
              id: 'artifacts:session-1',
              kind: 'artifacts',
              title: 'Artifacts',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector('[data-testid="artifacts-list"]'),
      ).not.toBeNull();
    });
    expect(
      container.querySelector('[data-testid="artifacts-list"]')?.textContent,
    ).toContain('report.html');
  });

  it('keeps a pressed close affordance for a restored zero-artifact artifacts tab', async () => {
    // App-layer witness for the artifactsTabActive join: with an empty live
    // list the count term is 0, so only (rightPanelOpen && artifactsTabActive)
    // keeps the entry visible. The restore arm reopens the persisted tab while
    // artifacts is still [] (cold load, or artifacts since deleted); the entry
    // is then the header's only close affordance. Mutating artifactsTabActive
    // to false or a wrong id prefix reddens this case.
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'artifacts:session-1',
          tabs: [
            {
              id: 'artifacts:session-1',
              kind: 'artifacts',
              title: 'Artifacts',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await vi.waitFor(async () => {
      await flush();
      const entry = container.querySelector('[data-web-shell-artifacts-entry]');
      expect(entry).not.toBeNull();
      expect(entry!.getAttribute('aria-pressed')).toBe('true');
    });
    expect(
      container.querySelector('[data-testid="artifacts-list-empty"]'),
    ).not.toBeNull();
    // One click closes the panel. With the count still 0 and the panel closed,
    // the entry's render condition no longer holds, so it hides entirely rather
    // than lingering as a pressed-false zero entry.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')
        ?.click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list-empty"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-artifacts-entry]'),
    ).toBeNull();
  });

  it('does not show the artifacts entry for an unrelated restored tab at zero artifacts', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review:stored',
          tabs: [
            { id: 'review:stored', kind: 'review', title: 'Stored review' },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await flush();
    await flush();
    expect(
      container.querySelector('[role="tab"][title="Stored review"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-artifacts-entry]'),
    ).toBeNull();
  });

  it('does not show the artifacts entry for an inactive artifacts tab at zero artifacts', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review:stored',
          tabs: [
            {
              id: 'artifacts:session-1',
              kind: 'artifacts',
              title: 'Artifacts',
              sessionId: 'session-1',
            },
            { id: 'review:stored', kind: 'review', title: 'Stored review' },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector('[role="tab"][title="Stored review"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[role="tab"][title="Artifacts"]'),
      ).not.toBeNull();
    });
    expect(
      container.querySelector('[data-web-shell-artifacts-entry]'),
    ).toBeNull();
  });

  it('does not restore a persisted artifacts tab when the host hides the artifacts entry', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    // A non-empty list: if the guard were absent the restored tab would render
    // artifacts-list, so asserting every list state absent pins the guard.
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        {
          id: 'report',
          kind: 'html',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'report',
          workspacePath: 'report.html',
          clientRetained: false,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
      ],
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'artifacts:session-1',
          tabs: [
            {
              id: 'artifacts:session-1',
              kind: 'artifacts',
              title: 'Artifacts',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );
    const { container } = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    await flush();
    await flush();
    expect(
      container.querySelector('[data-web-shell-artifacts-entry]'),
    ).toBeNull();
    for (const testId of [
      'artifacts-list',
      'artifacts-list-empty',
      'artifacts-list-skeleton',
    ]) {
      expect(container.querySelector(`[data-testid="${testId}"]`)).toBeNull();
    }
    expect(
      container.querySelector('[role="tab"][title="Artifacts"]'),
    ).toBeNull();
  });

  it('hides the header artifacts entry when the session has no artifacts', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({ artifacts: [] });
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-web-shell-artifacts-entry]'),
    ).toBeNull();
  });

  it('shows the header artifacts entry from the click-time hint before the load lands', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const makeArtifact = (id: string): DaemonSessionArtifact => ({
      id,
      kind: 'html',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      title: id,
      workspacePath: `${id}.html`,
      clientRetained: false,
      createdAt: '2026-09-07T00:00:00.000Z',
      updatedAt: '2026-09-07T00:00:00.000Z',
    });
    // The gated fetch stays pending: no authoritative data exists yet, so
    // the keyed click-time hint from the session-list summary must surface.
    const pending = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    mockSessionActions.loadArtifacts.mockReturnValue(pending.promise);
    mockConnection.artifactCountHint = 3;
    mockConnection.artifactCountHintSessionId = mockConnection.sessionId;
    try {
      const { container } = renderApp();
      await flush();

      const entry = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-artifacts-entry]',
      );
      expect(entry).not.toBeNull();
      expect(entry!.getAttribute('aria-label')).toBe('Artifacts (3)');

      // The authoritative list supersedes the hint once it lands.
      await act(async () => {
        pending.resolve({ artifacts: [makeArtifact('report')] });
        await pending.promise;
      });
      await flush();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')
          ?.getAttribute('aria-label'),
      ).toBe('Artifacts (1)');
    } finally {
      mockConnection.artifactCountHint = undefined;
      mockConnection.artifactCountHintSessionId = undefined;
    }
  });

  it('withholds the click-time hint keyed to another session', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const pending = deferred<{ artifacts: DaemonSessionArtifact[] }>();
    mockSessionActions.loadArtifacts.mockReturnValue(pending.promise);
    mockConnection.artifactCountHint = 3;
    mockConnection.artifactCountHintSessionId = `${mockConnection.sessionId}-other`;
    try {
      const { container } = renderApp();
      await flush();

      expect(
        container.querySelector('[data-web-shell-artifacts-entry]'),
      ).toBeNull();
    } finally {
      mockConnection.artifactCountHint = undefined;
      mockConnection.artifactCountHintSessionId = undefined;
    }
  });

  it('forwards the clicked session artifact count into loadSession options', async () => {
    // Pins the sidebar → App → loadSession wiring: the count the sidebar
    // row carries must reach the action options, or the hint never lands
    // on the connection and the entry reverts to load-response timing.
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-session-with-count"]',
        )
        ?.click();
    });
    await flush();

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ artifactCountHint: 3 }),
    );
  });

  it('exposes the artifact count and opener to a custom chat header', async () => {
    const t = getTranslator('en');
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        {
          id: 'report',
          kind: 'html',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'report',
          workspacePath: 'report.html',
          clientRetained: false,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
      ],
    });
    const renderChatHeader = vi.fn(
      ({ artifactCount, onOpenArtifacts }: ChatHeaderRenderInfo) => (
        <button type="button" onClick={onOpenArtifacts}>
          Custom artifacts {artifactCount}
        </button>
      ),
    );
    const { container } = renderApp({ renderChatHeader });
    await flush();

    expect(renderChatHeader).toHaveBeenCalledWith(
      expect.objectContaining({
        artifactCount: 1,
        onOpenArtifacts: expect.any(Function),
      }),
    );
    const openEntry = () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Custom artifacts 1')!
        .click();
    await act(async () => {
      openEntry();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector('[data-testid="artifacts-list"]'),
      ).not.toBeNull();
    });
    // The entry targets the right panel's artifacts list tab, not the
    // environment panel.
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();

    // The artifacts tab serializes into the persisted right-panel state with
    // the exact shape parsePersistedArtifactPanelTab accepts: a string id and
    // title (the common gate) plus kind and sessionId. A kind-only assertion
    // would stay green for a serialize arm that dropped id/title, yet the tab
    // would vanish on every reload; pin the fields the restore arm reads.
    await vi.waitFor(async () => {
      await flush();
      const rawState = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      ) as Record<
        string,
        {
          activeTabId?: string;
          tabs?: Array<{
            id?: string;
            kind?: string;
            title?: string;
            sessionId?: string;
          }>;
        }
      >;
      const entry = Object.values(rawState).find((candidate) =>
        candidate.tabs?.some((tab) => tab.kind === 'artifacts'),
      );
      const tab = entry?.tabs?.find((item) => item.kind === 'artifacts');
      expect(tab).toBeDefined();
      expect(tab!.id).toBe('artifacts:session-1');
      expect(tab!.title).toBe(t('environment.artifacts'));
      expect(tab!.sessionId).toBe('session-1');
      expect(entry!.activeTabId).toBe('artifacts:session-1');
    });

    // A second click toggles the right panel closed.
    await act(async () => {
      openEntry();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list"]'),
    ).toBeNull();
  });

  it('publishes the artifact count independent of the environment panel artifacts section', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        {
          id: 'report',
          kind: 'html',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'report',
          workspacePath: 'report.html',
          clientRetained: false,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
      ],
    });
    const renderChatHeader = vi.fn(() => null);
    renderApp({
      renderChatHeader,
      environmentPanel: { items: ['environment'] },
    });
    await flush();

    // The entry opens the right panel's artifacts list tab, so the count is
    // published even when the environment panel has no artifacts section.
    const info = renderChatHeader.mock.lastCall?.[0];
    expect(info?.artifactCount).toBe(1);
    expect(info?.onOpenArtifacts).toEqual(expect.any(Function));
  });

  it('persists the environment panel open state across reloads', async () => {
    const first = renderApp();
    await flush();
    act(() => {
      first.container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    const persisted = JSON.parse(
      window.localStorage.getItem(
        'qwen-code-web-shell-environment-panel-open',
      ) ?? '{}',
    );
    expect(persisted.v).toBe(1);
    expect(persisted['/tmp/project\0session-1']).toBe(true);
    act(() => first.unmount());

    const second = renderApp();
    await flush();
    expect(
      second.container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
  });

  it('keeps the environment preference when layout temporarily hides it', async () => {
    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
      testState.latestChatEditorProps?.onChatWidthModeChange?.('wide');
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem(
          'qwen-code-web-shell-environment-panel-open',
        ) ?? '{}',
      )['/tmp/project\0session-1'],
    ).toBe(true);
  });

  it('retains at most twenty environment panel session states', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-environment-panel-open',
      JSON.stringify({
        v: 1,
        ...Object.fromEntries(
          Array.from({ length: 21 }, (_, index) => [
            `/tmp/project\0old-${index}`,
            true,
          ]),
        ),
      }),
    );
    const { container } = renderApp();
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });

    const persisted = JSON.parse(
      window.localStorage.getItem(
        'qwen-code-web-shell-environment-panel-open',
      ) ?? '{}',
    );
    expect(Object.keys(persisted).filter((key) => key !== 'v')).toHaveLength(
      20,
    );
    expect(persisted['/tmp/project\0session-1']).toBe(true);
  });

  it('does not copy the environment panel state across sessions', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-environment-panel-open',
      JSON.stringify({
        '/tmp/project\0session-1': true,
        '/tmp/project\0session-2': false,
      }),
    );
    const { container, rerender } = renderApp();
    await flush();
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();

    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem(
          'qwen-code-web-shell-environment-panel-open',
        ) ?? '{}',
      )['/tmp/project\0session-2'],
    ).toBe(false);
  });

  it('persists the right panel open state across reloads', async () => {
    const first = renderApp();
    await flush();
    await act(async () => {
      first.container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(persisted.v).toBe(1);
    expect(persisted['/tmp/project\0session-1']?.open).toBe(true);
    act(() => first.unmount());

    const second = renderApp();
    await flush();
    expect(
      second.container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
  });

  it('shows the tool calls entry only when the host opts in', async () => {
    const { rerender } = renderApp();
    await flush();
    expect(testState.openTurnCalls).toBeUndefined();

    rerender({ showToolCalls: true });
    await flush();
    expect(testState.openTurnCalls).toBeTypeOf('function');

    rerender({ showToolCalls: false });
    await flush();
    expect(testState.openTurnCalls).toBeUndefined();
  });

  it('persists the selected turn calls record across reloads without leaking it to another session', async () => {
    mockWorkspace.client.getSessionTurnIndexPage.mockResolvedValue({
      snapshot: 'snapshot',
      start: 0,
      totalTurns: 2,
      turns: [
        {
          ordinal: 1,
          turnId: 'older-record',
          promptId: 'older-prompt',
          kind: 'prompt',
          label: 'Older prompt',
        },
        {
          ordinal: 2,
          turnId: 'selected-record',
          promptId: 'selected-prompt',
          kind: 'prompt',
          label: 'Selected prompt label',
        },
      ],
    });
    testState.turnChoices = (
      await mockWorkspace.client.getSessionTurnIndexPage('session-1', {})
    ).turns.map((turn, ordinal) => ({ ...turn, ordinal }));
    mockWorkspace.client.getSessionToolCalls.mockImplementation(
      (_sessionId: string, turnId: string) =>
        Promise.resolve({
          v: 1,
          sessionId: 'session-1',
          turnId,
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'Selected historical turn' },
                _meta: {
                  qwenTranscript: { sourceRecordIds: [turnId] },
                  'qwen.session.recordId': turnId,
                },
              },
            },
          ],
        }),
    );
    const first = renderApp({ showToolCalls: true });
    await flush();
    expect(testState.openTurnCalls).toBeTypeOf('function');
    act(() =>
      testState.openTurnCalls?.('history-page-1:user-1', 'older-record'),
    );
    await flush();
    const promptTrigger = first.container.querySelector<HTMLButtonElement>(
      '[aria-label="Prompt"]',
    )!;
    await act(async () => promptTrigger.click());
    const selectedOption = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((option) => option.textContent === 'Selected prompt label')!;
    expect(selectedOption).toBeDefined();
    await act(async () => selectedOption.click());
    await flush();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1'];
    expect(persisted).toMatchObject({
      open: true,
      activeTabId: 'turn_calls',
      tabs: [
        {
          kind: 'turn_calls',
          recordId: 'selected-record',
          promptId: 'selected-prompt',
        },
      ],
    });
    expect(persisted.tabs).toHaveLength(1);
    expect(persisted.tabs[0]).not.toHaveProperty('promptLabel');
    act(() => first.unmount());
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        v: 1,
        ['/tmp/project\0session-1']: {
          ...persisted,
          tabs: [
            {
              ...persisted.tabs[0],
              title: 'Turn calls',
              promptLabel: 'Outdated persisted prompt label',
            },
          ],
        },
      }),
    );
    mockWorkspace.client.getSessionToolCalls.mockClear();

    const restored = renderApp({ showToolCalls: true });
    await flush();
    await flush();
    expect(
      restored.container.querySelector('button[title="Tool calls"]'),
    ).not.toBeNull();
    expect(mockWorkspace.client.getSessionToolCalls).toHaveBeenCalledWith(
      'session-1',
      'selected-record',
    );

    expect(
      restored.container.querySelector('[aria-label="Prompt"]')?.textContent,
    ).toBe('Selected prompt label');
    mockWorkspace.client.getSessionToolCalls.mockClear();
    mockConnection.sessionId = 'session-2';
    restored.rerender();
    await flush();
    await flush();
    expect(
      restored.container.querySelector('button[title="Tool calls"]'),
    ).toBeNull();
    expect(mockWorkspace.client.getSessionToolCalls).not.toHaveBeenCalledWith(
      'session-2',
      'selected-record',
    );

    mockConnection.sessionId = 'session-1';
    restored.rerender();
    await flush();
    await flush();
    expect(
      restored.container.querySelector('button[title="Tool calls"]'),
    ).not.toBeNull();
    expect(mockWorkspace.client.getSessionToolCalls).toHaveBeenCalledWith(
      'session-1',
      'selected-record',
    );
  });

  it('keeps tool calls before its file and agent detail tabs when another prompt is opened', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: 'File content',
      truncated: false,
    });
    mockWorkspace.client.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent-session',
      status: 'completed',
    });
    mockWorkspace.client.getSessionToolCalls.mockImplementation(
      (_sessionId: string, turnId: string) =>
        Promise.resolve({
          sessionId: 'session-1',
          turnId,
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'Selected prompt' },
                _meta: { qwenTranscript: { sourceRecordIds: [turnId] } },
              },
            },
          ],
        }),
    );
    testState.blocks = [
      {
        id: 'user-1',
        kind: 'user',
        text: 'Inspect files',
        sourceRecordIds: ['record-1'],
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
      {
        id: 'file-call',
        kind: 'tool',
        toolCallId: 'file-call',
        toolName: 'read_file',
        title: '',
        status: 'completed',
        preview: {},
        rawInput: { file_path: '/tmp/project/notes.txt' },
        createdAt: 2,
        updatedAt: 3,
        clientReceivedAt: 2,
      },
      {
        id: 'agent-call',
        kind: 'tool',
        toolCallId: 'agent-call',
        toolName: 'agent',
        title: '',
        status: 'completed',
        preview: {},
        rawInput: {
          description: 'Inspect agent details',
          subagent_type: 'Explore',
        },
        rawOutput: { type: 'task_execution', executionId: 'agent-execution' },
        subagentSessionReady: true,
        createdAt: 4,
        updatedAt: 5,
        clientReceivedAt: 4,
      },
    ];
    const { container } = renderApp({ showToolCalls: true });
    await flush();
    await act(async () => testState.openTurnCalls?.('user-1', 'record-1'));
    await flush();
    const fileButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="View file"]',
    );
    expect(fileButton).not.toBeNull();
    await act(async () => fileButton!.click());
    await flush();
    const tabTitles = () =>
      [
        ...container.querySelectorAll(
          'aside[aria-label="Right panel"] [role="tab"]',
        ),
      ].map((tab) => tab.getAttribute('title'));
    expect(tabTitles()).toEqual(['Tool calls', 'notes.txt']);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[title="Tool calls"]')!
        .click(),
    );
    const agentButton = [
      ...container.querySelectorAll<HTMLLIElement>(
        '[data-web-shell-turn-calls] > li',
      ),
    ]
      .find((row) => row.textContent?.includes('Inspect agent details'))
      ?.querySelector<HTMLButtonElement>('button');
    expect(agentButton).not.toBeNull();
    await act(async () => agentButton!.click());
    await flush();
    expect(tabTitles()).toHaveLength(3);
    expect(tabTitles().slice(0, 2)).toEqual(['Tool calls', 'notes.txt']);
    const childTitles = tabTitles().slice(1);
    expect(mockWorkspace.client.resolveSubagentSession).toHaveBeenCalledWith(
      'session-1',
      'agent-call',
    );
    await act(async () =>
      testState.openTurnCalls?.(
        'other-turn',
        'other-record',
        'other-prompt',
        'Other prompt',
      ),
    );
    await flush();
    expect(tabTitles()).toEqual(['Tool calls', ...childTitles]);
    expect(container.querySelector('[aria-label="Prompt"]')?.textContent).toBe(
      'Other prompt',
    );
  });

  it.each(['running', 'settled'] as const)(
    'persists sender tool calls opened while %s without an echoed user identity',
    async (phase) => {
      testState.blocks = [
        {
          id: 'sender-user',
          kind: 'user',
          text: 'Sender prompt',
          createdAt: 100,
          updatedAt: 100,
          clientReceivedAt: 100,
        },
      ];
      const entry = {
        ordinal: 0,
        turnId: 'sender-record',
        promptId: 'sender-prompt',
        kind: 'prompt' as const,
        label: 'Sender prompt',
      };
      const settle = () => {
        testState.promptStatus = 'idle';
        testState.provisionalTurns = [];
        testState.turnChoices = [entry];
        testState.turnLocations.set(entry.turnId, {
          turnId: entry.turnId,
          blockId: 'sender-user',
          view: 'live',
        });
      };
      if (phase === 'running') {
        testState.promptStatus = 'running';
        testState.provisionalTurns = [
          {
            provisionalId: 'live:sender-prompt',
            promptId: entry.promptId,
            blockId: 'sender-user',
            label: entry.label,
          },
        ];
      } else settle();
      mockWorkspace.client.getSessionToolCalls.mockResolvedValue({
        v: 1,
        sessionId: 'session-1',
        turnId: entry.turnId,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: entry.label },
              _meta: { qwenTranscript: { sourceRecordIds: [entry.turnId] } },
            },
          },
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'tool_call',
              toolCallId: 'sender-call',
              title: 'run_shell_command',
              status: 'completed',
              rawInput: { command: 'printf sender' },
              rawOutput: 'sender',
              _meta: { toolName: 'run_shell_command' },
            },
          },
        ],
      });
      const first = renderApp({ showToolCalls: true });
      await flush();
      act(() => testState.openTurnCalls?.('sender-user'));
      await flush();
      const persisted = JSON.parse(
        localStorage.getItem('qwen-code-web-shell-right-panel-state') ?? '{}',
      )['/tmp/project\0session-1'];
      expect(persisted.tabs).toEqual([
        expect.objectContaining({
          kind: 'turn_calls',
          ...(phase === 'running'
            ? { promptId: entry.promptId }
            : { recordId: entry.turnId }),
        }),
      ]);
      await act(async () =>
        first.container
          .querySelector<HTMLButtonElement>('[aria-label="Prompt"]')!
          .click(),
      );
      expect(
        document.body.querySelector('[role="option"][aria-selected="true"]')
          ?.textContent,
      ).toBe(entry.label);
      await act(async () =>
        first.container
          .querySelector<HTMLButtonElement>('[aria-label="Prompt"]')!
          .click(),
      );
      if (phase === 'running') {
        expect(mockWorkspace.client.getSessionToolCalls).not.toHaveBeenCalled();
        settle();
        first.rerender();
        await flush();
        await flush();
      }
      expect(
        mockWorkspace.client.getSessionToolCalls,
      ).toHaveBeenCalledExactlyOnceWith('session-1', entry.turnId);
      expect(first.container.textContent).toContain('printf sender');
      act(() => first.unmount());
      testState.blocks = [];
      testState.turnLocations.clear();
      mockWorkspace.client.getSessionToolCalls.mockClear();
      const restored = renderApp({ showToolCalls: true });
      await flush();
      await flush();
      expect(
        restored.container.querySelector('button[title="Tool calls"]'),
      ).not.toBeNull();
      expect(restored.container.textContent).toContain('printf sender');
      expect(
        mockWorkspace.client.getSessionToolCalls,
      ).toHaveBeenCalledExactlyOnceWith('session-1', entry.turnId);
    },
  );

  it('restores live turn calls by prompt identity before its record arrives', async () => {
    const user = {
      id: 'user-1',
      promptId: 'prompt-1',
      kind: 'user',
      text: 'Live prompt',
      createdAt: 100,
      updatedAt: 100,
      clientReceivedAt: 100,
    };
    testState.blocks = [user];
    const first = renderApp({ showToolCalls: true });
    await flush();
    act(() => testState.openTurnCalls?.('user-1'));
    await flush();
    const persistedTabs = () =>
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1'].tabs;
    expect(persistedTabs()).toEqual([
      expect.objectContaining({ kind: 'turn_calls', promptId: 'prompt-1' }),
    ]);
    act(() => first.unmount());
    testState.blocks = [{ ...user, id: 'new-projection-user' }];
    const { rerender, container } = renderApp({ showToolCalls: true });
    await flush();
    await flush();
    expect(
      container.querySelector('button[title="Tool calls"]'),
    ).not.toBeNull();

    testState.blocks = [
      {
        ...user,
        id: 'new-projection-user',
        sourceRecordIds: ['record-after-echo'],
      },
    ];
    rerender();
    await flush();
    await flush();
    expect(persistedTabs()).toEqual([
      expect.objectContaining({
        kind: 'turn_calls',
        recordId: 'record-after-echo',
      }),
    ]);
  });

  it.each([undefined, ''])(
    'ignores a stored turn calls tab without a durable record: %s',
    async (recordId) => {
      window.localStorage.setItem(
        'qwen-code-web-shell-right-panel-state',
        JSON.stringify({
          '/tmp/project\0session-1': {
            open: true,
            activeTabId: 'turn_calls',
            tabs: [
              {
                id: 'turn_calls',
                kind: 'turn_calls',
                title: 'Turn calls',
                turnId: 'user-1',
                recordId,
              },
            ],
          },
        }),
      );
      const { container } = renderApp({ showToolCalls: true });
      await flush();
      await flush();
      expect(container.querySelector('button[title="Tool calls"]')).toBeNull();
      expect(
        mockWorkspace.client.getSessionTranscriptPage,
      ).not.toHaveBeenCalled();
    },
  );

  it('reopens the right panel after a reload connects the session', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: null,
          tabs: [],
        },
      }),
    );
    mockConnection.sessionId = undefined;
    const { container, rerender } = renderApp();
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();

    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
  });

  it('opens no panel for a cross-session message', async () => {
    const { container } = renderApp();
    await flush();
    await flush();
    const panelBefore = container.querySelector(
      'aside[aria-label="Right panel"]',
    )?.textContent;

    act(() =>
      testState.backgroundDetails?.({
        turnId: 'background-turn',
        taskId: 'msg-1',
        kind: 'peer',
        label: 'qwen on api',
        startedAt: 100,
      }),
    );
    await flush();
    await flush();

    // A pending tab hydrates from the task registry, and a message id is
    // not a task id: opening one would leave a tab that never loads.
    expect(mockWorkspace.client.sessionTasks).not.toHaveBeenCalled();
    expect(
      container.querySelector('aside[aria-label="Right panel"]')?.textContent,
    ).toBe(panelBefore);
  });

  it.each(['transcript', 'task snapshot'])(
    'loads background task details from %s when its pending panel first opens',
    async (source) => {
      mockWorkspace.client.resolveSubagentSession.mockResolvedValue({
        sessionId: 'subagent-session',
        status: 'completed',
      });
      mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: 'session-1',
        hasMore: false,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'tool_call',
              toolCallId: 'background-agent',
              title: 'Explore source',
              status: 'completed',
              rawInput: {
                description: 'Loaded background task description',
                subagent_type: 'Explore',
              },
              rawOutput: { result: 'Background findings are available' },
              _meta: { toolName: 'Task' },
            },
          },
        ],
      });
      if (source === 'task snapshot') {
        mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
          v: 1,
          sessionId: 'session-1',
          hasMore: false,
          events: [],
        });
        mockWorkspace.client.sessionTasks.mockResolvedValue({
          v: 1,
          sessionId: 'session-1',
          tasks: [
            {
              kind: 'agent',
              id: 'task-1',
              label: 'Fallback agent recovered',
              description: 'Loaded background task description',
              subagentType: 'Explore',
              toolUseId: 'background-agent',
              status: 'completed',
              isBackgrounded: true,
              startTime: 100,
              endTime: 200,
              runtimeMs: 100,
            },
          ],
        });
      }
      const { container } = renderApp();
      await flush();
      await flush();
      act(() =>
        testState.backgroundDetails?.({
          turnId: 'background-turn',
          taskId: 'task-1',
          kind: 'agent',
          toolUseId: 'background-agent',
          label: 'Explore source',
          startedAt: 100,
        }),
      );
      await flush();
      await flush();
      expect(
        mockWorkspace.client.getSessionTranscriptPage,
      ).toHaveBeenCalledWith('session-1', {
        direction: 'backward',
        limit: 250,
      });
      await vi.waitFor(async () => {
        await flush();
        expect(
          container.querySelector('aside[aria-label="Right panel"]')
            ?.textContent,
        ).toContain(
          source === 'transcript'
            ? 'Loaded background task description'
            : 'Fallback agent recovered',
        );
      });
      if (source === 'task snapshot')
        expect(mockWorkspace.client.sessionTasks).toHaveBeenCalledWith(
          'session-1',
        );
      expect(mockWorkspace.client.resolveSubagentSession).toHaveBeenCalledWith(
        'session-1',
        'background-agent',
      );
      expect(
        container.querySelector(
          'aside[aria-label="Right panel"] [data-status="completed"]',
        ),
      ).not.toBeNull();
    },
  );

  it('restores a subagent tab without its transcript tool call', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'subagent:session-1:stored-agent',
          tabs: [
            {
              id: 'subagent:session-1:stored-agent',
              kind: 'subagent',
              title: 'Historical agent',
              sessionId: 'session-1',
              rootToolCallId: 'stored-agent',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();

    expect(
      container.querySelector('button[title="Historical agent"]'),
    ).not.toBeNull();
    expect(
      mockWorkspace.client.getSessionTranscriptPage,
    ).not.toHaveBeenCalled();
  });

  it.each(['workspace', 'standalone', 'live'] as const)(
    'uses a restorable panel kind for published webpages in %s sessions',
    async (kind) => {
      mockConnection.sessionContext =
        kind === 'workspace' ? { kind, cwd: '/tmp/project' } : { kind };
      mockConnection.workspaceCwd = kind === 'workspace' ? '/tmp/project' : '';
      mockConnection.capabilities.features = ['session_artifacts'];
      const artifact: DaemonSessionArtifact = {
        id: 'published-page',
        kind: 'html',
        storage: 'published',
        source: 'tool',
        toolName: 'Artifact',
        status: 'available',
        title: 'Published webpage',
        url: 'https://preview.example/report.html',
        retention: 'restorable',
        clientRetained: false,
        createdAt: '2026-09-07T00:00:00.000Z',
        updatedAt: '2026-09-07T00:00:00.000Z',
      };
      mockSessionActions.loadArtifacts.mockResolvedValue({
        artifacts: [artifact],
      });
      const props = { rightPanel: { items: ['webPreview'] as const } };
      const first = renderApp(props);
      await flush();
      expect(testState.latestMessageListProps?.onTurnOutputOpen).toBeTypeOf(
        'function',
      );
      await act(async () => {
        testState.latestMessageListProps!.onTurnOutputOpen!({
          kind: 'artifact',
          id: 'artifact:published-page',
          artifactId: artifact.id,
          title: artifact.title,
          artifact,
          sourceSessionId: 'session-1',
          turnId: 'turn-1',
        });
      });
      await flush();
      expect(
        first.container.querySelector('[data-web-shell-web-preview]') !== null,
      ).toBe(kind === 'workspace');
      expect(
        first.container.querySelector('[role="tab"]')?.textContent,
      ).toContain(artifact.title);
      expect(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state'),
      ).toContain(
        `"kind":"${kind === 'workspace' ? 'web_preview' : 'artifact'}"`,
      );
      act(() => first.unmount());
      const restored = renderApp(props);
      await flush();
      await flush();
      expect(
        restored.container.querySelector('[data-web-shell-web-preview]') !==
          null,
      ).toBe(kind === 'workspace');
      expect(
        restored.container.querySelector('[role="tab"]')?.textContent,
      ).toContain(artifact.title);
      if (kind !== 'workspace') {
        expect(restored.container.textContent).toContain(
          'This workspace may have been removed or the link is no longer valid.',
        );
        expect(
          window.localStorage.getItem('qwen-code-web-shell-right-panel-state'),
        ).not.toContain('"kind":"web_preview"');
      }
    },
  );

  it.each(['workspace', 'standalone', 'live'] as const)(
    'opens a saved webpage version from its card in %s sessions',
    async (kind) => {
      mockConnection.sessionContext =
        kind === 'workspace' ? { kind, cwd: '/tmp/project' } : { kind };
      mockConnection.workspaceCwd = kind === 'workspace' ? '/tmp/project' : '';
      mockConnection.capabilities.features = ['session_artifacts'];
      const artifact: DaemonSessionArtifact = {
        id: 'saved-page-v1',
        kind: 'html',
        storage: 'published',
        source: 'tool',
        toolName: 'Artifact',
        status: 'available',
        title: 'Saved page v1',
        url: 'file:///runtime/artifacts/snapshots/8c5e8dc7-4d9c-4a52-a703-7391e9b42dad/index.html',
        retention: 'restorable',
        clientRetained: false,
        createdAt: '2026-09-07T00:00:00.000Z',
        updatedAt: '2026-09-07T00:00:00.000Z',
        metadata: {
          artifactType: 'web_preview_snapshot',
          publishedUrl: 'https://preview.example/report.html',
        },
      };
      mockSessionActions.loadArtifacts.mockResolvedValue({
        artifacts: [artifact],
      });
      const props = { rightPanel: { items: ['webPreview'] as const } };
      const first = renderApp(props);
      await flush();
      expect(testState.latestMessageListProps?.onTurnOutputOpen).toBeTypeOf(
        'function',
      );
      await act(async () => {
        testState.latestMessageListProps!.onTurnOutputOpen!({
          kind: 'artifact',
          id: `artifact:${artifact.id}`,
          artifactId: artifact.id,
          title: artifact.title,
          artifact,
          sourceSessionId: 'session-1',
          turnId: 'turn-1',
        });
      });
      await flush();
      expect(
        first.container.querySelector('[data-web-shell-saved-preview]'),
      ).not.toBeNull();
      expect(first.container.textContent).not.toContain(
        'This workspace may have been removed',
      );
      expect(
        first.container.querySelector('iframe[title="Saved webpage version"]'),
      ).not.toBeNull();
      expect(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state'),
      ).toContain('"kind":"artifact"');
      act(() => first.unmount());
    },
  );

  it('restores preview settings under their owning session', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        v: 1,
        '/tmp/project\0session-2': {
          open: true,
          activeTabId: 'web-preview:second',
          tabs: [
            {
              id: 'web-preview:second',
              kind: 'web_preview',
              title: 'Second page',
              url: 'http://localhost:6544/second',
              viewport: 'desktop',
            },
          ],
        },
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'web-preview:stored',
          tabs: [
            {
              id: 'web-preview:stored',
              kind: 'web_preview',
              title: 'Web preview',
              url: 'http://localhost:6543/settings',
              viewport: 'mobile',
              html: 'do not persist page content',
            },
          ],
        },
      }),
    );
    const { container, rerender } = renderApp({
      rightPanel: { items: ['webPreview'] },
    });
    await flush();
    await flush();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('http://localhost:6543/settings');
    expect(
      container.querySelector<HTMLIFrameElement>(
        'iframe[title="Web preview frame"]',
      )?.style.width,
    ).toBe('390px');
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Desktop width"]')
        ?.click();
    });
    await flush();
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1'].tabs,
    ).toEqual([
      {
        id: 'web-preview:stored',
        kind: 'web_preview',
        title: 'Web preview',
        url: 'http://localhost:6543/settings',
        viewport: 'desktop',
      },
    ]);
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('http://localhost:6544/second');
    expect(container.innerHTML).not.toContain('http://localhost:6543/settings');
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    await flush();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('http://localhost:6543/settings');
  });

  it('defers persisted previews until the embedded host opts in', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'web-preview:stored',
          tabs: [
            {
              id: 'web-preview:stored',
              kind: 'web_preview',
              title: 'Stored page',
              url: 'http://localhost:6543/settings',
              viewport: 'desktop',
            },
          ],
        },
      }),
    );
    const { container, rerender } = renderApp();
    await flush();
    await flush();
    expect(container.querySelector('[data-web-shell-web-preview]')).toBeNull();
    rerender({ rightPanel: { items: ['webPreview'] } });
    await flush();
    await flush();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Development URL"]',
      )?.value,
    ).toBe('http://localhost:6543/settings');
  });

  it('rejects a persisted preview URL targeting the shell', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'web-preview:unsafe',
          tabs: [
            {
              id: 'web-preview:unsafe',
              kind: 'web_preview',
              title: 'Web preview',
              url: window.location.href,
              viewport: 'desktop',
            },
          ],
        },
      }),
    );
    const { container } = renderApp({ rightPanel: { items: ['webPreview'] } });
    await flush();
    await flush();
    expect(
      container.querySelector('iframe[title="Web preview frame"]'),
    ).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'development address',
    );
  });

  it('restores terminal tabs without persisting terminal output', async () => {
    mockConnection.capabilities.features = ['web_terminal'];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        v: 1,
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'terminal:stored',
          tabs: [
            {
              id: 'terminal:stored',
              kind: 'terminal',
              title: 'Terminal',
              workspaceCwd: '/tmp/project',
              output: 'untrusted terminal scrollback',
            },
            {
              id: 'terminal:inactive',
              kind: 'terminal',
              title: 'Terminal (2)',
              workspaceCwd: '/tmp/project',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['terminal'] },
    });
    await flush();
    await flush();

    expect(
      container.querySelector('[data-terminal-id="terminal:stored"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-terminal-id="terminal:stored"]')
        ?.getAttribute('data-enabled'),
    ).toBe('true');
    expect(
      container
        .querySelector('[data-terminal-id="terminal:inactive"]')
        ?.getAttribute('data-enabled'),
    ).toBe('false');
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="Terminal (2)"]')
        ?.click();
    });
    expect(
      container
        .querySelector('[data-terminal-id="terminal:inactive"]')
        ?.getAttribute('data-enabled'),
    ).toBe('true');
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1']?.tabs,
    ).toEqual([
      {
        id: 'terminal:stored',
        kind: 'terminal',
        title: 'Terminal',
        workspaceCwd: '/tmp/project',
      },
      {
        id: 'terminal:inactive',
        kind: 'terminal',
        title: 'Terminal (2)',
        workspaceCwd: '/tmp/project',
      },
    ]);

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Close Terminal"]')
        ?.click();
    });
    expect(mockReleaseWebTerminal).toHaveBeenCalledWith('terminal:stored');
    expect(
      container
        .querySelector('[data-terminal-id="terminal:inactive"]')
        ?.getAttribute('data-enabled'),
    ).toBe('true');
  });

  it('releases a detached terminal when its persisted session is evicted', async () => {
    mockConnection.capabilities.features = ['web_terminal'];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        v: 1,
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'terminal:stored',
          tabs: [
            {
              id: 'terminal:stored',
              kind: 'terminal',
              title: 'Terminal',
              workspaceCwd: '/tmp/project',
            },
          ],
        },
      }),
    );
    const { rerender } = renderApp({
      rightPanel: { items: ['terminal'] },
    });
    await flush();

    for (let index = 2; index <= 21; index += 1) {
      act(() => {
        mockConnection.sessionId = `session-${index}`;
        rerender({ rightPanel: { items: ['terminal'] } });
      });
      await flush();
    }
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1'],
    ).toBeUndefined();

    act(() => {
      mockConnection.sessionId = 'session-1';
      rerender({ rightPanel: { items: ['terminal'] } });
    });
    await flush();

    expect(mockReleaseDetachedWebTerminal).toHaveBeenCalledWith(
      mockWorkspace.baseUrl,
      'terminal:stored',
      '/tmp/project',
    );
  });

  it('defers terminal and Workflow tabs until their capabilities are available', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'file:/tmp/project:README.md',
          tabs: [
            {
              id: 'file:/tmp/project:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
              workspaceCwd: '/tmp/project',
            },
            {
              id: 'terminal:stored',
              kind: 'terminal',
              title: 'Terminal',
              workspaceCwd: '/tmp/project',
            },
            {
              id: 'workflow:session-1',
              kind: 'workflow',
              title: 'Workflow',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );

    const { container, rerender } = renderApp({
      rightPanel: { items: ['terminal', 'workflow'] },
    });
    await flush();
    await flush();

    expect(
      container.querySelector('[data-testid="terminal-panel"]'),
    ).toBeNull();
    expect(container.querySelector('button[title="Workflow"]')).toBeNull();
    const persistedState = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1'];
    expect(persistedState?.activeTabId).toBe('file:/tmp/project:README.md');
    expect(persistedState?.tabs).toEqual([
      {
        id: 'file:/tmp/project:README.md',
        kind: 'file',
        title: 'README.md',
        workspacePath: 'README.md',
        workspaceCwd: '/tmp/project',
      },
      {
        id: 'terminal:stored',
        kind: 'terminal',
        title: 'Terminal',
        workspaceCwd: '/tmp/project',
      },
      {
        id: 'workflow:session-1',
        kind: 'workflow',
        title: 'Workflow',
        sessionId: 'session-1',
      },
    ]);

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    mockConnection.capabilities.features = [
      'web_terminal',
      'session_agent_trace',
    ];
    rerender({ rightPanel: { items: ['terminal', 'workflow'] } });
    await flush();
    await flush();

    expect(
      document.querySelector('[data-terminal-id="terminal:stored"]'),
    ).not.toBeNull();
    expect(document.querySelector('button[title="Workflow"]')).not.toBeNull();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();
  });

  it('continues cross-session transcript restoration past 20 pages', async () => {
    let page = 0;
    mockWorkspace.client.getSessionTranscriptPage.mockImplementation(
      async () => {
        page += 1;
        return {
          v: 1,
          sessionId: 'historical-session',
          events:
            page === 21
              ? [
                  {
                    v: 1,
                    type: 'session_update',
                    data: {
                      sessionUpdate: 'tool_call',
                      toolCallId: 'stored-agent',
                      title: 'Historical agent',
                      status: 'completed',
                      _meta: { toolName: 'agent' },
                    },
                  },
                ]
              : [],
          hasMore: true,
          nextCursor: `page-${page}`,
        };
      },
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'subagent:historical-session:stored-agent',
          tabs: [
            {
              id: 'subagent:historical-session:stored-agent',
              kind: 'subagent',
              title: 'Historical agent',
              sessionId: 'historical-session',
              rootToolCallId: 'stored-agent',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await act(async () => {
      await vi.waitFor(() =>
        expect(
          mockWorkspace.client.getSessionTranscriptPage,
        ).toHaveBeenCalledTimes(21),
      );
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('button[title="Historical agent"]'),
    ).not.toBeNull();
    expect(
      mockWorkspace.client.getSessionTranscriptPage,
    ).toHaveBeenNthCalledWith(1, 'historical-session', {
      direction: 'backward',
      limit: 250,
    });
    expect(
      mockWorkspace.client.getSessionTranscriptPage,
    ).toHaveBeenNthCalledWith(2, 'historical-session', {
      cursor: 'page-1',
      limit: 250,
    });
  });

  it('lazily restores a current-session scheduled task outside the loaded window', async () => {
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'tool_call',
            toolCallId: 'cron-old',
            title: 'Create scheduled task',
            status: 'completed',
            rawInput: {
              cron: '0 9 * * *',
              prompt: 'Send the daily report',
            },
            rawOutput: 'Created scheduled task task-old',
            _meta: { toolName: 'cron_create' },
          },
        },
      ],
      hasMore: false,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'scheduled-task:session-1:cron-old',
          tabs: [
            {
              id: 'scheduled-task:session-1:cron-old',
              kind: 'scheduled_task',
              title: 'Daily report',
              toolCallId: 'cron-old',
              sourceSessionId: 'session-1',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();

    expect(mockWorkspace.client.getSessionTranscriptPage).toHaveBeenCalledWith(
      'session-1',
      { direction: 'backward', limit: 250 },
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('button[title="Daily report"]'),
    ).not.toBeNull();
  });

  const verifyRestoredSource = async (
    source: 'wakeup' | undefined,
    expectedCron: string | undefined,
    owner: string,
  ) => {
    const taskId = 'shared-restore-source';
    const cron = {
      id: taskId,
      source: 'cron' as const,
      cronExpr: '0 9 * * *',
      prompt: 'Wrong cron sibling',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: null,
    };
    const wakeup = {
      ...cron,
      source: 'wakeup' as const,
      cronExpr: '@wakeup',
      prompt: 'Restore the wakeup, not the cron',
      recurring: false,
    };
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: owner,
      tasks: [],
      scheduledTasks: [cron, wakeup],
    });
    const tabId = `scheduled-task:${owner}:saved-shared-source`;
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: tabId,
          tabs: [
            {
              id: tabId,
              kind: 'scheduled_task',
              title: 'Restore by persistent source identity',
              toolCallId: 'saved-tool-call-without-scheduled-prefix',
              taskId,
              taskScope: 'session',
              ...(source ? { taskSource: source } : {}),
              sourceSessionId: owner,
            },
          ],
        },
      }),
    );

    renderApp();
    await vi.waitFor(() => {
      expect(mockWorkspace.client.sessionTasks).toHaveBeenCalled();
    });
    await act(async () => {
      await flush();
      await flush();
    });

    expect(mockWorkspace.client.sessionTasks.mock.calls[0]?.[0]).toBe(owner);
    const scheduledTabs = testState.latestArtifactPanelProps?.tabs.filter(
      (tab) => tab.kind === 'scheduled_task',
    );
    expect(scheduledTabs).toHaveLength(expectedCron ? 1 : 0);
    if (expectedCron) {
      expect(
        scheduledTabs?.[0]?.kind === 'scheduled_task' && scheduledTabs[0].task,
      ).toMatchObject({
        id: taskId,
        cron: '@wakeup',
        prompt: wakeup.prompt,
        toolCallId: `scheduled:session:wakeup:${taskId}`,
      });
      await vi.waitFor(() => {
        const saved = JSON.parse(
          window.localStorage.getItem(
            'qwen-code-web-shell-right-panel-state',
          ) ?? '{}',
        ) as Record<string, { tabs?: Array<Record<string, unknown>> }>;
        expect(
          Object.values(saved).some((state) =>
            state.tabs?.some(
              (tab) => tab.taskId === taskId && tab.taskSource === 'wakeup',
            ),
          ),
        ).toBe(true);
      });
    }
  };

  it('preserves wakeup source when the same id also has a cron', async () => {
    await verifyRestoredSource('wakeup', '@wakeup', 'wakeup-source-restorer');
  });

  it('does not restore an arbitrary source for a legacy ambiguous reference', async () => {
    await verifyRestoredSource(
      undefined,
      undefined,
      'legacy-ambiguous-restorer',
    );
  });

  it('normalizes a legacy primary owner identity without changing its task route', async () => {
    const ownedTask = {
      id: 'durable:legacy-primary',
      name: 'Legacy primary',
      cron: '0 9 * * *',
      prompt: 'Legacy primary prompt',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    mockConnection.workspaceCwd = '/tmp/project';
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary-id',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([ownedTask]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...ownedTask,
      enabled: false,
    });
    mockWorkspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'scheduled-task:session-1:legacy-call',
          tabs: [
            {
              id: 'scheduled-task:session-1:legacy-call',
              kind: 'scheduled_task',
              title: 'Legacy primary task',
              toolCallId: 'scheduled:durable:durable:legacy-primary',
              sourceSessionId: 'session-1',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary-id',
            },
          ],
        },
      }),
    );
    const renderChatHeader = vi.fn(() => null);
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
      renderChatHeader,
    });
    await vi.waitFor(async () => {
      await flush();
      const tab = testState.latestArtifactPanelProps?.tabs.find(
        (candidate) => candidate.kind === 'scheduled_task',
      );
      expect(tab?.kind === 'scheduled_task' && tab.task.workspaceId).toBe(
        undefined,
      );
    });
    expect(
      testState.latestArtifactPanelProps?.tabs.find(
        (candidate) =>
          candidate.kind === 'scheduled_task' &&
          candidate.id === 'scheduled-task:session-1:legacy-call',
      )?.workspaceId,
    ).toBe('primary-id');
    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      undefined,
    );
    const openScheduledTasks =
      renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks;
    expect(openScheduledTasks).toBeTypeOf('function');
    await act(async () => {
      openScheduledTasks?.();
    });
    const envRow = () =>
      container.querySelector('[data-testid="environment-scheduled-task"]');
    await vi.waitFor(async () => {
      await flush();
      expect(envRow()).not.toBeNull();
    });
    expect(container.textContent).toContain('Legacy primary prompt');
    await act(async () => {
      envRow()
        ?.querySelector<HTMLButtonElement>('button[aria-label="Disable"]')
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        Array.from(
          container.querySelectorAll(
            '[role="group"][aria-label="Scheduled tasks"] button',
          ),
        ).some((button) => button.textContent?.trim() === 'Enable'),
      ).toBe(true);
    });
    await act(async () => {
      envRow()
        ?.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(container.textContent).toContain('has been deleted');
    });
    expect(container.textContent).toContain('Legacy primary prompt');
    expect(container.textContent).not.toContain(
      'Scheduled task workspace owner no longer matches',
    );
  });

  it('does not restore a missing-owner secondary from a legacy primary', async () => {
    mockConnection.workspaceCwd = '/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/primary',
      workspaces: undefined,
    } as typeof mockWorkspace.capabilities;
    testState.messages = [
      {
        id: 'legacy-secondary-creation',
        role: 'tool_group',
        tools: [
          {
            callId: 'legacy-secondary-call',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: '0 10 * * *',
              prompt: 'legacy secondary original',
              recurring: true,
              durable: true,
            },
            rawOutput: {
              returnDisplay:
                'Scheduled recurring job durable-legacy-unknown (0 10 * * *).',
            },
          },
        ],
      },
    ];
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      {
        id: 'durable-legacy-unknown',
        name: 'Wrong primary record',
        cron: '0 10 * * *',
        prompt: 'primary must not be borrowed',
        recurring: true,
        enabled: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        nextRunAt: null,
        sessionId: 'session-1',
        runs: [],
      },
    ]);
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/secondary\0session-1': {
          open: true,
          activeTabId: 'scheduled-task:session-1:legacy-secondary-call',
          tabs: [
            {
              id: 'scheduled-task:session-1:legacy-secondary-call',
              kind: 'scheduled_task',
              title: 'Secondary without an owner ID',
              toolCallId: 'scheduled:durable:durable-legacy-unknown',
              sourceSessionId: 'session-1',
              workspaceCwd: '/secondary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await vi.waitFor(async () => {
      await flush();
      expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    });
    expect(container.textContent).toContain(
      'This workspace may have been removed or the link is no longer valid.',
    );
    expect(container.textContent).toContain('Secondary without an owner ID');
    expect(container.textContent).not.toContain('primary must not be borrowed');
  });

  it('preserves the secondary workspace identity on restored durable history', async () => {
    mockConnection.workspaceCwd = '/tmp/secondary';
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
          cwd: '/tmp/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([]);
    testState.messages = [
      {
        id: 'secondary-durable-creation',
        role: 'tool_group',
        tools: [
          {
            callId: 'cron-create-secondary',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: '0 12 * * *',
              prompt: 'secondary history prompt',
              recurring: true,
              durable: true,
            },
            rawOutput: {
              returnDisplay:
                'Scheduled recurring job durable-secondary-backend (0 12 * * *).',
            },
          },
        ],
      },
    ];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/secondary\0session-1': {
          open: true,
          activeTabId: 'scheduled-task:session-1:cron-create-secondary',
          tabs: [
            {
              id: 'scheduled-task:session-1:cron-create-secondary',
              kind: 'scheduled_task',
              title: 'Secondary historical task',
              toolCallId: 'cron-create-secondary',
              sourceSessionId: 'session-1',
              workspaceCwd: '/tmp/secondary',
              workspaceId: 'secondary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await vi.waitFor(async () => {
      await flush();
      const tab = testState.latestArtifactPanelProps?.tabs.find(
        (item) => item.kind === 'scheduled_task',
      );
      expect(tab?.kind === 'scheduled_task' && tab.task).toMatchObject({
        id: 'durable-secondary-backend',
        workspaceId: 'secondary',
        prompt: 'secondary history prompt',
      });
    });
    await vi.waitFor(async () => {
      await flush();
      expect(container.textContent).toContain('secondary history prompt');
    });
    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      'secondary',
    );
    expect(container.textContent).not.toContain(
      'Scheduled task workspace owner no longer matches',
    );
  });

  it('restores an environment durable task without a transcript call and preserves its owner', async () => {
    const ownedTask = {
      id: 'durable:environment',
      name: 'Owned environment task',
      cron: '15 8 * * *',
      prompt: 'Prompt from the owning session',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([ownedTask]);
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      events: [],
      hasMore: false,
    });
    const renderChatHeader = vi.fn(() => null);
    const options = {
      environmentPanel: { items: ['scheduledTasks'] },
      renderChatHeader,
    } as const;
    const first = renderApp(options);
    await flush();
    await act(async () => {
      renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks?.();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        first.container.querySelector(
          '[data-testid="environment-scheduled-task"] button',
        ),
      ).not.toBeNull();
    });
    await act(async () => {
      first.container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button',
        )
        ?.click();
    });
    await vi.waitFor(() => {
      const state = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1'];
      expect(state?.tabs?.[0]).toMatchObject({
        kind: 'scheduled_task',
        toolCallId: 'scheduled:durable:durable:environment',
      });
    });
    first.unmount();

    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([ownedTask]);
    const second = renderApp(options);
    await vi.waitFor(async () => {
      await flush();
      const tab = testState.latestArtifactPanelProps?.tabs.find(
        (item) => item.kind === 'scheduled_task',
      );
      expect(tab?.kind === 'scheduled_task' && tab.task.prompt).toBe(
        ownedTask.prompt,
      );
    });
    await vi.waitFor(async () => {
      await flush();
      expect(second.container.textContent).toContain(ownedTask.prompt);
      expect(second.container.textContent).toContain(ownedTask.cron);
    });
    expect(second.container.textContent).toContain(ownedTask.name);
    const modernPersisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1'];
    expect(modernPersisted.tabs[0]).toMatchObject({
      taskId: ownedTask.id,
      taskScope: 'durable',
    });
    second.unmount();

    delete modernPersisted.tabs[0].taskId;
    delete modernPersisted.tabs[0].taskScope;
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({ '/tmp/project\0session-1': modernPersisted }),
    );
    const legacy = renderApp(options);
    await vi.waitFor(async () => {
      await flush();
      expect(legacy.container.textContent).toContain(ownedTask.prompt);
      expect(legacy.container.textContent).toContain(ownedTask.cron);
    });
    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      undefined,
    );
    legacy.unmount();

    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      {
        ...ownedTask,
        name: 'Foreign environment task',
        prompt: 'Prompt from a foreign session',
        sessionId: 'foreign-session',
      },
    ]);
    const foreign = renderApp(options);
    await vi.waitFor(async () => {
      await flush();
      const tab = testState.latestArtifactPanelProps?.tabs.find(
        (item) => item.id === modernPersisted.tabs[0].id,
      );
      expect(tab?.kind).toBe('pending');
      expect(tab?.kind === 'pending' && tab.loadError).toEqual(
        expect.any(String),
      );
    });
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (item) => item.kind === 'scheduled_task',
      ),
    ).toBe(false);
    expect(foreign.container.textContent).not.toContain(
      'Prompt from a foreign session',
    );
  });

  it('does not refresh durable tasks from an unregistered workspace', async () => {
    mockConnection.workspaceCwd = '/tmp/unregistered-workspace';
    testState.messages = [
      {
        id: 'scheduled-intent-unregistered',
        role: 'tool_group',
        tools: [
          {
            callId: 'cron-create-unregistered',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: '0 9 * * *',
              prompt: 'must remain unread',
              recurring: true,
              durable: true,
            },
          },
        ],
      },
    ];
    const renderChatHeader = vi.fn(() => null);
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
      renderChatHeader,
    });
    await flush();
    const openScheduledTasks =
      renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks;
    expect(openScheduledTasks).toBeTypeOf('function');
    await act(async () => {
      openScheduledTasks?.();
    });
    await flush();
    expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('must remain unread');
  });

  it.each([
    {
      label: 'explicit empty workspaces',
      workspaceCwd: '/primary',
      primaryCwd: '/primary',
      workspaces: [],
    },
    {
      label: 'secondary missing id',
      workspaceCwd: '/secondary',
      primaryCwd: '/primary',
      workspaces: [
        { id: '', cwd: '/secondary', primary: false, trusted: true },
      ],
    },
    {
      label: 'duplicate cwd',
      workspaceCwd: '/secondary',
      primaryCwd: '/primary',
      workspaces: [
        { id: 'a', cwd: '/secondary', primary: false, trusted: true },
        { id: 'b', cwd: '/secondary', primary: false, trusted: true },
      ],
    },
    {
      label: 'duplicate workspace id',
      workspaceCwd: '/primary',
      primaryCwd: '/primary',
      workspaces: [
        { id: 'shared-id', cwd: '/primary', primary: true, trusted: true },
        { id: 'shared-id', cwd: '/secondary', primary: false, trusted: true },
      ],
    },
    {
      label: 'inconsistent primary marker',
      workspaceCwd: '/secondary',
      primaryCwd: '/primary',
      workspaces: [
        { id: 'primary', cwd: '/primary', primary: true, trusted: true },
        { id: 'secondary', cwd: '/secondary', primary: true, trusted: true },
      ],
    },
  ])(
    'refuses scheduled-task reads for $label registrations',
    async ({ workspaceCwd, primaryCwd, workspaces }) => {
      mockConnection.workspaceCwd = workspaceCwd;
      mockWorkspace.capabilities = {
        workspaceCwd: primaryCwd,
        workspaces,
      } as typeof mockWorkspace.capabilities;
      testState.messages = [
        {
          id: 'scheduled-intent-ambiguous-workspace',
          role: 'tool_group',
          tools: [
            {
              callId: 'cron-create-ambiguous-workspace',
              toolName: 'cron_create',
              status: 'completed',
              args: {
                cron: '0 9 * * *',
                prompt: 'ambiguous registration must not be used',
                recurring: true,
                durable: true,
              },
            },
          ],
        },
      ];
      const renderChatHeader = vi.fn(() => null);
      renderApp({
        environmentPanel: { items: ['scheduledTasks'] },
        renderChatHeader,
      });
      await flush();
      const openScheduledTasks =
        renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks;
      expect(openScheduledTasks).toBeTypeOf('function');
      await act(async () => {
        openScheduledTasks?.();
      });
      await flush();
      expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    },
  );

  it('does not restore an explicit empty workspace registry through primary', async () => {
    mockConnection.workspaceCwd = '/tmp/project';
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const liveTask = {
      id: 'legacy-primary-restore',
      name: 'Legacy primary restoration',
      cron: '0 9 * * *',
      prompt: 'empty registrations must not borrow primary',
      recurring: true,
      enabled: true,
      createdAt: 1,
      lastFiredAt: null,
      nextRunAt: Date.now() + 60_000,
      sessionId: 'session-1',
      sessionMode: 'persistent' as const,
      gate: null,
      runs: [],
    };
    testState.messages = [
      {
        id: 'scheduled-create-empty-registry',
        role: 'tool_group',
        tools: [
          {
            callId: 'create-legacy-primary-restore',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: liveTask.cron,
              prompt: liveTask.prompt,
              recurring: true,
              durable: true,
            },
            rawOutput: `Scheduled recurring job ${liveTask.id} (${liveTask.cron}).`,
          },
        ],
      },
    ];
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([liveTask]);
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'scheduled-task:legacy-primary-restore',
          tabs: [
            {
              id: 'scheduled-task:legacy-primary-restore',
              kind: 'scheduled_task',
              title: 'Legacy primary restoration',
              toolCallId: 'create-legacy-primary-restore',
              taskId: liveTask.id,
              taskScope: 'durable',
              sourceSessionId: 'session-1',
              workspaceCwd: '/tmp/project',
              workspaceId: 'old-primary-id',
            },
          ],
        },
      }),
    );
    renderApp({ environmentPanel: { items: ['scheduledTasks'] } });
    await vi.waitFor(async () => {
      await flush();
      expect(testState.latestArtifactPanelProps?.tabs.length).toBeGreaterThan(
        0,
      );
    });
    expect(
      mockWorkspaceActions.listScheduledTasks.mock.calls.some(
        ([workspaceId]) => workspaceId === undefined,
      ),
    ).toBe(false);
  });

  it('normalizes a durable owner after its workspace is re-registered', async () => {
    mockConnection.workspaceCwd = '/tmp/project';
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'new-id', cwd: '/secondary', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const liveDurable = {
      id: 'task-replaced-owner',
      name: 'Task with replaced owner',
      cron: '0 9 * * *',
      prompt: 'still runnable at new owner',
      recurring: true,
      enabled: true,
      createdAt: 1,
      lastFiredAt: null,
      nextRunAt: Date.now() + 60_000,
      sessionId: 'session-1',
      sessionMode: 'persistent' as const,
      gate: null,
      runs: [],
    };
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([liveDurable]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...liveDurable,
      enabled: false,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'scheduled-task:replace-owner',
          tabs: [
            {
              id: 'scheduled-task:replace-owner',
              kind: 'scheduled_task',
              title: 'Task with replaced owner',
              toolCallId: 'call-replace-owner',
              taskId: liveDurable.id,
              taskScope: 'durable',
              sourceSessionId: 'session-1',
              workspaceCwd: '/secondary',
              workspaceId: 'old-id',
            },
          ],
        },
      }),
    );
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
    });
    await vi.waitFor(async () => {
      await flush();
      expect(testState.latestArtifactPanelProps?.tabs[0]?.workspaceId).toBe(
        'new-id',
      );
    });
    const toggle = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Disable',
    );
    expect(toggle).toBeDefined();
    expect(toggle?.disabled).toBe(false);
    await act(async () => {
      toggle?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      liveDurable.id,
      { enabled: false },
      'new-id',
      'session-1',
    );
  });

  it('shares an Environment-confirmed session stop across detail instances', async () => {
    const task = {
      id: 'cron-cross-detail-stop',
      source: 'cron' as const,
      cronExpr: '0 9 * * *',
      prompt: 'Stop through the environment',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: Date.now() + 60_000,
    };
    testState.sessionScheduledTasks = [task];
    testState.messages = [
      {
        id: 'scheduled-intent-cross-detail-stop',
        role: 'tool_group',
        tools: [
          {
            callId: 'cron-create-cross-detail-stop',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: task.cronExpr,
              prompt: task.prompt,
              recurring: true,
            },
            rawOutput: `Scheduled recurring job ${task.id} (${task.cronExpr}).`,
          },
        ],
      },
    ];
    const { container, rerender } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector('[data-testid="environment-scheduled-task"]'),
      ).not.toBeNull();
    });
    const row = () =>
      container.querySelector('[data-testid="environment-scheduled-task"]');
    act(() => row()?.querySelector('button')?.click());
    await vi.waitFor(async () => {
      await flush();
      expect(container.textContent).toContain('Stop task');
    });

    await act(async () => {
      row()
        ?.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspace.client.sessionTaskCancel).toHaveBeenCalledWith(
      task.id,
      'cron',
      'cron',
    );
    expect(container.textContent).toContain(
      'This session-scoped scheduled task is no longer active.',
    );
    expect(testState.latestArtifactPanelProps?.activeTabId).not.toBeNull();
    testState.captureArtifactPanelOnly = true;
    rerender();
    await flush();
    testState.captureArtifactPanelOnly = false;
    rerender();
    await flush();
    expect(container.textContent).toContain(
      'This session-scoped scheduled task is no longer active.',
    );
  });

  it('scopes same-id Environment tabs and stop confirmations by task source', async () => {
    const taskId = 'shared-app-scheduled-task';
    const cronTask = {
      id: taskId,
      source: 'cron' as const,
      cronExpr: '0 9 * * *',
      prompt: 'Cron source prompt',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: null,
    };
    const wakeupTask = {
      ...cronTask,
      source: 'wakeup' as const,
      cronExpr: '@wakeup',
      prompt: 'Wakeup source prompt',
      recurring: false,
      createdAt: 2_000,
    };
    testState.sessionScheduledTasks = [cronTask, wakeupTask];
    testState.messages = [
      {
        id: 'scheduled-intent-shared-sources',
        role: 'tool_group',
        tools: [
          {
            callId: 'cron-create-shared-sources',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: cronTask.cronExpr,
              prompt: cronTask.prompt,
              recurring: true,
            },
            rawOutput: `Scheduled recurring job ${taskId} (${cronTask.cronExpr}).`,
          },
        ],
      },
    ];
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelectorAll(
          '[data-testid="environment-scheduled-task"]',
        ),
      ).toHaveLength(2);
    });
    const environmentRows = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-testid="environment-scheduled-task"]',
        ),
      );
    const openRow = async (prompt: string) => {
      const row = environmentRows().find((candidate) =>
        candidate.textContent?.includes(prompt),
      );
      expect(row).toBeDefined();
      await act(async () => {
        row?.querySelector<HTMLButtonElement>('button')?.click();
        await flush();
      });
    };

    await openRow(cronTask.prompt);
    const cronTabId = `scheduled-task:session-1:scheduled:session:cron:${taskId}`;
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(cronTabId);
    expect(
      testState.latestArtifactPanelProps?.tabs.find(
        (tab) => tab.id === cronTabId,
      ),
    ).toMatchObject({
      kind: 'scheduled_task',
      sourceSessionId: 'session-1',
      task: { toolCallId: `scheduled:session:cron:${taskId}` },
    });

    await openRow(wakeupTask.prompt);
    const wakeupTabId = `scheduled-task:session-1:scheduled:session:wakeup:${taskId}`;
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(wakeupTabId);
    expect(testState.latestArtifactPanelProps?.tabs).toHaveLength(2);
    expect(
      testState.latestArtifactPanelProps?.tabs.find(
        (tab) => tab.id === wakeupTabId,
      ),
    ).toMatchObject({
      kind: 'scheduled_task',
      sourceSessionId: 'session-1',
      task: { toolCallId: `scheduled:session:wakeup:${taskId}` },
    });

    const notifyStopped =
      testState.latestArtifactPanelProps?.onSessionScheduledTaskStopped;
    expect(notifyStopped).toBeTypeOf('function');
    act(() => {
      Reflect.apply(notifyStopped!, undefined, [taskId, 'session-1', 'wakeup']);
    });
    await vi.waitFor(async () => {
      await flush();
      expect(environmentRows()).toHaveLength(1);
      expect(environmentRows()[0]?.textContent).toContain(cronTask.prompt);
      expect(container.textContent).toContain(
        'This session-scoped scheduled task is no longer active.',
      );
    });
  });

  it('retires an environment row immediately after a direct detail deletion without awaiting refresh', async () => {
    const ownedTask = {
      id: 'durable:detail-delete',
      name: 'Delete from the detail',
      cron: '15 8 * * *',
      prompt: 'Delete this task from its detail',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    const pendingList = Promise.withResolvers<(typeof ownedTask)[]>();
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([ownedTask]);
    mockWorkspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const renderChatHeader = vi.fn(() => null);
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
      renderChatHeader,
    });
    await flush();
    await act(async () => {
      renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks?.();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector(
          '[data-testid="environment-scheduled-task"] button',
        ),
      ).not.toBeNull();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button',
        )
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        Array.from(
          container.querySelectorAll(
            '[role="group"][aria-label="Scheduled tasks"] button',
          ),
        ).some((button) => button.textContent?.trim() === 'Edit'),
      ).toBe(true);
    });

    mockWorkspaceActions.listScheduledTasks.mockImplementation(
      () => pendingList.promise,
    );
    const readsBeforeDelete =
      mockWorkspaceActions.listScheduledTasks.mock.calls.length;
    const openDelete = Array.from(
      container.querySelectorAll(
        '[role="group"][aria-label="Scheduled tasks"] button',
      ),
    ).find((button) => button.textContent?.trim() === 'Delete');
    act(() => openDelete?.click());
    const confirmDelete = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Delete')
      .at(-1);
    await act(async () => {
      confirmDelete?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspaceActions.deleteScheduledTask).toHaveBeenCalledWith(
      ownedTask.id,
      undefined,
      ownedTask.sessionId,
    );
    expect(
      mockWorkspaceActions.listScheduledTasks.mock.calls.length,
    ).toBeGreaterThan(readsBeforeDelete);
    expect(
      container.querySelector('[data-testid="environment-scheduled-task"]'),
    ).toBeNull();
    expect(container.textContent).toContain('has been deleted');
    await act(async () => {
      pendingList.resolve([]);
      await Promise.resolve();
    });
    await flush();

    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    expect(
      testState.latestScheduledTasksProps?.isTaskDeleted?.(ownedTask),
    ).toBe(true);
    expect(
      testState.latestScheduledTasksProps?.isTaskDeleted?.({
        ...ownedTask,
        sessionId: 'another-owner',
      }),
    ).toBe(false);
  });

  it('keeps a confirmed detail deletion after an Environment update lands first', async () => {
    const ownedTask = {
      id: 'durable:live-during-delete',
      name: 'Delete while another update lands',
      cron: '15 8 * * *',
      prompt: 'A live update arrives before delete settles',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    let finishDelete: (() => void) | undefined;
    const pendingList = Promise.withResolvers<(typeof ownedTask)[]>();
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([ownedTask]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...ownedTask,
      enabled: false,
    });
    mockWorkspaceActions.deleteScheduledTask.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
    );
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const renderChatHeader = vi.fn(() => null);
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
      renderChatHeader,
    });
    await flush();
    await act(async () => {
      renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks?.();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector(
          '[data-testid="environment-scheduled-task"] button',
        ),
      ).not.toBeNull();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button',
        )
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        Array.from(
          container.querySelectorAll(
            '[role="group"][aria-label="Scheduled tasks"] button',
          ),
        ).some((button) => button.textContent?.trim() === 'Edit'),
      ).toBe(true);
    });

    mockWorkspaceActions.listScheduledTasks.mockImplementation(
      () => pendingList.promise,
    );
    const openDelete = Array.from(
      container.querySelectorAll(
        '[role="group"][aria-label="Scheduled tasks"] button',
      ),
    ).find((button) => button.textContent?.trim() === 'Delete');
    act(() => openDelete?.click());
    const confirmDelete = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Delete')
      .at(-1);
    await act(async () => {
      confirmDelete?.click();
      await Promise.resolve();
    });
    expect(finishDelete).toBeTypeOf('function');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button[aria-label="Disable"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-testid="environment-scheduled-task"]')
        ?.getAttribute('data-enabled'),
    ).toBe('false');

    await act(async () => {
      finishDelete?.();
      await Promise.resolve();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector('[data-testid="environment-scheduled-task"]'),
      ).toBeNull();
    });
    expect(container.textContent).toContain('has been deleted');
    await act(async () => {
      pendingList.resolve([]);
      await Promise.resolve();
    });
    await flush();
  });

  it('keeps scheduled-task error context localized without hiding the cause', async () => {
    const { getTranslator, loadLanguage } = await import('./i18n');
    await loadLanguage('ru');
    expect(getTranslator('ru')('scheduledTasks.error.toggleFailed')).toBe(
      'Не удалось обновить задачу',
    );
    const ownedTask = {
      id: 'durable:localized-error',
      name: 'Localized scheduled task failure',
      cron: '15 8 * * *',
      prompt: 'A scheduled task',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([ownedTask]);
    mockWorkspaceActions.updateScheduledTask.mockRejectedValue(
      new Error('backend_refused_update'),
    );
    const renderChatHeader = vi.fn(() => null);
    const onToast = vi.fn();
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
      renderChatHeader,
      language: 'ru',
      onToast,
    });
    await flush();
    await act(async () => {
      renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks?.();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector('[data-testid="environment-scheduled-task"]'),
      ).not.toBeNull();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button[aria-label="Отключить"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalled();
    await vi.waitFor(async () => {
      await flush();
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Не удалось обновить задачу: backend_refused_update',
      );
    });
  });

  it('synchronizes durable environment mutations into an already open detail', async () => {
    const ownedTask = {
      id: 'durable:environment-sync',
      name: 'Synchronized environment task',
      cron: '15 8 * * *',
      prompt: 'Prompt owned by both panels',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([ownedTask]);
    mockWorkspaceActions.updateScheduledTask.mockImplementation(async () => ({
      ...ownedTask,
      enabled: false,
    }));
    mockWorkspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const renderChatHeader = vi.fn(() => null);
    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
      renderChatHeader,
    });
    await flush();
    await act(async () => {
      renderChatHeader.mock.lastCall?.[0].onOpenScheduledTasks?.();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(
        container.querySelector(
          '[data-testid="environment-scheduled-task"] button',
        ),
      ).not.toBeNull();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button',
        )
        ?.click();
    });
    const detailButton = (label: string) =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[role="group"][aria-label="Scheduled tasks"] button',
        ),
      ).find((button) => button.textContent?.trim() === label);
    await vi.waitFor(async () => {
      await flush();
      expect(detailButton('Disable')).not.toBeNull();
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button[aria-label="Disable"]',
        )
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(detailButton('Enable')).not.toBeNull();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      ownedTask.id,
      { enabled: false },
      undefined,
      ownedTask.sessionId,
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="environment-scheduled-task"] button[aria-label="Delete"]',
        )
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(container.textContent).toContain('has been deleted');
    });
    expect(detailButton('Edit')?.disabled).toBe(true);
    expect(detailButton('Enable')?.disabled).toBe(true);
    expect(detailButton('Delete')?.disabled).toBe(true);
    expect(
      container.querySelectorAll('[data-testid="environment-scheduled-task"]'),
    ).toHaveLength(0);
  });

  it('restores a stopped session task from its original creation record', async () => {
    const taskId = 'cron-cancelled-history';
    const prompt = 'History preserved after the schedule was stopped';
    testState.messages = [
      {
        id: 'original-stop-history',
        role: 'tool_group',
        tools: [
          {
            callId: 'cron-create-original-history',
            toolName: 'cron_create',
            status: 'completed',
            args: { cron: '*/5 * * * *', prompt, recurring: true },
            rawOutput: {
              returnDisplay: `Scheduled recurring job ${taskId} (*/5 * * * *).`,
            },
          },
        ],
      },
    ];
    testState.sessionScheduledTasks = [];
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 1_000,
      tasks: [],
      scheduledTasks: [],
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'saved-stopped-cron',
          tabs: [
            {
              id: 'saved-stopped-cron',
              kind: 'scheduled_task',
              title: 'Stopped cron',
              toolCallId: `scheduled:session:${taskId}`,
              taskId,
              taskScope: 'session',
              sourceSessionId: 'session-1',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    renderApp({ environmentPanel: { items: ['scheduledTasks'] } });
    await vi.waitFor(async () => {
      await flush();
      const tab = testState.latestArtifactPanelProps?.tabs.find(
        (item) => item.kind === 'scheduled_task',
      );
      expect(tab?.kind === 'scheduled_task' && tab.task.prompt).toBe(prompt);
    });
    expect(mockSessionActions.getTasks).toHaveBeenCalled();
    expect(mockWorkspace.client.sessionTasks).not.toHaveBeenCalled();
  });

  it('surfaces consumed one-shot and recurring revalidation AbortErrors through App toasts', async () => {
    const oneShotTask = {
      id: 'durable:oneshot-toast',
      name: 'One-shot toast',
      cron: '0 9 * * *',
      prompt: 'One-shot prompt',
      recurring: false,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    const recurringTask = {
      ...oneShotTask,
      id: 'durable:recurring-toast',
      name: 'Recurring toast',
      prompt: 'Recurring prompt',
      recurring: true,
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.workspaceCwd = '/tmp/project';
    testState.messages = [
      {
        id: 'seed-task',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-1',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: '0 9 * * *',
              prompt: 'Recurring prompt',
              recurring: true,
              durable: true,
            },
            resultDisplay: {
              id: recurringTask.id,
              humanSchedule: 'Daily at 09:00',
              recurring: true,
              durable: true,
            },
          },
        ],
      },
    ];
    const onToast = vi.fn();
    let recurringRevalidationRead = false;
    mockWorkspaceActions.listScheduledTasks.mockImplementation(async () =>
      recurringRevalidationRead ? [] : [oneShotTask, recurringTask],
    );
    mockWorkspaceActions.runScheduledTask.mockResolvedValue(oneShotTask);
    mockSessionActions.loadSession.mockResolvedValue(undefined);
    mockSessionActions.sendPrompt
      .mockRejectedValueOnce(
        createScheduledTaskCancellation('Bound run target was replaced'),
      )
      .mockImplementationOnce(async (_prompt: string, options: unknown) => {
        recurringRevalidationRead = true;
        const opts = options as {
          beforeDispatch?: () => void | Promise<void>;
        };
        try {
          await opts.beforeDispatch?.();
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') {
            return { stopReason: 'cancelled' };
          }
          throw error;
        }
      });

    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
      onToast,
    });
    const findRow = (label: string) =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-testid="environment-scheduled-task"]',
        ),
      ).find((el) => el.textContent?.includes(label));
    await vi.waitFor(async () => {
      await flush();
      expect(findRow('One-shot toast')).toBeDefined();
      expect(findRow('Recurring toast')).toBeDefined();
    });

    await act(async () => {
      findRow('One-shot toast')
        ?.querySelector<HTMLButtonElement>('button[aria-label="Run now"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'The task was deleted but the prompt could not be delivered — it never ran. Recreate it to try again.',
      ),
    );
    expect(
      onToast.mock.calls.some(([, msg]) =>
        String(msg).includes('Bound run target was replaced'),
      ),
    ).toBe(false);

    onToast.mockClear();
    await act(async () => {
      findRow('Recurring toast')
        ?.querySelector<HTMLButtonElement>('button[aria-label="Run now"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('error', 'Failed to record the run'),
    );
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);

    // Non-AbortError constructed inside useSessionScheduledTasks / scheduledTaskManualRun
    // must use App's real translator instead of leaking raw i18n keys.
    onToast.mockClear();
    mockWorkspaceActions.listScheduledTasks.mockResolvedValueOnce([
      { ...recurringTask, enabled: false },
    ]);
    await act(async () => {
      findRow('Recurring toast')
        ?.querySelector<HTMLButtonElement>('button[aria-label="Run now"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('error', 'Failed to record the run'),
    );
    expect(
      onToast.mock.calls.some(([, msg]) =>
        String(msg).includes('scheduledTasks.error.'),
      ),
    ).toBe(false);

    onToast.mockClear();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      testState.latestScheduledTasksProps?.onError?.(
        createScheduledTaskCancellation('Bound run runtime was replaced'),
        'Dialog consumed warning',
      );
    });
    await vi.waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('error', 'Dialog consumed warning'),
    );

    // Empty-message Error must fall back cleanly to the localized fallback
    // rather than producing a blank toast or trailing colon.
    onToast.mockClear();
    await act(async () => {
      testState.latestScheduledTasksProps?.onError?.(
        new Error(''),
        'Dialog empty-error fallback',
      );
    });
    await vi.waitFor(() =>
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Dialog empty-error fallback',
      ),
    );
  });

  it('preserves secondary workspaceCwd on EnvironmentPanel manual run and isolates primary deletion scope', async () => {
    const secondaryTask = {
      id: 'shared-task-id',
      name: 'Secondary bound task',
      cron: '0 9 * * *',
      prompt: 'Secondary task prompt',
      recurring: true,
      enabled: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      nextRunAt: null,
      sessionId: 'session-1',
      runs: [],
    };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      workspaces: [
        {
          id: 'ws-primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.workspaceCwd = '/work/secondary';
    testState.messages = [
      {
        id: 'seed-secondary',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-sec',
            toolName: 'cron_create',
            status: 'completed',
            args: {
              cron: '0 9 * * *',
              prompt: 'Secondary task prompt',
              recurring: true,
              durable: true,
            },
            resultDisplay: {
              id: secondaryTask.id,
              humanSchedule: 'Daily at 09:00',
              recurring: true,
              durable: true,
            },
          },
        ],
      },
    ];
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([secondaryTask]);
    mockWorkspaceActions.runScheduledTask.mockResolvedValue(secondaryTask);
    mockSessionActions.loadSession.mockResolvedValue(undefined);
    mockSessionActions.sendPrompt.mockImplementation(
      async (_prompt: string, options: unknown) => {
        const opts = options as {
          beforeDispatch?: () => void | Promise<void>;
          onAdmitted?: (admission: { promptId: string }) => void;
        };
        await opts.beforeDispatch?.();
        opts.onAdmitted?.({ promptId: 'p-sec-1' });
      },
    );

    const { container } = renderApp({
      environmentPanel: { items: ['scheduledTasks'] },
    });
    const envRow = () =>
      container.querySelector('[data-testid="environment-scheduled-task"]');
    await vi.waitFor(async () => {
      await flush();
      expect(envRow()).not.toBeNull();
    });

    mockSessionActions.loadSession.mockClear();
    await act(async () => {
      envRow()
        ?.querySelector<HTMLButtonElement>('button[aria-label="Run now"]')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({
          workspaceCwd: '/work/secondary',
          sessionContext: { kind: 'workspace', cwd: '/work/secondary' },
        }),
      ),
    );

    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    const primarySameIdTask = {
      id: secondaryTask.id,
      sessionId: 'session-1',
      workspaceId: undefined,
    };
    await act(async () => {
      testState.latestScheduledTasksProps?.onTaskDeleted?.(primarySameIdTask);
    });
    await flush();
    expect(
      testState.latestScheduledTasksProps?.isTaskDeleted?.(primarySameIdTask),
    ).toBe(false);
    expect(
      testState.latestScheduledTasksProps?.isTaskDeleted?.({
        id: secondaryTask.id,
        sessionId: 'session-1',
        workspaceId: 'ws-secondary',
      }),
    ).toBe(false);
  });

  it.each([
    'memory',
    'missing-metadata',
    'unknown-root',
    'incomplete-memory',
    'missing-persisted-edit',
    'no-capability',
  ])(
    'restores file visibility reviews or reports missing snapshots (%s)',
    async (mode) => {
      testState.captureArtifactPanelOnly = true;
      mockWorkspace.capabilities = {
        features:
          mode === 'no-capability' ? [] : ['workspace_git_check_ignore'],
        workspaceCwd: '/tmp/project',
        workspaces: [
          { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        ],
      } as typeof mockWorkspace.capabilities;
      const scoped = Object.assign(
        mockWorkspace.client.workspaceByCwd('/tmp/project'),
        {
          workspaceGitIgnoredPaths: vi
            .fn()
            .mockResolvedValue({ v: 1, ignoredPaths: [] }),
        },
      );
      mockWorkspace.client.workspaceByCwd.mockReturnValue(scoped);
      const source =
        mode === 'unknown-root' ? 'historical-session' : 'session-1';
      if (mode === 'missing-metadata' || mode === 'unknown-root')
        mockWorkspace.client.sessionStatus.mockRejectedValue(
          new Error('offline'),
        );
      testState.messages =
        mode === 'unknown-root'
          ? []
          : [
              { id: 'old-turn', role: 'user', content: 'write' },
              {
                id: 'tools',
                role: 'tool_group',
                tools: [
                  {
                    callId: 'write-old',
                    toolName: 'write_file',
                    status: 'completed',
                    args: {
                      file_path: '/tmp/project/src/old.ts',
                      content: 'source',
                    },
                  },
                  ...(mode === 'no-capability'
                    ? [
                        {
                          callId: 'write-outside',
                          toolName: 'write_file',
                          status: 'completed',
                          args: {
                            file_path: '/tmp/outside/notes.md',
                            content: 'notes',
                          },
                        },
                      ]
                    : []),
                ],
              },
            ];
      mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: source,
        events: [
          'unknown-root',
          'incomplete-memory',
          'missing-persisted-edit',
        ].includes(mode)
          ? (mode === 'incomplete-memory' ? ['old', 'missing'] : ['old']).map(
              (name) => ({
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'tool_call',
                  toolCallId: `write-${name}`,
                  title: 'Write',
                  status: 'completed',
                  rawInput: {
                    file_path: `/tmp/project/src/${name}.ts`,
                    content: 'source',
                  },
                  _meta: { toolName: 'write_file' },
                },
              }),
            )
          : [],
        hasMore: false,
        partial: mode === 'memory' || mode === 'missing-metadata',
      });
      window.localStorage.setItem(
        'qwen-code-web-shell-right-panel-state',
        JSON.stringify({
          '/tmp/project\0session-1': {
            open: true,
            activeTabId: 'old-review',
            tabs: [
              {
                id: 'old-review',
                kind: 'review',
                title: 'Old review',
                sourceTurnId: 'old-turn',
                sourceSessionId: source,
                sourceToolCallIds: [
                  'incomplete-memory',
                  'missing-persisted-edit',
                ].includes(mode)
                  ? ['write-old', 'write-missing']
                  : mode === 'no-capability'
                    ? ['write-old', 'write-outside']
                    : ['write-old'],
              },
            ],
          },
        }),
      );
      renderApp();
      await flush();
      await flush();
      await vi.waitFor(async () => {
        await flush();
        const tab = testState.latestArtifactPanelProps?.tabs.find(
          (tab) => tab.id === 'old-review',
        );
        if (mode === 'missing-persisted-edit') {
          expect(tab?.kind).toBe('pending');
          expect(tab?.kind === 'pending' && tab.loadError).toContain(
            'Saved panel content is unavailable',
          );
          return;
        }
        expect(tab?.kind).toBe('review');
        if (mode !== 'unknown-root')
          expect(tab && 'workspaceCwd' in tab && tab.workspaceCwd).toBe(
            '/tmp/project',
          );
        if (mode !== 'unknown-root')
          expect(tab && 'workspaceId' in tab && tab.workspaceId).toBe(
            'primary',
          );
        expect(
          tab?.kind === 'review' && tab.changes?.map((change) => change.path),
        ).toEqual(
          mode === 'incomplete-memory'
            ? ['/tmp/project/src/old.ts', '/tmp/project/src/missing.ts']
            : ['/tmp/project/src/old.ts'],
        );
      });
      if (
        [
          'unknown-root',
          'incomplete-memory',
          'missing-persisted-edit',
        ].includes(mode)
      )
        expect(
          mockWorkspace.client.getSessionTranscriptPage,
        ).toHaveBeenCalledTimes(1);
      else
        expect(
          mockWorkspace.client.getSessionTranscriptPage,
        ).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['latest', false],
    ['latest', true],
    ['card', false],
    ['card', true],
  ] as const)(
    'refreshes an open review after file visibility recovers (%s, widen=%s)',
    async (entry, widen) => {
      testState.captureArtifactPanelOnly = true;
      mockWorkspace.capabilities = {
        features: ['workspace_git_check_ignore'],
        workspaceCwd: '/tmp/project',
        workspaces: [
          { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        ],
      } as typeof mockWorkspace.capabilities;
      let failed = !widen;
      let hidden = widen;
      const ignored = vi.fn(async () => {
        if (failed) throw new Error('offline');
        return { v: 1, ignoredPaths: hidden ? ['ignored.log'] : [] };
      });
      const scoped = Object.assign(
        mockWorkspace.client.workspaceByCwd('/tmp/project'),
        { workspaceGitIgnoredPaths: ignored },
      );
      mockWorkspace.client.workspaceByCwd.mockReturnValue(scoped);
      testState.messages = [
        { id: 'write-turn', role: 'user', content: 'write' },
        {
          id: 'tools',
          role: 'tool_group',
          tools: ['src/app.ts', 'ignored.log'].map((path, index) => ({
            callId: `write-${index}`,
            toolName: 'write_file',
            status: 'completed',
            args: { file_path: `/tmp/project/${path}`, content: 'source' },
          })),
        },
      ];
      const view = renderApp();
      await flush();
      act(() =>
        view.container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click(),
      );
      await flush();
      await vi.waitFor(async () => {
        await flush();
        expect(testState.latestArtifactPanelProps?.latestReviewAvailable).toBe(
          true,
        );
      });
      await act(async () => {
        if (entry === 'latest')
          testState.latestArtifactPanelProps?.onOpenLatestReview?.();
        else
          testState.latestMessageListProps?.onTurnOutputOpen?.({
            id: 'review',
            kind: 'review',
            title: 'Review',
            turnId: 'write-turn',
            changes:
              testState.latestMessageListProps?.turnFileChanges?.get(
                'write-turn',
              ) ?? [],
            workspaceCwd: '/tmp/project',
          });
      });
      const review = () =>
        testState.latestArtifactPanelProps?.tabs.find(
          (tab) => tab.kind === 'review',
        );
      expect(review()?.kind === 'review' && review()?.changes).toHaveLength(
        widen ? 1 : 2,
      );
      expect(
        review()?.kind === 'review' && review()?.sourceToolCallIds,
      ).toEqual(['write-0', 'write-1']);
      failed = false;
      hidden = !widen;
      mockConnection.status = 'disconnected';
      act(() => view.rerender());
      await flush();
      mockConnection.status = 'connected';
      act(() => view.rerender());
      await vi.waitFor(async () => {
        await flush();
        const tab = review();
        expect(
          tab?.kind === 'review' && tab.changes?.map((change) => change.path),
        ).toEqual(
          widen
            ? ['/tmp/project/src/app.ts', '/tmp/project/ignored.log']
            : ['/tmp/project/src/app.ts'],
        );
      });
    },
  );

  it('keeps a current-session review tab while loading an older turn', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review:session-1:old-turn',
          tabs: [
            {
              id: 'review:session-1:old-turn',
              kind: 'review',
              title: 'Old review',
              sourceTurnId: 'old-turn',
              sourceSessionId: 'session-1',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();

    expect(mockWorkspace.client.getSessionTranscriptPage).toHaveBeenCalledWith(
      'session-1',
      { direction: 'backward', limit: 250 },
    );
    expect(
      container.querySelector('button[title="Old review"]'),
    ).not.toBeNull();
  });

  it('restores a review when its user turn is on an older transcript page', async () => {
    mockWorkspace.client.listSessionArtifacts.mockResolvedValue({
      v: 1,
      sessionId: 'historical-session',
      artifacts: [
        {
          id: 'old-artifact',
          kind: 'code',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'Old artifact',
          workspacePath: 'src/old.ts',
          toolCallId: 'write-old',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-08-26T00:00:00.000Z',
          updatedAt: '2026-08-26T00:00:00.000Z',
        } satisfies DaemonSessionArtifact,
      ],
      generatedAt: '2026-08-26T00:00:00.000Z',
      limits: { maxArtifacts: 100 },
    });
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'historical-session',
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'tool_call',
            toolCallId: 'write-old',
            title: 'Write old file',
            status: 'completed',
            rawInput: {
              file_path: 'src/old.ts',
              content: 'export const old = true;\n',
            },
            _meta: { toolName: 'write_file' },
          },
        },
      ],
      hasMore: true,
      nextCursor: 'older-page',
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'file:/tmp/project:README.md',
          tabs: [
            {
              id: 'file:/tmp/project:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
            {
              id: 'review:historical-session:user-old',
              kind: 'review',
              title: 'Old review',
              sourceTurnId: 'user-old',
              sourceSessionId: 'historical-session',
              sourceToolCallIds: ['write-old'],
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="Old review"]')
        ?.click();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(mockWorkspace.client.listSessionArtifacts).toHaveBeenCalledWith(
          'historical-session',
        ),
      );
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Open file tree"]')
        ?.click();
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('src/old.ts');
    expect(
      Array.from(container.querySelectorAll('span')).some(
        (node) => node.textContent === 'artifact',
      ),
    ).toBe(true);
    expect(mockWorkspace.client.getSessionTranscriptPage).toHaveBeenCalledTimes(
      1,
    );
    expect(mockWorkspace.client.listSessionArtifacts).toHaveBeenCalledWith(
      'historical-session',
    );
  });

  it('stops lazy transcript restoration when the cursor does not advance', async () => {
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'historical-session',
      events: [],
      hasMore: true,
      nextCursor: 'same-cursor',
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'subagent:historical-session:stored-agent',
          tabs: [
            {
              id: 'subagent:historical-session:stored-agent',
              kind: 'subagent',
              title: 'Historical agent',
              sessionId: 'historical-session',
              rootToolCallId: 'stored-agent',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await act(async () => {
      await vi.waitFor(() =>
        expect(
          mockWorkspace.client.getSessionTranscriptPage,
        ).toHaveBeenCalledTimes(2),
      );
    });

    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('rejects a partial page during lazy transcript restoration', async () => {
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'historical-session',
      events: [],
      hasMore: false,
      partial: true,
      replayError: 'Replay conversion failed for this page',
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'subagent:historical-session:stored-agent',
          tabs: [
            {
              id: 'subagent:historical-session:stored-agent',
              kind: 'subagent',
              title: 'Historical agent',
              sessionId: 'historical-session',
              rootToolCallId: 'stored-agent',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await act(async () => {
      await vi.waitFor(() =>
        expect(
          mockWorkspace.client.getSessionTranscriptPage,
        ).toHaveBeenCalledOnce(),
      );
    });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('restores a cross-session artifact only after selecting it', async () => {
    const artifact = {
      id: 'pane-artifact',
      kind: 'report',
      storage: 'memory',
      source: 'tool',
      status: 'available',
      title: 'Pane artifact',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-08-26T00:00:00.000Z',
      updatedAt: '2026-08-26T00:00:00.000Z',
    };
    mockWorkspace.client.listSessionArtifacts.mockResolvedValue({
      v: 1,
      sessionId: 'pane-session',
      artifacts: [artifact],
      generatedAt: '2026-08-26T00:00:00.000Z',
      limits: { maxArtifacts: 100 },
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'file:/tmp/project:README.md',
          tabs: [
            {
              id: 'file:/tmp/project:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
            {
              id: 'artifact:pane-session:pane-artifact',
              kind: 'artifact',
              title: 'Pane artifact',
              artifactId: 'pane-artifact',
              sourceSessionId: 'pane-session',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    expect(mockWorkspace.client.listSessionArtifacts).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="Pane artifact"]')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.listSessionArtifacts).toHaveBeenCalledWith(
      'pane-session',
    );
    expect(document.body.textContent).not.toContain('Artifact not found.');
  });

  it('ignores a restored artifact result after switching sessions', async () => {
    mockConnection.workspaceCwd = '/workspace';
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: '/workspace',
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    };
    const artifact = {
      id: 'pane-artifact',
      kind: 'report',
      storage: 'memory',
      source: 'tool',
      status: 'available',
      title: 'Pane artifact',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-08-26T00:00:00.000Z',
      updatedAt: '2026-08-26T00:00:00.000Z',
    };
    const artifactList = deferred<{
      v: 1;
      sessionId: string;
      artifacts: (typeof artifact)[];
      generatedAt: string;
      limits: { maxArtifacts: number };
    }>();
    mockWorkspace.client.listSessionArtifacts.mockReturnValueOnce(
      artifactList.promise,
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/workspace\0session-1': {
          open: true,
          activeTabId: 'artifact:pane-session:pane-artifact',
          tabs: [
            {
              id: 'artifact:pane-session:pane-artifact',
              kind: 'artifact',
              title: 'Pane artifact',
              artifactId: 'pane-artifact',
              sourceSessionId: 'pane-session',
              workspaceCwd: '/workspace',
              workspaceId: 'primary',
            },
          ],
        },
        '/workspace\0session-2': {
          open: true,
          activeTabId: 'artifact:session-2:pane-artifact',
          tabs: [
            {
              id: 'artifact:session-2:pane-artifact',
              kind: 'artifact',
              title: 'Session 2 artifact',
              artifactId: 'pane-artifact',
              workspaceCwd: '/workspace',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { rerender } = renderApp();
    await flush();
    expect(mockWorkspace.client.listSessionArtifacts).toHaveBeenCalledWith(
      'pane-session',
    );

    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    expect(document.body.textContent).toContain('Artifact not found.');

    await act(async () => {
      artifactList.resolve({
        v: 1,
        sessionId: 'pane-session',
        artifacts: [artifact],
        generatedAt: '2026-08-26T00:00:00.000Z',
        limits: { maxArtifacts: 100 },
      });
      await artifactList.promise;
    });
    await flush();

    expect(document.body.textContent).toContain('Artifact not found.');
  });

  it('restores cross-session token usage and loads it only when selected', async () => {
    mockWorkspace.client.sessionStats.mockResolvedValue({
      v: 1,
      sessionId: 'pane-session',
      workspaceCwd: '/tmp/project',
      sessionStartTimeMs: 1,
      durationMs: 1,
      promptCount: 0,
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      sources: [],
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'file:/tmp/project:README.md',
          tabs: [
            {
              id: 'file:/tmp/project:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
            },
            {
              id: 'token-usage:pane-session',
              kind: 'token_usage',
              title: 'Pane token usage',
              sessionId: 'pane-session',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    expect(mockWorkspace.client.sessionStats).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="Pane token usage"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.sessionStats).toHaveBeenCalledWith(
      'pane-session',
    );
  });

  it('restores secondary context usage lazily with the saved owner binding', async () => {
    mockWorkspace.client.sessionContextUsage.mockClear();
    mockWorkspace.client.sessionContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'pane-session',
    });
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    // The pane-bound shape only survives restoration while its pane is live.
    renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    expect(mockWorkspace.client.sessionContextUsage).not.toHaveBeenCalled();
    expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[title="Pane context usage"]')!
        .click();
    });
    expect(mockWorkspace.client.sessionContextUsage).toHaveBeenCalledWith(
      'pane-session',
      { detail: true, silent: true },
    );
    expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
    // The payload must reach the panel, not just the call site.
    expect(document.body.textContent).toContain('pane-only-model');
  });

  it('restores a primary-session context tab through the live session actions', async () => {
    mockWorkspace.client.sessionContextUsage.mockClear();
    mockSessionActions.getContextUsage.mockClear();
    mockSessionActions.getContextUsage.mockResolvedValue({
      ...paneContextFixture,
      sessionId: 'session-1',
    });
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
            {
              id: 'context-usage:session-1',
              kind: 'context_usage',
              title: 'Context Usage',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="Context Usage"]')!
        .click();
    });
    expect(mockSessionActions.getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
    });
    expect(mockWorkspace.client.sessionContextUsage).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('pane-only-model');
  });

  it('reclaims pane-bound usage tabs restored outside a split view', async () => {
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('button[title="Pane context usage"]'),
    ).toBeNull();
    // The drop must reach storage, or every reload restores the orphan.
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toEqual(['file:README.md']);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="README.md"]')!
        .click();
    });
    expect(mockWorkspace.client.sessionContextUsage).not.toHaveBeenCalled();
  });

  it('rewires a restored trajectory tab so it can read again', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'trajectory:session-1',
          tabs: [
            {
              id: 'trajectory:session-1',
              kind: 'trajectory',
              title: 'Trajectory',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({ rightPanel: { items: ['trajectory'] } });
    await flush();
    await flush();

    // The page loader is a function, so storage cannot carry it. A restored
    // tab that is not rewired renders forever without ever asking for a page.
    expect(
      container.querySelector('button[title="Trajectory"]'),
    ).not.toBeNull();
    expect(mockWorkspace.client.getSessionTranscriptPage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ direction: 'backward' }),
    );
  });

  it.each([
    'same-session',
    'session',
    'workspace',
    'client',
    'context',
  ] as const)('isolates trajectory recovery for %s changes', async (change) => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(600);
    mockWorkspace.client.getSessionTranscriptPage.mockImplementation(
      async (_sessionId, options) => {
        const page = Number(options?.cursor ?? 0);
        return {
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '' },
                _meta: {
                  timing: {
                    kind: 'request',
                    durationMs: 100,
                    startedAt: 10000 - page * 1000,
                    promptId: `prompt-${page}`,
                    model: 'qwen-test',
                    status: 'ok',
                  },
                  qwenTranscript: { sourceRecordIds: [`record-${page}`] },
                },
              },
            },
          ],
          hasMore: page < 7,
          nextCursor: String(page + 1),
        };
      },
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'trajectory:session-1',
          tabs: [
            {
              id: 'trajectory:session-1',
              kind: 'trajectory',
              title: 'Trajectory',
              sessionId: 'session-1',
            },
            {
              id: 'file:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
            },
          ],
        },
      }),
    );
    const props = { rightPanel: { items: ['trajectory' as const] } };
    const { container, rerender } = renderApp(props);
    await flush();
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    await flush();
    expect(
      container.querySelector('[data-testid="trajectory-follow-status"]')
        ?.textContent,
    ).toBe('Earlier window');
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'qwen-test');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-request"]')!
        .click(),
    );
    const selected = container
      .querySelector('[data-testid="trajectory-row-request"]')!
      .getAttribute('data-row-key');
    const rows = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    await act(async () => {
      rows.scrollTop = 118;
      rows.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(mockWorkspace.client.getSessionTranscriptPage).toHaveBeenCalledTimes(
      8,
    );
    mockConnection.loadingTranscript = true;
    if (change === 'session') mockConnection.sessionId = 'session-2';
    if (change === 'workspace') mockConnection.workspaceCwd = '/tmp/other';
    if (change === 'client') mockWorkspace.client = { ...mockWorkspace.client };
    if (change === 'context')
      mockConnection.sessionContext = { kind: 'standalone' };
    rerender(props);
    await flush();
    if (change !== 'same-session') {
      expect(
        container.querySelector('[data-testid="trajectory-rows"]'),
      ).not.toBe(rows);
      return;
    }
    mockConnection.status = 'disconnected';
    rerender(props);
    await flush();
    mockConnection.loadingTranscript = false;
    rerender(props);
    await flush();
    mockConnection.status = 'connected';
    rerender(props);
    await flush();
    expect(mockWorkspace.client.getSessionTranscriptPage).toHaveBeenCalledTimes(
      8,
    );
    expect(
      container.querySelector('[data-testid="trajectory-follow-status"]')
        ?.textContent,
    ).toBe('Earlier window');
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')!.value,
    ).toBe('qwen-test');
    expect(
      container
        .querySelector('[data-selected="true"]')
        ?.getAttribute('data-row-key'),
    ).toBe(selected);
    expect(container.querySelector('[data-testid="trajectory-rows"]')).toBe(
      rows,
    );
    expect(rows.scrollTop).toBe(118);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-warnings"]',
        )!
        .click(),
    );
    expect(document.body.textContent).toContain(
      'History may have changed while disconnected',
    );
    expect(
      Array.from(
        container.querySelectorAll('[role="tablist"] [role="tab"]'),
      ).map((tab) => tab.getAttribute('title')),
    ).toEqual(['Trajectory', 'README.md']);
    expect(container.querySelector('button[title="README.md"]')).not.toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-follow-status"]',
        )!
        .click(),
    );
    await flush();
    expect(
      container.querySelector('[data-testid="trajectory-warnings"]'),
    ).toBeNull();
  });

  it('drops a restored trajectory tab when the host stopped listing it', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'trajectory:session-1',
          tabs: [
            {
              id: 'trajectory:session-1',
              kind: 'trajectory',
              title: 'Trajectory',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );

    // The same profile, in a host that no longer opts in. A stored tab must
    // not be a second way in: it would render the panel and keep fetching
    // transcript pages for a feature this host has turned off. `terminal` and
    // `web_preview` gate their restore the same way.
    const { container } = renderApp({ rightPanel: { items: ['review'] } });
    await flush();
    await flush();

    expect(container.querySelector('button[title="Trajectory"]')).toBeNull();
    expect(
      mockWorkspace.client.getSessionTranscriptPage,
    ).not.toHaveBeenCalled();
  });

  it('drops a restored change overview tab when the host stopped listing it', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'change_overview',
          tabs: [
            {
              id: 'change_overview',
              kind: 'change_overview',
              title: 'Change overview',
              workspaceCwd: '/tmp/project',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );

    // A stored tab must not be a second way in for a host that turned the
    // feature off: it would render the panel and keep fetching git state.
    const { container } = renderApp({ rightPanel: { items: ['review'] } });
    await flush();
    await flush();

    expect(
      container.querySelector('button[title="Change overview"]'),
    ).toBeNull();
  });

  it('round-trips a persisted change overview tab when the host lists it', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'change_overview',
          tabs: [
            {
              id: 'change_overview',
              kind: 'change_overview',
              title: 'Change overview',
              workspaceCwd: '/tmp/project',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['review', 'changeOverview'] },
    });
    await flush();
    await flush();

    expect(
      container.querySelector('button[title="Change overview"]'),
    ).not.toBeNull();
  });

  it('stamps the live session onto a change overview tab opened on the new-task page', async () => {
    // A tab opened before the first prompt has no session; the reconciliation
    // effect is the only writer that adopts the materialized session id.
    // Without it the tab runs useChangeOverview(cwd, undefined) forever: no
    // bound PRs, no base branch, no worktree scoping.
    // Align the session-less workspace cwd with the session fixture's and
    // arm the real first-prompt path (createSession materializes the session)
    // so the draft panel state carries over to the session key.
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'project', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-1';
      return { sessionId: 'session-1' };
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
    const actions = container.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
    expect(actions).not.toBeNull();
    const openButton = Array.from(actions!.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Change overview'),
    );
    expect(openButton).toBeDefined();
    await act(async () => {
      openButton!.click();
    });
    await flush();
    expect(
      container.querySelector('button[title="Change overview"]'),
    ).not.toBeNull();
    expect(mockWorkspace.client.sessionStatus).not.toHaveBeenCalled();

    // Materialize the session through the real first-prompt submission, the
    // way the new-task panel regression harness does: createSession arms the
    // draft carry-over and reports the session live.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        undefined,
        editorCommit,
      );
      await Promise.resolve();
    });
    await flush();
    // The draft carry-over persists panel state in a layout effect before the
    // passive reconciliation effect stamps the session id, so settle through
    // re-renders rather than asserting on the first flush. Assert on the
    // persisted tab itself: sessionStatus is a shared mock that sibling
    // consumers also call once a session is live, so it cannot discriminate
    // whether THIS tab adopted the session.
    await vi.waitFor(async () => {
      await flush();
      const raw = window.localStorage.getItem(
        'qwen-code-web-shell-right-panel-state',
      );
      const state = JSON.parse(raw ?? '{}') as Record<
        string,
        { tabs?: Array<{ kind?: string; sessionId?: string }> }
      >;
      const entry = state['/tmp/project\0session-1'];
      expect(
        entry?.tabs?.some(
          (tab) =>
            tab.kind === 'change_overview' && tab.sessionId === 'session-1',
        ),
      ).toBe(true);
    });
  });

  it('does not duplicate the change overview tab when opened twice', async () => {
    mockConnection.sessionId = undefined;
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
    const actions = container.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
    const openButton = Array.from(actions!.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Change overview'),
    );
    expect(openButton).toBeDefined();
    await act(async () => {
      openButton!.click();
      openButton!.click();
    });
    await flush();
    expect(
      container.querySelectorAll('button[title="Change overview"]'),
    ).toHaveLength(1);
  });

  it('opens one trajectory tab from the panel and reuses it', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': { open: true, activeTabId: null, tabs: [] },
      }),
    );
    const { container, rerender } = renderApp({
      rightPanel: { items: ['trajectory'] },
    });
    await flush();
    await flush();

    const entry = container.querySelector<HTMLButtonElement>(
      '[data-testid="right-panel-open-trajectory"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => entry!.click());
    await flush();

    expect(
      container.querySelector('button[title="Trajectory"]'),
    ).not.toBeNull();
    const panel = container.querySelector('[data-testid="trajectory-panel"]');
    mockConnection.loadingTranscript = true;
    rerender({ rightPanel: { items: ['trajectory'] } });
    await flush();
    expect(container.querySelector('[data-testid="trajectory-panel"]')).toBe(
      panel,
    );
    mockConnection.loadingTranscript = false;
    rerender({ rightPanel: { items: ['trajectory'] } });
    await flush();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.filter(
        (tab: { kind: string }) => tab.kind === 'trajectory',
      ),
    ).toEqual([
      {
        id: 'trajectory:session-1',
        kind: 'trajectory',
        title: 'Trajectory',
        sessionId: 'session-1',
      },
    ]);
    mockConnection.loadingTranscript = true;
    rerender({ rightPanel: { items: ['review'] } });
    await flush();
    expect(
      container.querySelector('[data-testid="trajectory-panel"]'),
    ).toBeNull();
  });

  it('reclaims pane-bound token usage tabs restored outside a split view', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'token-usage:pane-session',
          tabs: [
            {
              id: 'file:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
            },
            {
              id: 'token-usage:pane-session',
              kind: 'token_usage',
              title: 'Pane token usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await flush();
    // Positive control: the fixture restored, only the pane-bound tab dropped.
    expect(container.querySelector('button[title="README.md"]')).not.toBeNull();
    expect(
      container.querySelector('button[title="Pane token usage"]'),
    ).toBeNull();
    expect(mockWorkspace.client.sessionStats).not.toHaveBeenCalled();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toEqual(['file:README.md']);
  });

  it('keeps pane-bound usage tabs whose pane is live after restoration', async () => {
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    expect(
      document.body.querySelector('button[title="Pane context usage"]'),
    ).not.toBeNull();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toContain('context-usage:pane-session');
  });

  it('keeps pane-bound usage tabs when the split lands after restoration', async () => {
    // Delay the split classification so the artifact restore commits first:
    // the reclaim must wait for the split decision instead of reading the
    // still-initial view state at commit time.
    // The split router reads workspace capabilities, not the connection's.
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    } as typeof mockWorkspace.capabilities;
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let classify!: (reason: unknown) => void;
    mockWorkspace.client.getStandaloneSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        classify = reject;
      }),
    );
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    // The deferral must be real: the router awaits this call before settling.
    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalled();
    // Restore committed while the split decision was still in flight.
    expect(
      document.body.querySelector('button[title="Pane context usage"]'),
    ).not.toBeNull();
    await act(async () => {
      classify(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'Not found',
        ),
      );
    });
    await flush();
    expect(
      document.body.querySelector('button[title="Pane context usage"]'),
    ).not.toBeNull();
  });

  it('reclaims pane-bound usage tabs whose session is not a live pane', async () => {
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
            {
              id: 'token-usage:other-session',
              kind: 'token_usage',
              title: 'Orphan token usage',
              sessionId: 'other-session',
              closeWithPane: true,
            },
            {
              id: 'context-usage:other-session',
              kind: 'context_usage',
              title: 'Orphan context usage',
              sessionId: 'other-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    expect(
      document.body.querySelector('button[title="Orphan token usage"]'),
    ).toBeNull();
    expect(
      document.body.querySelector('button[title="Orphan context usage"]'),
    ).toBeNull();
    expect(mockWorkspace.client.sessionContextUsage).not.toHaveBeenCalled();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toEqual(['file:README.md']);
  });

  it('reclaims pane-bound usage tabs restored with a closed panel', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: false,
          activeTabId: 'file:README.md',
          tabs: [
            {
              id: 'file:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
            },
            {
              id: 'context-usage:other-session',
              kind: 'context_usage',
              title: 'Orphan context usage',
              sessionId: 'other-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toEqual(['file:README.md']);
  });

  it('keeps pane-bound usage tabs restored through the sessionStorage split', async () => {
    // The uncontrolled reload path: per-tab split storage, not the prop. Seeded
    // through the real save path, so the set carries its daemon-target owner.
    saveSplitSessions(['pane-session']);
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    renderApp();
    await flush();
    expect(
      document.body.querySelector('button[title="Pane context usage"]'),
    ).not.toBeNull();
  });

  it('reclaims orphan usage tabs restored through a split deep link', async () => {
    window.history.replaceState(
      null,
      '',
      '/session/session-1?split=pane-session',
    );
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
            {
              id: 'context-usage:other-session',
              kind: 'context_usage',
              title: 'Orphan context usage',
              sessionId: 'other-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    try {
      renderApp();
      await flush();
      // Positive control: the fixture restored at all (the panel portals to
      // document.body once the split view is active).
      expect(
        document.body.querySelector('button[title="README.md"]'),
      ).not.toBeNull();
      expect(
        document.body.querySelector('button[title="Orphan context usage"]'),
      ).toBeNull();
      // Assert on storage, not only the DOM: a restore that never purged the
      // orphan would bring it back on every reload.
      const persistedAfterDeepLink = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      );
      expect(
        persistedAfterDeepLink['/tmp/project\0session-1'].tabs.map(
          (tab: { id: string }) => tab.id,
        ),
      ).toEqual(['file:README.md']);
    } finally {
      window.history.replaceState(null, '', '/session/session-1');
    }
  });

  it('settles the split latch when a classification is superseded by navigation', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    } as typeof mockWorkspace.capabilities;
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let classify!: (reason: unknown) => void;
    mockWorkspace.client.getStandaloneSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        classify = reject;
      }),
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'context-usage:other-session',
          tabs: [
            {
              id: 'file:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
            },
            {
              id: 'context-usage:other-session',
              kind: 'context_usage',
              title: 'Orphan context usage',
              sessionId: 'other-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalled();
    // A navigation bump (openPanel) supersedes the in-flight classification
    // without starting a new one; the latch must still settle so the sweep
    // runs instead of stranding the orphan.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/settings');
    });
    await flush();
    await act(async () => {
      classify(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'Not found',
        ),
      );
    });
    await flush();
    // Assert on storage, not the DOM: the settings panel hides the artifact
    // panel, so absence in the DOM would pass vacuously.
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toEqual(['file:README.md']);
  });

  it('keeps live pane tabs across a language change during classification', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    } as typeof mockWorkspace.capabilities;
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let classify!: (reason: unknown) => void;
    mockWorkspace.client.getStandaloneSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        classify = reject;
      }),
    );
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    const { rerender } = renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    // closeUsageTabs identity changes with the language; the gated twin must
    // not drop the live pane tab before the split decision lands.
    rerender({ splitSessionIds: ['pane-session'], language: 'zh-CN' });
    await flush();
    expect(
      document.body.querySelector('button[title="Pane context usage"]'),
    ).not.toBeNull();
    await act(async () => {
      classify(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'Not found',
        ),
      );
    });
    await flush();
    expect(
      document.body.querySelector('button[title="Pane context usage"]'),
    ).not.toBeNull();
  });

  it('keeps pane tabs when a restore commits inside a later classification window', async () => {
    // The latch is one-way unless re-armed: an earlier settled decision must
    // not license reclaim while a newer classification is pending.
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    } as typeof mockWorkspace.capabilities;
    mockConnection.loadingTranscript = true;
    let classify!: (reason: unknown) => void;
    mockWorkspace.client.getStandaloneSession.mockReturnValue(
      new Promise((_resolve, reject) => {
        classify = reject;
      }),
    );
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    try {
      const { rerender } = renderApp();
      await flush();
      // A later classification re-arms the latch; the parked restore commits
      // inside its window and must not reclaim the live pane tab.
      rerender({ splitSessionIds: ['pane-session'] });
      await flush();
      expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalled();
      mockConnection.loadingTranscript = false;
      rerender({ splitSessionIds: ['pane-session'] });
      await flush();
      expect(
        document.body.querySelector('button[title="Pane context usage"]'),
      ).not.toBeNull();
      const persisted = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      );
      expect(
        persisted['/tmp/project\0session-1'].tabs.map(
          (tab: { id: string }) => tab.id,
        ),
      ).toContain('context-usage:pane-session');
      await act(async () => {
        classify(
          new DaemonHttpError(
            404,
            { code: 'standalone_session_not_found' },
            'Not found',
          ),
        );
      });
    } finally {
      mockConnection.loadingTranscript = false;
    }
  });

  it('settles the split latch on a terminal capabilities error', async () => {
    // A capabilities blip re-arms the latch through the controlled effect;
    // the terminal error state must settle again so reclaim still runs.
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0s2': {
          open: true,
          activeTabId: 'file:OTHER.md',
          tabs: [
            {
              id: 'file:OTHER.md',
              kind: 'file',
              title: 'OTHER.md',
              workspacePath: 'OTHER.md',
            },
            {
              id: 'context-usage:other-session',
              kind: 'context_usage',
              title: 'Orphan context usage',
              sessionId: 'other-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    const { rerender } = renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    mockWorkspace.status = 'error';
    mockConnection.sessionId = 's2';
    try {
      rerender({ splitSessionIds: ['pane-session'] });
      await flush();
      expect(
        document.body.querySelector('button[title="Orphan context usage"]'),
      ).toBeNull();
      const persisted = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      );
      expect(
        persisted['/tmp/project\0s2'].tabs.map((tab: { id: string }) => tab.id),
      ).toEqual(['file:OTHER.md']);
      // Dropping the controlled prop afterwards must not re-strand it.
      rerender({});
      await flush();
      const persistedAfter = JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      );
      expect(
        persistedAfter['/tmp/project\0s2'].tabs.map(
          (tab: { id: string }) => tab.id,
        ),
      ).toEqual(['file:OTHER.md']);
    } finally {
      mockWorkspace.status = 'connected';
      mockConnection.sessionId = 'session-1';
    }
  });

  it('keeps pane tabs while an earlier classification resolves under a newer one', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    } as typeof mockWorkspace.capabilities;
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    let classifyFirst!: (reason: unknown) => void;
    let classifySecond!: (reason: unknown) => void;
    mockWorkspace.client.getStandaloneSession
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          classifyFirst = reject;
        }),
      )
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          classifySecond = reject;
        }),
      );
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
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    const { rerender } = renderApp({ splitSessionIds: ['pane-session'] });
    await flush();
    rerender({ splitSessionIds: ['other-pane'] });
    await flush();
    // The first classification resolving must not settle while the second
    // owns the decision.
    await act(async () => {
      classifyFirst(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'Not found',
        ),
      );
    });
    await flush();
    expect(
      document.body.querySelector('button[title="Pane context usage"]'),
    ).not.toBeNull();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persisted['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toContain('context-usage:pane-session');
    await act(async () => {
      classifySecond(
        new DaemonHttpError(
          404,
          { code: 'standalone_session_not_found' },
          'Not found',
        ),
      );
    });
    await flush();
    // The owning classification settles and lands ['other-pane'], so the
    // settled sweep must reclaim the now-orphan pane tab and persist it.
    const persistedAfterSettle = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(
      persistedAfterSettle['/tmp/project\0session-1'].tabs.map(
        (tab: { id: string }) => tab.id,
      ),
    ).toEqual(['file:README.md']);
  });

  it('closes the panel when the reclaim empties the restored tab list', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'context-usage:pane-session',
          tabs: [
            {
              id: 'context-usage:pane-session',
              kind: 'context_usage',
              title: 'Pane context usage',
              sessionId: 'pane-session',
              closeWithPane: true,
            },
          ],
        },
      }),
    );
    const { container } = renderApp();
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
    const persisted = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(persisted['/tmp/project\0session-1'].open).toBe(false);
  });

  it('drops malformed persisted tabs without leaving the skeleton visible', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'broken',
          tabs: [null, { id: 'broken', kind: 'image', title: 'Broken' }],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();

    expect(
      container.querySelector('[data-testid="right-panel-loading-skeleton"]'),
    ).toBeNull();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
  });

  it('drops unknown fields from persisted tabs before restoring them', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'file:/tmp/project:README.md',
          tabs: [
            {
              id: 'file:/tmp/project:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
              previewOnly: true,
              previewContent: 'untrusted-stale-content',
              loadError: 'untrusted-error',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();

    expect(container.textContent).not.toContain('untrusted-stale-content');
    expect(container.textContent).not.toContain('untrusted-error');
  });

  it('restores Workflow after transcript load and then fetches its trace', async () => {
    mockConnection.capabilities.features = [
      'session_agents',
      'session_agent_trace',
    ];
    mockConnection.loadingTranscript = true;
    mockWorkspace.client.sessionAgentTrace.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      nodes: [
        {
          agentId: 'agent-1',
          agentType: 'reviewer',
          description: 'Review the code',
          parentSessionId: 'session-1',
          parentAgentId: null,
          rootAgentId: 'agent-1',
          status: 'completed',
          createdAt: '2026-01-01T00:00:00.000Z',
          lineageState: 'complete',
        },
      ],
      rootAgentIds: ['agent-1'],
      warnings: [],
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'workflow:session-1',
          tabs: [
            {
              id: 'workflow:session-1',
              kind: 'workflow',
              title: 'Workflow',
              sessionId: 'session-1',
              nodes: 'must-not-be-restored',
            },
          ],
        },
      }),
    );

    const { container, rerender } = renderApp();
    await flush();
    expect(mockWorkspace.client.sessionAgentTrace).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    mockConnection.loadingTranscript = false;
    rerender();
    await flush();

    expect(mockWorkspace.client.sessionAgentTrace).toHaveBeenCalledWith(
      'session-1',
      { signal: expect.any(AbortSignal) },
    );
    expect(container.textContent).toContain('reviewer');
    expect(container.textContent).not.toContain('must-not-be-restored');
  });

  it('loads Workflow only after its restored tab is selected', async () => {
    mockConnection.capabilities.features = [
      'session_agents',
      'session_agent_trace',
    ];
    mockWorkspace.client.sessionAgentTrace.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      nodes: [],
      rootAgentIds: [],
      warnings: [],
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'file:/tmp/project:README.md',
          tabs: [
            {
              id: 'file:/tmp/project:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
            },
            {
              id: 'workflow:session-1',
              kind: 'workflow',
              title: 'Workflow',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();
    expect(mockWorkspace.client.sessionAgents).not.toHaveBeenCalled();
    expect(mockWorkspace.client.sessionAgentTrace).not.toHaveBeenCalled();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="Workflow"]')
        ?.click();
    });
    await flush();

    expect(mockWorkspace.client.sessionAgents).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.client.sessionAgentTrace).toHaveBeenCalledTimes(1);
  });

  it('retries a transient Workflow trace failure', async () => {
    vi.useFakeTimers();
    mockConnection.capabilities.features = [
      'session_agents',
      'session_agent_trace',
    ];
    mockWorkspace.client.sessionAgentTrace
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue({
        v: 1,
        sessionId: 'session-1',
        nodes: [],
        rootAgentIds: [],
        warnings: [],
      });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'workflow:session-1',
          tabs: [
            {
              id: 'workflow:session-1',
              kind: 'workflow',
              title: 'Workflow',
              sessionId: 'session-1',
            },
          ],
        },
      }),
    );

    renderApp();
    await flush();
    expect(mockWorkspace.client.sessionAgentTrace).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(mockWorkspace.client.sessionAgentTrace).toHaveBeenCalledTimes(2);
  });

  it('restores an open image tab by re-fetching the attachment', async () => {
    mockConnection.loadingTranscript = true;
    mockSessionActions.readAttachment.mockResolvedValue({
      data: 'AQID',
      mimeType: 'image/png',
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'image:tab',
          tabs: [
            {
              id: 'image:tab',
              kind: 'image',
              title: 'photo.png',
              source: { kind: 'attachment', attachmentId: 'photo.png' },
            },
            {
              id: 'image:tab-2',
              kind: 'image',
              title: 'second.png',
              source: { kind: 'attachment', attachmentId: 'second.png' },
            },
            {
              id: 'image:tab-3',
              kind: 'image',
              title: 'third.png',
              source: { kind: 'attachment', attachmentId: 'third.png' },
            },
          ],
        },
      }),
    );
    const { container, rerender } = renderApp();
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="right-panel-loading-skeleton"]'),
    ).not.toBeNull();
    expect(mockSessionActions.readAttachment).not.toHaveBeenCalled();

    mockConnection.loadingTranscript = false;
    rerender();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockSessionActions.readAttachment).toHaveBeenCalledWith('photo.png');
    expect(
      container.querySelector('[data-testid="right-panel-loading-skeleton"]'),
    ).toBeNull();
    expect(mockSessionActions.readAttachment).not.toHaveBeenCalledWith(
      'second.png',
    );
    expect(mockSessionActions.readAttachment).not.toHaveBeenCalledWith(
      'third.png',
    );
    expect(
      container.querySelectorAll(
        'aside[aria-label="Right panel"] [role="tab"]',
      ),
    ).toHaveLength(3);
    const image = container.querySelector(
      'aside[aria-label="Right panel"] img',
    );
    expect(image?.getAttribute('src')).toBe('data:image/png;base64,AQID');
    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="second.png"]')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockSessionActions.readAttachment).toHaveBeenCalledWith(
      'second.png',
    );
    expect(mockSessionActions.readAttachment).not.toHaveBeenCalledWith(
      'third.png',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Close second.png"]',
        )
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockSessionActions.readAttachment).toHaveBeenCalledWith('third.png');
  });

  it('re-fetches only the active tab after switching back to a session', async () => {
    mockSessionActions.readAttachment.mockResolvedValue({
      data: 'AQID',
      mimeType: 'image/png',
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'image:photo',
          tabs: [
            {
              id: 'image:photo',
              kind: 'image',
              title: 'photo.png',
              source: { kind: 'attachment', attachmentId: 'photo.png' },
            },
            {
              id: 'image:second',
              kind: 'image',
              title: 'second.png',
              source: { kind: 'attachment', attachmentId: 'second.png' },
            },
          ],
        },
        '/tmp/project\0session-2': {
          open: false,
          activeTabId: null,
          tabs: [],
        },
      }),
    );
    const { container, rerender } = renderApp();
    await flush();
    expect(mockSessionActions.readAttachment).toHaveBeenCalledTimes(1);

    mockConnection.loadingTranscript = true;
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    mockConnection.loadingTranscript = false;
    rerender();
    await flush();

    mockConnection.loadingTranscript = true;
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    expect(
      container.querySelector('[data-testid="right-panel-loading-skeleton"]'),
    ).not.toBeNull();
    expect(mockSessionActions.readAttachment).toHaveBeenCalledTimes(1);

    mockConnection.loadingTranscript = false;
    rerender();
    await flush();
    expect(mockSessionActions.readAttachment).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.readAttachment).toHaveBeenLastCalledWith(
      'photo.png',
    );
    expect(mockSessionActions.readAttachment).not.toHaveBeenCalledWith(
      'second.png',
    );
  });

  it('does not replace a saved panel with transient session-switch state', async () => {
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-2': {
          open: true,
          activeTabId: 'terminal:saved',
          tabs: [
            {
              id: 'terminal:saved',
              kind: 'terminal',
              title: 'Saved terminal',
              workspaceCwd: '/tmp/project',
            },
          ],
        },
      }),
    );
    mockConnection.capabilities.features = ['web_terminal'];
    const { container, rerender } = renderApp({
      rightPanel: { items: ['terminal'] },
    });
    await flush();

    mockConnection.loadingTranscript = true;
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    mockConnection.sessionId = 'session-2';
    rerender();
    mockConnection.loadingTranscript = false;
    rerender();
    await flush();

    expect(
      container.querySelector('button[title="Saved terminal"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-terminal-id="terminal:saved"]')
        ?.getAttribute('data-enabled'),
    ).toBe('true');
  });

  it('restores cross-session task tabs lazily', async () => {
    const monitor: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-1',
      label: 'npm test',
      description: 'npm test',
      command: 'npm test',
      cwd: '/tmp/project',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
    };
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'nested-session',
      now: 6_000,
      tasks: [monitor, shell],
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'monitor:nested-session:monitor-1',
          tabs: [
            {
              id: 'monitor:nested-session:monitor-1',
              kind: 'monitor',
              title: 'watch server log',
              taskId: 'monitor-1',
              sessionId: 'nested-session',
            },
            {
              id: 'shell:nested-session:shell-1',
              kind: 'shell',
              title: 'npm test',
              taskId: 'shell-1',
              sessionId: 'nested-session',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    expect(mockWorkspace.client.sessionTasks).toHaveBeenCalledTimes(1);
    expect(container.querySelector('button[title="npm test"]')).not.toBeNull();
    expect(mockWorkspace.client.sessionTasks).toHaveBeenCalledWith(
      'nested-session',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="npm test"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockWorkspace.client.sessionTasks).toHaveBeenCalledTimes(2);
    expect(mockWorkspace.client.sessionTasks).toHaveBeenLastCalledWith(
      'nested-session',
    );
    const restored = testState.latestArtifactPanelProps?.tabs.find(
      (tab) => tab.kind === 'shell',
    );
    expect(restored?.kind).toBe('shell');
    if (restored?.kind !== 'shell')
      throw new Error('Shell tab was not restored');
    expect(restored.title).toBe('npm');
    await restored.sessionActions!.getTaskRuntime('shell-1');
    expect(mockWorkspace.client.sessionTaskRuntime).toHaveBeenCalledWith(
      'nested-session',
      'shell-1',
    );
    expect(mockSessionActions.getTaskRuntime).not.toHaveBeenCalled();
  });

  it('hydrates an evicted background shell tab from sessionTaskRuntime with its readable description', async () => {
    const evictedShell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'bg_evicted_1',
      label: 'Capture review-pr completion (stage 1)',
      description: 'Capture review-pr completion (stage 1)',
      command: 'sleep 590 # intentional-sleep\ngh run view 123',
      cwd: '/tmp/project',
      status: 'completed',
      startTime: 1_000,
      endTime: 601_000,
      runtimeMs: 600_000,
      exitCode: 0,
      toolUseId: 'call_stage1',
    };
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'nested-session',
      now: 700_000,
      tasks: [],
    });
    mockWorkspace.client.sessionTaskRuntime.mockResolvedValue({
      v: 1,
      sessionId: 'nested-session',
      taskId: 'bg_evicted_1',
      runtime: { outputTail: '{"status":"in_progress"}\n' },
      task: evictedShell,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'shell:nested-session:bg_evicted_1',
          tabs: [
            {
              id: 'shell:nested-session:bg_evicted_1',
              kind: 'shell',
              title: 'Capture review-pr completion (stage 1)',
              taskId: 'bg_evicted_1',
              sessionId: 'nested-session',
            },
          ],
        },
      }),
    );

    renderApp();
    await flush();
    expect(mockWorkspace.client.sessionTaskRuntime).toHaveBeenCalledWith(
      'nested-session',
      'bg_evicted_1',
    );
    const restored = testState.latestArtifactPanelProps?.tabs.find(
      (tab) => tab.kind === 'shell',
    );
    expect(restored).toMatchObject({
      kind: 'shell',
      title: 'Capture review-pr completion (stage 1)',
      task: evictedShell,
    });
  });

  it('hydrates a current-session evicted background shell tab from sessionTaskRuntime', async () => {
    const evictedShell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'bg_evicted_current',
      label: 'Capture review-pr completion (stage 2)',
      description: 'Capture review-pr completion (stage 2)',
      command: 'sleep 590 && gh run view',
      cwd: '/tmp/project',
      status: 'completed',
      startTime: 1_000,
      endTime: 601_000,
      runtimeMs: 600_000,
      exitCode: 0,
    };
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 700_000,
      tasks: [],
    });
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 700_000,
      tasks: [],
    });
    mockWorkspace.client.sessionTaskRuntime.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      taskId: 'bg_evicted_current',
      runtime: { outputTail: 'ok' },
      task: evictedShell,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'shell:bg_evicted_current',
          tabs: [
            {
              id: 'shell:bg_evicted_current',
              kind: 'shell',
              title: 'Capture review-pr completion (stage 2)',
              taskId: 'bg_evicted_current',
            },
          ],
        },
      }),
    );

    renderApp();
    await flush();
    expect(mockWorkspace.client.sessionTaskRuntime).toHaveBeenCalledWith(
      'session-1',
      'bg_evicted_current',
    );
    const tabs = testState.latestArtifactPanelProps?.tabs ?? [];
    expect(
      tabs.find((tab) => tab.id === 'shell:bg_evicted_current'),
    ).toMatchObject({
      kind: 'shell',
      title: 'Capture review-pr completion (stage 2)',
      task: evictedShell,
    });
  });

  it('rejects a mismatched task id returned by sessionTaskRuntime when hydrating the active evicted shell tab', async () => {
    const wrongShell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'bg_different_id',
      label: 'Wrong task',
      description: 'Wrong task',
      command: 'echo wrong',
      cwd: '/tmp/project',
      status: 'completed',
      startTime: 1_000,
      endTime: 2_000,
      runtimeMs: 1_000,
      exitCode: 0,
    };
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 700_000,
      tasks: [],
    });
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 700_000,
      tasks: [],
    });
    mockWorkspace.client.sessionTaskRuntime.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      taskId: 'bg_missing',
      runtime: { outputTail: 'wrong' },
      task: wrongShell,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'shell:bg_missing',
          tabs: [
            {
              id: 'shell:bg_missing',
              kind: 'shell',
              title: 'Missing shell',
              taskId: 'bg_missing',
            },
          ],
        },
      }),
    );

    renderApp();
    await flush();
    expect(mockWorkspace.client.sessionTaskRuntime).toHaveBeenCalledWith(
      'session-1',
      'bg_missing',
    );
    const tabs = testState.latestArtifactPanelProps?.tabs ?? [];
    expect(tabs.find((tab) => tab.id === 'shell:bg_missing')?.kind).toBe(
      'pending',
    );
  });

  it('does not restart current-session task restoration on transcript updates', async () => {
    const tasks =
      deferred<Awaited<ReturnType<typeof mockSessionActions.getTasks>>>();
    mockSessionActions.getTasks.mockReturnValue(tasks.promise);
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'monitor:monitor-1',
          tabs: [
            {
              id: 'monitor:monitor-1',
              kind: 'monitor',
              title: 'watch server log',
              taskId: 'monitor-1',
            },
          ],
        },
      }),
    );

    const { container, rerender } = renderApp();
    await flush();
    expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(1);

    testState.blocks = [...testState.blocks];
    rerender();
    await flush();
    expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(1);

    tasks.resolve({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [
        {
          kind: 'monitor',
          id: 'monitor-1',
          label: 'monitor-label',
          description: 'watch server log',
          status: 'running',
          startTime: 1_000,
          runtimeMs: 5_000,
          command: 'tail -f server.log',
          eventCount: 3,
          lastEventTime: 5_000,
          droppedLines: 0,
        },
      ],
    });
    await act(async () => tasks.promise);
    await flush();

    expect(
      container.querySelector('[data-testid="right-panel-loading-skeleton"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
  });

  it('keeps current-session task tabs when the restore snapshot fails', async () => {
    mockSessionActions.getTasks.mockRejectedValueOnce(new Error('offline'));
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'monitor:monitor-1',
          tabs: [
            {
              id: 'monitor:monitor-1',
              kind: 'monitor',
              title: 'watch server log',
              taskId: 'monitor-1',
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
  });

  it('keeps a tab and panel opened while restored tasks are still loading', async () => {
    const tasks =
      deferred<Awaited<ReturnType<typeof mockSessionActions.getTasks>>>();
    mockSessionActions.getTasks.mockReturnValue(tasks.promise);
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: false,
          activeTabId: 'monitor:monitor-1',
          tabs: [
            {
              id: 'monitor:monitor-1',
              kind: 'monitor',
              title: 'watch server log',
              taskId: 'monitor-1',
            },
          ],
        },
      }),
    );

    const { container, rerender } = renderApp();
    await flush();
    act(() => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'new.txt',
        text: 'opened during restore',
      });
    });
    expect(container.querySelector('button[title="new.txt"]')).not.toBeNull();

    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: [
        ...(mockConnection.capabilities?.features ?? []),
        'session_agent_trace',
      ],
    };
    rerender();
    await flush();
    expect(mockSessionActions.getTasks).toHaveBeenCalledTimes(2);
    expect(container.querySelector('button[title="new.txt"]')).not.toBeNull();

    tasks.resolve({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [
        {
          kind: 'monitor',
          id: 'monitor-1',
          label: 'monitor-label',
          description: 'watch server log',
          status: 'running',
          startTime: 1_000,
          runtimeMs: 5_000,
          command: 'tail -f server.log',
          eventCount: 3,
          lastEventTime: 5_000,
          droppedLines: 0,
        },
      ],
    });
    await act(async () => tasks.promise);
    await flush();

    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('button[title="new.txt"]')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('keeps a tab opened during restore after switching sessions', async () => {
    const tasks =
      deferred<Awaited<ReturnType<typeof mockSessionActions.getTasks>>>();
    mockSessionActions.getTasks.mockReturnValue(tasks.promise);
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'monitor:monitor-1',
          tabs: [
            {
              id: 'monitor:monitor-1',
              kind: 'monitor',
              title: 'watch server log',
              taskId: 'monitor-1',
            },
          ],
        },
      }),
    );

    const { container, rerender } = renderApp();
    await flush();
    act(() => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'new.txt',
        text: 'opened during restore',
      });
    });

    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();

    tasks.resolve({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [],
    });
    await act(async () => tasks.promise);
    await flush();

    expect(container.querySelector('button[title="new.txt"]')).not.toBeNull();
  });

  it('keeps persisted tabs when a side task resolves during restore', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    const artifacts = deferred<{ artifacts: [] }>();
    mockSessionActions.loadArtifacts.mockReturnValueOnce(artifacts.promise);
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review:stored',
          tabs: [
            {
              id: 'review:stored',
              kind: 'review',
              title: 'Stored review',
            },
          ],
        },
      }),
    );
    const creation = deferred<{
      sessionId: string;
      clientId: string;
      displayName?: string;
    }>();
    mockWorkspace.client.createSideTaskSession.mockReturnValueOnce(
      creation.promise,
    );
    const shellRef = createRef<WebShellApi>();
    const { rerender } = renderApp({ shellRef });
    await flush();

    act(() => {
      shellRef.current?.createSideTask();
    });
    await flush();
    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    rerender();
    await flush();

    await act(async () => {
      creation.resolve({
        sessionId: 'side-session-1',
        clientId: 'side-client-1',
      });
      await creation.promise;
    });
    await flush();

    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1']?.tabs.map((tab: { id: string }) => tab.id),
    ).toEqual(['review:stored', expect.stringMatching(/^side-task:draft:/)]);
  });

  it('cleans up an archived side-task tab and keeps the task restorable', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
    ];
    const sideTasks = ['archived', 'active'].map((state) => ({
      id: `side-task:${state}`,
      kind: 'side_task',
      title: `${state} side task`,
      sessionId: `${state}-side-session`,
      parentSessionId: 'session-1',
      workspaceCwd: '/tmp/project',
    }));
    const archivedSideTask = sideTasks[0];
    let archived = true;
    const unarchiveSessionsData = vi.fn(async () => {
      archived = false;
      return {
        unarchived: [archivedSideTask.sessionId],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      };
    });
    mockWorkspace.client.workspaceByCwd.mockReturnValue({
      ...mockWorkspace.client.workspaceByCwd('/tmp/project'),
      unarchiveSessionsData,
    });
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: sideTasks[0].id,
          tabs: sideTasks,
        },
      }),
    );
    mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
      async (_cwd: string, options?: { archiveState?: string }) => ({
        sessions: sideTasks
          .filter((tab) =>
            options?.archiveState === 'archived'
              ? tab === archivedSideTask && archived
              : tab !== archivedSideTask || !archived,
          )
          .map((tab) => ({
            sessionId: tab.sessionId,
            displayName: tab.title,
            workspaceCwd: tab.workspaceCwd,
          })),
      }),
    );

    const { container } = renderApp();
    await flush();
    await flush();

    expect(mockWorkspace.client.listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/tmp/project',
      expect.objectContaining({
        archiveState: 'archived',
        sourceId: 'session-1',
      }),
    );
    const saved = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1'];
    expect(saved?.tabs.map((tab: { id: string }) => tab.id)).toEqual([
      'side-task:active',
    ]);
    expect(saved?.activeTabId).toBe('side-task:active');

    const closeActiveTab = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close active side task"]',
    );
    expect(closeActiveTab).not.toBeNull();
    act(() => closeActiveTab!.click());

    const reopenPanel = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );
    expect(reopenPanel).not.toBeNull();
    act(() => reopenPanel!.click());
    await flush();

    const taskMenu = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    expect(taskMenu).toBeDefined();
    act(() => {
      taskMenu!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    const archivedMenu = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archived (1)');
    expect(archivedMenu).toBeDefined();
    act(() => archivedMenu!.click());

    const restore = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find(
      (item) =>
        item.textContent?.includes(archivedSideTask.title) &&
        item.textContent.includes('Restore'),
    );
    expect(restore).toBeDefined();
    await act(async () => restore!.click());

    expect(unarchiveSessionsData).toHaveBeenCalledExactlyOnceWith([
      archivedSideTask.sessionId,
    ]);
    expect(testState.latestArtifactPanelProps?.archivedSideTasks).toEqual([]);
    expect(testState.latestArtifactPanelProps?.sideTasks).toContainEqual(
      expect.objectContaining({ sessionId: archivedSideTask.sessionId }),
    );
    expect(testState.latestArtifactPanelProps?.tabs).toEqual([]);
  });

  it.each(['open', 'closed', 'reopened', 'reopened during a scan'] as const)(
    'cleans a saved side-task tab from a later archive page with the panel %s',
    async (panel) => {
      mockConnection.capabilities.features = [
        'session_side_task',
        'session_archive',
      ];
      const tab = {
        id: 'side-task:old',
        kind: 'side_task',
        title: 'Old side task',
        sessionId: 'old-side-session',
        parentSessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      };
      const storageKey = 'qwen-code-web-shell-right-panel-state';
      const sessionKey = '/tmp/project\0session-1';
      const retainedTabs =
        panel === 'reopened during a scan'
          ? [
              {
                id: 'file:notes',
                kind: 'file',
                title: 'notes.md',
                workspacePath: 'notes.md',
              },
            ]
          : [];
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          [sessionKey]: {
            open: panel !== 'closed',
            activeTabId: tab.id,
            tabs: [...retainedTabs, tab],
          },
        }),
      );
      const reopens =
        panel === 'reopened' || panel === 'reopened during a scan';
      let archived = !reopens;
      let finishStaleScan!: () => void;
      const staleScan = new Promise<void>((resolve) => {
        finishStaleScan = resolve;
      });
      mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
        async (
          _cwd: string,
          options?: { archiveState?: string; cursor?: string },
        ) => {
          if (options?.archiveState !== 'archived') {
            return { sessions: archived ? [] : [tab] };
          }
          if (options.cursor === 'stale') {
            await staleScan;
            return { sessions: [] };
          }
          if (!archived) {
            return panel === 'reopened during a scan'
              ? { sessions: [], nextCursor: 'stale' }
              : { sessions: [] };
          }
          return options.cursor === 'next'
            ? { sessions: [tab] }
            : {
                sessions: [{ ...tab, sessionId: 'other-archived' }],
                nextCursor: 'next',
              };
        },
      );
      const savedTabs = () =>
        JSON.parse(window.localStorage.getItem(storageKey) ?? '{}')[sessionKey]
          ?.tabs ?? [];

      const { container } = renderApp();
      await flush();
      if (reopens) {
        const archivedCalls = () =>
          vi
            .mocked(mockWorkspace.client.listWorkspaceSessionsPage)
            .mock.calls.filter(
              ([, options]) => options?.archiveState === 'archived',
            ).length;
        const beforeMenu = archivedCalls();
        await act(async () => {
          testState.latestArtifactPanelProps?.onSideTaskMenuOpen?.();
        });
        await flush();
        expect(archivedCalls()).toBe(beforeMenu);
        expect(savedTabs().map((saved: { id: string }) => saved.id)).toEqual([
          ...retainedTabs.map((retained) => retained.id),
          tab.id,
        ]);
        const togglePanel = () => {
          const toggle = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          );
          expect(toggle).not.toBeNull();
          act(() => toggle!.click());
        };
        togglePanel();
        await flush();
        expect(archivedCalls()).toBe(beforeMenu);
        archived = true;
        togglePanel();
      }
      await flush();
      expect(
        mockWorkspace.client.listWorkspaceSessionsPage,
      ).toHaveBeenCalledWith(
        '/tmp/project',
        expect.objectContaining({ archiveState: 'archived', cursor: 'next' }),
      );
      expect(savedTabs().map((saved: { id: string }) => saved.id)).toEqual(
        retainedTabs.map((retained) => retained.id),
      );
      finishStaleScan();
      await flush();
      if (panel === 'reopened during a scan') {
        const archivedItems =
          testState.latestArtifactPanelProps?.archivedSideTasks;
        expect(archivedItems).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ sessionId: tab.sessionId }),
          ]),
        );
      }
    },
  );

  it.each(['transient', 'persistent', 'repeated cursor'] as const)(
    'handles a %s error during archived side-task pagination',
    async (failure) => {
      mockConnection.capabilities.features = [
        'session_side_task',
        'session_archive',
      ];
      const storageKey = 'qwen-code-web-shell-right-panel-state';
      const sessionKey = '/tmp/project\0session-1';
      const tab = {
        id: 'side-task:old',
        kind: 'side_task',
        title: 'Old side task',
        sessionId: 'old-side-session',
        parentSessionId: 'session-1',
        workspaceCwd: '/tmp/project',
      };
      const earlyTab = {
        ...tab,
        id: 'side-task:early',
        sessionId: 'another-archived-task',
      };
      const retainedTab = {
        id: 'file:notes',
        kind: 'file',
        title: 'notes.md',
        workspacePath: 'notes.md',
      };
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          [sessionKey]: {
            open: true,
            activeTabId: tab.id,
            tabs: [retainedTab, earlyTab, tab],
          },
        }),
      );
      let laterPageCalls = 0;
      let recovered = false;
      let allowFirstPage!: () => void;
      const firstPage = new Promise<void>((resolve) => {
        allowFirstPage = resolve;
      });
      let allowRetry!: () => void;
      const retryPage = new Promise<void>((resolve) => {
        allowRetry = resolve;
      });
      mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
        async (
          _cwd: string,
          options?: { archiveState?: string; cursor?: string },
        ) => {
          if (options?.archiveState !== 'archived') return { sessions: [] };
          if (options.cursor === undefined) {
            if (recovered) await retryPage;
            return {
              sessions: [earlyTab],
              nextCursor: 'next',
            };
          }
          laterPageCalls += 1;
          await firstPage;
          if (recovered || (failure === 'transient' && laterPageCalls === 2)) {
            return { sessions: [tab] };
          }
          if (failure === 'repeated cursor') {
            return { sessions: [tab], nextCursor: 'next' };
          }
          throw new Error('Archived catalog unavailable');
        },
      );

      renderApp();
      await flush();
      await flush();

      expect(laterPageCalls).toBe(1);
      expect(testState.latestArtifactPanelProps?.sideTasksLoading).toBe(false);
      allowFirstPage();
      await flush();

      if (failure !== 'transient') {
        expect(testState.latestArtifactPanelProps).toMatchObject({
          archivedSideTasks: [
            expect.objectContaining({ sessionId: 'another-archived-task' }),
            ...(failure === 'repeated cursor'
              ? [expect.objectContaining({ sessionId: tab.sessionId })]
              : []),
          ],
          sideTaskArchiveLoadFailed: true,
          sideTasksLoading: false,
          tabs: [
            expect.objectContaining({ id: retainedTab.id }),
            ...(failure === 'repeated cursor'
              ? []
              : [expect.objectContaining({ id: tab.id })]),
          ],
        });
        recovered = true;
        const list = vi.mocked(mockWorkspace.client.listWorkspaceSessionsPage);
        const countFirstPageCalls = () =>
          list.mock.calls.filter(
            ([, options]) =>
              options?.archiveState === 'archived' &&
              options.cursor === undefined,
          ).length;
        const retryFirstPageCalls = countFirstPageCalls();
        await act(async () => {
          testState.latestArtifactPanelProps?.onRetrySideTaskArchive?.();
          testState.latestArtifactPanelProps?.onRetrySideTaskArchive?.();
        });
        expect(countFirstPageCalls()).toBe(retryFirstPageCalls + 1);
        expect(testState.latestArtifactPanelProps).toMatchObject({
          sideTaskArchiveLoadFailed: false,
          sideTaskArchiveRetrying: true,
        });
        allowRetry();
        await flush();
        await flush();
      }

      expect(laterPageCalls).toBe(failure === 'persistent' ? 3 : 2);
      expect(testState.latestArtifactPanelProps).toMatchObject({
        archivedSideTasks: [
          expect.objectContaining({ sessionId: 'another-archived-task' }),
          expect.objectContaining({ sessionId: tab.sessionId }),
        ],
        sideTaskArchiveLoadFailed: false,
        sideTaskArchiveRetrying: false,
      });
      const stored = JSON.parse(
        window.localStorage.getItem(storageKey) ?? '{}',
      );
      expect(stored[sessionKey]?.tabs).toEqual([
        expect.objectContaining({ id: retainedTab.id }),
      ]);
    },
  );

  it('does not load the side-task archive for a closed panel with only a file tab', async () => {
    mockConnection.capabilities.features = [
      'session_side_task',
      'session_archive',
    ];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: false,
          activeTabId: 'file:notes',
          tabs: [
            {
              id: 'file:notes',
              kind: 'file',
              title: 'notes.md',
              workspacePath: 'notes.md',
            },
          ],
        },
      }),
    );
    const list = vi.fn(async () => ({ sessions: [] }));
    mockWorkspace.client.listWorkspaceSessionsPage = list;

    renderApp();
    await flush();
    const stored = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    );
    expect(stored['/tmp/project\0session-1']?.tabs).toContainEqual(
      expect.objectContaining({ id: 'file:notes' }),
    );
    expect(list).not.toHaveBeenCalledWith(
      '/tmp/project',
      expect.objectContaining({
        archiveState: 'archived',
        sourceType: 'side_task',
        sourceId: 'session-1',
      }),
    );
  });

  it('shows an error when a restored attachment cannot be read', async () => {
    mockSessionActions.readAttachment.mockRejectedValueOnce(
      new Error('attachment gone'),
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'image:missing',
          tabs: [
            {
              id: 'image:missing',
              kind: 'image',
              title: 'missing.png',
              source: {
                kind: 'attachment',
                attachmentId: 'missing.png',
              },
            },
          ],
        },
      }),
    );

    const { container } = renderApp();
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'attachment gone',
    );
  });

  it('persists attachment file tabs without their blob bytes', async () => {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'notes.txt',
        attachmentId: 'attachment-1',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    const stored =
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
      '{}';
    const persisted = JSON.parse(stored)['/tmp/project\0session-1'];
    expect(persisted?.open).toBe(true);
    expect(persisted?.tabs).toEqual([
      expect.objectContaining({
        kind: 'file',
        attachmentId: 'attachment-1',
      }),
    ]);
    expect(persisted?.tabs[0]).not.toHaveProperty('previewData');
    expect(persisted?.tabs[0]).not.toHaveProperty('previewContent');
    expect(stored).not.toContain('aGVsbG8=');
  });

  it('opens a monitor tool from the transcript in the right panel', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
      toolUseId: 'monitor-call',
    };
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [task],
    });
    mockConnection.capabilities.features = ['session_monitor_tool_correlation'];
    const { container } = renderApp();
    await flush();
    expect(testState.latestMonitorDetailsOnOpen).toBeTypeOf('function');

    let opened = false;
    await act(async () => {
      opened =
        (await testState.latestMonitorDetailsOnOpen?.({
          callId: 'monitor-call',
          toolName: 'monitor',
          status: 'completed',
        })) ?? false;
    });
    await flush();

    expect(opened).toBe(true);
    expect(mockSessionActions.getTasks).toHaveBeenCalled();
    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(1);
    const persistedTab = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1']?.tabs[0];
    expect(persistedTab).toMatchObject({
      kind: 'monitor',
      taskId: 'monitor-1',
    });
    expect(persistedTab).not.toHaveProperty('task');
    expect(persistedTab).not.toHaveProperty('sessionActions');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });

    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
  });

  it('expands the right panel to fullscreen and shrinks it back from the toolbar or Escape', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
      toolUseId: 'monitor-call',
    };
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [task],
    });
    mockConnection.capabilities.features = ['session_monitor_tool_correlation'];
    const workspaceGit = vi.fn().mockResolvedValue({ branch: 'main' });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const { container } = renderApp({ composerToolbarActions: ['gitBranch'] });
    await flush();
    expect(testState.latestMonitorDetailsOnOpen).toBeTypeOf('function');

    await act(async () => {
      await testState.latestMonitorDetailsOnOpen?.({
        callId: 'monitor-call',
        toolName: 'monitor',
        status: 'completed',
      });
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();

    const dockedAside = container.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(dockedAside).not.toBeNull();
    const enterFullscreen = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    );
    expect(enterFullscreen).not.toBeNull();
    await act(async () => {
      enterFullscreen?.click();
      await Promise.resolve();
    });

    workspaceGit.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(workspaceGit).not.toHaveBeenCalled();

    const fullscreenOverlay = document.querySelector(
      '[class*="artifactPanelFullscreen"]',
    );
    expect(fullscreenOverlay).not.toBeNull();
    const fullscreenAside = fullscreenOverlay?.querySelector('aside');
    // The docked instance must stay mounted across the mode change — a
    // remount would silently discard panel-local state (drafts, scroll).
    expect(fullscreenAside).toBe(dockedAside);
    expect(fullscreenAside?.className).toContain('panelFullscreen');
    // The fullscreen surface renders through the top-level portal root so a
    // transformed/stacking-context host ancestor cannot trap the fixed panel.
    expect(
      fullscreenOverlay?.closest('[data-web-shell-portal-root]'),
    ).not.toBeNull();
    // Modal role/name parity with the floating variant, where vaul's Radix
    // dialog supplies them.
    expect(fullscreenOverlay?.getAttribute('role')).toBe('dialog');
    expect(fullscreenOverlay?.getAttribute('aria-label')).toBe('Right panel');
    // Chat-only interaction is gated while the surface covers the chat.
    expect(testState.latestChatEditorProps?.disabled).toBe(true);
    // Panel toasts elevate alongside the surface.
    expect(testState.latestToastHostElevated).toBe(true);
    // The covered shells must drop out of layout, tab order, and AT while the
    // opaque surface is up — keyboard/AT reaching them behind the overlay is
    // exactly what the hiding prevents.
    const messages = container.querySelector('[data-testid="messages"]');
    expect(messages).not.toBeNull();
    expect(messages?.closest('[aria-hidden="true"]')).not.toBeNull();
    const sidebarShell = container.querySelector('[data-sidebar-shell]');
    expect(sidebarShell).not.toBeNull();
    expect(sidebarShell?.getAttribute('aria-hidden')).toBe('true');
    expect(sidebarShell?.className).toContain('chatViewHidden');
    const contextShell = container.querySelector('[class*="contextShell"]');
    expect(contextShell).not.toBeNull();
    expect(contextShell?.getAttribute('aria-hidden')).toBe('true');
    expect(contextShell?.className).toContain('chatViewHidden');
    const exitFullscreenButton =
      fullscreenAside?.querySelector<HTMLButtonElement>(
        'button[aria-label="Exit fullscreen"]',
      );
    expect(exitFullscreenButton).not.toBeNull();
    expect(container.querySelector('[role="separator"]')).toBeNull();

    await act(async () => {
      exitFullscreenButton?.click();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    // The same instance must survive the shrink too — the resize handle
    // remounting beside it must not displace the panel's tree position.
    expect(container.querySelector('aside[aria-label="Right panel"]')).toBe(
      dockedAside,
    );
    // The surface moved back into the app tree's layout slot, and the chat
    // interaction gate and toast elevation reset with it.
    expect(container.contains(dockedAside)).toBe(true);
    // The docked (non-modal) panel drops the dialog role again.
    expect(
      dockedAside
        ?.closest('[class*="artifactPanelDock"]')
        ?.getAttribute('role'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
    expect(testState.latestToastHostElevated).toBe(false);
    // The dock node just swapped back from fullscreen: suppress its open
    // animation so the already-open panel doesn't re-play the slide-in.
    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).not.toBeNull();

    await act(async () => {
      enterFullscreen?.click();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    await act(async () => {
      document
        .querySelector('[class*="artifactPanelFullscreen"]')
        ?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      await Promise.resolve();
    });

    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();
    // Exiting fullscreen restores the covered shells to layout and AT.
    expect(messages?.closest('[aria-hidden="true"]')).toBeNull();
    expect(sidebarShell?.getAttribute('aria-hidden')).toBeNull();
    expect(sidebarShell?.className).not.toContain('chatViewHidden');
    expect(contextShell?.getAttribute('aria-hidden')).toBeNull();
    expect(contextShell?.className).not.toContain('chatViewHidden');
  });

  it('labels the fullscreen right panel dialog in Chinese under zh-CN', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-zh-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
      toolUseId: 'monitor-call',
    };
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [task],
    });
    mockConnection.capabilities.features = ['session_monitor_tool_correlation'];
    const { container } = renderApp({ language: 'zh-CN' });
    await flush();

    await act(async () => {
      await testState.latestMonitorDetailsOnOpen?.({
        callId: 'monitor-call',
        toolName: 'monitor',
        status: 'completed',
      });
      await Promise.resolve();
    });
    await flush();

    const enterFullscreen = container.querySelector<HTMLButtonElement>(
      'button[aria-label="全屏"]',
    );
    expect(enterFullscreen).not.toBeNull();
    await act(async () => {
      enterFullscreen?.click();
      await Promise.resolve();
    });

    const fullscreenOverlay = document.querySelector(
      '[class*="artifactPanelFullscreen"]',
    );
    expect(fullscreenOverlay?.getAttribute('role')).toBe('dialog');
    expect(fullscreenOverlay?.getAttribute('aria-label')).toBe('右侧面板');
  });

  it('merges a reopened monitor into its existing tab', async () => {
    const stopped: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'stopped watch',
      status: 'cancelled',
      startTime: 1_000,
      runtimeMs: 5_000,
      endTime: 6_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    mockConnection.capabilities.features = ['session_monitor_tool_correlation'];
    mockSessionActions.getTasks.mockResolvedValueOnce({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [{ ...stopped, toolUseId: 'monitor-call' }],
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      await testState.latestMonitorDetailsOnOpen?.({
        callId: 'monitor-call',
        toolName: 'monitor',
        status: 'completed',
      });
    });
    await flush();

    let tabs =
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]');
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.getAttribute('title')).toBe('stopped watch');

    const running: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'running watch',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    mockSessionActions.getTasks.mockResolvedValueOnce({
      v: 1,
      sessionId: 'session-1',
      now: 7_000,
      tasks: [{ ...running, toolUseId: 'monitor-call' }],
    });
    await act(async () => {
      await testState.latestMonitorDetailsOnOpen?.({
        callId: 'monitor-call',
        toolName: 'monitor',
        status: 'completed',
      });
    });
    await flush();

    tabs = container.querySelectorAll<HTMLButtonElement>('button[role="tab"]');
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.getAttribute('title')).toBe('stopped watch');
    expect(container.querySelector('button[title="running watch"]')).toBeNull();
  });

  it('updates an open monitor tab from background task polling', async () => {
    const running: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
      toolUseId: 'monitor-call',
    };
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [running],
    });
    mockConnection.capabilities.features = ['session_monitor_tool_correlation'];
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      await testState.latestMonitorDetailsOnOpen?.({
        callId: 'monitor-call',
        toolName: 'monitor',
        status: 'completed',
      });
    });
    await flush();
    expect(
      container.querySelector('button[title="watch server log"]'),
    ).not.toBeNull();

    testState.backgroundTasks = [
      { ...running, description: 'updated watch', runtimeMs: 9_000 },
    ];
    rerender();
    await flush();

    expect(
      container.querySelector('button[title="updated watch"]'),
    ).not.toBeNull();
  });

  it('returns to inline behavior when a capable daemon has no matching task', async () => {
    mockConnection.capabilities.features = ['session_monitor_tool_correlation'];
    renderApp();
    await flush();

    let opened = true;
    await act(async () => {
      opened =
        (await testState.latestMonitorDetailsOnOpen?.({
          callId: 'monitor-call',
          toolName: 'monitor',
          status: 'completed',
        })) ?? true;
    });

    expect(opened).toBe(false);
    expect(mockSessionActions.getTasks).toHaveBeenCalled();
  });

  it('ignores a monitor task response after switching sessions', async () => {
    let resolveTasks:
      | ((snapshot: {
          v: 1;
          sessionId: string;
          now: number;
          tasks: DaemonSessionMonitorTaskStatus[];
        }) => void)
      | undefined;
    mockSessionActions.getTasks.mockReturnValue(
      new Promise((resolve) => {
        resolveTasks = resolve;
      }),
    );
    mockConnection.capabilities.features = ['session_monitor_tool_correlation'];
    const { container, rerender } = renderApp();
    await flush();
    const openMonitor = testState.latestMonitorDetailsOnOpen;
    expect(openMonitor).toBeTypeOf('function');

    const openedPromise = openMonitor?.({
      callId: 'monitor-call',
      toolName: 'monitor',
      status: 'completed',
    });
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();

    await act(async () => {
      resolveTasks?.({
        v: 1,
        sessionId: 'session-1',
        now: 6_000,
        tasks: [
          {
            kind: 'monitor',
            id: 'monitor-1',
            label: 'monitor-label',
            description: 'watch old session',
            status: 'running',
            startTime: 1_000,
            runtimeMs: 5_000,
            command: 'tail -f old.log',
            eventCount: 3,
            lastEventTime: 5_000,
            droppedLines: 0,
            toolUseId: 'monitor-call',
          },
        ],
      });
      expect(await openedPromise).toBe(false);
    });

    expect(
      container.querySelector('button[title="watch old session"]'),
    ).toBeNull();
    expect(testState.latestBackgroundTasksRefreshTrigger).toBe(0);
  });
});
