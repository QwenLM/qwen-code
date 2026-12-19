// @vitest-environment jsdom
import {
  mockConnection,
  mockWorkspace,
  mockWorkspaceActions,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

describe('cross-workspace file open', () => {
  it('stats and opens an absolute-path attachment in its registered workspace', async () => {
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
          id: 'other',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const otherFileStat = vi.fn().mockResolvedValue({
      kind: 'stat',
      path: '/tmp/other/notes.txt',
      type: 'file',
      sizeBytes: 5,
      modifiedMs: 1,
    });
    const baseWorkspaceByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd?: string) =>
      Object.assign(baseWorkspaceByCwd?.() ?? {}, {
        ...(cwd === '/tmp/other' ? { fileStat: otherFileStat } : {}),
      }),
    );
    testState.captureArtifactPanelOnly = true;
    renderApp();
    await flush();
    mockWorkspace.client.workspaceByCwd.mockClear();
    mockWorkspaceActions.stat.mockClear();

    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'notes.txt',
        workspacePath: '/tmp/other/notes.txt',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/other',
    );
    expect(otherFileStat).toHaveBeenCalledWith('/tmp/other/notes.txt');
    expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'file:/tmp/other:/tmp/other/notes.txt',
    );
    expect(testState.latestArtifactPanelProps?.tabs).toEqual([
      expect.objectContaining({
        id: 'file:/tmp/other:/tmp/other/notes.txt',
        kind: 'file',
        workspacePath: '/tmp/other/notes.txt',
        workspaceCwd: '/tmp/other',
        workspaceId: 'other',
      }),
    ]);
  });

  it('stats via the primary client when opening a primary-workspace path from a secondary workspace', async () => {
    mockConnection.workspaceCwd = '/tmp/other';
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
          id: 'other',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.fileStat.mockResolvedValue({
      kind: 'stat',
      path: '/tmp/project/x.md',
      type: 'file',
      sizeBytes: 5,
      modifiedMs: 1,
    });
    testState.captureArtifactPanelOnly = true;
    renderApp();
    await flush();
    mockWorkspace.client.workspaceByCwd.mockClear();
    mockWorkspace.client.fileStat.mockClear();
    mockWorkspaceActions.stat.mockClear();

    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'x.md',
        workspacePath: '/tmp/project/x.md',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.fileStat).toHaveBeenCalledWith(
      '/tmp/project/x.md',
    );
    expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'file:/tmp/project:/tmp/project/x.md',
    );
    expect(testState.latestArtifactPanelProps?.tabs).toEqual([
      expect.objectContaining({
        id: 'file:/tmp/project:/tmp/project/x.md',
        kind: 'file',
        workspacePath: '/tmp/project/x.md',
        workspaceCwd: '/tmp/project',
        workspaceId: 'primary',
      }),
    ]);
  });

  it('stats a cross-workspace path before invoking host onWorkspaceFileOpen', async () => {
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
          id: 'other',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const otherFileStat = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'stat',
        path: '/tmp/other/notes.txt',
        type: 'file',
        sizeBytes: 5,
        modifiedMs: 1,
      })
      .mockResolvedValueOnce({
        kind: 'stat',
        path: '/tmp/other/docs',
        type: 'directory',
        sizeBytes: 0,
        modifiedMs: 1,
      });
    const baseWorkspaceByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd?: string) =>
      Object.assign(baseWorkspaceByCwd?.() ?? {}, {
        ...(cwd === '/tmp/other' ? { fileStat: otherFileStat } : {}),
      }),
    );
    const onWorkspaceFileOpen = vi.fn();
    renderApp({ onWorkspaceFileOpen });
    await flush();
    mockWorkspace.client.workspaceByCwd.mockClear();
    mockWorkspaceActions.stat.mockClear();

    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'notes.txt',
        workspacePath: '/tmp/other/notes.txt',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/other',
    );
    expect(otherFileStat).toHaveBeenCalledWith('/tmp/other/notes.txt');
    expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
    expect(onWorkspaceFileOpen).toHaveBeenCalledExactlyOnceWith(
      '/tmp/other/notes.txt',
    );

    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'docs',
        workspacePath: '/tmp/other/docs',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(otherFileStat).toHaveBeenCalledWith('/tmp/other/docs');
    expect(onWorkspaceFileOpen).toHaveBeenCalledTimes(1);
  });

  it('resolves workspaceId and workspaceCwd when onOpenFilePreview opens an absolute path in another workspace', async () => {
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
          id: 'other',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.captureArtifactPanelOnly = true;
    const { container } = renderApp({ rightPanel: { items: ['files'] } });
    await flush();

    const folder = container.querySelector<HTMLButtonElement>(
      'button[data-testid="chat-header-workspace"]',
    );
    expect(folder).not.toBeNull();
    act(() => folder?.click());

    act(() => {
      testState.latestArtifactPanelProps?.onOpenFilePreview(
        '/tmp/other/docs/spec.md',
        '/tmp/project',
        'primary',
      );
    });

    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'file:/tmp/other:/tmp/other/docs/spec.md',
    );
    expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
      expect.objectContaining({
        id: 'file:/tmp/other:/tmp/other/docs/spec.md',
        kind: 'file',
        title: 'docs/spec.md',
        workspacePath: '/tmp/other/docs/spec.md',
        workspaceCwd: '/tmp/other',
        workspaceId: 'other',
      }),
    );
  });
});
