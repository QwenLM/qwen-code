// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { mockWorkspace, renderApp, flush, testState } from './test/app-fixture';

function setupWorkspaceGitDiff(filePath = 'pending.ts') {
  const baseWorkspace = mockWorkspace.client.workspaceByCwd();
  const workspaceGitDiff = vi.fn().mockResolvedValue({
    available: true,
    filesCount: 1,
    linesAdded: 1,
    linesRemoved: 0,
    hiddenCount: 0,
    files: [
      {
        path: filePath,
        added: 1,
        removed: 0,
        isBinary: false,
        isUntracked: false,
        isDeleted: false,
      },
    ],
  });
  mockWorkspace.client.workspaceByCwd.mockReturnValue({
    ...baseWorkspace,
    workspaceGitDiff,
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
  return workspaceGitDiff;
}

function transcriptPage(
  sessionId: string,
  file?: { toolCallId: string; path: string; content: string },
) {
  return {
    v: 1,
    sessionId,
    events: file
      ? [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'tool_call',
              toolCallId: file.toolCallId,
              title: 'Write file',
              status: 'completed',
              rawInput: { file_path: file.path, content: file.content },
              _meta: { toolName: 'write_file' },
            },
          },
        ]
      : [],
    hasMore: false,
  };
}

function writeFileTurnMessages(
  toolCallId: string,
  path: string,
  content: string,
) {
  return [
    { id: 'user-1', role: 'user', content: 'write the file' },
    {
      id: 'tools-1',
      role: 'tool_group',
      tools: [
        {
          callId: toolCallId,
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: path, content },
        },
      ],
    },
  ];
}

