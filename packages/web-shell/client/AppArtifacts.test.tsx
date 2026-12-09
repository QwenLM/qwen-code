// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  testState,
  getEnvironmentAgentTasks,
  mergeAgentTrace,
  renderApp,
  flush,
  deferred,
  makePendingPermissionBlock,
  makePlanPermissionBlock,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';

import { type DaemonSessionMonitorTaskStatus } from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';

import type { Message } from './adapters/types';

describe('artifact panel fullscreen', () => {
  it('opens an @ file with the current workspace identity', async () => {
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
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValueOnce({
      content: 'hello',
      truncated: false,
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'notes.txt',
        workspacePath: 'notes.txt',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspaceActions.readWorkspaceFile).toHaveBeenCalledWith(
      'notes.txt',
      { maxBytes: 256 * 1024 },
    );
    expect(container.textContent).not.toContain(
      'This workspace may have been removed',
    );
  });

  it('does not open an @ directory in the file preview', async () => {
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
    mockWorkspaceActions.stat.mockResolvedValueOnce({
      kind: 'stat',
      path: 'docs',
      type: 'directory',
      sizeBytes: 0,
      modifiedMs: 0,
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'docs',
        workspacePath: 'docs',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspaceActions.stat).toHaveBeenCalledWith('docs');
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
  });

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

  it('reloads the current file when reopening its active tool preview tab', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: 'before external edit',
      truncated: false,
    });
    const { container } = renderApp();
    await flush();
    const open = async () => {
      await act(async () => {
        testState.latestMessageListProps?.onTurnOutputOpen?.({
          id: 'file:/tmp/project/notes.txt',
          kind: 'attachment',
          title: 'notes.txt',
          turnId: 'read-1',
          workspacePath: '/tmp/project/notes.txt',
          workspaceCwd: '/tmp/project',
          silentUnavailable: true,
        });
      });
      await flush();
    };
    await open();
    expect(mockWorkspaceActions.readWorkspaceFile).toHaveBeenCalledTimes(1);
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: 'after external edit',
      truncated: false,
    });
    await open();
    expect(mockWorkspaceActions.readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(
      container.querySelectorAll('button[title="notes.txt"]'),
    ).toHaveLength(1);
    expect(container.textContent).toContain('after external edit');
    expect(container.textContent).not.toContain('before external edit');
  });

  it.each([false, true])(
    'handles a missing tool preview file with silentUnavailable=%s',
    async (silentUnavailable) => {
      const onToast = vi.fn();
      mockWorkspace.capabilities = {
        workspaceCwd: '/tmp/project',
        workspaces: [
          { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        ],
      } as typeof mockWorkspace.capabilities;
      const { container } = renderApp({ onToast });
      await flush();
      mockWorkspaceActions.stat.mockRejectedValueOnce(
        new Error('file deleted'),
      );
      await act(async () => {
        testState.latestMessageListProps?.onTurnOutputOpen?.({
          id: 'file:/tmp/project/notes.txt',
          kind: 'attachment',
          title: 'notes.txt',
          turnId: 'read-1',
          workspacePath: '/tmp/project/notes.txt',
          workspaceCwd: '/tmp/project',
          silentUnavailable,
        });
      });
      expect(mockWorkspaceActions.stat).toHaveBeenCalledWith(
        '/tmp/project/notes.txt',
      );
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).toBeNull();
      if (silentUnavailable) expect(onToast).not.toHaveBeenCalled();
      else expect(onToast).toHaveBeenCalledWith('error', 'file deleted');
    },
  );

  it('loads a daemon attachment before opening its preview', async () => {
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

    expect(mockSessionActions.readAttachment).toHaveBeenCalledWith(
      'attachment-1',
    );
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
  });

  it('reports attachment preview failures', async () => {
    const onToast = vi.fn();
    mockSessionActions.readAttachment.mockRejectedValueOnce(
      new Error('attachment unavailable'),
    );
    const { container } = renderApp({ onToast });
    await flush();

    await act(async () => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'notes.txt',
        attachmentId: 'attachment-1',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onToast).toHaveBeenCalledWith('error', 'attachment unavailable');
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
  });

  it('does not open an attachment after switching sessions', async () => {
    let resolveAttachment:
      | ((value: { data: string; mimeType: string }) => void)
      | undefined;
    mockSessionActions.readAttachment.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveAttachment = resolve;
      }),
    );
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestMessageListProps?.onAttachmentPreview?.({
        name: 'notes.txt',
        attachmentId: 'attachment-1',
      });
    });
    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    rerender();
    await flush();

    await act(async () => {
      resolveAttachment?.({ data: 'aGVsbG8=', mimeType: 'text/plain' });
      await Promise.resolve();
    });

    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
  });

  it('drops fullscreen when the panel closes and reopens docked', async () => {
    const { container } = renderApp();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // Close the panel with its own toggle while it is fullscreen.
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'aside button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();

    // Reopening must restore the docked default, not fullscreen.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    // A genuine close-and-reopen re-arms the dock's open animation: the
    // suppression class must be gone so the next open animates.
    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).toBeNull();
  });

  it('does not carry fullscreen into a switched-to session', async () => {
    const { container, rerender } = renderApp();
    const openPanel = () =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    const enterFullscreen = () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();

    // Seed session-2 with a saved open-panel state.
    act(() => {
      mockConnection.sessionId = 'session-2';
      rerender();
    });
    await flush();
    act(openPanel);
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();

    // Session-1: open the panel and expand it to fullscreen.
    act(() => {
      mockConnection.sessionId = 'session-1';
      rerender();
    });
    await flush();
    act(openPanel);
    act(enterFullscreen);
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // Back to session-2: its saved state reopens the panel docked; the
    // fullscreen flag must not leak across sessions, including through the
    // normal transcript-loading window.
    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.loadingTranscript = true;
      rerender();
    });
    await flush();
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender();
    });
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    expect(
      container.querySelector('[data-sidebar-shell]')?.className,
    ).not.toContain('chatViewHidden');
    expect(
      container.querySelector('[class*="contextShell"]')?.className,
    ).not.toContain('chatViewHidden');
  });

  it('expands the floating drawer to fullscreen without remounting the panel', async () => {
    // No min-width query matches: the panel floats in a drawer instead of
    // docking.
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

    const portal = '[data-web-shell-portal-root]';
    const drawerAside = document.querySelector(
      `${portal} aside[aria-label="Right panel"]`,
    );
    expect(drawerAside).not.toBeNull();
    const drawerContent = document.querySelector<HTMLElement>(
      `${portal} [data-slot="drawer-content"]`,
    );
    expect(drawerContent?.className).toContain('min(520px');

    act(() => {
      drawerAside
        ?.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    await flush();

    // The same mounted instance now fills the viewport.
    const fullscreenAside = document.querySelector(
      `${portal} aside[aria-label="Right panel"]`,
    );
    expect(fullscreenAside).toBe(drawerAside);
    expect(fullscreenAside?.className).toContain('panelFullscreen');
    const fullscreenContent = document.querySelector<HTMLElement>(
      `${portal} [data-slot="drawer-content"]`,
    );
    expect(fullscreenContent).toBe(drawerContent);
    expect(fullscreenContent?.className).toContain('w-full');
    expect(fullscreenContent?.className).not.toContain('min(520px');
    expect(
      fullscreenAside?.querySelector('button[aria-label="Exit fullscreen"]'),
    ).not.toBeNull();

    // Escape shrinks the panel back to its drawer width; it must not close
    // the panel entirely. Dispatch on the drawer content (not window) so the
    // event passes through document, where vaul's capture-phase Escape
    // listener runs — DrawerContent's onEscapeKeyDown preventDefault is what
    // keeps the drawer from closing the panel here.
    await act(async () => {
      drawerAside?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();

    const restoredAside = document.querySelector(
      `${portal} aside[aria-label="Right panel"]`,
    );
    expect(restoredAside).toBe(drawerAside);
    expect(restoredAside?.className).not.toContain('panelFullscreen');
    const restoredContent = document.querySelector<HTMLElement>(
      `${portal} [data-slot="drawer-content"]`,
    );
    expect(restoredContent?.className).toContain('min(520px');
  });

  it('leaves terminal Escape to xterm in the floating drawer', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    mockConnection.capabilities.features = ['web_terminal'];
    const { container } = renderApp({
      rightPanel: { items: ['terminal'] },
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    act(() => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.includes('Terminal'))
        ?.click();
    });
    await flush();
    const terminal = document.querySelector('[data-web-terminal]');
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });

    await act(async () => {
      terminal?.dispatchEvent(escape);
      await Promise.resolve();
    });
    await flush();

    expect(escape.defaultPrevented).toBe(true);
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
  });

  it('leaves an IME-composition Escape to the composer in the fullscreen drawer', async () => {
    // No min-width query matches: the panel floats in a drawer instead of
    // docking.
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

    const portal = '[data-web-shell-portal-root]';
    const drawerAside = document.querySelector(
      `${portal} aside[aria-label="Right panel"]`,
    );
    expect(drawerAside).not.toBeNull();
    act(() => {
      drawerAside
        ?.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    await flush();
    expect(drawerAside?.className).toContain('panelFullscreen');

    // Escape during IME composition must only cancel the composition: the
    // panel must not shrink and the drawer must not close. Radix's dismiss
    // layer checks only `key === 'Escape'` on document capture (no
    // isComposing guard), so the app masks the key for the dismiss layer
    // and restores it before the event reaches the focused input — with no
    // preventDefault to swallow the native IME cancel.
    const compositionEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    await act(async () => {
      drawerAside?.dispatchEvent(compositionEscape);
      await Promise.resolve();
    });
    await flush();

    expect(compositionEscape.defaultPrevented).toBe(false);
    expect(compositionEscape.key).toBe('Escape');
    expect(
      document.querySelector(`${portal} aside[aria-label="Right panel"]`),
    ).toBe(drawerAside);
    expect(drawerAside?.className).toContain('panelFullscreen');

    // WebKit can mark IME-owned keys with keyCode 229 while isComposing is
    // still false; the keyCode fallback branch must mask the key exactly like
    // the isComposing one above.
    const keyCodeEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCodeEscape, 'keyCode', { value: 229 });
    await act(async () => {
      drawerAside?.dispatchEvent(keyCodeEscape);
      await Promise.resolve();
    });
    await flush();

    expect(keyCodeEscape.defaultPrevented).toBe(false);
    expect(keyCodeEscape.key).toBe('Escape');
    expect(
      document.querySelector(`${portal} aside[aria-label="Right panel"]`),
    ).toBe(drawerAside);
    expect(drawerAside?.className).toContain('panelFullscreen');

    // A plain Escape afterwards still shrinks the panel back to its drawer
    // width instead of closing it.
    await act(async () => {
      drawerAside?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(drawerAside?.className).not.toContain('panelFullscreen');
    expect(
      document.querySelector(`${portal} aside[aria-label="Right panel"]`),
    ).toBe(drawerAside);
  });

  it('preserves the docked width across a fullscreen round-trip', async () => {
    // While fullscreen, the chat pane is display:none; a real browser fires
    // its ResizeObserver the moment it collapses to 0x0. The width clamp
    // must not shrink the persisted panel width from that 0 measurement.
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.callback);
      }
    } as typeof ResizeObserver;
    let chatPaneWidth = 400;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function () {
        if (this.dataset['testid'] !== 'chat-pane-container')
          return new DOMRect();
        return new DOMRect(0, 0, chatPaneWidth, 600);
      },
    );
    const { container } = renderApp();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    // The opening clamp shrinks the default 500px panel to fit the 400px
    // chat pane — the width a user would then carry into fullscreen.
    expect(
      container
        .querySelector('[role="separator"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('400');

    // The hidden pane collapses to 0x0 once fullscreen covers the chat. Seed
    // the 0 measurement BEFORE entering fullscreen: entering runs the clamp
    // effect's cleanup (observer.disconnect()), so a 0 fired afterwards
    // reaches nothing — the hazard is the immediate clampWidth() the effect
    // runs with the fullscreen guard removed (and again when it re-arms on
    // exit).
    chatPaneWidth = 0;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const fullscreenAside = document.querySelector<HTMLElement>(
      '[class*="artifactPanelFullscreen"] aside',
    );
    expect(fullscreenAside).not.toBeNull();
    // Full-bleed comes from the class; the docked inline width must not be
    // applied alongside it (inline styles beat classes).
    expect(fullscreenAside?.style.width).toBe('');
    expect(fullscreenAside?.style.flexBasis).toBe('');

    // The pane lays back out at viewport(900) - panel(400) = 500 on exit; the
    // persisted width must survive the 0 measurement round-trip.
    chatPaneWidth = 500;
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Exit fullscreen"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container
        .querySelector('[role="separator"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('400');
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('shrinks fullscreen when a tool approval becomes pending', async () => {
    const { container, rerender } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // A gated tool call arrives while the opaque surface covers the chat;
    // the approval overlay renders in the chat footer, so fullscreen must
    // step aside or the turn hangs behind it with no visible prompt.
    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });

    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    // The panel steps aside for the approval; it must not close — the
    // user's artifact/tab context survives beside the overlay.
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    const approvalOverlay = document.querySelector(
      '[data-testid="approval-overlay"]',
    );
    expect(approvalOverlay).not.toBeNull();
    expect(approvalOverlay?.closest('[aria-hidden="true"]')).toBeNull();
    // While fullscreen is still up the overlay is told keyboardActive=false;
    // the focus pull is edge-triggered, so burning its first edge on the
    // hidden (display:none) subtree would leave the shrunk overlay unfocused.
    expect(testState.toolApprovalKeyboardActiveHistory[0]).toBe(false);
    expect(testState.latestToolApprovalKeyboardActive).toBe(true);
  });

  it('shrinks fullscreen when an ask-user question becomes pending', async () => {
    const { container, rerender } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // Mirror of the tool-approval case: the question overlay renders in the
    // same hidden chat footer, so fullscreen must step aside for it too, and
    // the overlay must not be told it owns the keyboard while still covered.
    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });

    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    const approvalOverlay = document.querySelector(
      '[data-testid="approval-overlay"]',
    );
    expect(approvalOverlay).not.toBeNull();
    expect(approvalOverlay?.closest('[aria-hidden="true"]')).toBeNull();
    expect(testState.askUserKeyboardActiveHistory[0]).toBe(false);
    expect(testState.latestAskUserQuestionKeyboardActive).toBe(true);
  });

  it('blocks same-tick plan handoff until a mode request completes, then permits approval', async () => {
    mockConnection.currentMode = 'plan';
    mockConnection.planExecutionMode = 'default';
    testState.blocks = [makePlanPermissionBlock()];
    const pendingMode = deferred<{ mode: string; planExecutionMode: string }>();
    mockSessionActions.setApprovalMode.mockReturnValueOnce(pendingMode.promise);
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSelectMode?.('yolo');
      await expect(
        testState.latestToolApprovalOnConfirm?.('req-1', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
    expect(testState.latestToolApprovalDisabled).toBe(true);
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(true);
    await act(async () => {
      pendingMode.resolve({ mode: 'plan', planExecutionMode: 'yolo' });
    });
    expect(testState.latestToolApprovalDisabled).toBe(false);
    await act(async () => {
      await testState.latestToolApprovalOnConfirm?.(
        'req-1',
        'restore_previous',
      );
    });
    expect(mockSessionActions.respondToPermission).toHaveBeenCalledWith(
      'req-1',
      {
        outcome: { outcome: 'selected', optionId: 'restore_previous' },
        expectedPlanExecutionMode: 'default',
      },
    );
  });

  it('holds plan handoff through permission acknowledgement and disappearance until runtime exits Plan', async () => {
    mockConnection.currentMode = 'plan';
    mockConnection.planExecutionMode = 'yolo';
    testState.blocks = [makePlanPermissionBlock()];
    const permission = deferred<void>();
    mockSessionActions.respondToPermission.mockReturnValueOnce(
      permission.promise,
    );
    const { rerender } = renderApp();
    await flush();
    let submitted: void | Promise<void>;
    act(() => {
      submitted = testState.latestToolApprovalOnConfirm?.(
        'req-1',
        'restore_previous',
      );
      testState.latestChatEditorProps?.onSelectMode?.('default');
      testState.latestChatEditorProps?.onTogglePlan?.();
    });
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    await act(async () => {
      permission.resolve();
      await submitted;
    });
    testState.blocks = [];
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(true);
    testState.blocks = [
      makePendingPermissionBlock({ requestId: 'background-approval' }),
    ];
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(true);
    act(() => testState.latestChatEditorProps?.onTogglePlan?.());
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    mockConnection.currentMode = 'yolo';
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(false);
    await act(async () =>
      testState.latestChatEditorProps?.onSelectMode?.('default'),
    );
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('default', {
      planMode: false,
    });
  });

  it('releases plan handoff after mode or permission failure so both controls can retry', async () => {
    mockConnection.currentMode = 'plan';
    testState.blocks = [makePlanPermissionBlock()];
    renderApp();
    await flush();
    mockSessionActions.setApprovalMode.mockRejectedValueOnce(
      new Error('mode failed'),
    );
    await act(async () =>
      testState.latestChatEditorProps?.onSelectMode?.('yolo'),
    );
    expect(testState.latestToolApprovalDisabled).toBe(false);
    mockSessionActions.submitPermission.mockRejectedValueOnce(
      new Error('permission failed'),
    );
    await act(async () => {
      await expect(
        testState.latestToolApprovalOnConfirm?.('req-1', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(false);
    await act(async () => testState.latestChatEditorProps?.onTogglePlan?.());
    expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
      'default',
      { planMode: false },
    );
  });

  it('releases a plan handoff owner without letting its late failure unlock a replacement mode request', async () => {
    mockConnection.currentMode = 'plan';
    testState.blocks = [makePlanPermissionBlock()];
    const permission = deferred<void>();
    mockSessionActions.submitPermission.mockReturnValueOnce(permission.promise);
    const { rerender } = renderApp();
    await flush();
    let submission: void | Promise<void>;
    act(() => {
      submission = testState.latestToolApprovalOnConfirm?.(
        'req-1',
        'restore_previous',
      );
    });
    testState.ownerVersion += 1;
    testState.blocks = [];
    mockConnection.sessionId = 'replacement';
    mockConnection.currentMode = 'default';
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(false);
    const mode = deferred<{ mode: string }>();
    mockSessionActions.setApprovalMode.mockReturnValueOnce(mode.promise);
    act(() => testState.latestChatEditorProps?.onSelectMode?.('yolo'));
    await act(async () => {
      permission.reject(new Error('old owner failed'));
      await expect(submission).rejects.toThrow('Approval was not accepted');
    });
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(true);
    await act(async () => {
      mode.resolve({ mode: 'yolo' });
    });
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(false);
  });

  it('releases a plan handoff when its turn terminates even if Plan stays enabled', async () => {
    mockConnection.currentMode = 'plan';
    testState.streamingState = 'responding';
    testState.blocks = [makePlanPermissionBlock()];
    const { rerender } = renderApp();
    await flush();
    await act(async () => {
      await testState.latestToolApprovalOnConfirm?.(
        'req-1',
        'restore_previous',
      );
    });
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(true);
    testState.streamingState = 'idle';
    testState.blocks = [];
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(false);
  });

  it('releases plan handoff after rejecting a plan without waiting for runtime mode to change', async () => {
    mockConnection.currentMode = 'plan';
    testState.blocks = [makePlanPermissionBlock()];
    renderApp();
    await flush();
    await act(async () => {
      await testState.latestToolApprovalOnConfirm?.('req-1', 'cancel');
    });
    expect(testState.latestChatEditorProps?.modeControlsDisabled).toBe(false);
    await act(async () =>
      testState.latestChatEditorProps?.onSelectMode?.('yolo'),
    );
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('yolo', {
      planMode: true,
    });
  });

  it('rethrows a rejected permission submission so the overlay re-arms', async () => {
    // The main-chat approval overlay is onConfirm for every main-chat
    // approval. ToolApproval re-arms its double-submit guard only when the
    // promise returned by onConfirm rejects — an onConfirm that swallows the
    // rejection (returning undefined) leaves submittedRef latched after a
    // transient daemon/WS failure, blocking every retry for that request.
    testState.blocks = [makePendingPermissionBlock()];
    renderApp();
    await flush();
    expect(testState.latestToolApprovalOnConfirm).not.toBeNull();

    const failure = new Error('daemon unavailable');
    mockSessionActions.submitPermission.mockRejectedValueOnce(failure);

    const submission = testState.latestToolApprovalOnConfirm?.(
      'req-1',
      'proceed_once',
    );
    expect(submission).toBeInstanceOf(Promise);
    await expect(submission).rejects.toThrow('Approval was not accepted');
    expect(mockSessionActions.submitPermission).toHaveBeenCalledWith(
      'req-1',
      'proceed_once',
    );
  });

  it('leaves a docked-fullscreen IME Escape to the window handler guard', async () => {
    const { container } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    const fullscreenSurface = document.querySelector(
      '[class*="artifactPanelFullscreen"]',
    );
    expect(fullscreenSurface).not.toBeNull();

    // Docked fullscreen has no drawer dismiss layer — the preserveImeEscape
    // mask is floating-only — so the only protection is the window handler's
    // isComposing guard. It must leave the native IME cancel untouched and
    // keep the panel fullscreen.
    const compositionEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    await act(async () => {
      fullscreenSurface?.dispatchEvent(compositionEscape);
      await Promise.resolve();
    });
    await flush();

    expect(compositionEscape.defaultPrevented).toBe(false);
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // The keyCode 229 shape (isComposing still false) must behave the same:
    // the window handler's IME guard owns both halves.
    const keyCodeEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCodeEscape, 'keyCode', { value: 229 });
    await act(async () => {
      document
        .querySelector('[class*="artifactPanelFullscreen"]')
        ?.dispatchEvent(keyCodeEscape);
      await Promise.resolve();
    });
    await flush();

    expect(keyCodeEscape.defaultPrevented).toBe(false);
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // A plain Escape afterwards still shrinks the panel back to its docked
    // width instead of closing it.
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
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
  });

  it('shrinks fullscreen instead of arming cancel while streaming', async () => {
    const { container, rerender } = renderApp();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    await act(async () => {
      testState.streamingState = 'responding';
      rerender();
      await Promise.resolve();
    });

    // The fullscreen surface is topmost, so Escape must shrink it first.
    // Falling through to decideEscapeIntent would arm the two-press cancel,
    // whose affordance renders inside the hidden (display:none) chat subtree
    // — the user would see nothing and a second Escape would kill the turn.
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
    await flush();

    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    // The panel shrinks but stays open.
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    expect(testState.latestChatEditorProps?.cancelArmed).toBe(false);
  });

  it('re-arms the dock open animation after a floating interlude', async () => {
    // Make the dock breakpoint flippable mid-test so the panel can hand over
    // to the floating drawer and back, like the split-view toggle or a
    // viewport resize.
    const dockQuery = '(min-width: 1001px)';
    let dockMatches = true;
    const dockChangeListeners = new Set<
      (event: { matches: boolean }) => void
    >();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches:
          query === dockQuery ? dockMatches : query.includes('min-width'),
        media: query,
        addEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.add(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
        removeEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.delete(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
      })),
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Exit fullscreen"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    // The same dock node just swapped back from fullscreen: its open
    // animation stays suppressed while it remains mounted.
    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).not.toBeNull();

    // Narrow the viewport: the dock unmounts and the drawer takes over.
    dockMatches = false;
    await act(async () => {
      dockChangeListeners.forEach((handler) => handler({ matches: false }));
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('[class*="artifactPanelDock"]')).toBeNull();
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      ),
    ).not.toBeNull();

    // Widen again: the dock remounts for a genuine open and must get its
    // slide-in animation back — a stale suppression flag would eat it.
    dockMatches = true;
    await act(async () => {
      dockChangeListeners.forEach((handler) => handler({ matches: true }));
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[class*="artifactPanelDock"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).toBeNull();
  });

  it('does not steal focus when an open docked panel hands over to the floating drawer', async () => {
    // The drawer mounts already-open; autofocus belongs to a genuine
    // closed->open only. A docked->floating hand-over of an open panel
    // (viewport resize here) mounts the drawer mid-session, and pulling
    // focus into it would eat the user's keystrokes.
    const dockQuery = '(min-width: 1001px)';
    let dockMatches = true;
    const dockChangeListeners = new Set<
      (event: { matches: boolean }) => void
    >();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches:
          query === dockQuery ? dockMatches : query.includes('min-width'),
        media: query,
        addEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.add(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
        removeEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.delete(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
      })),
    });
    const { container } = renderApp();
    await flush();

    // Open the panel while it docks.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();

    // The user is on the composer's submit control when the viewport narrows.
    const composer = container.querySelector<HTMLElement>(
      '[data-testid="submit"]',
    );
    expect(composer).not.toBeNull();
    composer!.focus();
    expect(document.activeElement).toBe(composer);

    // Narrow: the dock unmounts and the drawer takes over mid-session.
    dockMatches = false;
    await act(async () => {
      dockChangeListeners.forEach((handler) => handler({ matches: false }));
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('[class*="artifactPanelDock"]')).toBeNull();
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      ),
    ).not.toBeNull();

    // The hand-over mounts the drawer already-open; it must not autofocus.
    expect(document.activeElement).toBe(composer);
  });

  it('moves focus into the floating drawer on a genuine open', async () => {
    // No min-width query matches: the panel floats in a drawer instead of
    // docking, so opening it is a genuine closed->open — the autofocus the
    // hand-over test above keeps out must still land here.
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

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const drawerAside = document.querySelector(
      '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
    );
    expect(drawerAside).not.toBeNull();
    expect(drawerAside!.contains(document.activeElement)).toBe(true);
  });

  it('returns focus to the artifacts entry when the floating drawer closes', async () => {
    // openArtifactsListPanel records the focused trigger so the drawer's
    // onCloseAutoFocus can return focus to it. Deleting that call leaves every
    // suite green but drops focus to BODY on close; this pins the restore.
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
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
    const entry = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-artifacts-entry]',
    );
    expect(entry).not.toBeNull();
    entry!.focus();
    expect(document.activeElement).toBe(entry);

    await act(async () => {
      entry!.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      ),
    ).not.toBeNull();
    expect(entry).not.toBe(document.activeElement);

    // Close with the drawer's own toggle (the header entry is overlaid).
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-portal-root] aside button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      ),
    ).toBeNull();
    expect(document.activeElement).toBe(entry);
  });

  it('keeps the dock animation suppressed across a fullscreen floating interlude', async () => {
    // Docked fullscreen -> narrow (the drawer takes over) -> widen -> shrink
    // via a non-toggle exit: the suppression flag must survive the interlude,
    // or the exit class swap replays the slide-in on the already-open panel.
    const dockQuery = '(min-width: 1001px)';
    let dockMatches = true;
    const dockChangeListeners = new Set<
      (event: { matches: boolean }) => void
    >();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches:
          query === dockQuery ? dockMatches : query.includes('min-width'),
        media: query,
        addEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.add(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
        removeEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.delete(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
      })),
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    // Narrow: the drawer takes over while fullscreen persists.
    dockMatches = false;
    await act(async () => {
      dockChangeListeners.forEach((handler) => handler({ matches: false }));
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] aside[class*="panelFullscreen"]',
      ),
    ).not.toBeNull();

    // Widen: the dock remounts straight into the fullscreen class.
    dockMatches = true;
    await act(async () => {
      dockChangeListeners.forEach((handler) => handler({ matches: true }));
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // Shrink via Escape — a non-toggle exit that does not re-set the flag.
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
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).not.toBeNull();
  });

  it('suppresses the dock animation when a floating fullscreen hands back to the dock', async () => {
    // Floating (narrow viewport) -> fullscreen -> widen -> shrink: the toggle
    // never set the flag (the panel was floating when it fired), so the
    // hand-over back to the dock must arm it itself.
    const dockQuery = '(min-width: 1001px)';
    let dockMatches = false;
    const dockChangeListeners = new Set<
      (event: { matches: boolean }) => void
    >();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches:
          query === dockQuery ? dockMatches : query.includes('min-width'),
        media: query,
        addEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.add(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
        removeEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.delete(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
      })),
    });
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    // The narrow viewport floats the panel in a drawer.
    const drawerAside = () =>
      document.querySelector<HTMLElement>(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      );
    expect(drawerAside()).not.toBeNull();
    await act(async () => {
      drawerAside()
        ?.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(drawerAside()?.className).toContain('panelFullscreen');

    // Widen: the dock mounts directly into the fullscreen class.
    dockMatches = true;
    await act(async () => {
      dockChangeListeners.forEach((handler) => handler({ matches: true }));
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // Shrink via Escape; the hand-over must have armed the suppression flag.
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
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    expect(
      container.querySelector('[class*="artifactPanelDockNoOpenAnimation"]'),
    ).not.toBeNull();
  });

  it('does not dismiss the floating environment panel on pointerdown while fullscreen', async () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.callback);
      }
    } as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function () {
        if (this.dataset['testid'] !== 'context-body') return new DOMRect();
        return new DOMRect(0, 0, 1_000, 600);
      },
    );
    const { container } = renderApp();

    await act(async () => {
      resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    expect(
      container
        .querySelector('[data-testid="environment-panel"]:not([hidden])')
        ?.getAttribute('data-floating'),
    ).toBe('true');

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
    });
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // A pointerdown lands on the fullscreen surface; the covered environment
    // panel is hidden but must not be dismissed by its outside-click listener.
    act(() => {
      document
        .querySelector('[class*="artifactPanelFullscreen"]')
        ?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });

    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Exit fullscreen"]',
        )
        ?.click();
    });
    expect(
      container.querySelector(
        '[data-testid="environment-panel"]:not([hidden])',
      ),
    ).not.toBeNull();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('keeps the elevated toast host out of the fullscreen aria-hidden sweep', async () => {
    const { container } = renderApp();
    await flush();
    // Elevation portals the toast host into the same portal root the
    // fullscreen slot parks in; plant one before the surface goes up.
    const portalRoot = document.querySelector('[data-web-shell-portal-root]');
    expect(portalRoot).not.toBeNull();
    const toastHost = document.createElement('div');
    toastHost.setAttribute('data-web-shell-toast-host', '');
    portalRoot!.appendChild(toastHost);
    try {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
      expect(
        document.querySelector('[class*="artifactPanelFullscreen"]'),
      ).not.toBeNull();
      // Toasts carry functional messages (connection lost, side-task
      // failures) — the sweep must hide the app without silencing them.
      expect(toastHost.getAttribute('aria-hidden')).toBeNull();
      // R3-7: the always-mounted portaled overload status live region also
      // stays outside any aria-hidden="true" subtree during fullscreen.
      const overloadStatus = document.querySelector(
        '[data-web-shell-overload-status]',
      );
      expect(overloadStatus).not.toBeNull();
      expect(overloadStatus!.closest('[aria-hidden="true"]')).toBeNull();
      // Control: the sweep still hides the app container.
      expect(container.getAttribute('aria-hidden')).toBe('true');
    } finally {
      toastHost.remove();
    }
  });

  it('defers aria-hidden restoration while a hideOthers lock owns the node', async () => {
    const { container } = renderApp();
    await flush();
    // A body-level sibling of the portal root, hidden by the sweep like the
    // app container is.
    const probe = document.createElement('div');
    document.body.appendChild(probe);
    try {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
      expect(probe.getAttribute('aria-hidden')).toBe('true');
      // A DialogShell opened over the surface marks its controlled nodes;
      // it recorded this one as already hidden, so its unlock will not
      // restore it.
      probe.setAttribute('data-aria-hidden', 'true');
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
      await flush();
      expect(
        document.querySelector('[class*="artifactPanelFullscreen"]'),
      ).toBeNull();
      // Restoring now would expose the app behind the open modal, and the
      // control node without a lock restores immediately.
      expect(probe.getAttribute('aria-hidden')).toBe('true');
      expect(container.getAttribute('aria-hidden')).toBeNull();
      // The lock releases; the deferred restore returns the node's state.
      probe.removeAttribute('data-aria-hidden');
      await flush();
      expect(probe.hasAttribute('aria-hidden')).toBe(false);
    } finally {
      probe.remove();
    }
  });

  it('restores the app to AT when a locked floating fullscreen hands back to the dock', async () => {
    // Narrow viewport: the panel floats in vaul's drawer, a Radix modal
    // dialog whose hideOthers lock aria-hides every body-level sibling and
    // marks it with data-aria-hidden. Widening across the breakpoint
    // mid-fullscreen unmounts the drawer and mounts the docked surface in
    // one commit; the sweep's layout-phase setup captures aria-hidden values
    // while the lock still owns them (its unlock runs in the passive phase).
    const dockQuery = '(min-width: 1001px)';
    let dockMatches = false;
    const dockChangeListeners = new Set<
      (event: { matches: boolean }) => void
    >();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches:
          query === dockQuery ? dockMatches : query.includes('min-width'),
        media: query,
        addEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.add(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
        removeEventListener: vi.fn((type: string, handler: unknown) => {
          if (type === 'change' && query === dockQuery) {
            dockChangeListeners.delete(
              handler as (event: { matches: boolean }) => void,
            );
          }
        }),
      })),
    });
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-portal-root] aside[aria-label="Right panel"] button[aria-label="Fullscreen"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] aside[class*="panelFullscreen"]',
      ),
    ).not.toBeNull();
    // The drawer's modal lock owns the app container.
    expect(container.getAttribute('aria-hidden')).toBe('true');
    expect(container.hasAttribute('data-aria-hidden')).toBe(true);

    // Widen: the docked surface mounts while the lock still owns the
    // container, so the sweep must not record the lock's value as the
    // container's original state.
    dockMatches = true;
    await act(async () => {
      dockChangeListeners.forEach((handler) => handler({ matches: true }));
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();
    // The lock's unlock restored the true original value by now.
    expect(container.hasAttribute('data-aria-hidden')).toBe(false);

    // Shrink back via Escape.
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
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    // The deferred restore must not re-apply the lock's aria-hidden as if it
    // were the container's original state: the shell stays visible to AT.
    expect(container.getAttribute('aria-hidden')).toBeNull();
  });

  it('keeps an open modal focus trap active when the docked panel mounts', async () => {
    // Stand-in for an open DialogShell modal: a real Radix FocusScope trap,
    // on the same module-global focus-scope stack a dialog registers in.
    const { FocusScope } = await import('@radix-ui/react-focus-scope');
    const trapContainer = document.createElement('div');
    document.body.appendChild(trapContainer);
    const trapRoot = createRoot(trapContainer);
    try {
      act(() => {
        trapRoot.render(
          <FocusScope trapped>
            <button type="button">inside dialog</button>
          </FocusScope>,
        );
      });
      const trappedButton =
        trapContainer.querySelector<HTMLButtonElement>('button');
      expect(trappedButton).not.toBeNull();
      expect(document.activeElement).toBe(trappedButton);

      const { container } = renderApp();
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Toggle right panel"]',
          )
          ?.click();
        await Promise.resolve();
      });
      await flush();
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).not.toBeNull();

      // Focus escaping the modal must be pulled back into it; a trap paused
      // by the panel mounting (the regression) leaves it outside.
      const outside = container.querySelector<HTMLElement>(
        '[data-testid="submit"]',
      );
      expect(outside).not.toBeNull();
      outside!.focus();
      expect(document.activeElement).toBe(trappedButton);
    } finally {
      act(() => trapRoot.unmount());
      trapContainer.remove();
    }
  });

  it('wraps Tab at the fullscreen surface edges', async () => {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const surface = document.querySelector<HTMLElement>(
      '[class*="artifactPanelFullscreen"]',
    );
    expect(surface).not.toBeNull();
    const tabbables = Array.from(
      surface!.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(tabbables.length).toBeGreaterThan(1);
    const first = tabbables[0]!;
    const last = tabbables[tabbables.length - 1]!;
    last.focus();
    expect(document.activeElement).toBe(last);
    await act(async () => {
      surface!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(first);
    await act(async () => {
      surface!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(last);

    const treeHost = document.createElement('div');
    const treeShadow = treeHost.attachShadow({ mode: 'open' });
    const treeRow = document.createElement('button');
    treeShadow.appendChild(treeRow);
    surface!.appendChild(treeHost);
    first.focus();
    await act(async () => {
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(treeShadow.activeElement).toBe(treeRow);
    await act(async () => {
      treeRow.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(first);
    treeHost.remove();
  });

  it('pulls focus back into the docked fullscreen surface when it escapes', async () => {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const surface = document.querySelector<HTMLElement>(
      '[class*="artifactPanelFullscreen"]',
    );
    expect(surface).not.toBeNull();

    // Focus inside the surface — including the sandboxed HTML preview
    // iframe, whose document owns its keydowns — must be left alone.
    const exitFullscreen = surface!.querySelector<HTMLElement>(
      'button[aria-label="Exit fullscreen"]',
    );
    expect(exitFullscreen).not.toBeNull();
    exitFullscreen!.focus();
    expect(document.activeElement).toBe(exitFullscreen);

    const treeHost = document.createElement('div');
    const treeShadow = treeHost.attachShadow({ mode: 'open' });
    const treeRow = document.createElement('button');
    treeRow.setAttribute('role', 'treeitem');
    treeShadow.appendChild(treeRow);
    surface!.appendChild(treeHost);
    treeRow.focus({ preventScroll: true });
    expect(treeShadow.activeElement).toBe(treeRow);
    treeHost.remove();

    // A Tab past the preview's last focusable lands focus natively outside
    // the surface: the keydown that moved it never reached the surface's
    // Tab-wrap handler. Pull the focus back so the keyboard stays the
    // surface's escape route...
    const outside = container.querySelector<HTMLElement>(
      '[data-testid="submit"]',
    );
    expect(outside).not.toBeNull();
    outside!.focus();
    expect(document.activeElement).toBe(surface);

    // ...while the elevated toast host stays actionable beside the surface.
    const portalRoot = document.querySelector('[data-web-shell-portal-root]');
    expect(portalRoot).not.toBeNull();
    const toastHost = document.createElement('div');
    toastHost.setAttribute('data-web-shell-toast-host', '');
    const toastButton = document.createElement('button');
    toastHost.appendChild(toastButton);
    portalRoot!.appendChild(toastHost);
    try {
      toastButton.focus();
      expect(document.activeElement).toBe(toastButton);
    } finally {
      toastHost.remove();
    }

    // The recovered focus re-arms the keyboard-only exit.
    await act(async () => {
      surface!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
  });

  it('tabs into and out of shadow-root rows in the floating panel', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    testState.artifactPanelExtra = createPortal(
      <div role="dialog">
        <button data-testid="portalled-dialog-button">Dialog control</button>
      </div>,
      document.body,
    );
    const { container } = renderApp();
    await flush();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click(),
    );
    await flush();
    const surface = document.querySelector<HTMLElement>(
      '[data-slot="drawer-content"] aside[aria-label="Right panel"]',
    )!;
    expect(surface).not.toBeNull();
    const input = document.createElement('input');
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const row = document.createElement('button');
    row.setAttribute('role', 'treeitem');
    shadow.appendChild(row);
    const trailing = document.createElement('button');
    trailing.textContent = 'after shadow';
    surface.append(input, host, trailing);
    const tab = async (target: HTMLElement, shiftKey = false) => {
      await act(async () => {
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            shiftKey,
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );
      });
    };
    input.focus();
    await tab(input);
    expect(shadow.activeElement).toBe(row);
    await tab(row, true);
    expect(document.activeElement).toBe(input);
    row.focus();
    await tab(row);
    expect(document.activeElement).toBe(trailing);
    const prevented = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    input.focus();
    prevented.preventDefault();
    await act(async () => {
      input.dispatchEvent(prevented);
    });
    expect(document.activeElement).toBe(input);
    const portalEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document
        .querySelector('[data-testid="portalled-dialog-button"]')!
        .dispatchEvent(portalEvent);
    });
    expect(portalEvent.defaultPrevented).toBe(false);
    const reversePortalEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document
        .querySelector('[data-testid="portalled-dialog-button"]')!
        .dispatchEvent(reversePortalEvent);
    });
    expect(reversePortalEvent.defaultPrevented).toBe(false);
    trailing.focus();
    await tab(trailing);
    expect(document.activeElement).toBe(
      surface.querySelector('button:not([disabled])'),
    );
    host.remove();
    input.remove();
    trailing.remove();
  });

  it('keeps the docked fullscreen surface keyboard-operable in shadow-DOM portal mode', async () => {
    const { container } = renderApp({ shadowDom: { portals: true } });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const portalHost = document.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="portals"]',
    );
    const shadowRoot = portalHost?.shadowRoot;
    const surface = shadowRoot?.querySelector<HTMLElement>(
      '[class*="artifactPanelFullscreen"]',
    );
    expect(surface).not.toBeNull();

    // focusin is composed: the browser retargets it to the shadow host at
    // document level while composedPath() keeps the real node. Model that
    // delivery and require the pull handler to resolve the real node...
    const exitFullscreen = surface!.querySelector<HTMLElement>(
      'button[aria-label="Exit fullscreen"]',
    );
    expect(exitFullscreen).not.toBeNull();
    exitFullscreen!.focus();
    expect(shadowRoot!.activeElement).toBe(exitFullscreen);
    const composedFocusin = new FocusEvent('focusin', {
      bubbles: true,
      composed: true,
    });
    Object.defineProperty(composedFocusin, 'composedPath', {
      value: () => [
        exitFullscreen,
        surface,
        portalHost,
        document.body,
        document.documentElement,
        document,
      ],
    });
    await act(async () => {
      portalHost!.dispatchEvent(composedFocusin);
      await Promise.resolve();
    });
    // ...instead of snapping every focus change back onto the surface.
    expect(shadowRoot!.activeElement).toBe(exitFullscreen);

    // Focus that genuinely left the shell is still pulled back.
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    try {
      outside.focus();
      await act(async () => {
        outside.dispatchEvent(
          new FocusEvent('focusin', { bubbles: true, composed: true }),
        );
        await Promise.resolve();
      });
      expect(shadowRoot!.activeElement).toBe(surface);
    } finally {
      outside.remove();
    }

    // Tab wraps at the surface edges off the shadow root's active element,
    // not the retargeted document.activeElement.
    const tabbables = Array.from(
      surface!.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(tabbables.length).toBeGreaterThan(1);
    const first = tabbables[0]!;
    const last = tabbables[tabbables.length - 1]!;
    last.focus();
    expect(shadowRoot!.activeElement).toBe(last);
    await act(async () => {
      surface!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(shadowRoot!.activeElement).toBe(first);
  });

  it('shrinks fullscreen with one Escape while a forced session drawer is open', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();
    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]')?.className,
    ).toContain('mobileDrawerForced');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();

    // One Escape shrinks the surface: the forced (display:none) drawer must
    // not swallow the key and force a second press.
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
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).toBeNull();
    // Escape only shrunk the surface; the drawer stays as it was.
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).not.toBeNull();
  });

  it('leaves terminal Escape to xterm while the session drawer is open', async () => {
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ sidebar: true, shellRef });
    await flush();
    await act(async () => {
      shellRef.current?.openSessionDrawer();
      await Promise.resolve();
    });
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.append(host);
    const terminal = document.createElement('div');
    terminal.dataset['webTerminal'] = '';
    const input = document.createElement('textarea');
    terminal.append(input);
    shadow.append(terminal);
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      composed: true,
    });

    await act(async () => {
      input.dispatchEvent(escape);
      await Promise.resolve();
    });

    expect(escape.defaultPrevented).toBe(false);
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).not.toBeNull();
    host.remove();
  });

  it('reveals the covered shells in the commit that closes the fullscreen panel', async () => {
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();
    const sidebarShell = container.querySelector('[data-sidebar-shell]');
    const contextShell = container.querySelector('[class*="contextShell"]');
    expect(sidebarShell?.className).toContain('chatViewHidden');
    expect(contextShell?.className).toContain('chatViewHidden');

    // Inside async act the click's commit flushes at the microtask boundary
    // while the passive effects stay queued until act completes, so the DOM
    // read here is exactly the committed frame the browser would paint next.
    // A fullscreen reset deferred to the management effect would leave the
    // shells display:none in this frame.
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'aside button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
      expect(
        document.querySelector('[class*="artifactPanelFullscreen"]'),
      ).toBeNull();
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).toBeNull();
      expect(sidebarShell?.className).not.toContain('chatViewHidden');
      expect(contextShell?.className).not.toContain('chatViewHidden');
      expect(contextShell?.getAttribute('aria-hidden')).toBeNull();
    });
    await flush();
  });

  it('reveals the covered shells in the commit that closes the last fullscreen tab', async () => {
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
    await act(async () => {
      await testState.latestMonitorDetailsOnOpen?.({
        callId: 'monitor-call',
        toolName: 'monitor',
        status: 'completed',
      });
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();
    const sidebarShell = container.querySelector('[data-sidebar-shell]');
    const contextShell = container.querySelector('[class*="contextShell"]');
    expect(sidebarShell?.className).toContain('chatViewHidden');
    expect(contextShell?.className).toContain('chatViewHidden');

    // Closing the last tab closes the panel through closeArtifactPanelTab;
    // its fullscreen reset must land in the same commit exactly like the
    // panel-close path's, or the covered shells paint one hidden frame with
    // the panel already gone.
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'aside button[aria-label="Close watch server log"]',
        )
        ?.click();
      await Promise.resolve();
      expect(
        document.querySelector('[class*="artifactPanelFullscreen"]'),
      ).toBeNull();
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).toBeNull();
      expect(sidebarShell?.className).not.toContain('chatViewHidden');
      expect(contextShell?.className).not.toContain('chatViewHidden');
      expect(contextShell?.getAttribute('aria-hidden')).toBeNull();
    });
    await flush();
  });

  it('composes tab open and close updates in the same commit', async () => {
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
    mockConnection.capabilities.features = [
      'session_monitor_tool_correlation',
      'session_side_task',
    ];
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({ shellRef });
    await flush();
    await act(async () => {
      await testState.latestMonitorDetailsOnOpen?.({
        callId: 'monitor-call',
        toolName: 'monitor',
        status: 'completed',
      });
    });
    await flush();

    act(() => {
      shellRef.current?.createSideTask();
      document
        .querySelector<HTMLButtonElement>(
          'aside button[aria-label="Close watch server log"]',
        )
        ?.click();
    });
    await flush();

    expect(container.querySelector('button[title="Side task"]')).not.toBeNull();
    expect(
      container.querySelector('button[title="watch server log"]'),
    ).toBeNull();
  });

  it('keeps the floating drawer Escape-to-close intact while not fullscreen', async () => {
    // No min-width query matches: the panel floats in a drawer instead of
    // docking.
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
    const portal = '[data-web-shell-portal-root]';
    const drawerAside = document.querySelector(
      `${portal} aside[aria-label="Right panel"]`,
    );
    expect(drawerAside).not.toBeNull();
    expect(drawerAside?.className).not.toContain('panelFullscreen');

    // The preserveImeEscape mask runs whenever the drawer is open —
    // fullscreen or not — so a composition-cancel Escape must pass through
    // vaul's dismiss layer here too: no preventDefault, and the key is
    // restored for the focused input.
    const compositionEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    await act(async () => {
      drawerAside?.dispatchEvent(compositionEscape);
      await Promise.resolve();
    });
    await flush();
    expect(compositionEscape.defaultPrevented).toBe(false);
    expect(compositionEscape.key).toBe('Escape');
    expect(
      document.querySelector(`${portal} aside[aria-label="Right panel"]`),
    ).toBe(drawerAside);

    // WebKit marks IME-owned keys with keyCode 229 while isComposing is
    // still false; the fallback branch masks them identically.
    const keyCodeEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCodeEscape, 'keyCode', { value: 229 });
    await act(async () => {
      drawerAside?.dispatchEvent(keyCodeEscape);
      await Promise.resolve();
    });
    await flush();
    expect(keyCodeEscape.defaultPrevented).toBe(false);
    expect(keyCodeEscape.key).toBe('Escape');
    expect(
      document.querySelector(`${portal} aside[aria-label="Right panel"]`),
    ).toBe(drawerAside);

    // The fullscreen handler's non-fullscreen branch must stay a pure
    // pass-through: no preventDefault, so vaul's dismiss layer closes the
    // drawer exactly as it did before fullscreen support landed.
    await act(async () => {
      drawerAside?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector(`${portal} aside[aria-label="Right panel"]`),
    ).toBeNull();
  });
});

