// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  capabilities,
  connection,
  invalidateSessionCatalog,
  refreshWorkspaceSessionCatalog,
  workspace,
  workspaceActions,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

let container: HTMLDivElement;

const {
  renderSidebar,
  workspaceAction,
  menuItemLabels,
  click,
  setInputValue,
  openRemoval,
  dialogButton,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
  },
);

describe('WebShellSidebar workspace removal', () => {
  it.each([false, true])(
    'copies the displayed workspace path and limits local open actions (SSH=%s)',
    async (remote) => {
      connection.capabilities = {
        ...capabilities,
        features: [
          ...capabilities.features,
          'workspace_local_open',
          'workspace_local_terminal',
        ],
        workspaces: capabilities.workspaces.map((ws) =>
          ws.cwd === '/tmp/other' && remote
            ? {
                ...ws,
                ssh: { host: 'host', port: 2222, directory: '/srv/project' },
              }
            : ws,
        ),
      };
      workspace.capabilities = connection.capabilities;
      const writeText = vi.fn().mockResolvedValue(undefined);
      const previousClipboard = Object.getOwnPropertyDescriptor(
        navigator,
        'clipboard',
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      const onError = vi.fn();
      try {
        renderSidebar({ onError });
        act(() =>
          click(workspaceAction(remote ? 'host:2222:' : '/tmp/other')!),
        );
        expect(menuItemLabels().includes('Open folder')).toBe(!remote);
        expect(menuItemLabels().includes('Open terminal')).toBe(!remote);
        const copy = () =>
          Array.from(
            document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ).find((element) => element.textContent === 'Copy path');
        await act(async () => {
          click(copy()!);
          await Promise.resolve();
        });
        expect(writeText).toHaveBeenCalledWith(
          remote ? '/srv/project' : '/tmp/other',
        );
        expect(onError).not.toHaveBeenCalled();

        writeText.mockRejectedValueOnce(new Error('denied'));
        act(() =>
          click(workspaceAction(remote ? 'host:2222:' : '/tmp/other')!),
        );
        await act(async () => {
          click(copy()!);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0]?.[1]).toBe(
          'Failed to copy workspace path',
        );
      } finally {
        // Put the shared jsdom stub back rather than leaving a hole behind.
        if (previousClipboard) {
          Object.defineProperty(navigator, 'clipboard', previousClipboard);
        } else {
          delete (navigator as { clipboard?: unknown }).clipboard;
        }
      }
    },
  );

  it('keeps the rename dialog open and skips the refresh when the daemon rejects', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    workspaceActions.updateWorkspace.mockRejectedValueOnce(new Error('boom'));
    const onError = vi.fn();
    renderSidebar({ onError });
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Rename…');
    act(() => click(rename!));
    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    act(() => setInputValue(input!, 'Other API'));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('Failed to rename workspace');
    // The typed name survives for a retry, and nothing was refreshed.
    expect(
      document.querySelector<HTMLInputElement>('#workspace-display-name')
        ?.value,
    ).toBe('Other API');
    expect(workspace.refreshCapabilities).not.toHaveBeenCalled();
  });

  it('offers a worktree task only on workspaces that report a git branch', async () => {
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit: vi.fn().mockResolvedValue({
        v: 2,
        workspaceCwd: cwd,
        // Only the secondary workspace is a git repository here.
        branch: cwd === '/tmp/other' ? 'main' : null,
      }),
    }));
    const onNewSession = vi.fn(() => true);
    const onNewWorktreeSession = vi.fn();
    renderSidebar({
      onNewSession,
      onNewWorktreeSession,
      workspaces: [
        ...capabilities.workspaces,
        // Trusted and removable, but not a git repository.
        {
          id: 'plain',
          cwd: '/tmp/plain',
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => click(workspaceAction('/tmp/other')!));
    await act(async () => {
      await Promise.resolve();
    });
    expect(menuItemLabels()).toContain('New worktree session');
    const worktree = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'New worktree session');
    act(() => click(worktree!));
    expect(onNewWorktreeSession).toHaveBeenCalledWith('/tmp/other');
    await act(async () => {
      await Promise.resolve();
    });
    act(() => click(workspaceAction('/tmp/project')!));
    expect(menuItemLabels()).toContain('New session');
    expect(menuItemLabels()).not.toContain('New worktree session');
    const primaryNewTask = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'New session');
    act(() => click(primaryNewTask!));
    expect(onNewSession).toHaveBeenCalledWith('/tmp/project');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    // A trusted secondary workspace without a branch gets no worktree entry
    // either — the gate is the branch, not the primary flag.
    act(() => click(workspaceAction('/tmp/plain')!));
    expect(menuItemLabels()).toContain('New session');
    expect(menuItemLabels()).not.toContain('New worktree session');
  });

  it('passes the explicit primary cwd to a primary workspace worktree task', async () => {
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit: vi.fn().mockResolvedValue({
        v: 2,
        workspaceCwd: cwd,
        branch: 'main',
      }),
    }));
    const onNewWorktreeSession = vi.fn();
    renderSidebar({ onNewWorktreeSession });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      click(workspaceAction('/tmp/project')!);
    });
    const worktree = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'New worktree session');
    act(() => click(worktree!));

    expect(onNewWorktreeSession).toHaveBeenCalledWith('/tmp/project');
  });

  it('treats a failed capabilities refresh after a rename as converged', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    workspaceActions.updateWorkspace.mockResolvedValueOnce({
      id: 'secondary',
      cwd: '/tmp/other',
      displayName: 'Other API',
      primary: false,
      trusted: true,
    });
    workspace.refreshCapabilities.mockRejectedValueOnce(new Error('offline'));
    const onError = vi.fn();
    renderSidebar({ onError });
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Rename…');
    act(() => click(rename!));
    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    act(() => setInputValue(input!, 'Other API'));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceActions.updateWorkspace).toHaveBeenCalledTimes(1);
    expect(document.querySelector('#workspace-display-name')).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('polls no git status for a locked workspace with a custom header', async () => {
    const workspaceGit = vi
      .fn()
      .mockResolvedValue({ v: 2, workspaceCwd: '/tmp/other', branch: 'main' });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit,
    }));
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      lockedWorkspace: { render: () => <span>custom header</span> },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('custom header');
    expect(workspaceAction('/tmp/other')).toBeUndefined();
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  it('keeps the action wrapper visible while its menu is open', () => {
    renderSidebar();
    const trigger = workspaceAction('/tmp/other')!;
    const wrapper = trigger.closest<HTMLElement>(
      '[class*="workspaceHeaderActions"]',
    )!;
    const row = wrapper.parentElement!;
    // React synthesizes onMouseEnter/onMouseLeave from mouseover/mouseout.
    const hover = (over: boolean) =>
      act(() => {
        row.dispatchEvent(
          new MouseEvent(over ? 'mouseover' : 'mouseout', {
            bubbles: true,
            relatedTarget: null,
          }),
        );
      });
    hover(true);
    expect(wrapper.style.visibility).toBe('visible');
    act(() => click(trigger));
    expect(menuItemLabels().length).toBeGreaterThan(0);
    // The pointer moves onto the portalled menu and focus leaves the row.
    hover(false);
    act(() => {
      trigger.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(wrapper.style.visibility).toBe('visible');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(menuItemLabels()).toEqual([]);
    hover(false);
    act(() => {
      trigger.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(wrapper.style.visibility).toBe('hidden');
  });

  it('guards the worktree task against double submission and refreshes on success', async () => {
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit: vi
        .fn()
        .mockResolvedValue({ v: 2, workspaceCwd: cwd, branch: 'main' }),
    }));
    let resolveCreate: (created: boolean) => void = () => {};
    const onNewWorktreeSession = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    renderSidebar({ onNewWorktreeSession });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const clickWorktree = async () => {
      await act(async () => {
        click(workspaceAction('/tmp/other')!);
      });
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((element) => element.textContent === 'New worktree session');
      expect(item).toBeDefined();
      act(() => click(item!));
    };
    await clickWorktree();
    await clickWorktree();
    expect(onNewWorktreeSession).toHaveBeenCalledTimes(1);
    expect(onNewWorktreeSession).toHaveBeenCalledWith('/tmp/other');
    const catalogCallsBefore = refreshWorkspaceSessionCatalog.mock.calls.length;
    await act(async () => {
      resolveCreate(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(refreshWorkspaceSessionCatalog.mock.calls.length).toBeGreaterThan(
      catalogCallsBefore,
    );
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
  });

  it('polls no git status for a locked workspace without a diff handler', async () => {
    const workspaceGit = vi
      .fn()
      .mockResolvedValue({ v: 2, workspaceCwd: '/tmp/other', branch: 'main' });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit,
    }));
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onNewWorktreeSession: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // No menu under lock, so no consumer of the branch: nothing polled.
    expect(workspaceAction('/tmp/other')).toBeUndefined();
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  it('fetches and shows only the facets the embedder selected', async () => {
    const mcpServer = {
      kind: 'mcp_server',
      name: 'github',
      status: 'ok',
      transport: 'stdio',
      disabled: false,
      mcpStatus: 'connected',
    };
    const workspaceMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/other',
      initialized: true,
      discoveryState: 'completed',
      servers: [mcpServer],
    });
    const workspaceSkills = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/other',
      initialized: true,
      skills: [],
    });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceMcp,
      workspaceSkills,
    }));
    renderSidebar({ workspaceOverview: { items: ['mcp'] } });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceMcp).not.toHaveBeenCalled();
    expect(workspaceSkills).not.toHaveBeenCalled();

    // Hovering the header lists only the selected facet in the popover.
    const header = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent?.includes('other'));
    vi.useFakeTimers();
    await act(async () => {
      header?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    vi.useRealTimers();
    const rows = document.querySelectorAll(
      '[role="dialog"] [data-web-shell-workspace-overview]',
    );
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    expect(workspaceSkills).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute('data-web-shell-workspace-overview')).toBe(
      'mcp',
    );
    expect(rows[0]?.textContent).toBe('MCP1/1');
  });

  it('does not reopen the details popover after a workspace menu selection', async () => {
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const header = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent?.includes('other'));
    expect(header).toBeDefined();

    // Hover opens the workspace details popover (300 ms delay, real timers
    // so Radix's focus-restore rAF behaves like production).
    await act(async () => {
      header!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Open the workspace menu (this closes the popover) and pick an item.
    await act(async () => {
      click(workspaceAction('/tmp/other')!);
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Copy path');
    expect(item).toBeDefined();
    await act(async () => {
      click(item!);
      await Promise.resolve();
    });

    // Radix restoring focus to the trigger inside the focus-open anchor must
    // not reopen the details popover 300 ms later.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('counts the registered workspaces next to the Projects label', () => {
    renderSidebar();
    const badge = container.querySelector<HTMLElement>(
      '[class*="projectsHeaderCount"]',
    );
    expect(badge?.textContent).toBe('3');
    expect(badge?.getAttribute('aria-label')).toBe('3 workspaces');

    renderSidebar({ workspaces: [capabilities.workspaces[0]!] });
    expect(
      container.querySelector('[class*="projectsHeaderCount"]'),
    ).toBeNull();
  });

  it('offers rename on registration-backed rows only', () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    renderSidebar();
    // The bound (primary) workspace has no registration to persist a name.
    act(() => click(workspaceAction('/tmp/project')!));
    expect(menuItemLabels()).not.toContain('Rename…');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    // Trust is not required: the name is registry metadata.
    act(() => click(workspaceAction('/tmp/danger')!));
    expect(menuItemLabels()).toEqual([
      'Rename…',
      'Copy path',
      'Remove workspace',
    ]);
  });

  it('shows the new display name on the row after a rename', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    const renamed = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) =>
        entry.id === 'secondary'
          ? { ...entry, displayName: 'Other API' }
          : entry,
      ),
    };
    workspaceActions.updateWorkspace.mockResolvedValueOnce(
      renamed.workspaces[1],
    );
    // The refresh lands the updated catalog the sidebar renders rows from.
    workspace.refreshCapabilities.mockImplementationOnce(async () => {
      workspace.capabilities = renamed;
      return renamed;
    });
    renderSidebar();
    expect(container.textContent).toContain('other');
    expect(container.textContent).not.toContain('Other API');
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Rename…');
    act(() => click(rename!));
    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    act(() => setInputValue(input!, 'Other API'));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('#workspace-display-name')).toBeNull();
    expect(container.textContent).toContain('Other API');
  });

  it('keeps plain folder headers when the overview is switched off', () => {
    renderSidebar({ workspaceOverview: false });
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-sessions]'),
    ).toBeNull();
    expect(
      container.querySelector('[class*="projectsHeaderCount"]'),
    ).toBeNull();
    // The menu still offers the non-overview actions.
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('Copy path');
    expect(menuItemLabels()).toContain('Reload runtime');
  });

  it('opens capability-gated management pages for trusted primary and secondary workspaces and offers Trust for untrusted workspaces', async () => {
    const onOpenWorkspaceManagement = vi.fn();
    const grantWorkspaceTrust = vi.fn().mockResolvedValue({ ok: true });
    const baseWorkspaceByCwd = workspace.client.workspaceByCwd;
    workspace.client.workspaceByCwd = vi.fn((cwd: string) => ({
      ...baseWorkspaceByCwd(cwd),
      grantWorkspaceTrust,
    }));
    connection.capabilities = {
      ...connection.capabilities,
      features: [
        ...(connection.capabilities.features ?? []),
        'workspace_trust_grant',
      ],
    };
    renderSidebar({ onOpenWorkspaceManagement });

    // Without workspace_skills_config_runtime or channel_management, a
    // secondary trusted workspace exposes MCP, Extensions and Settings only.
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('MCP');
    expect(menuItemLabels()).toContain('Extensions');
    expect(menuItemLabels()).toContain('Settings');
    expect(menuItemLabels()).not.toContain('Skills');
    expect(menuItemLabels()).not.toContain('Channels');
    const secondaryMcp = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent?.startsWith('MCP'));
    expect(secondaryMcp).toBeDefined();
    act(() => click(secondaryMcp!));
    expect(onOpenWorkspaceManagement).toHaveBeenCalledWith('mcp', '/tmp/other');

    // Primary still exposes its full management list.
    act(() => click(workspaceAction('/tmp/project')!));
    const primaryMcp = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent?.startsWith('MCP'));
    expect(primaryMcp).toBeDefined();
    act(() => click(primaryMcp!));
    expect(onOpenWorkspaceManagement).toHaveBeenCalledWith(
      'mcp',
      '/tmp/project',
    );

    // Untrusted workspace exposes Trust instead of management entries.
    act(() => click(workspaceAction('/tmp/danger')!));
    expect(menuItemLabels()).not.toContain('MCP');
    expect(menuItemLabels()).toContain('Trust workspace');
    const trustItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent?.trim() === 'Trust workspace');
    expect(trustItem).toBeDefined();
    await act(async () => {
      click(trustItem!);
      await Promise.resolve();
    });
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith('/tmp/danger');
    expect(grantWorkspaceTrust).toHaveBeenCalledTimes(1);

    // Enabling split skills and channels surfaces both on secondary rows.
    connection.capabilities = {
      ...connection.capabilities,
      features: [
        ...(connection.capabilities.features ?? []),
        'workspace_skills_config_runtime',
        'channel_management',
      ],
    };
    workspace.capabilities = {
      ...workspace.capabilities,
      features: [
        ...(workspace.capabilities.features ?? []),
        'workspace_skills_config_runtime',
        'channel_management',
      ],
    };
    renderSidebar({ onOpenWorkspaceManagement });
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('Skills');
    expect(menuItemLabels()).toContain('Channels');
  });

  it('removes the selected workspace and falls back to primary', async () => {
    const onSelectWorkspace = vi.fn();
    renderSidebar({
      selectedWorkspaceCwd: '/tmp/danger',
      onSelectWorkspace,
    });
    openRemoval('/tmp/danger');

    await act(async () => click(dialogButton('Remove workspace')));

    expect(workspaceActions.removeWorkspace).toHaveBeenCalledWith('untrusted', {
      force: false,
    });
    expect(onSelectWorkspace).toHaveBeenCalledWith(undefined);
    expect(invalidateSessionCatalog).toHaveBeenCalledWith('/tmp/danger');
    expect(workspace.refreshCapabilities).toHaveBeenCalled();
  });

  it.each([
    [{ draftWorkspaceCwd: '/tmp/other' }, true],
    [{ draftWorkspaceCwd: '/tmp/project' }, false],
    [{}, false],
    [{ selectedWorkspaceCwd: '/tmp/third' }, false],
  ] as const)(
    'removing a stale connection workspace with draft %j resets selection: %s',
    async (draft, reset) => {
      connection.sessionId = null;
      connection.sessionContext = { kind: 'workspace', cwd: '/tmp/other' };
      connection.workspaceCwd = '/tmp/other';
      const onSelectWorkspace = vi.fn();
      renderSidebar({ ...draft, onSelectWorkspace });
      openRemoval('/tmp/other');
      await act(async () => click(dialogButton('Remove workspace')));
      expect(workspaceActions.removeWorkspace).toHaveBeenCalledWith(
        'secondary',
        { force: false },
      );
      if (reset) expect(onSelectWorkspace).toHaveBeenCalledWith(undefined);
      else expect(onSelectWorkspace).not.toHaveBeenCalled();
    },
  );

  it('surfaces a stale discovery record warning after removal', async () => {
    const onError = vi.fn();
    workspaceActions.removeWorkspace.mockResolvedValueOnce({
      removed: true,
      discoveryRecordWarning: true,
    });
    renderSidebar({ onError });
    openRemoval('/tmp/other');

    await act(async () => click(dialogButton('Remove workspace')));

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      'The workspace was removed, but the daemon could not update its discovery record. `qwen daemon restart` may still replay it until the record is writable.',
    );
  });

  it('shows activity and blocks force for the current session workspace', async () => {
    connection.sessionId = 'active-session';
    connection.workspaceCwd = '/tmp/other';
    workspaceActions.removeWorkspace.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'workspace_busy',
          activity: {
            sessions: 1,
            activePrompts: 1,
            pendingSessionStarts: 0,
            acpConnections: 1,
            memoryTasks: 0,
            channelWorkers: 0,
          },
        },
        'busy',
      ),
    );
    renderSidebar();
    openRemoval('/tmp/other');

    await act(async () => click(dialogButton('Remove workspace')));

    expect(document.body.textContent).toContain('Sessions: 1');
    expect(document.body.textContent).toContain(
      'Switch to another workspace or close the current session',
    );
    expect(dialogButton('Force remove').disabled).toBe(true);
    // The hook's blockForce wiring refuses a stale or programmatic
    // invocation even past the disabled attribute: call the button's
    // handler directly, as a stale reference would.
    const force = dialogButton('Force remove');
    const propsKey = Object.keys(force).find((key) =>
      key.startsWith('__reactProps'),
    )!;
    const forceProps = (force as unknown as Record<string, unknown>)[
      propsKey
    ] as { onClick: () => void };
    await act(async () => {
      forceProps.onClick();
      await Promise.resolve();
    });
    expect(workspaceActions.removeWorkspace).toHaveBeenCalledTimes(1);
  });

  it('shows Voice-only activity before offering force removal', async () => {
    workspaceActions.removeWorkspace.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'workspace_busy',
          activity: {
            sessions: 0,
            activePrompts: 0,
            pendingSessionStarts: 0,
            acpConnections: 0,
            memoryTasks: 0,
            channelWorkers: 0,
            voiceSessions: 1,
          },
        },
        'busy',
      ),
    );
    renderSidebar();
    openRemoval('/tmp/other');

    await act(async () => click(dialogButton('Remove workspace')));

    expect(document.body.textContent).toContain('Voice sessions: 1');
    expect(dialogButton('Force remove').disabled).toBe(false);
  });
});