describe('App unified Changes history restore', () => {
  it('falls back to Uncommitted when a turn-origin Changes tab history is missing', async () => {
    const workspaceGitDiff = setupWorkspaceGitDiff();
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue(
      transcriptPage('session-1'),
    );
    testState.messages = [];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review',
          tabs: [
            {
              id: 'review',
              kind: 'review',
              title: 'Changes',
              sourceSessionId: 'session-1',
              sourceTurnId: 'gone-turn',
              sourceToolCallIds: ['gone-tool'],
              initialScope: 'turn',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['review', 'changeOverview'] },
    });

    await vi.waitFor(async () => {
      await flush();
      expect(workspaceGitDiff).toHaveBeenCalled();
      expect(container.textContent).not.toContain('Failed to restore panel');
      const uncommitted = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes('Uncommitted'));
      expect(uncommitted?.getAttribute('aria-selected')).toBe('true');
      expect(
        container.querySelector('button[aria-label="Refresh"]'),
      ).not.toBeNull();
    });
  });

  it('restores the selected Turn when a turn-origin Changes tab history is available', async () => {
    setupWorkspaceGitDiff();
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue(
      transcriptPage('session-1', {
        toolCallId: 'write-old',
        path: 'src/old.ts',
        content: 'export const old = true;\n',
      }),
    );
    testState.messages = writeFileTurnMessages(
      'write-new',
      'src/edited.ts',
      'export const edited = true;\n',
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review',
          tabs: [
            {
              id: 'review',
              kind: 'review',
              title: 'Changes',
              sourceSessionId: 'session-1',
              sourceTurnId: 'old-turn',
              sourceToolCallIds: ['write-old'],
              initialScope: 'turn',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['review', 'changeOverview'] },
    });

    await vi.waitFor(async () => {
      await flush();
      const selectedTexts = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[role="tab"][aria-selected="true"]',
        ),
      ).map((tab) => tab.textContent ?? '');
      expect(selectedTexts.some((text) => text.includes('Turn'))).toBe(true);
      expect(container.textContent).toContain('src/old.ts');
      expect(container.textContent).not.toContain('Failed to restore panel');
    });
  });

  it('shows Uncommitted for a changeOverview-only host even when Turn restore fails', async () => {
    const workspaceGitDiff = setupWorkspaceGitDiff();
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue(
      transcriptPage('session-1'),
    );
    testState.messages = [];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review',
          tabs: [
            {
              id: 'review',
              kind: 'review',
              title: 'Changes',
              sourceSessionId: 'session-1',
              sourceTurnId: 'gone-turn',
              sourceToolCallIds: ['gone-tool'],
              initialScope: 'turn',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['changeOverview'] },
    });

    await vi.waitFor(async () => {
      await flush();
      expect(workspaceGitDiff).toHaveBeenCalled();
      expect(container.textContent).not.toContain('Failed to restore panel');
      const uncommitted = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes('Uncommitted'));
      expect(uncommitted?.getAttribute('aria-selected')).toBe('true');
      expect(
        container.querySelector('button[aria-label="Refresh"]'),
      ).not.toBeNull();
    });
  });

  it('coalesces in-flight history loads and retries after a transient failure', async () => {
    setupWorkspaceGitDiff();
    testState.messages = [];
    const resolvedPages: Array<(value: unknown) => void> = [];
    mockWorkspace.client.getSessionTranscriptPage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvedPages.push(resolve);
        }),
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review',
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
              id: 'review',
              kind: 'review',
              title: 'Old review',
              sourceSessionId: 'session-1',
              sourceTurnId: 'old-turn',
              sourceToolCallIds: ['write-old'],
              initialScope: 'uncommitted',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['review', 'changeOverview'] },
    });
    await vi.waitFor(async () => {
      await flush();
      expect(resolvedPages).toHaveLength(1);
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="README.md"]')
        ?.click();
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="Old review"]')
        ?.click();
    });
    await flush();
    expect(resolvedPages).toHaveLength(1);

    await act(async () => {
      resolvedPages[0]!({
        v: 1,
        sessionId: 'session-1',
        events: [],
        partial: true,
        hasMore: false,
      });
      await Promise.resolve();
    });
    await flush();
    expect(resolvedPages).toHaveLength(1);
    expect(container.textContent).not.toContain('Failed to restore panel');

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="README.md"]')
        ?.click();
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="Old review"]')
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(resolvedPages).toHaveLength(2);
    });

    await act(async () => {
      resolvedPages[1]!(
        transcriptPage('session-1', {
          toolCallId: 'write-old',
          path: 'src/old.ts',
          content: 'export const old = true;\n',
        }),
      );
      await Promise.resolve();
    });
    await vi.waitFor(async () => {
      await flush();
      const turnTab = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes('Turn'));
      expect(turnTab).toBeDefined();
    });
    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        .find((tab) => tab.textContent?.includes('Turn'))
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(container.textContent).toContain('src/old.ts');
    });
  });

  it.each([
    [
      'review-first',
      (
        reviewTab: Record<string, unknown>,
        overviewTab: Record<string, unknown>,
      ) => [reviewTab, overviewTab],
    ],
    [
      'overview-first',
      (
        reviewTab: Record<string, unknown>,
        overviewTab: Record<string, unknown>,
      ) => [overviewTab, reviewTab],
    ],
  ])(
    'keeps Uncommitted selected when history loads for a legacy active Git overview (%s)',
    async (orderName, buildTabs) => {
      void orderName;
      setupWorkspaceGitDiff();
      testState.messages = [];
      const resolvers: Array<(value: unknown) => void> = [];
      mockWorkspace.client.getSessionTranscriptPage.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvers.push(resolve);
          }),
      );
      const reviewTab = {
        id: 'review',
        kind: 'review',
        title: 'Old review',
        sourceSessionId: 'session-1',
        sourceTurnId: 'old-turn',
        sourceToolCallIds: ['write-old'],
        workspaceCwd: '/tmp/project',
        workspaceId: 'primary',
      };
      const overviewTab = {
        id: 'change_overview',
        kind: 'change_overview',
        title: 'Change overview',
        workspaceCwd: '/tmp/project',
        workspaceId: 'primary',
        sessionId: 'session-1',
      };
      window.localStorage.setItem(
        'qwen-code-web-shell-right-panel-state',
        JSON.stringify({
          '/tmp/project\0session-1': {
            open: true,
            activeTabId: 'change_overview',
            tabs: buildTabs(reviewTab, overviewTab),
          },
        }),
      );

      const { container } = renderApp({
        rightPanel: { items: ['review', 'changeOverview'] },
      });
      await vi.waitFor(async () => {
        await flush();
        expect(resolvers).toHaveLength(1);
        const uncommitted = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
        ).find((tab) => tab.textContent?.includes('Uncommitted'));
        expect(uncommitted?.getAttribute('aria-selected')).toBe('true');
      });

      await act(async () => {
        resolvers[0]!(
          transcriptPage('session-1', {
            toolCallId: 'write-old',
            path: 'src/old.ts',
            content: 'export const old = true;\n',
          }),
        );
        await Promise.resolve();
      });

      let turnTab: HTMLButtonElement | undefined;
      await vi.waitFor(async () => {
        await flush();
        const scopeTabs = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
        );
        turnTab = scopeTabs.find((tab) => tab.textContent?.includes('Turn'));
        expect(turnTab).toBeDefined();
        const selectedTexts = scopeTabs
          .filter((tab) => tab.getAttribute('aria-selected') === 'true')
          .map((tab) => tab.textContent ?? '');
        expect(selectedTexts.some((text) => text.includes('Uncommitted'))).toBe(
          true,
        );
        expect(selectedTexts.some((text) => text.includes('Turn'))).toBe(false);
      });

      act(() => {
        turnTab!.click();
      });
      await vi.waitFor(async () => {
        await flush();
        expect(container.textContent).toContain('src/old.ts');
      });
    },
  );

  it('preserves selectedPath and expands the file when restoring Turn history', async () => {
    setupWorkspaceGitDiff();
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue(
      transcriptPage('session-1', {
        toolCallId: 'write-app',
        path: 'src/app.ts',
        content: 'export const app = true;\n',
      }),
    );
    testState.messages = [];
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review',
          tabs: [
            {
              id: 'review',
              kind: 'review',
              title: 'Changes',
              sourceSessionId: 'session-1',
              sourceTurnId: 'old-turn',
              sourceToolCallIds: ['write-app'],
              initialScope: 'turn',
              selectedPath: 'src/app.ts',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['review', 'changeOverview'] },
    });

    await vi.waitFor(async () => {
      await flush();
      const expanded = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      ).find(
        (button) =>
          button.getAttribute('aria-expanded') === 'true' &&
          button.getAttribute('aria-label')?.endsWith('src/app.ts'),
      );
      expect(expanded).toBeDefined();
      const raw = window.localStorage.getItem(
        'qwen-code-web-shell-right-panel-state',
      );
      const state = JSON.parse(raw ?? '{}') as Record<
        string,
        { tabs?: Array<{ id?: string; selectedPath?: string }> }
      >;
      const saved = state['/tmp/project\0session-1']?.tabs?.find(
        (tab) => tab.id === 'review',
      );
      expect(saved?.selectedPath).toBe('src/app.ts');
    });
  });

  it('defaults a legacy nested review tab to Turn after history loads', async () => {
    setupWorkspaceGitDiff();
    mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue(
      transcriptPage('side', {
        toolCallId: 'write-nested',
        path: 'src/nested.ts',
        content: 'export const nested = true;\n',
      }),
    );
    testState.messages = writeFileTurnMessages(
      'write-new',
      'src/edited.ts',
      'export const edited = true;\n',
    );
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'review:side:old-turn',
          tabs: [
            {
              id: 'review:side:old-turn',
              kind: 'review',
              title: 'Changes',
              sourceSessionId: 'side',
              sourceTurnId: 'old-turn',
              sourceToolCallIds: ['write-nested'],
              selectedPath: 'src/nested.ts',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    const { container } = renderApp({
      rightPanel: { items: ['review', 'changeOverview'] },
    });

    await vi.waitFor(async () => {
      await flush();
      const selectedTexts = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[role="tab"][aria-selected="true"]',
        ),
      ).map((tab) => tab.textContent ?? '');
      expect(selectedTexts.some((text) => text.includes('Turn'))).toBe(true);
      expect(container.textContent).toContain('src/nested.ts');
      const expanded = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      ).find(
        (button) =>
          button.getAttribute('aria-expanded') === 'true' &&
          button.getAttribute('aria-label')?.endsWith('src/nested.ts'),
      );
      expect(expanded).toBeDefined();
    });
  });
});