describe('environment agent tasks', () => {
  it('stops reporting cached inventory after its consumers close', async () => {
    mockConnection.capabilities.features = ['session_agents'];
    mockWorkspace.client.sessionAgents.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [
        {
          kind: 'agent',
          id: 'stored-agent',
          label: 'reviewer: inspect history',
          description: 'inspect history',
          status: 'running',
          startTime: 1_000,
          runtimeMs: 1_000,
          subagentType: 'reviewer',
          isBackgrounded: true,
        },
      ],
    });
    const onAgentTasksChange = vi.fn();
    const { container } = renderApp({ onAgentTasksChange });
    await flush();

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle environment information"]',
    );
    act(() => toggle?.click());
    await flush();
    expect(onAgentTasksChange).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'stored-agent', status: 'running' }),
    ]);

    act(() => toggle?.click());
    await flush();
    expect(onAgentTasksChange).toHaveBeenLastCalledWith([]);
  });

  it('reports transcript agent tasks without enabling the overview panel', async () => {
    testState.messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'agent',
            title: 'Agent: Explore code',
            status: 'completed',
            args: {
              description: 'Explore code',
              run_in_background: false,
            },
            rawOutput: {
              type: 'task_execution',
              status: 'completed',
            },
          },
        ],
      },
    ];
    const onAgentTasksChange = vi.fn();

    renderApp({
      header: { items: [] },
      environmentPanel: { items: [] },
      onAgentTasksChange,
    });
    await flush();

    expect(onAgentTasksChange).toHaveBeenLastCalledWith([
      expect.objectContaining({
        id: 'agent-call',
        label: 'Explore code',
        status: 'completed',
        isBackgrounded: false,
      }),
    ]);
  });

  it('reports merged live tasks without duplication and clears for a new session', async () => {
    const onAgentTasksChange = vi.fn();
    const props = {
      header: { items: [] as const },
      environmentPanel: { items: [] as const },
      onAgentTasksChange,
    };
    const { rerender } = renderApp(props);
    await flush();
    expect(onAgentTasksChange).toHaveBeenLastCalledWith([]);

    testState.messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'in_progress',
            args: {
              description: 'Review code',
              subagent_type: 'reviewer',
              run_in_background: true,
            },
          },
        ],
      },
    ];
    testState.backgroundTasks = [
      {
        kind: 'agent',
        id: 'agent-task',
        label: 'reviewer: Review code',
        description: 'Review code',
        subagentType: 'reviewer',
        status: 'running',
        startTime: 1,
        runtimeMs: 1,
        isBackgrounded: true,
        toolUseId: 'agent-call',
      },
    ];
    rerender(props);
    await flush();

    const mergedTasks = onAgentTasksChange.mock.lastCall?.[0];
    expect(mergedTasks).toHaveLength(1);
    expect(mergedTasks?.[0]).toMatchObject({
      id: 'agent-task',
      label: 'Review code',
      status: 'running',
      toolUseId: 'agent-call',
    });

    const mergeCallCount = onAgentTasksChange.mock.calls.length;
    testState.messages = [...testState.messages];
    testState.backgroundTasks = testState.backgroundTasks.map((task) => ({
      ...task,
      runtimeMs: 3_001,
      ...(task.kind === 'agent'
        ? {
            stats: { totalTokens: 42, toolUses: 3, durationMs: 3_001 },
            recentActivities: [
              { name: 'read', description: 'Read App.tsx', at: 3_000 },
            ],
          }
        : {}),
    }));
    rerender(props);
    await flush();
    expect(onAgentTasksChange).toHaveBeenCalledTimes(mergeCallCount);

    mockConnection.sessionId = 'session-2';
    testState.ownerVersion += 1;
    testState.messages = [];
    testState.backgroundTasks = [];
    rerender(props);
    await flush();

    expect(onAgentTasksChange).toHaveBeenLastCalledWith([]);
  });

  it('reports the current snapshot after the callback is reattached', async () => {
    testState.backgroundTasks = [
      {
        kind: 'agent',
        id: 'agent-task',
        label: 'Review code',
        description: 'Review code',
        status: 'running',
        startTime: 1,
        runtimeMs: 1,
        isBackgrounded: true,
      },
    ];
    const onAgentTasksChange = vi.fn();
    const props = { onAgentTasksChange };
    const { rerender } = renderApp(props);
    await flush();
    expect(onAgentTasksChange).toHaveBeenCalledTimes(1);

    rerender({});
    await flush();
    rerender(props);
    await flush();

    expect(onAgentTasksChange).toHaveBeenCalledTimes(2);
    expect(onAgentTasksChange).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'agent-task', status: 'running' }),
    ]);
  });

  it('keeps a completed foreground agent from the session transcript', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'agent',
            title: 'Agent: Explore code',
            status: 'completed',
            args: {
              description: 'Explore code',
              run_in_background: false,
            },
            rawOutput: {
              type: 'task_execution',
              status: 'completed',
              subagentColor: 'purple',
            },
          },
        ],
      },
    ] satisfies Message[];

    expect(getEnvironmentAgentTasks(messages, [])).toMatchObject([
      {
        id: 'agent-call',
        label: 'Explore code',
        status: 'completed',
        color: 'purple',
        isBackgrounded: false,
        toolUseId: 'agent-call',
      },
    ]);
  });

  it('uses the prompt for a generic Agent title and ignores nested tools', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'agent',
            title: 'Agent',
            status: 'in_progress',
            args: {
              prompt: '查询杭州明天天气',
              run_in_background: true,
            },
            subTools: [
              {
                callId: 'search-call',
                toolName: 'web_search',
                status: 'completed',
                subContent: 'result',
              },
            ],
          },
        ],
      },
    ] satisfies Message[];

    expect(getEnvironmentAgentTasks(messages, [])).toMatchObject([
      {
        id: 'agent-call',
        label: '查询杭州明天天气',
      },
    ]);
  });

  it('keeps the transcript color when a live agent task is available', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-call',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'in_progress',
            args: { subagent_type: 'reviewer' },
            rawOutput: {
              type: 'task_execution',
              subagentColor: 'purple',
            },
          },
        ],
      },
    ] satisfies Message[];
    const liveTask = {
      kind: 'agent' as const,
      id: 'agent-task',
      label: 'reviewer: Review code',
      description: 'Review code',
      subagentType: 'reviewer',
      status: 'running' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
      toolUseId: 'agent-call',
    };

    expect(getEnvironmentAgentTasks(messages, [liveTask])).toMatchObject([
      {
        id: 'agent-task',
        color: 'purple',
      },
    ]);
  });

  it('deduplicates a live agent by the task id recorded in the message stream', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-agent-1',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'in_progress',
            args: { subagent_type: 'shadcn-ux' },
          },
        ],
      },
      {
        id: 'agent-notification',
        role: 'system',
        content: 'background agent completed',
        variant: 'info',
        source: 'background_notification',
        data: {
          kind: 'agent',
          taskId: 'agent-runtime-id',
          toolUseId: 'call-agent-1',
          status: 'completed',
        },
      },
    ] satisfies Message[];
    const liveTask = {
      kind: 'agent' as const,
      id: 'agent-runtime-id',
      label: 'shadcn-ux: Review code',
      description: 'Review code',
      subagentType: 'shadcn-ux',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
    };

    expect(getEnvironmentAgentTasks(messages, [liveTask])).toMatchObject([
      {
        id: 'agent-runtime-id',
        label: 'Review code',
        status: 'completed',
      },
    ]);
  });

  it('deduplicates a completed background agent whose live task lost its toolUseId', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-agent-1',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'completed',
            args: {
              description: 'Review code',
              prompt: 'Review the diff for bugs',
              subagent_type: 'general-purpose',
              run_in_background: true,
            },
            rawOutput: {
              type: 'task_execution',
              status: 'completed',
            },
          },
        ],
      },
      {
        id: 'agent-notification',
        role: 'system',
        content: 'background agent completed',
        variant: 'info',
        source: 'background_notification',
        data: {
          kind: 'agent',
          taskId: 'general-purpose-internal-1',
          status: 'completed',
        },
      },
    ] satisfies Message[];
    const liveTask = {
      kind: 'agent' as const,
      id: 'general-purpose-internal-1',
      label: 'general-purpose: Review code',
      description: 'Review code',
      prompt: 'Review the diff for bugs',
      subagentType: 'general-purpose',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
    };

    expect(getEnvironmentAgentTasks(messages, [liveTask])).toMatchObject([
      {
        id: 'general-purpose-internal-1',
        label: 'Review code',
        status: 'completed',
      },
    ]);
  });

  it('deduplicates a completed background agent with no toolUseId or prompt on the live task', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-agent-1',
            toolName: 'agent',
            title: 'Agent: Fix lint errors',
            status: 'completed',
            args: {
              description: 'Fix lint errors',
              prompt: 'Fix all lint errors in src/',
              run_in_background: true,
            },
            rawOutput: {
              type: 'task_execution',
              status: 'completed',
            },
          },
        ],
      },
      {
        id: 'agent-notification',
        role: 'system',
        content: 'background agent completed',
        variant: 'info',
        source: 'background_notification',
        data: {
          kind: 'agent',
          taskId: 'general-purpose-internal-2',
          status: 'completed',
        },
      },
    ] satisfies Message[];
    const liveTask = {
      kind: 'agent' as const,
      id: 'general-purpose-internal-2',
      label: 'general-purpose: Fix lint errors',
      description: 'Fix lint errors',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
    };

    expect(getEnvironmentAgentTasks(messages, [liveTask])).toMatchObject([
      {
        id: 'general-purpose-internal-2',
        label: 'Fix lint errors',
        status: 'completed',
      },
    ]);
  });

  it('does not collapse two agents that share a description when one is linked precisely', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-A',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'completed',
            args: { description: 'Review code', run_in_background: true },
            rawOutput: { type: 'task_execution', status: 'completed' },
          },
          {
            callId: 'call-B',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'completed',
            args: { description: 'Review code', run_in_background: true },
            rawOutput: { type: 'task_execution', status: 'completed' },
          },
        ],
      },
    ] satisfies Message[];
    // The precisely-linked task is listed first so a loose description fallback
    // would steal it before reaching the orphaned one.
    const linkedTask = {
      kind: 'agent' as const,
      id: 'task-B',
      label: 'Review code',
      description: 'Review code',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
      toolUseId: 'call-B',
    };
    const orphanTask = {
      kind: 'agent' as const,
      id: 'task-A',
      label: 'Review code',
      description: 'Review code',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
    };

    const result = getEnvironmentAgentTasks(messages, [linkedTask, orphanTask]);
    expect(result).toHaveLength(2);
    expect(result).toMatchObject([
      { id: 'task-A', description: 'Review code', status: 'completed' },
      { id: 'task-B', description: 'Review code', status: 'completed' },
    ]);
  });

  it('lists two precisely-linked agents that share a description once each', () => {
    const messages = [
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-A',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'completed',
            args: { description: 'Review code', run_in_background: true },
            rawOutput: { type: 'task_execution', status: 'completed' },
          },
          {
            callId: 'call-B',
            toolName: 'agent',
            title: 'Agent: Review code',
            status: 'completed',
            args: { description: 'Review code', run_in_background: true },
            rawOutput: { type: 'task_execution', status: 'completed' },
          },
        ],
      },
    ] satisfies Message[];
    const taskA = {
      kind: 'agent' as const,
      id: 'task-A',
      label: 'Review code',
      description: 'Review code',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
      toolUseId: 'call-A',
    };
    const taskB = {
      kind: 'agent' as const,
      id: 'task-B',
      label: 'Review code',
      description: 'Review code',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
      toolUseId: 'call-B',
    };

    const result = getEnvironmentAgentTasks(messages, [taskA, taskB]);
    expect(result).toHaveLength(2);
    expect(result).toMatchObject([{ id: 'task-A' }, { id: 'task-B' }]);
  });

  it('lists inventory-only agents with the same description separately', () => {
    const shared = {
      kind: 'agent' as const,
      label: 'Review code',
      description: 'Review code',
      status: 'completed' as const,
      startTime: 1,
      runtimeMs: 1,
      isBackgrounded: true,
    };

    expect(
      getEnvironmentAgentTasks(
        [],
        [
          { ...shared, id: 'task-A' },
          { ...shared, id: 'task-B' },
        ],
      ),
    ).toMatchObject([{ id: 'task-A' }, { id: 'task-B' }]);
  });

  it('uses persisted trace topology and overlays live status', () => {
    const result = mergeAgentTrace(
      [
        {
          kind: 'agent',
          id: 'child',
          label: 'Live child',
          description: 'Live child task',
          status: 'running',
          startTime: 2_000,
          runtimeMs: 500,
          isBackgrounded: true,
        },
      ],
      {
        v: 1,
        sessionId: 'session-1',
        rootAgentIds: ['root'],
        warnings: [],
        nodes: [
          {
            agentId: 'root',
            agentType: 'reviewer',
            description: 'Root task',
            parentSessionId: 'session-1',
            parentAgentId: null,
            rootAgentId: 'root',
            status: 'completed',
            createdAt: '1970-01-01T00:00:01.000Z',
            lastUpdatedAt: '1970-01-01T00:00:01.500Z',
            lineageState: 'complete',
          },
          {
            agentId: 'child',
            agentType: 'tester',
            description: 'Stored child task',
            parentSessionId: 'session-1',
            parentAgentId: 'root',
            rootAgentId: 'root',
            status: 'completed',
            createdAt: '1970-01-01T00:00:02.000Z',
            lineageState: 'complete',
          },
        ],
      },
      3_000,
    );

    expect(result).toMatchObject([
      { id: 'root', status: 'completed', runtimeMs: 500 },
      {
        id: 'child',
        parentAgentId: 'root',
        label: 'Live child',
        status: 'running',
        runtimeMs: 500,
      },
    ]);
  });

  it('matches live trace fields by tool call id', () => {
    expect(
      mergeAgentTrace(
        [
          {
            kind: 'agent',
            id: 'call-1',
            toolUseId: 'call-1',
            label: 'Live agent',
            description: 'Live task',
            status: 'running',
            startTime: 1_000,
            runtimeMs: 500,
            isBackgrounded: false,
          },
        ],
        {
          v: 1,
          sessionId: 'session-1',
          rootAgentIds: ['agent-1'],
          warnings: [],
          nodes: [
            {
              agentId: 'agent-1',
              agentType: 'reviewer',
              description: 'Stored task',
              parentSessionId: 'session-1',
              parentAgentId: null,
              rootAgentId: 'agent-1',
              toolUseId: 'call-1',
              status: 'running',
              createdAt: '1970-01-01T00:00:01.000Z',
              lineageState: 'complete',
            },
          ],
        },
        2_000,
      ),
    ).toMatchObject([
      {
        id: 'agent-1',
        label: 'Live agent',
        status: 'running',
        isBackgrounded: false,
      },
    ]);
  });

  it('treats a trace-only running sidecar as paused', () => {
    expect(
      mergeAgentTrace(
        [],
        {
          v: 1,
          sessionId: 'session-1',
          rootAgentIds: ['stale'],
          warnings: [],
          nodes: [
            {
              agentId: 'stale',
              agentType: 'reviewer',
              description: 'Stale task',
              parentSessionId: 'session-1',
              parentAgentId: null,
              rootAgentId: 'stale',
              status: 'running',
              createdAt: '1970-01-01T00:00:01.000Z',
              lastUpdatedAt: '1970-01-01T00:00:02.000Z',
              lineageState: 'complete',
            },
          ],
        },
        10_000,
      ),
    ).toMatchObject([{ id: 'stale', status: 'paused', runtimeMs: 1_000 }]);
  });
});
