// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  testState,
  sessionCatalogController,
  renderApp,
  flush,
  openComposerSkills,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

describe('App cold draft workspace', () => {
  it('starts a cold draft in the workspace the picker displays, not the leftover connection workspace', async () => {
    // A terminated session left the connection on the secondary workspace
    // with no session id; the draft has no selection yet, so the picker
    // spells the primary. The first prompt must create the session in the
    // workspace the picker shows.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    // The chip mirrors daemon git-status pushes only for the workspace the
    // draft actually starts in (activeWorkspaceCwd): a push for the leftover
    // connection workspace must not be adopted. Reverting the draft-target
    // branch in that memo turns this red while the create-path assertion
    // below stays green. The push lands after mount, like a live
    // `git_status_changed` push: the async chip poll resets the chip on
    // mount and would otherwise hide whether the push was adopted.
    // Keep the poll from ever resolving so only the mirror effect can paint
    // the chip here.
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn(() => new Promise(() => {})),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        available: true,
        pullRequests: [],
      }),
    }));
    const { rerender } = renderApp();
    await flush();

    expect(testState.latestChatEditorProps).toMatchObject({
      selectedWorkspaceCwd: undefined,
    });
    act(() => {
      mockConnection.gitStatus = {
        v: 2,
        workspaceCwd: '/work/secondary',
        branch: 'stale-secondary',
      };
    });
    rerender();
    await flush();

    expect(testState.latestChatEditorProps?.gitStatus?.branch).not.toBe(
      'stale-secondary',
    );

    act(() => {
      testState.latestChatEditorProps?.onSubmit('cold draft prompt');
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/project',
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      }),
    );
  });

  it('registers the first draft session under the workspace the picker displays when no primary is trusted yet', async () => {
    // The primary's trust is still settling (bootstrap / folder trust
    // absent) while the connection's leftover context parks on a trusted
    // secondary: the picker displays the primary for an unset selection, so
    // the first prompt must create the session there and register it under
    // it (R1-1) instead of the leftover taking the prompt in the SDK
    // fallback while the catalog never hears about it.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: false,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    expect(testState.latestChatEditorProps).toMatchObject({
      selectedWorkspaceCwd: undefined,
    });

    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    // The created session's workspace is the primary the picker displays.
    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/project',
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      }),
    );
    await act(async () => {
      await vi.waitFor(() => {
        expect(sessionCatalogController.sessionCreated).toHaveBeenCalled();
      });
    });
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
      { displayName: 'first prompt' },
    );
  });

  it('resolves a legacy single-project draft to the daemon cwd when no workspaces catalog exists', async () => {
    // R3-1: a daemon exposing only capabilities.workspaceCwd (no workspaces
    // array) still names its own cwd as the draft target — the chip, the
    // first prompt, and the session catalog all agree on it instead of
    // degrading while the session would be created via the connection
    // fallback without a catalog entry.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/proj';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/proj' };
    mockWorkspace.capabilities = {
      workspaceCwd: '/proj',
    } as typeof mockWorkspace.capabilities;
    // Keep the chip poll from ever resolving so only the mirror effect can
    // paint the chip here (same harness note as the cold-draft test above).
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      getSessionToolCalls: mockWorkspace.client.getSessionToolCalls,
      getSessionTurnIndexPage: mockWorkspace.client.getSessionTurnIndexPage,
      workspaceGit: vi.fn(() => new Promise(() => {})),
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        available: true,
        pullRequests: [],
      }),
    }));
    const { rerender } = renderApp();
    await flush();

    act(() => {
      mockConnection.gitStatus = {
        v: 2,
        workspaceCwd: '/proj',
        branch: 'proj-branch',
      };
    });
    rerender();
    await flush();

    // The chip adopts daemon git-status pushes only for the workspace the
    // draft resolves to.
    expect(testState.latestChatEditorProps?.gitStatus?.branch).toBe(
      'proj-branch',
    );

    act(() => {
      testState.latestChatEditorProps?.onSubmit('legacy daemon prompt');
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/proj',
        sessionContext: { kind: 'workspace', cwd: '/proj' },
      }),
    );
    await act(async () => {
      await vi.waitFor(() => {
        expect(sessionCatalogController.sessionCreated).toHaveBeenCalled();
      });
    });
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      '/proj',
      'session-1',
      { displayName: 'legacy daemon prompt' },
    );
  });

  it('loads the new-session skills catalog from the workspace a cold draft starts in', async () => {
    // R3-6: a terminated session left the connection on the secondary
    // workspace; the draft starts in the primary the picker displays, so
    // the composer's skills catalog must be fetched for the primary — a
    // catalog fetched from the leftover would list skills the new session
    // will not have (/<skill> would go out as literal prompt text).
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      features: ['workspace_skills_config_runtime'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const skillsRequests: string[] = [];
    const recordedSkillsStatus = {
      initialized: true,
      skills: [{ name: 'configured', description: 'Config', status: 'ok' }],
    };
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceConfigSkills: vi.fn(async () => {
        skillsRequests.push(cwd);
        return recordedSkillsStatus;
      }),
      ensureRuntime: vi.fn().mockResolvedValue({
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 4,
        capabilities: {
          skills: { state: 'ready', revision: 0, runtimeEpoch: 4 },
        },
      }),
      runtimeStatus: vi.fn().mockResolvedValue(recordedSkillsStatus),
      workspaceRuntimeSkills: vi.fn().mockResolvedValue(recordedSkillsStatus),
    }));

    renderApp();
    await flush();
    await openComposerSkills();

    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'configured', description: 'Config' },
    ]);
    // The catalog was fetched for the draft's start workspace and never
    // for the leftover connection workspace.
    expect(skillsRequests).toContain('/tmp/project');
    expect(skillsRequests).not.toContain('/work/secondary');
  });

  it('scopes the agents panel to the workspace a cold draft starts in, not the leftover connection workspace', async () => {
    // A terminated session left the connection on the secondary workspace
    // with no session id; the draft starts in the primary it displays, so
    // the workspace-scoped agents panel follows the primary too.
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      features: ['agent_collaboration_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    // The opener only exists when collaboration is available for the
    // workspace the draft starts in (the leftover connection workspace
    // would fail this gate under per-workspace collaboration flags).
    const openAgents = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-agents"]',
    );
    expect(openAgents).not.toBeNull();
    await act(async () => {
      openAgents!.click();
      await Promise.resolve();
    });
    await flush();

    expect(testState.latestAgentsManagerProps?.workspaceCwd).toBe(
      '/tmp/project',
    );
  });

  it('keeps a cwd-less New task on the workspace a cold draft starts in', async () => {
    // A terminated session left the connection on the secondary workspace
    // with no session id; a cwd-less New task must not move the draft onto
    // it — the first prompt creates the session in the primary the picker
    // displays (#16992).
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('new task prompt');
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/project',
        sessionContext: { kind: 'workspace', cwd: '/tmp/project' },
      }),
    );
  });
});
