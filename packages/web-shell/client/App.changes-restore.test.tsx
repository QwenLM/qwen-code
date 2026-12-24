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

describe('App unified Changes restore', () => {
  it('preserves an Uncommitted initial scope through pending review hydration', async () => {
    const baseWorkspace = mockWorkspace.client.workspaceByCwd();
    const workspaceGitDiff = vi.fn().mockResolvedValue({
      available: true,
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
      hiddenCount: 0,
      files: [
        {
          path: 'src/old.ts',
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
    mockWorkspace.client.listSessionArtifacts.mockResolvedValue({
      v: 1,
      sessionId: 'historical-session',
      artifacts: [],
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
      hasMore: false,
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
    await flush();
    await vi.waitFor(async () => {
      await flush();
      const raw = window.localStorage.getItem(
        'qwen-code-web-shell-right-panel-state',
      );
      const state = JSON.parse(raw ?? '{}') as Record<
        string,
        { tabs?: Array<{ id?: string; kind?: string; initialScope?: string }> }
      >;
      const pendingReview = state['/tmp/project\0session-1']?.tabs?.find(
        (tab) =>
          tab.kind === 'review' &&
          tab.id === 'review:historical-session:user-old',
      );
      expect(pendingReview?.initialScope).toBe('uncommitted');
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="Old review"]')
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(workspaceGitDiff).toHaveBeenCalled();
      const scopeTabs = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      );
      const uncommitted = scopeTabs.find((tab) =>
        tab.textContent?.includes('Uncommitted'),
      );
      expect(uncommitted).toBeDefined();
      expect(uncommitted?.getAttribute('aria-selected')).toBe('true');
      const raw = window.localStorage.getItem(
        'qwen-code-web-shell-right-panel-state',
      );
      const state = JSON.parse(raw ?? '{}') as Record<
        string,
        { tabs?: Array<{ id?: string; kind?: string; initialScope?: string }> }
      >;
      const savedReview = state['/tmp/project\0session-1']?.tabs?.find(
        (tab) =>
          tab.kind === 'review' &&
          tab.id === 'review:historical-session:user-old',
      );
      expect(savedReview?.initialScope).toBe('uncommitted');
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

  it('keeps Uncommitted usable when a saved turn tool call no longer exists', async () => {
    const baseWorkspace = mockWorkspace.client.workspaceByCwd();
    const workspaceGitDiff = vi.fn().mockResolvedValue({
      available: true,
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
      hiddenCount: 0,
      files: [
        {
          path: 'pending.ts',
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
              sourceToolCallIds: ['gone-tool-call'],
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
      expect(workspaceGitDiff).toHaveBeenCalled();
      expect(container.textContent).not.toContain('Failed to restore panel');
      const uncommitted = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes('Uncommitted'));
      expect(uncommitted).toBeDefined();
      expect(uncommitted?.getAttribute('aria-selected')).toBe('true');
      expect(
        container.querySelector('button[aria-label="Refresh"]'),
      ).not.toBeNull();
    });
  });

  it('keeps turn identity and loads historical turn changes in background for Uncommitted', async () => {
    const workspaceGitDiff = setupWorkspaceGitDiff();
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
      expect(workspaceGitDiff).toHaveBeenCalled();
      expect(container.textContent).not.toContain('Failed to restore panel');
      const uncommitted = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes('Uncommitted'));
      expect(uncommitted?.getAttribute('aria-selected')).toBe('true');
      expect(container.textContent).not.toContain('src/edited.ts');
      const raw = window.localStorage.getItem(
        'qwen-code-web-shell-right-panel-state',
      );
      const state = JSON.parse(raw ?? '{}') as Record<
        string,
        {
          tabs?: Array<{
            id?: string;
            kind?: string;
            sourceTurnId?: string;
            sourceToolCallIds?: string[];
          }>;
        }
      >;
      const saved = state['/tmp/project\0session-1']?.tabs?.find(
        (tab) => tab.id === 'review' && tab.kind === 'review',
      );
      expect(saved?.sourceTurnId).toBe('old-turn');
      expect(saved?.sourceToolCallIds).toEqual(['write-old']);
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
      expect(container.textContent).not.toContain('src/edited.ts');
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
    'keeps the selected Git overview usable when migrating two old tabs (%s)',
    async (orderName, buildTabs) => {
      void orderName;
      const workspaceGitDiff = setupWorkspaceGitDiff();
      mockWorkspace.client.getSessionTranscriptPage.mockResolvedValue(
        transcriptPage('session-1'),
      );
      testState.messages = [];
      const reviewTab = {
        id: 'review',
        kind: 'review',
        title: 'Old review',
        sourceSessionId: 'session-1',
        sourceTurnId: 'gone-turn',
        sourceToolCallIds: ['gone-tool'],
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
    },
  );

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
    'keeps a legacy active review on Turn when change_overview is also persisted (%s)',
    async (orderName, buildTabs) => {
      void orderName;
      setupWorkspaceGitDiff();
      testState.messages = writeFileTurnMessages(
        'write-1',
        'src/one.ts',
        'export const one = true;\n',
      );
      const reviewTab = {
        id: 'review',
        kind: 'review',
        title: 'Old review',
        sourceSessionId: 'session-1',
        sourceTurnId: 'user-1',
        sourceToolCallIds: ['write-1'],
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
            activeTabId: 'review',
            tabs: buildTabs(reviewTab, overviewTab),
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
      });
    },
  );

  it('skips restored review tabs when both built-in Changes entries are disabled', async () => {
    setupWorkspaceGitDiff();
    testState.messages = writeFileTurnMessages(
      'write-1',
      'src/one.ts',
      'export const one = true;\n',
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
              sourceTurnId: 'user-1',
              sourceToolCallIds: ['write-1'],
              initialScope: 'uncommitted',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
            {
              id: 'file:/tmp/project:README.md',
              kind: 'file',
              title: 'README.md',
              workspacePath: 'README.md',
              workspaceCwd: '/tmp/project',
              workspaceId: 'primary',
            },
          ],
        },
      }),
    );

    renderApp({ rightPanel: { items: ['files'] } });
    await vi.waitFor(async () => {
      await flush();
      const tabs = testState.latestArtifactPanelProps?.tabs ?? [];
      expect(tabs.some((tab) => tab.id === 'review')).toBe(false);
      expect(tabs.some((tab) => tab.id === 'file:/tmp/project:README.md')).toBe(
        true,
      );
    });
  });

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
});
