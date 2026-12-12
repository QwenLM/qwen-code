// @vitest-environment jsdom
import {
  notificationScrollToBottom,
  mcpAppMessageHost,
  activeGoalSnapshot,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockStore,
  mockFollowup,
  testState,
  rawEnqueuePrompt,
  editorClear,
  editorCommit,
  editorFocus,
  sessionCatalogController,
  mentionApiSpy,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  skillCommandFixture,
  emitSkillMutation,
  emitPartialSkillMutation,
  visibleRecapTexts,
  triggerAutoRecap,
  sessionRecapSetting,
  recapAwayThresholdSetting,
  makePendingPermissionBlock,
  mockRuntimeStopChoice,
  openComposerSkills,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import * as browserNotifications from './browser-turn-notifications';
import {
  DaemonHttpError,
  type DaemonInputAnnotation,
  type DaemonSkillToggleMutation,
} from '@qwen-code/sdk/daemon';

import { PromptDispatchCancelledError } from './utils/promptAdmission';
import type { McpAppPromptSubmission } from './hooks/useMcpAppMessages';
import { mapSupportedCommands } from './daemon/session/mappers';

describe('App session callbacks', () => {
  it('loads composer Skills only on demand and reuses pending and completed reads', async () => {
    mockConnection.sessionId = undefined;
    const pending = deferred<{
      skills: Array<{ name: string; description: string; status: 'ok' }>;
    }>();
    mockWorkspaceActions.loadSkillsStatus.mockReturnValue(pending.promise);
    renderApp();
    await flush();
    testState.latestChatEditorProps?.onInputTextChange?.('ordinary message');
    expect(mockWorkspaceActions.loadSkillsStatus).not.toHaveBeenCalled();
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(true);
    await openComposerSkills(false);
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve({
        skills: [{ name: 'review', description: 'Review', status: 'ok' }],
      });
      await pending.promise;
    });
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(false);
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'review', description: 'Review' },
    ]);
    await openComposerSkills(false);
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
  });

  it('clears the Skills error and loading state after capacity recovery', async () => {
    mockConnection.sessionId = undefined;
    mockRuntimeStopChoice();
    const retry = deferred<{
      skills: Array<{ name: string; description: string; status: 'ok' }>;
    }>();
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce({ skills: [] })
      .mockRejectedValueOnce(
        new DaemonHttpError(
          503,
          { code: 'acp_child_capacity_exhausted' },
          'full',
        ),
      )
      .mockReturnValueOnce(retry.promise);
    const { rerender } = renderApp({ language: 'en' });
    await flush();
    await openComposerSkills();
    emitSkillMutation(
      'capacity-recovery-skills',
      [{ name: 'review', enabled: true }],
      'deferred',
    );
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(true);
    await act(async () =>
      (document.querySelector('[role="radio"]') as HTMLElement).click(),
    );
    await act(async () =>
      [...document.querySelectorAll('button')]
        .find(
          (node) => node.textContent === 'Stop these sessions and continue',
        )!
        .click(),
    );
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(true);
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
    await act(async () =>
      retry.resolve({
        skills: [{ name: 'review', description: 'Review', status: 'ok' }],
      }),
    );
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(false);
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'review', description: 'Review' },
    ]);
  });

  it('retains the Skills catalog across equivalent capability refreshes', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      features: ['session_source_metadata'],
      workspaceCwd: mockConnection.workspaceCwd,
    };
    const skills = [{ name: 'review', description: 'Review' }];
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: skills.map((skill) => ({ ...skill, status: 'ok' })),
    });
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();
    for (const open of [true, false]) {
      await openComposerSkills(open);
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        features: [...mockWorkspace.capabilities.features],
      };
      rerender();
      await flush();
      expect(testState.latestChatEditorProps?.skills).toEqual(skills);
      expect(testState.latestChatEditorProps?.skillsLoaded).toBe(true);
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    }
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [
        ...mockWorkspace.capabilities.features,
        'workspace_acp_preheat',
      ],
    };
    rerender();
    await flush();
    expect(mockWorkspace.client.workspaceAcpPreheat).toHaveBeenCalledWith(
      5_000,
    );
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(3);
  });

  it('prepares a session for a session-required Skills menu without submitting', async () => {
    mockConnection.sessionId = undefined;
    const attach = Promise.withResolvers<void>();
    mockSessionActions.attachSession.mockReturnValue(attach.promise);
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-1';
      return { sessionId: 'session-1' };
    });
    mockWorkspace.client.sessionSupportedCommands.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      availableSkills: ['session-skill'],
      availableCommands: [
        {
          name: 'session-skill',
          description: 'Session skill',
          input: { hint: '<request>' },
        },
      ],
    });
    const { rerender } = renderApp({ skillsRequireSession: true });
    await flush();
    const menuScopeBefore = testState.latestChatEditorProps?.addMenuScopeKey;
    expect(menuScopeBefore).toBeDefined();
    act(() => testState.latestChatEditorProps?.onSkillsOpenChange?.(true));
    await flush();
    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    // The real connection hook commits the allocated id before attach resolves.
    rerender({ skillsRequireSession: true });
    await act(async () => attach.resolve());
    await flush();
    await vi.waitFor(async () => {
      await flush();
      expect(testState.latestChatEditorProps?.skills).toEqual([
        {
          name: 'session-skill',
          description: 'Session skill',
          argumentHint: '<request>',
        },
      ]);
    });
    // Every read targets the session the menu prepared, never the workspace
    // catalog; the identity transition may read more than once.
    expect(
      new Set(
        mockWorkspace.client.sessionSupportedCommands.mock.calls.map(
          ([sessionId]) => sessionId,
        ),
      ),
    ).toEqual(new Set(['session-1']));
    expect(mockWorkspaceActions.loadSkillsStatus).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.addMenuScopeKey).toBe(
      menuScopeBefore,
    );
  });

  it('reuses the session a Skills menu is preparing for a prompt sent meanwhile', async () => {
    mockConnection.sessionId = undefined;
    const created = Promise.withResolvers<void>();
    const attach = Promise.withResolvers<void>();
    mockSessionActions.createSession.mockImplementation(async () => {
      await created.promise;
      mockConnection.sessionId = 'session-1';
      return { sessionId: 'session-1' };
    });
    mockSessionActions.attachSession.mockReturnValue(attach.promise);
    const { rerender } = renderApp({ skillsRequireSession: true });
    await flush();
    act(() => testState.latestChatEditorProps?.onSkillsOpenChange?.(true));
    await flush();
    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    // The menu's creation is still in flight when the prompt arrives.
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        undefined,
        editorCommit,
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    await act(async () => created.resolve());
    rerender({ skillsRequireSession: true });
    await act(async () => attach.resolve());
    await flush();
    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    await vi.waitFor(async () => {
      await flush();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });
  });

  it('drops a session Skills read that resolves after the composer switched sessions', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-1';
      return { sessionId: 'session-1' };
    });
    const stale = deferred<{
      v: number;
      sessionId: string;
      availableSkills: string[];
      availableCommands: Array<{ name: string; description: string }>;
    }>();
    mockWorkspace.client.sessionSupportedCommands.mockImplementation(
      (sessionId: string) =>
        sessionId === 'session-1'
          ? stale.promise
          : Promise.resolve({
              v: 1,
              sessionId,
              availableSkills: ['fresh-skill'],
              availableCommands: [
                { name: 'fresh-skill', description: 'Fresh' },
              ],
            }),
    );
    const { rerender } = renderApp({ skillsRequireSession: true });
    await flush();
    act(() => testState.latestChatEditorProps?.onSkillsOpenChange?.(true));
    await flush();
    mockConnection.sessionId = 'session-2';
    rerender({ skillsRequireSession: true });
    await flush();
    await vi.waitFor(() =>
      expect(
        testState.latestChatEditorProps?.skills?.map((skill) => skill.name),
      ).toEqual(['fresh-skill']),
    );
    stale.resolve({
      v: 1,
      sessionId: 'session-1',
      availableSkills: ['stale-skill'],
      availableCommands: [{ name: 'stale-skill', description: 'Stale' }],
    });
    await flush();
    expect(
      testState.latestChatEditorProps?.skills?.map((skill) => skill.name),
    ).toEqual(['fresh-skill']);
  });

  it('keeps the workspace catalog across a session switch when session Skills are not required', async () => {
    mockConnection.skills = undefined;
    const skills = [{ name: 'review', description: 'Review', status: 'ok' }];
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({ skills });
    const { rerender } = renderApp({ renderFooter: () => null });
    await flush();
    await vi.waitFor(() =>
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce(),
    );
    // A footer-only host never prepares a session merely by mounting.
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    const menuScopeBefore = testState.latestChatEditorProps?.addMenuScopeKey;
    expect(menuScopeBefore).toBeDefined();
    mockConnection.sessionId = 'session-2';
    rerender({ renderFooter: () => null });
    await flush();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    expect(
      mockWorkspace.client.sessionSupportedCommands,
    ).not.toHaveBeenCalled();
    // Only the first allocation keeps the key; a real session switch remounts
    // the menu onto the new session's items.
    expect(testState.latestChatEditorProps?.addMenuScopeKey).not.toBe(
      menuScopeBefore,
    );
  });

  it('shows command refresh failures and clears them on retry', async () => {
    mockConnection.skills = [];
    const retry = deferred<void>();
    mockSessionActions.refreshCommands
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(retry.promise);
    const { rerender } = renderApp();
    await flush();
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      extensionsVersion: 1,
    };
    rerender();
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(true);
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(false);
    expect(testState.latestChatEditorProps?.skillsLoaded).toBe(false);
    await openComposerSkills(false);
    const sessionId = mockConnection.sessionId;
    mockConnection.sessionId = 'another-session';
    testState.ownerVersion += 1;
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
    mockConnection.sessionId = sessionId;
    testState.ownerVersion += 1;
    rerender();
    await openComposerSkills();
    expect(mockSessionActions.refreshCommands).toHaveBeenCalledTimes(2);
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(true);
    await act(async () => {
      retry.resolve(undefined);
    });
    await flush();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
    expect(testState.latestChatEditorProps?.skillsLoaded).toBe(true);
  });

  it('defers hidden Skill changes until reopening the catalog', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({ skills: [] });
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();
    await openComposerSkills(false);
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [{ name: 'new-skill', description: 'New', status: 'ok' }],
    });
    emitSkillMutation(
      'new-catalog-revision',
      [{ name: 'new-skill', enabled: true }],
      'deferred',
      0,
    );
    rerender();
    await flush();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'new-skill', description: 'New' },
    ]);
  });

  it('retries a failed catalog load on the next opening', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ skills: [] });
    renderApp();
    await flush();
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(true);
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    await openComposerSkills(false);
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
  });

  it('keeps invalidated attached suggestions open until command refresh finishes', async () => {
    mockConnection.skills = [];
    let finishRefresh!: () => void;
    mockSessionActions.refreshCommands.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRefresh = resolve;
        }),
    );
    const { rerender } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.skillsLoaded).toBe(true);
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      extensionsVersion: 1,
    };
    rerender();
    await flush();
    expect(mockSessionActions.refreshCommands).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.skillsLoaded).toBe(false);
    await openComposerSkills();
    expect(mockSessionActions.refreshCommands).toHaveBeenCalledOnce();
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(true);
    expect(testState.latestChatEditorProps?.skillsLoaded).toBe(false);
    let finishNewerRefresh!: () => void;
    mockSessionActions.refreshCommands.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNewerRefresh = resolve;
        }),
    );
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      extensionsVersion: 2,
    };
    rerender();
    await flush();
    expect(mockSessionActions.refreshCommands).toHaveBeenCalledTimes(2);
    await act(async () => finishRefresh());
    await flush();
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(true);
    expect(testState.latestChatEditorProps?.skillsLoaded).toBe(false);
    await act(async () => finishNewerRefresh());
    await flush();
    expect(testState.latestChatEditorProps?.skillsLoaded).toBe(true);
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(false);
    await openComposerSkills(false);
    await openComposerSkills();
    expect(mockSessionActions.refreshCommands).toHaveBeenCalledTimes(2);
  });

  it('retries a resolved runtime Skill preparation error on reopening', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      features: ['workspace_skills_config_runtime'],
    };
    const workspaceConfigSkills = vi.fn().mockResolvedValue({
      initialized: true,
      skills: [{ name: 'configured', description: 'Config', status: 'ok' }],
    });
    const ensureRuntime = vi.fn().mockResolvedValue({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: {
          state: 'error',
          revision: 0,
          runtimeEpoch: 4,
          error: {
            code: 'skills_prepare_failed',
            message: 'temporary preparation failure',
          },
        },
      },
    });
    const runtimeStatus = vi.fn();
    const workspaceRuntimeSkills = vi.fn().mockResolvedValue({
      initialized: true,
      runtimeEpoch: 4,
      skills: [
        { name: 'extension-review', description: 'Extension', status: 'ok' },
      ],
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceConfigSkills,
      ensureRuntime,
      runtimeStatus,
      workspaceRuntimeSkills,
    }));
    renderApp();
    await flush();
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(true);
    expect(testState.latestChatEditorProps?.skillsLoading).toBe(false);
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'configured', description: 'Config' },
    ]);
    ensureRuntime.mockResolvedValue({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 0, runtimeEpoch: 4 },
      },
    });
    await openComposerSkills(false);
    await openComposerSkills();
    expect(ensureRuntime).toHaveBeenCalledTimes(2);
    expect(workspaceRuntimeSkills).toHaveBeenCalledOnce();
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'extension-review', description: 'Extension' },
    ]);
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
  });

  it('surfaces the daemon cause when the Skills catalog is unavailable', async () => {
    const onToast = vi.fn();
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      initialized: false,
      skills: [],
      errors: [
        { kind: 'skills', status: 'error', error: 'settings parse failed' },
      ],
    });
    const { rerender } = renderApp({ onToast });
    await flush();
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(true);
    // The on-demand path stays quiet; the mutation path notifies.
    expect(onToast).not.toHaveBeenCalled();

    emitSkillMutation(
      'toggle-after-unavailable-catalog',
      [{ name: 'review', enabled: true }],
      'deferred',
    );
    rerender();
    await flush();
    await vi.waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        'error',
        expect.stringContaining('settings parse failed'),
      );
    });
  });

  it('preheats legacy primary Skills on first demand and reuses the complete catalog', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaceCwd: mockConnection.workspaceCwd,
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    };
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce({
        initialized: true,
        skills: [{ name: 'review', description: 'Bundled', status: 'ok' }],
      })
      .mockResolvedValue({
        initialized: true,
        skills: [
          { name: 'review', description: 'Bundled', status: 'ok' },
          { name: 'extension-review', description: 'Extension', status: 'ok' },
        ],
      });
    mockWorkspace.client.workspaceAcpPreheat.mockClear();
    renderApp();
    await flush();
    expect(mockWorkspace.client.workspaceAcpPreheat).not.toHaveBeenCalled();
    await openComposerSkills();
    await openComposerSkills(false);
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
    expect(mockWorkspace.client.workspaceAcpPreheat).toHaveBeenCalledWith(5000);
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'extension-review', description: 'Extension' },
      { name: 'review', description: 'Bundled' },
    ]);
    expect(testState.latestChatEditorProps?.skillsLoadError).toBe(false);
  });

  it('does not preheat the primary runtime while reading another workspace catalog', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaceCwd: '/different-primary',
      features: ['workspace_acp_preheat'],
    };
    mockWorkspace.client.workspaceAcpPreheat.mockClear();
    renderApp();
    await flush();
    await openComposerSkills();
    expect(mockWorkspace.client.workspaceAcpPreheat).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
  });

  it('filters disabled skills from the web-shell skills list', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [
        {
          name: 'enabled-skill',
          description: 'Enabled',
          status: 'ok',
        },
        {
          name: 'disabled-extension-skill',
          description: 'Disabled',
          status: 'disabled',
        },
      ],
    });

    renderApp();
    await flush();
    await openComposerSkills();

    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'enabled-skill', description: 'Enabled' },
    ]);
  });

  it('loads new-session Skills from the selected config then current runtime', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      features: ['workspace_skills_config_runtime'],
      workspaces: [{ id: 'secondary', cwd: '/work/secondary', primary: false }],
    };
    let resolveEnsure!: (status: {
      state: 'idle';
      runtimeLive: true;
      runtimeEpoch: number;
      capabilities: {
        skills: {
          state: 'starting' | 'ready';
          revision: number;
          runtimeEpoch: number;
        };
      };
    }) => void;
    const workspaceConfigSkills = vi.fn().mockResolvedValue({
      skills: [{ name: 'configured', description: 'Config', status: 'ok' }],
    });
    const ensureRuntime = vi.fn(
      () =>
        new Promise<Parameters<typeof resolveEnsure>[0]>((resolve) => {
          resolveEnsure = resolve;
        }),
    );
    const runtimeStatus = vi.fn().mockResolvedValue({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 0, runtimeEpoch: 4 },
      },
    });
    const workspaceRuntimeSkills = vi.fn().mockResolvedValue({
      initialized: true,
      runtimeEpoch: 4,
      skills: [{ name: 'runtime', description: 'Runtime', status: 'ok' }],
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
      workspaceConfigSkills,
      ensureRuntime,
      runtimeStatus,
      workspaceRuntimeSkills,
    }));

    renderApp();
    await flush();
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'configured', description: 'Config' },
    ]);

    await act(async () => {
      resolveEnsure({
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 4,
        capabilities: {
          skills: { state: 'starting', revision: 0, runtimeEpoch: 4 },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([
        { name: 'runtime', description: 'Runtime' },
      ]);
    });
    expect(workspaceConfigSkills).toHaveBeenCalledOnce();
    expect(ensureRuntime).toHaveBeenCalledOnce();
    expect(runtimeStatus).toHaveBeenCalledOnce();
    expect(workspaceRuntimeSkills).toHaveBeenCalledOnce();
    expect(mockWorkspaceActions.loadSkillsStatus).not.toHaveBeenCalled();
  });

  it('reloads the Skill catalog when an attached session becomes a draft', async () => {
    mockConnection.skills = undefined;
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce({
        skills: [{ name: 'session-skill', status: 'ok' }],
      })
      .mockResolvedValueOnce({
        skills: [{ name: 'draft-skill', status: 'ok' }],
      });
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
    await act(async () =>
      testState.latestChatEditorProps?.onSkillsOpenChange?.(false),
    );
    mockConnection.sessionId = undefined;
    rerender();
    await flush();
    await openComposerSkills();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
    expect(testState.latestChatEditorProps?.skills).toEqual([
      expect.objectContaining({ name: 'draft-skill' }),
    ]);
  });

  it('loads Skills for a custom footer without opening the composer menu', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [{ name: 'review', status: 'ok' }],
    });
    let footerSkills: unknown;
    renderApp({
      renderFooter: (props) => {
        footerSkills = props.skills;
        return null;
      },
    });
    await flush();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledOnce();
    expect(footerSkills).toEqual([expect.objectContaining({ name: 'review' })]);
  });

  it('defers Skill refresh until the first menu opening after starting a chat', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.commands = [
      {
        name: 'review',
        description: 'Review',
        raw: {
          name: 'review',
          description: 'Review',
          input: null,
          _meta: { source: 'skill' },
        },
      },
    ];
    mockConnection.skills = ['review'];
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [{ name: 'review', description: 'Review', status: 'ok' }],
    });
    const { container } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'review', description: 'Review' },
    ]);
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'review' })]),
    );

    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [{ name: 'review', description: 'Review', status: 'disabled' }],
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.loadSkillsStatus).not.toHaveBeenCalled();
    await openComposerSkills();

    expect(testState.latestChatEditorProps?.skills).toEqual([]);
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'review' })]),
    );
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
  });

  it('loads enabled Skill commands on demand after starting a chat', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [{ name: 'review', description: 'Review', status: 'disabled' }],
    });
    const { container } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'review' })]),
    );

    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [
        {
          name: 'review',
          description: 'Review',
          argumentHint: '<path>',
          status: 'ok',
        },
      ],
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.loadSkillsStatus).not.toHaveBeenCalled();
    await openComposerSkills();

    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'review',
          description: 'Review changed code for bugs, security, and quality',
          argumentHint: '<path>',
          source: 'skill',
        }),
      ]),
    );
  });

  it('keeps ordinary commands distinct from same-named Skills', async () => {
    Object.assign(
      mockConnection,
      mapSupportedCommands({
        v: 1,
        sessionId: 'session-1',
        availableCommands: [
          {
            name: 'review',
            description: 'Run the project review',
            input: null,
            _meta: { source: 'skill-dir-command', isSkill: false },
          },
          {
            name: 'help',
            description: 'A Skill named help',
            input: null,
            _meta: { source: 'skill-dir-command', isSkill: true },
          },
        ],
        availableSkills: ['review', 'help'],
      }),
    );

    renderApp({ language: 'zh-CN' });
    await flush();

    const commands = testState.latestChatEditorProps?.commands;
    expect(
      commands?.find((command) => command.name === 'review'),
    ).toMatchObject({ description: 'Run the project review' });
    const help = commands?.find((command) => command.name === 'help');
    expect(help).toMatchObject({
      source: 'builtin-command',
      description: '查看帮助和可用命令',
    });
    expect(help?.displayCategory).toBeUndefined();
  });

  it('uses the active session command snapshot for Skill enable and empty disable updates', async () => {
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [
        {
          name: 'stale-skill',
          description: 'Stale workspace snapshot',
          status: 'ok',
        },
      ],
    });
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();

    expect(testState.latestChatEditorProps?.skills).toEqual([]);
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'stale-skill' }),
      ]),
    );

    mockConnection.commands = [
      {
        name: 'web-search',
        description: 'Search the web',
        source: 'skill',
        raw: {
          name: 'web-search',
          description: 'Search the web',
          input: null,
          _meta: { source: 'skill' },
        },
      },
    ];
    mockConnection.skills = ['web-search'];
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      skillsVersion: 1,
      lastSkillMutation: {
        id: 'enable-web-search',
        kind: 'skill_toggle',
        skills: [{ name: 'web-search', enabled: true }],
        activation: 'applied',
        sessionsRefreshed: 1,
        sessionsFailed: 0,
      },
    };
    rerender();
    await flush();

    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'web-search', description: 'Search the web' },
    ]);
    expect(testState.latestChatEditorProps?.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );

    mockConnection.commands = [];
    mockConnection.skills = [];
    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      skillsVersion: 2,
      lastSkillMutation: {
        id: 'disable-web-search',
        kind: 'skill_toggle',
        skills: [{ name: 'web-search', enabled: false }],
        activation: 'applied',
        sessionsRefreshed: 1,
        sessionsFailed: 0,
      },
    };
    rerender();
    await flush();

    expect(testState.latestChatEditorProps?.skills).toEqual([]);
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(0);
    expect(mockSessionActions.reloadSession).not.toHaveBeenCalled();
  });

  it('refreshes workspace Skills when an applied toggle refreshed no sessions', async () => {
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = ['web-search'];
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'web-search', description: 'Search the web' },
    ]);

    emitSkillMutation(
      'applied-web-search-without-refreshed-session',
      [{ name: 'web-search', enabled: false }],
      'applied',
      0,
    );
    rerender();
    await flush();

    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );
  });

  it('refreshes session-less composer Skills once for a deferred mutation', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce({
        skills: [
          {
            name: 'web-search',
            description: 'Search the web',
            status: 'disabled',
          },
        ],
      })
      .mockResolvedValue({
        skills: [
          {
            name: 'web-search',
            description: 'Search the web',
            status: 'ok',
          },
        ],
      });
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();
    expect(testState.latestChatEditorProps?.skills).toEqual([]);

    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      skillsVersion: 1,
      lastSkillMutation: {
        id: 'deferred-web-search',
        kind: 'skill_toggle',
        skills: [{ name: 'web-search', enabled: true }],
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      },
    };
    rerender();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([
        { name: 'web-search', description: 'Search the web' },
      ]);
    });

    rerender();
    await flush();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.reloadSession).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'uses a refreshed workspace Skill snapshot after partial activation (close during refresh: %s)',
    async (closeDuringRefresh) => {
      mockConnection.commands = [
        {
          name: 'web-search',
          description: 'Search the web',
          source: 'skill',
          raw: {
            name: 'web-search',
            description: 'Search the web',
            input: null,
            _meta: { source: 'skill' },
          },
        },
      ];
      mockConnection.skills = ['web-search'];
      mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
        skills: [
          {
            name: 'web-search',
            description: 'Search the web',
            status: 'disabled',
          },
        ],
      });
      const { rerender } = renderApp();
      await flush();
      await openComposerSkills();
      expect(testState.latestChatEditorProps?.skills).toHaveLength(1);

      testState.workspaceEventSignals = {
        ...testState.workspaceEventSignals,
        skillsVersion: 1,
        lastSkillMutation: {
          id: 'partial-web-search',
          kind: 'skill_toggle',
          skills: [{ name: 'web-search', enabled: false }],
          activation: 'partial',
          sessionsRefreshed: 0,
          sessionsFailed: 1,
        },
      };
      let resolveRefresh!: (value: { skills: [] }) => void;
      if (closeDuringRefresh)
        mockWorkspaceActions.loadSkillsStatus.mockReturnValueOnce(
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
        );
      rerender();
      await flush();
      if (closeDuringRefresh) {
        await act(async () =>
          testState.latestChatEditorProps?.onSkillsOpenChange?.(false),
        );
        await act(async () => resolveRefresh({ skills: [] }));
        await openComposerSkills();
      }
      await vi.waitFor(() => {
        expect(testState.latestChatEditorProps?.skills).toEqual([]);
      });

      expect(testState.latestChatEditorProps?.commands).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'web-search' }),
        ]),
      );
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);

      mockConnection.commands = [
        {
          name: 'review',
          description: 'Review changes',
          source: 'skill',
          raw: {
            name: 'review',
            description: 'Review changes',
            input: null,
            _meta: { source: 'skill' },
          },
        },
      ];
      mockConnection.skills = ['review'];
      rerender();
      await flush();
      await flush();

      expect(testState.latestChatEditorProps?.skills).toEqual([
        { name: 'review', description: 'Review changes' },
      ]);
    },
  );

  it('releases the Skill fallback after a pure declaration-only mutation', async () => {
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [
        {
          name: 'locked',
          status: 'disabled',
          disabledReason: 'hard',
          lockedScope: 'user',
        },
        { name: 'other', description: 'Other skill', status: 'ok' },
      ],
    });
    mockConnection.commands = [skillCommandFixture('other', 'Other skill')];
    mockConnection.skills = ['other'];
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();

    emitPartialSkillMutation('enable-pure-declaration', [
      { name: 'locked', enabled: true },
    ]);
    rerender();
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
    });
    await flush();
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'other', description: 'Other skill' },
    ]);

    mockConnection.commands = [
      skillCommandFixture('other', 'Other skill'),
      skillCommandFixture('late', 'Late session skill'),
    ];
    mockConnection.skills = ['other', 'late'];
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'late', description: 'Late session skill' },
      { name: 'other', description: 'Other skill' },
    ]);

    emitSkillMutation(
      'applied-after-pure',
      [{ name: 'other', enabled: true }],
      'applied',
    );
    rerender();
    await flush();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
  });

  it('removes declaration-only enables from a mixed pending mutation', async () => {
    const lockedStatus = {
      skills: [
        {
          name: 'locked',
          description: 'Locked by user settings',
          status: 'disabled' as const,
          disabledReason: 'hard' as const,
          lockedScope: 'user' as const,
        },
        {
          name: 'other',
          description: 'Other skill',
          status: 'ok' as const,
        },
        {
          name: 'review',
          description: 'Review code',
          status: 'ok' as const,
        },
        {
          name: 'review',
          description: 'Inactive Extension copy',
          status: 'disabled' as const,
          disabledReason: 'inactive_extension' as const,
        },
      ],
    };
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue(lockedStatus);
    mockConnection.commands = [skillCommandFixture('other', 'Other skill')];
    mockConnection.skills = ['other'];
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();

    emitPartialSkillMutation('enable-mixed-declarations', [
      { name: 'locked', enabled: true },
      { name: 'review', enabled: true },
    ]);
    rerender();
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([
        { name: 'other', description: 'Other skill' },
        { name: 'review', description: 'Review code' },
      ]);
    });

    mockConnection.commands = [
      skillCommandFixture('other', 'Other skill'),
      skillCommandFixture('review', 'Review code'),
      skillCommandFixture('late', 'Late session skill'),
    ];
    mockConnection.skills = ['other', 'review', 'late'];
    rerender();
    await flush();

    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'late', description: 'Late session skill' },
      { name: 'other', description: 'Other skill' },
      { name: 'review', description: 'Review code' },
    ]);

    emitSkillMutation(
      'applied-after-mixed',
      [{ name: 'other', enabled: true }],
      'applied',
    );
    rerender();
    await flush();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
  });

  it('revalidates a partial Skill mutation only within its workspace', async () => {
    const disabledStatus = {
      skills: [
        {
          name: 'web-search',
          description: 'Search the web',
          status: 'disabled' as const,
        },
      ],
    };
    const switchedSessionRefresh = deferred<typeof disabledStatus>();
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = ['web-search'];
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce(disabledStatus)
      .mockReturnValue(switchedSessionRefresh.promise);
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();

    emitPartialSkillMutation('partial-web-search-session-switch', [
      { name: 'web-search', enabled: false },
    ]);
    rerender();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });

    mockConnection.sessionId = 'session-2';
    rerender();
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
    });
    mockConnection.skills = ['web-search'];
    rerender();
    await act(async () => {
      switchedSessionRefresh.resolve(disabledStatus);
      await switchedSessionRefresh.promise;
    });
    await flush();

    expect(testState.latestChatEditorProps?.skills).toEqual([]);
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);

    emitPartialSkillMutation('partial-web-search-session-switch', [
      { name: 'web-search', enabled: false },
    ]);
    rerender();
    await flush();
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);

    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({ skills: [] });
    mockConnection.sessionId = 'session-3';
    mockConnection.workspaceCwd = '/tmp/other-project';
    rerender();
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
    });
    expect(testState.latestChatEditorProps?.skills).toEqual([
      { name: 'web-search', description: 'Search the web' },
    ]);

    mockConnection.sessionId = 'session-2';
    mockConnection.workspaceCwd = '/tmp/project';
    rerender();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(3);

    mockConnection.status = 'connecting';
    mockConnection.sessionId = undefined;
    rerender();
    await flush();
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'session-2';
    rerender();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });
    expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(4);
  });

  it('keeps an in-flight partial Skill mutation when a later mutation is applied', async () => {
    const pendingPartialRefresh = deferred<{
      skills: Array<{
        name: string;
        description: string;
        status: 'disabled';
      }>;
    }>();
    const disabledStatus = {
      skills: [
        {
          name: 'web-search',
          description: 'Search the web',
          status: 'disabled' as const,
        },
      ],
    };
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = ['web-search'];
    mockWorkspaceActions.loadSkillsStatus
      .mockReturnValueOnce(pendingPartialRefresh.promise)
      .mockResolvedValue(disabledStatus);
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();

    emitPartialSkillMutation('partial-web-search-batch', [
      { name: 'web-search', enabled: false },
    ]);
    rerender();
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
    });

    emitSkillMutation(
      'applied-review-batch',
      [{ name: 'review', enabled: false }],
      'applied',
    );
    rerender();
    await flush();

    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(2);
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );

    await act(async () => {
      pendingPartialRefresh.resolve(disabledStatus);
      await pendingPartialRefresh.promise;
    });
    await flush();
    expect(testState.latestChatEditorProps?.skills).toEqual([]);
  });

  it('reconciles every Skill mutation delivered in one signal update', async () => {
    const partialDisable: DaemonSkillToggleMutation = {
      id: 'partial-web-search-single-update',
      kind: 'skill_toggle',
      skills: [{ name: 'web-search', enabled: false }],
      activation: 'partial',
      sessionsRefreshed: 0,
      sessionsFailed: 1,
    };
    const appliedReview: DaemonSkillToggleMutation = {
      id: 'applied-review-single-update',
      kind: 'skill_toggle',
      skills: [{ name: 'review', enabled: false }],
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = ['web-search'];
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [
        {
          name: 'web-search',
          description: 'Search the web',
          status: 'disabled',
        },
      ],
    });
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();

    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      skillsVersion: 2,
      lastSkillMutation: appliedReview,
      skillMutationsByCwd: {
        [mockConnection.workspaceCwd]: [partialDisable, appliedReview],
      },
    };
    rerender();
    await flush();

    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );
  });

  it('revalidates a cancelled mutation after another workspace mutates', async () => {
    const pendingWorkspaceARefresh = deferred<{
      skills: Array<{
        name: string;
        description: string;
        status: 'disabled';
      }>;
    }>();
    const disabledStatus = {
      skills: [
        {
          name: 'web-search',
          description: 'Search the web',
          status: 'disabled' as const,
        },
      ],
    };
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = ['web-search'];
    mockWorkspaceActions.loadSkillsStatus
      .mockReturnValueOnce(pendingWorkspaceARefresh.promise)
      .mockResolvedValue(disabledStatus);
    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();

    emitPartialSkillMutation('partial-web-search-workspace-a', [
      { name: 'web-search', enabled: false },
    ]);
    rerender();
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus).toHaveBeenCalledTimes(1);
    });

    mockConnection.workspaceCwd = '/tmp/other-project';
    mockConnection.sessionId = 'session-2';
    mockConnection.commands = [];
    mockConnection.skills = [];
    rerender();
    await flush();
    emitSkillMutation(
      'applied-review-workspace-b',
      [{ name: 'review', enabled: false }],
      'applied',
    );
    rerender();
    await flush();

    const callsBeforeReturning =
      mockWorkspaceActions.loadSkillsStatus.mock.calls.length;
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionId = 'session-1';
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = ['web-search'];
    rerender();
    await flush();

    await vi.waitFor(() => {
      expect(mockWorkspaceActions.loadSkillsStatus.mock.calls.length).toBe(
        callsBeforeReturning + 1,
      );
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );

    await act(async () => {
      pendingWorkspaceARefresh.resolve(disabledStatus);
      await pendingWorkspaceARefresh.promise;
    });
    await flush();
    expect(testState.latestChatEditorProps?.skills).toEqual([]);
  });

  it('surfaces a failed deferred Skill snapshot refresh', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce({ skills: [] })
      .mockRejectedValueOnce(new Error('Skill snapshot unavailable'));
    const onToast = vi.fn();
    const { rerender } = renderApp({ onToast });
    await flush();
    await openComposerSkills();

    testState.workspaceEventSignals = {
      ...testState.workspaceEventSignals,
      skillsVersion: 1,
      lastSkillMutation: {
        id: 'failed-deferred-web-search',
        kind: 'skill_toggle',
        skills: [{ name: 'web-search', enabled: true }],
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      },
    };
    rerender();
    await flush();

    expect(onToast).toHaveBeenCalledWith('error', 'Skill snapshot unavailable');
  });

  it('reloads workspace skills when an applied toggle arrives while session skills are unknown', async () => {
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = undefined;
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce({
        skills: [
          {
            name: 'web-search',
            description: 'Search the web',
            status: 'ok',
          },
        ],
      })
      .mockResolvedValue({
        skills: [
          {
            name: 'web-search',
            description: 'Search the web',
            status: 'disabled',
          },
        ],
      });

    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([
        { name: 'web-search', description: 'Search the web' },
      ]);
    });
    emitSkillMutation(
      'applied-web-search-unknown-skills',
      [{ name: 'web-search', enabled: false }],
      'applied',
    );
    rerender();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });
    expect(
      mockWorkspaceActions.loadSkillsStatus.mock.calls.length,
    ).toBeGreaterThan(1);
  });

  it('uses the workspace Skill snapshot while the session Skill list is unknown', async () => {
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = undefined;
    mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
      skills: [
        {
          name: 'web-search',
          description: 'Search the web',
          status: 'ok',
        },
      ],
    });

    renderApp();
    await flush();
    await openComposerSkills();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([
        { name: 'web-search', description: 'Search the web' },
      ]);
    });
  });

  it('does not treat an unknown session Skill list as reflecting a disable', async () => {
    mockConnection.commands = [
      skillCommandFixture('web-search', 'Search the web'),
    ];
    mockConnection.skills = undefined;
    mockWorkspaceActions.loadSkillsStatus
      .mockResolvedValueOnce({
        skills: [
          {
            name: 'web-search',
            description: 'Search the web',
            status: 'ok',
          },
        ],
      })
      .mockResolvedValue({
        skills: [
          {
            name: 'web-search',
            description: 'Search the web',
            status: 'disabled',
          },
        ],
      });

    const { rerender } = renderApp();
    await flush();
    await openComposerSkills();
    emitPartialSkillMutation('partial-web-search-unknown-skills', [
      { name: 'web-search', enabled: false },
    ]);
    rerender();
    await flush();
    await vi.waitFor(() => {
      expect(testState.latestChatEditorProps?.skills).toEqual([]);
    });

    mockConnection.skills = ['web-search'];
    rerender();
    await flush();
    await flush();

    expect(testState.latestChatEditorProps?.skills).toEqual([]);
    expect(testState.latestChatEditorProps?.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'web-search' })]),
    );
  });

  it.each([404, 410])(
    'shows a missing-session empty state with a new-session action for %d',
    async (status) => {
      mockConnection.status = 'disconnected';
      mockConnection.sessionId = undefined;
      mockConnection.error = 'Session load failed';
      mockConnection.errorStatus = status;
      mockConnection.missingSession = true;

      const onSessionIdChange = vi.fn();
      const { container, rerender } = renderApp({
        onSessionIdChange,
      });
      await flush();

      expect(container.textContent).toContain('Current session does not exist');
      const submit = container.querySelector('[data-testid="submit"]');
      expect(submit?.closest('[class*="chatSubtreeHidden"]')).not.toBeNull();
      expect(onSessionIdChange).not.toHaveBeenCalledWith(undefined);

      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'New session')
          ?.click();
        await Promise.resolve();
      });

      expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
      expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
      expect(onSessionIdChange).toHaveBeenCalledWith(undefined);
      expect(onSessionIdChange).toHaveBeenCalledTimes(1);

      mockConnection.status = 'connected';
      mockConnection.sessionId = undefined;
      mockConnection.error = undefined;
      mockConnection.errorStatus = undefined;
      mockConnection.missingSession = false;
      testState.sessionHasActivePrompt = false;
      rerender();
      await flush();

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('first message');
        await flush();
      });

      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    },
  );

  it('preserves standalone context when leaving a missing-session route', async () => {
    mockConnection.status = 'disconnected';
    mockConnection.sessionId = undefined;
    mockConnection.error = 'Session load failed';
    mockConnection.errorStatus = 404;
    mockConnection.missingSession = true;
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
    };
    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'New session')
        ?.click();
      await Promise.resolve();
    });

    expect(onSessionIdChange).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      { kind: 'standalone' },
    );
  });

  it('keeps a workspace context when a global new-session draft has no cwd', async () => {
    // The missing-session "New session" button asks for a { kind: 'global' }
    // draft. With no standalone capability and no trusted primary, that draft
    // has no cwd either, so it reaches the very same `nextContext === undefined`
    // the leave-Live fallback relies on — but the connection here is a
    // workspace one, and only a context this click chose to leave may be
    // dropped (#12620).
    mockConnection.status = 'disconnected';
    mockConnection.sessionId = undefined;
    mockConnection.error = 'Session load failed';
    mockConnection.errorStatus = 404;
    mockConnection.missingSession = true;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: false },
      ],
    } as typeof mockWorkspace.capabilities;
    // Mirrors production `clearSession`: the session id always goes, but the
    // connection's session context only goes when the caller asks to drop it.
    mockSessionActions.clearSession.mockImplementation(
      async (options?: { dropSessionContext?: boolean }) => {
        mockConnection.sessionId = undefined;
        if (options?.dropSessionContext) {
          mockConnection.sessionContext = undefined;
        }
      },
    );
    const { container } = renderApp();
    await flush();

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'New session')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      preserveFirstPrompt: true,
    });
    expect(mockConnection.sessionContext).toEqual({
      kind: 'workspace',
      cwd: '/workspace',
    });
  });

  it('does not fire an automatic recap while general.showSessionRecap is unset', async () => {
    // The capability must be advertised, or the effect returns at the
    // capability guard and this case never reaches the setting gate it is
    // named for — the default-off contract every upgrade lands in.
    mockConnection.capabilities.features = ['session_recap'];
    const recap = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValueOnce(recap.promise);
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    renderApp();
    await flush();
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));

    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();
  });

  it('does not fire an automatic recap when general.showSessionRecap is false', async () => {
    mockConnection.capabilities.features = ['session_recap'];
    testState.settings = [sessionRecapSetting(false)];
    const recap = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValueOnce(recap.promise);
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    renderApp();
    await flush();
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));

    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();
  });

  it('falls back to 5 minutes when the threshold is missing or not positive', async () => {
    mockConnection.capabilities.features = ['session_recap'];
    // The fallback is the documented default: it keeps an unset, non-numeric,
    // zero, or negative value from firing an automatic recap (and an ambient
    // model call) on any alt-tab. Loads are not range-validated, so a
    // hand-edited value reaches this line unchanged.
    const cases: [string, DaemonSettingDescriptor[]][] = [
      ['missing', [sessionRecapSetting(true)]],
      [
        'not positive',
        [sessionRecapSetting(true), recapAwayThresholdSetting(0)],
      ],
      ['negative', [sessionRecapSetting(true), recapAwayThresholdSetting(-3)]],
      [
        'non-numeric string',
        [sessionRecapSetting(true), recapAwayThresholdSetting('abc')],
      ],
    ];
    for (const [label, settings] of cases) {
      mockSessionActions.recapSession.mockReset();
      testState.settings = settings;
      const recap = deferred<{ sessionId: string; recap: string | null }>();
      mockSessionActions.recapSession.mockReturnValue(recap.promise);
      testState.blocks = [{}, {}, {}, {}];
      let hidden = true;
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => hidden,
      });
      let now = 1;
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      const { unmount } = renderApp();
      await flush();
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      now += 4 * 60 * 1000;
      hidden = false;
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      expect(
        mockSessionActions.recapSession,
        `${label}: a sub-5-minute return must not recap`,
      ).not.toHaveBeenCalled();

      const recapAgain = deferred<{
        sessionId: string;
        recap: string | null;
      }>();
      mockSessionActions.recapSession.mockReturnValue(recapAgain.promise);
      hidden = true;
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      now += 5 * 60 * 1000;
      hidden = false;
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      expect(
        mockSessionActions.recapSession,
        `${label}: a 5-minute return must recap`,
      ).toHaveBeenCalledOnce();
      unmount();
    }
  });

  it('picks up a general.sessionRecapAwayThresholdMinutes change made while the tab is open', async () => {
    mockConnection.capabilities.features = ['session_recap'];
    // AWAY_THRESHOLD_MS is frozen at effect setup, so the dependency array is
    // the only channel by which a mid-session threshold change reaches an
    // already-mounted tab.
    testState.settings = [
      sessionRecapSetting(true),
      recapAwayThresholdSetting(5),
    ];
    const recap = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValue(recap.promise);
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const { rerender } = renderApp();
    await flush();

    // The user raises the threshold to 30 in the open Settings panel; the
    // daemon write re-renders App with the new descriptor.
    testState.settings = [
      sessionRecapSetting(true),
      recapAwayThresholdSetting(30),
    ];
    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    rerender();
    await flush();

    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();

    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 30 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
  });

  it('honors general.sessionRecapAwayThresholdMinutes when recap is enabled', async () => {
    mockConnection.capabilities.features = ['session_recap'];
    testState.settings = [
      sessionRecapSetting(true),
      recapAwayThresholdSetting(10),
    ];
    const recap = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValue(recap.promise);
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    renderApp();
    await flush();
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 6 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();

    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
  });

  it('honors a numeric string threshold the way the terminal does', async () => {
    mockConnection.capabilities.features = ['session_recap'];
    // Settings are served unvalidated, so a hand-edited "10" reaches the Web
    // Shell as a string. The terminal's `awayThresholdMinutes > 0` coerces it;
    // this pins the same reading here instead of the 5-minute fallback.
    testState.settings = [
      sessionRecapSetting(true),
      recapAwayThresholdSetting('10'),
    ];
    const recap = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValue(recap.promise);
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    renderApp();
    await flush();
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 5 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();

    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
  });

  it('picks up a general.showSessionRecap change made while the tab is open', async () => {
    mockConnection.capabilities.features = ['session_recap'];
    // The listener reads showSessionRecap from its effect closure, so the
    // dependency array is the only way a settings change reaches an already
    // mounted tab. Without it the tab keeps the mount-time value for its whole
    // lifetime: no reload, no error, just no recap.
    testState.settings = [sessionRecapSetting(false)];
    const recap = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValue(recap.promise);
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const { rerender } = renderApp();
    await flush();

    // Away and back while the setting is off: no recap, as in the mount-time
    // case above.
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();

    // The user turns the setting on in the running tab; the daemon write
    // re-renders App with the new descriptor.
    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    testState.settings = [sessionRecapSetting(true)];
    rerender();
    await flush();

    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
  });

  it('does not request an automatic recap without the advertised capability', async () => {
    await triggerAutoRecap(false);
    expect(visibleRecapTexts()).toEqual([]);
  });

  it('shows an automatic recap when the session remains active', async () => {
    const { recap } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Current session recap' });
      await recap.promise;
    });

    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Current session recap'),
    ]);
  });

  it('discards an automatic recap after a new turn starts in the same session', async () => {
    const { recap } = await triggerAutoRecap();
    testState.blocks = [
      ...testState.blocks,
      { id: 'new-turn', kind: 'user', text: 'Start another turn' },
    ];

    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Previous turn recap' });
      await recap.promise;
    });

    expect(visibleRecapTexts()).toEqual([]);
  });

  it('discards an automatic recap when the session becomes active without a new user block', async () => {
    const { recap, rerender } = await triggerAutoRecap();
    testState.streamingState = 'responding';
    rerender();
    await flush();

    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Previous turn recap' });
      await recap.promise;
    });

    expect(visibleRecapTexts()).toEqual([]);
  });

  it('discards an automatic recap after starting a new session', async () => {
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      recap.resolve({
        sessionId: 'session-1',
        recap: 'Previous session recap',
      });
      await recap.promise;
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(visibleRecapTexts()).toEqual([]);
  });

  it('discards an automatic recap tagged for a different session', async () => {
    const { recap } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-2', recap: 'Stale recap' });
      await recap.promise;
    });

    expect(visibleRecapTexts()).toEqual([]);
  });

  it('discards an automatic recap after switching to an existing session', async () => {
    const { recap, container } = await triggerAutoRecap();
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      testState.ownerVersion += 1;
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
        ?.click();
      recap.resolve({
        sessionId: 'session-1',
        recap: 'Previous session recap',
      });
      await recap.promise;
    });

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-2', {
      workspaceCwd: undefined,
    });
    expect(visibleRecapTexts()).toEqual([]);
  });

  it('keeps an automatic recap when an existing-session switch fails', async () => {
    const { recap } = await triggerAutoRecap();
    mockSessionActions.loadSession.mockRejectedValueOnce(
      new Error('target restore failed'),
    );

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', { detail: 'session-2' }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Current session recap' });
      await recap.promise;
    });

    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Current session recap'),
    ]);
  });

  it('discards an automatic recap after resuming a session by command', async () => {
    const { recap } = await triggerAutoRecap();
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      testState.ownerVersion += 1;
    });
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/resume session-3');
      recap.resolve({
        sessionId: 'session-1',
        recap: 'Previous session recap',
      });
      await recap.promise;
    });

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-3', {
      workspaceCwd: undefined,
    });
    expect(visibleRecapTexts()).toEqual([]);
  });

  it('discards an automatic recap after clearing the screen', async () => {
    const { recap } = await triggerAutoRecap();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          key: 'l',
        }),
      );
      recap.resolve({ sessionId: 'session-1', recap: 'Stale recap' });
      await recap.promise;
    });

    expect(mockStore.reset).toHaveBeenCalled();
    expect(visibleRecapTexts()).toEqual([]);
  });

  it('discards an automatic recap when the connection session id changes', async () => {
    const { recap, rerender } = await triggerAutoRecap();
    await act(async () => {
      mockConnection.sessionId = 'session-reconnected';
      rerender();
      recap.resolve({ sessionId: 'session-1', recap: 'Stale recap' });
      await recap.promise;
    });

    expect(visibleRecapTexts()).toEqual([]);
  });

  it('keeps only the newest automatic recap across away cycles', async () => {
    testState.settings = [sessionRecapSetting(true)];
    mockConnection.capabilities.features = ['session_recap'];
    const first = deferred<{ sessionId: string; recap: string | null }>();
    const second = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    renderApp();
    await flush();
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 6 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => {
      first.resolve({ sessionId: 'session-1', recap: 'First away recap' });
      await first.promise;
    });
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('First away recap'),
    ]);

    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    testState.blocks = Array.from({ length: 8 }, () => ({}));
    now += 6 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({ sessionId: 'session-1', recap: 'Second away recap' });
      await second.promise;
    });

    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Second away recap'),
    ]);
  });

  it('replaces an automatic recap with a manual one', async () => {
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Automatic recap'),
    ]);

    const manual = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValueOnce(manual.promise);
    testState.prompt = '/recap';
    await clickSubmit(container);
    await act(async () => {
      manual.resolve({ sessionId: 'session-1', recap: 'Manual recap' });
      await manual.promise;
    });

    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Manual recap'),
    ]);
  });

  it('keeps the newer manual recap when an older automatic one resolves last', async () => {
    const { recap, container } = await triggerAutoRecap();

    // The user asks for a recap while the automatic request is still in flight.
    const manual = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValueOnce(manual.promise);
    testState.prompt = '/recap';
    await clickSubmit(container);
    await act(async () => {
      manual.resolve({ sessionId: 'session-1', recap: 'Manual recap' });
      await manual.promise;
    });
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Manual recap'),
    ]);

    // The older automatic answer must not replace the newer manual recap.
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Manual recap'),
    ]);
  });

  it('does not strand the manual recap placeholder when a newer request supersedes it', async () => {
    testState.settings = [sessionRecapSetting(true)];
    mockConnection.capabilities.features = ['session_recap'];
    const manual = deferred<{ sessionId: string; recap: string | null }>();
    const auto = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession
      .mockReturnValueOnce(manual.promise)
      .mockReturnValueOnce(auto.promise);

    let hidden = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const { container } = renderApp();
    await flush();

    // The manual recap starts and shows its placeholder.
    testState.prompt = '/recap';
    await clickSubmit(container);
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Generating recap'),
    ]);

    // The user leaves and returns, so a newer automatic request supersedes it.
    testState.blocks = [{}, {}, {}, {}];
    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 6 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(2);

    // The superseded manual answer must not leave its placeholder behind...
    await act(async () => {
      manual.resolve({ sessionId: 'session-1', recap: 'Manual recap' });
      await manual.promise;
    });
    expect(visibleRecapTexts()).toEqual([]);

    // ...and the newer automatic answer still lands.
    await act(async () => {
      auto.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await auto.promise;
    });
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Automatic recap'),
    ]);
  });

  it('clears a displayed automatic recap when the screen is cleared', async () => {
    const { recap } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Automatic recap'),
    ]);

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          key: 'l',
        }),
      );
    });

    expect(mockStore.reset).toHaveBeenCalled();
    expect(visibleRecapTexts()).toEqual([]);
  });

  it('focuses the composer after starting a new session', async () => {
    const { container } = renderApp();
    await flush();
    editorFocus.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(editorFocus).toHaveBeenCalledOnce();
  });

  it('renames a /clear successor from persisted manual title provenance', async () => {
    mockWorkspace.client.listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Bug hunt',
        titleSource: 'manual',
      },
    ]);
    const { container, rerender } = renderApp();
    await flush();
    await flush();

    testState.prompt = '/clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    });

    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      rerender();
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });

    expect(mockSessionActions.renameSession).toHaveBeenCalledWith('Bug hunt');
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      expect.any(String),
      'session-1',
      'Bug hunt',
    );
    expect(
      sessionCatalogController.setPendingSessionTitle,
    ).toHaveBeenCalledWith(expect.any(String), 'session-1', 'Bug hunt');
    expect(
      mockSessionActions.renameSession.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mockSessionActions.attachSession.mock.invocationCallOrder[0],
    );
    expect(
      mockSessionActions.renameSession.mock.invocationCallOrder[0],
    ).toBeLessThan(mockSessionActions.sendPrompt.mock.invocationCallOrder[0]);
  });

  it('attaches a /clear successor when carrying its title fails', async () => {
    mockConnection.titleSource = 'manual';
    mockConnection.displayName = 'Bug hunt';
    mockSessionActions.renameSession.mockRejectedValueOnce(
      new Error('rename failed'),
    );
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    });

    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      mockConnection.titleSource = undefined;
      rerender();
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });

    await vi.waitFor(() => {
      expect(mockSessionActions.attachSession).toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });
  });

  it('does not carry an automatic title across /clear', async () => {
    mockConnection.titleSource = 'auto';
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    });

    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      mockConnection.titleSource = undefined;
      rerender();
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });

    // The automatic title must not be carried; the fresh prompt names the
    // successor on its own.
    expect(mockSessionActions.renameSession).not.toHaveBeenCalledWith(
      'Session One',
    );
  });

  it('names a new session from a short first prompt', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const titleWrite = deferred<{ displayName: string }>();
    const updateMetadata = vi.fn(() => titleWrite.promise);
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-1',
      updateMetadata,
    });
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('修复登录按钮在移动端错位');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });

    expect(updateMetadata).toHaveBeenCalledExactlyOnceWith({
      initialDisplayName: '修复登录按钮在移动端错位',
    });
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
    expect(
      sessionCatalogController.setPendingSessionTitle,
    ).toHaveBeenCalledWith(
      '/workspace',
      'session-1',
      '修复登录按钮在移动端错位',
    );
    expect(
      sessionCatalogController.setPendingSessionTitle.mock
        .invocationCallOrder[0],
    ).toBeLessThan(updateMetadata.mock.invocationCallOrder[0]);
    await act(async () => titleWrite.resolve({ displayName: '已手动改名' }));
    expect(sessionCatalogController.renamed).not.toHaveBeenCalled();
  });

  it('leaves a long first prompt to the automatic session title', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'Investigate and fix the session title generation issue in the chat recording service',
      );
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });

    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      '/workspace',
      'session-1',
    );
  });

  it('sends a short custom tag without saving its expanded text as a title', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const updateMetadata = vi.fn(async () => ({}));
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-1',
      updateMetadata,
    });
    const { container } = renderApp();
    await flush();

    const text = 'Deployment instructions';
    const annotation: DaemonInputAnnotation = {
      type: 'reference',
      start: 0,
      end: text.length,
      text,
      reference: { id: 'deployment', label: 'Deployment checklist' },
    };
    testState.prompt = text;
    testState.inputAnnotations = [annotation];
    await clickSubmit(container);

    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        text,
        expect.objectContaining({ inputAnnotations: [annotation] }),
      );
    });
    expect(updateMetadata).not.toHaveBeenCalled();
    expect(
      sessionCatalogController.setPendingSessionTitle,
    ).not.toHaveBeenCalled();
  });

  it('dispatches the first prompt detached when the user switches sessions during creation', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const create = deferred<{ sessionId: string }>();
    const detachedClient = {
      sessionId: 'session-1',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await create.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return { ...result, ...detachedClient };
      },
    );
    mockSessionActions.sendDetachedPrompt.mockImplementationOnce(
      async (
        _session: unknown,
        _text: string,
        options?: { onAdmitted?: (admission: { promptId: string }) => void },
      ) => {
        options?.onAdmitted?.({ promptId: 'prompt-1' });
        return { promptId: 'prompt-1' };
      },
    );
    const { rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('run while I am away');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalled();
    });

    // The user clicks another session while the create is still in flight.
    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();

    await act(async () => {
      create.resolve({ sessionId: 'session-1' });
      await create.promise;
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendDetachedPrompt).toHaveBeenCalled();
    });

    const [detachedSessionArg, detachedPromptArg] = mockSessionActions
      .sendDetachedPrompt.mock.calls[0] as [{ sessionId: string }, string];
    expect(detachedSessionArg.sessionId).toBe('session-1');
    expect(detachedPromptArg).toBe('run while I am away');
    // The attached dispatch path never runs, and the navigation target is
    // not replaced by the created session.
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    expect(mockConnection.sessionId).toBe('session-2');
    expect(sessionCatalogController.promptAdmitted).toHaveBeenCalledWith(
      '/workspace',
      'session-1',
    );
    // Naming goes through the created client, not the current-session action.
    expect(detachedClient.updateMetadata).toHaveBeenCalledWith({
      initialDisplayName: 'run while I am away',
    });
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
  });

  it('forwards a host command opt-out through detached session creation', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const create = deferred<{ sessionId: string }>();
    const detachedClient = {
      sessionId: 'session-1',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await create.promise;
        if (options?.navigationOutcome) options.navigationOutcome.bound = false;
        return { ...result, ...detachedClient };
      },
    );
    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-output-language"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalled();
    });
    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();
    await act(async () => {
      create.resolve({ sessionId: 'session-1' });
      await create.promise;
    });

    await vi.waitFor(() => {
      expect(mockSessionActions.sendDetachedPrompt).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1' }),
        '/language output English',
        expect.objectContaining({ suppressInputHistory: true }),
      );
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('releases the detached client when a goal is created after navigation', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const create = deferred<{ sessionId: string }>();
    const detachedClient = {
      sessionId: 'session-1',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await create.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return { ...result, ...detachedClient };
      },
    );
    mockWorkspaceActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('first objective'),
    });
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/goal first objective';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalled();
    });

    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();

    await act(async () => {
      create.resolve({ sessionId: 'session-1' });
      await create.promise;
    });
    // The goal still lands in its own session by id, and the unbound client
    // is released so it cannot hold off the daemon's idle cleanup.
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.controlGoal).toHaveBeenCalledWith(
        'session-1',
        { action: 'create', objective: 'first objective' },
      );
    });
    expect(detachedClient.detach).toHaveBeenCalledOnce();
    // The daemon closes an idle session on last-client detach: the release
    // must follow the dispatch, never precede it.
    expect(detachedClient.detach.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockWorkspaceActions.controlGoal.mock.invocationCallOrder[0],
    );
    expect(mockConnection.sessionId).toBe('session-2');
  });

  it('releases the detached client after a shell command dispatched post-navigation', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const create = deferred<{ sessionId: string }>();
    const detachedClient = {
      sessionId: 'session-1',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      shellCommand: vi.fn(async () => ({ promptId: 'shell-1' })),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await create.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return { ...result, ...detachedClient };
      },
    );
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '!pwd';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalled();
    });

    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();

    await act(async () => {
      create.resolve({ sessionId: 'session-1' });
      await create.promise;
    });
    await vi.waitFor(() => {
      expect(detachedClient.shellCommand).toHaveBeenCalledWith('pwd');
    });
    await vi.waitFor(() => {
      expect(detachedClient.detach).toHaveBeenCalledOnce();
    });
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(mockConnection.sessionId).toBe('session-2');
  });

  it('releases the detached client when the Goals dialog creates a session after navigation', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const create = deferred<{ sessionId: string }>();
    const detachedClient = {
      sessionId: 'session-1',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await create.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return { ...result, ...detachedClient };
      },
    );
    mockWorkspaceActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('goals dialog objective'),
    });
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/goal';
    await clickSubmit(container);
    await flush();
    const onCreateGoal = testState.latestGoalsProps?.onCreateGoal;
    if (!onCreateGoal) throw new Error('onCreateGoal was not captured');

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = onCreateGoal('goals dialog objective');
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalled();
    });

    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();

    await act(async () => {
      create.resolve({ sessionId: 'session-1' });
      await pending;
    });
    expect(mockWorkspaceActions.controlGoal).toHaveBeenCalledWith('session-1', {
      action: 'create',
      objective: 'goals dialog objective',
    });
    expect(detachedClient.detach).toHaveBeenCalledOnce();
    expect(detachedClient.detach.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockWorkspaceActions.controlGoal.mock.invocationCallOrder[0],
    );
    expect(mockConnection.sessionId).toBe('session-2');
  });

  it('releases the detached client when an agent mention creates the session after navigation', async () => {
    mentionApiSpy.mockClear();
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['agent_collaboration_v1'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/agent/agents')
        ? {
            agents: [
              {
                id: 'a1',
                name: 'helper',
                enabled: true,
                status: 'idle',
                waiting: 0,
              },
            ],
          }
        : url.includes('/agent/squads')
          ? { squads: [] }
          : {};
      return { ok: true, json: async () => body } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const create = deferred<{ sessionId: string }>();
      const detachedClient = {
        sessionId: 'session-1',
        updateMetadata: vi.fn(async () => ({})),
        setModel: vi.fn(async () => ({})),
        setConfigOption: vi.fn(async () => ({})),
        close: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        client: {
          setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })),
        },
      };
      mockSessionActions.createSession.mockImplementationOnce(
        async (options?: { navigationOutcome?: { bound: boolean } }) => {
          const result = await create.promise;
          if (options?.navigationOutcome) {
            options.navigationOutcome.bound = false;
          }
          return { ...result, ...detachedClient };
        },
      );
      const { rerender } = renderApp();
      await flush();

      act(() => {
        testState.latestChatEditorProps?.onSubmit('@helper please review');
      });
      await vi.waitFor(() => {
        expect(mockSessionActions.createSession).toHaveBeenCalled();
      });

      act(() => {
        mockConnection.sessionId = 'session-2';
        testState.ownerVersion += 1;
        rerender();
      });
      await flush();

      await act(async () => {
        create.resolve({ sessionId: 'session-1' });
        await create.promise;
      });
      await vi.waitFor(() => {
        expect(detachedClient.detach).toHaveBeenCalledOnce();
      });
      // Release follows the mention post: detaching earlier would let the
      // daemon close the idle session before the post lands.
      expect(mentionApiSpy).toHaveBeenCalledOnce();
      expect(detachedClient.detach.mock.invocationCallOrder[0]).toBeGreaterThan(
        mentionApiSpy.mock.invocationCallOrder[0],
      );
      expect(mockConnection.sessionId).toBe('session-2');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('dispatches a capacity-recovered draft detached when navigation interrupts the retry create', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    let draftCurrent = true;
    const isCurrentDraft = vi.fn(() => draftCurrent);
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'full',
      ),
    );
    const retryCreate = deferred<{ sessionId: string }>();
    const detachedClient = {
      sessionId: 'session-1',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await retryCreate.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return { ...result, ...detachedClient };
      },
    );
    mockRuntimeStopChoice();
    const { rerender } = renderApp({ language: 'en' });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        undefined,
        editorCommit,
        { isCurrentDraft },
      );
    });
    await flush();
    expect(
      document.querySelector('[data-testid="capacity-recovery-dialog"]'),
    ).not.toBeNull();
    await act(async () => {
      (document.querySelector('[role="radio"]') as HTMLElement).click();
    });
    await act(async () => {
      [...document.querySelectorAll('button')]
        .find(
          (node) => node.textContent === 'Stop these sessions and continue',
        )!
        .click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledTimes(2);
    });

    act(() => {
      mockConnection.sessionId = 'session-2';
      testState.ownerVersion += 1;
      draftCurrent = false;
      rerender();
    });
    await flush();

    await act(async () => {
      retryCreate.resolve({ sessionId: 'session-1' });
      await retryCreate.promise;
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendDetachedPrompt).toHaveBeenCalled();
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    // The retry's draft-unchanged preflight must not cancel a detached
    // dispatch: the draft belongs to the view the user left.
    expect(isCurrentDraft).not.toHaveBeenCalledWith({
      allowSessionAssignment: true,
    });
    expect(mockConnection.sessionId).toBe('session-2');
  });

  it('gives a new draft its own session when another draft creation is in flight', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const createA = deferred<{ sessionId: string }>();
    const detachedClientA = {
      sessionId: 'session-a',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession
      .mockImplementationOnce(
        async (options?: { navigationOutcome?: { bound: boolean } }) => {
          const result = await createA.promise;
          if (options?.navigationOutcome) {
            options.navigationOutcome.bound = false;
          }
          return { ...result, ...detachedClientA };
        },
      )
      .mockImplementationOnce(async () => ({ sessionId: 'session-b' }));
    const { container, rerender } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('prompt A');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledTimes(1);
    });

    // The user opens an existing session, then starts a fresh draft and
    // submits a different prompt while A's creation is still held.
    act(() => {
      mockConnection.sessionId = 'session-existing';
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    act(() => {
      mockConnection.sessionId = undefined;
      rerender();
    });
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSubmit('prompt B');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      createA.resolve({ sessionId: 'session-a' });
      await createA.promise;
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendDetachedPrompt).toHaveBeenCalled();
    });
    // A's prompt survives navigation into its own session; B's prompt goes
    // to B's fresh session, never into A.
    expect(mockSessionActions.sendDetachedPrompt).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendDetachedPrompt.mock.calls[0][1]).toBe(
      'prompt A',
    );
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'prompt B',
      expect.any(Object),
    );
  });

  it('keeps a detached goal strip out of an unrelated new draft', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const createA = deferred<{ sessionId: string }>();
    const detachedClientA = {
      sessionId: 'session-a',
      updateMetadata: vi.fn(async () => ({})),
      setModel: vi.fn(async () => ({})),
      setConfigOption: vi.fn(async () => ({})),
      close: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      client: { setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })) },
    };
    mockSessionActions.createSession.mockImplementationOnce(
      async (options?: { navigationOutcome?: { bound: boolean } }) => {
        const result = await createA.promise;
        if (options?.navigationOutcome) {
          options.navigationOutcome.bound = false;
        }
        return { ...result, ...detachedClientA };
      },
    );
    mockWorkspaceActions.controlGoal.mockResolvedValueOnce({
      snapshot: activeGoalSnapshot('Objective A'),
    });
    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/goal Objective A';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledTimes(1);
    });

    act(() => {
      mockConnection.sessionId = 'session-existing';
      testState.ownerVersion += 1;
      rerender();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
      await Promise.resolve();
    });
    act(() => {
      mockConnection.sessionId = undefined;
      rerender();
    });
    await flush();

    await act(async () => {
      createA.resolve({ sessionId: 'session-a' });
      await createA.promise;
    });
    await vi.waitFor(() => {
      expect(mockWorkspaceActions.controlGoal).toHaveBeenCalledWith(
        'session-a',
        { action: 'create', objective: 'Objective A' },
      );
    });
    await flush();
    // The goal landed in A; the unrelated draft must not display its strip.
    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).toBeNull();
  });

  it('discards an armed /clear carry when a shrink-fold lands on a split pane', async () => {
    let large = true;
    let changeHandler: ((event: { matches: boolean }) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query.includes('min-width') ? large : false;
        },
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean }) => void,
        ) => {
          if (query.includes('1024')) changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });
    mockConnection.sessionId = 'session-1';
    mockConnection.titleSource = 'manual';
    mockConnection.displayName = 'Bug hunt';

    const { container, rerender } = renderApp();
    await flush();

    // Split view with the chat on session-1; /clear arms the carry and
    // leaves the chat as a sessionless draft.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    testState.prompt = '/clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    });
    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      mockConnection.titleSource = undefined;
      rerender();
    });

    // Re-enter the split (the draft chat stays sessionless), then shrink:
    // the fold lands the first pane on the chat connection while the carry
    // is still armed.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
      await Promise.resolve();
    });
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      // Mirrors the real loadSession(): the pane session binds the chat
      // connection; an automatic title carries no provenance.
      mockConnection.sessionId = 'session-1';
      mockConnection.displayName = 'Pane task';
    });
    await act(async () => {
      large = false;
      changeHandler?.({ matches: false });
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-1');
    });
    rerender();

    // The pane session has no manual provenance and no manual summary; a
    // second /clear must not read the stale armed carry from the first
    // session and rename the pane session's successor with it.
    testState.prompt = '/clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(2);
    });
    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      rerender();
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    });

    // The stale carry must not name the successor; the fresh prompt may.
    expect(mockSessionActions.renameSession).not.toHaveBeenCalledWith(
      'Bug hunt',
    );
  });

  it('focuses a cleared new session without waiting for detach', async () => {
    const clear = deferred<void>();
    mockSessionActions.clearSession.mockReturnValueOnce(clear.promise);
    const { container } = renderApp();
    await flush();
    editorFocus.mockClear();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')
        ?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(editorFocus).toHaveBeenCalledOnce();
    await act(async () => clear.resolve());
  });

  it('focuses the composer after loading an existing session', async () => {
    const { container, rerender } = renderApp();
    await flush();
    editorFocus.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
        ?.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith('session-2', {
      workspaceCwd: undefined,
    });

    mockConnection.sessionId = 'session-2';
    rerender();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(editorFocus).toHaveBeenCalledOnce();
  });

  it('does not finish a same-id workspace switch before load', async () => {
    const load = deferred<void>();
    mockSessionActions.loadSession.mockImplementationOnce(() => {
      mockConnection.loadingTranscript = true;
      return load.promise;
    });
    const { rerender } = renderApp();
    await flush();
    editorFocus.mockClear();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: { sessionId: 'session-1', workspaceCwd: '/work/b' },
        }),
      );
      await Promise.resolve();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(editorFocus).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.disabled).toBe(false);
    expect(testState.latestChatEditorProps?.submitDisabled).toBe(true);
    expect(testState.latestChatEditorProps?.onSubmit('must stay on A')).toBe(
      false,
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    await act(async () => {
      mockConnection.workspaceCwd = '/work/b';
      mockConnection.loadingTranscript = false;
      load.resolve();
      rerender();
      await load.promise;
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(testState.latestChatEditorProps?.submitDisabled).toBe(false);
    expect(editorFocus).toHaveBeenCalledOnce();
  });

  it.each([
    { kind: 'workspace' as const, cwd: '/notification/workspace' },
    { kind: 'standalone' as const },
    { kind: 'live' as const },
  ])(
    'opens a notification using its captured $kind context',
    async (sessionContext) => {
      mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
      const { container } = renderApp();
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sidebar-settings"]',
          )
          ?.click();
      });
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('qwen:open-session', {
            detail: { sessionId: 'session-1', sessionContext },
          }),
        );
        await Promise.resolve();
      });
      expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        {
          workspaceCwd:
            sessionContext.kind === 'workspace'
              ? sessionContext.cwd
              : undefined,
          sessionContext,
        },
      );
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeNull();
    },
  );

  it('synchronizes the resolved UI language with browser notifications', async () => {
    const syncLanguage = vi.fn();
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
    vi.spyOn(
      browserNotifications,
      'useBrowserNotificationSettings',
    ).mockReturnValue({
      enabled: false,
      permission: 'default',
      pending: false,
      persistent: true,
      error: false,
      setEnabled: vi.fn(),
      refreshPermission: vi.fn(),
      syncLanguage,
      requestPermissionOnce: vi.fn(),
    });
    const { rerender } = renderApp();
    await flush();
    expect(syncLanguage).toHaveBeenCalledWith('zh-CN');
    rerender({ language: 'en' });
    await flush();
    expect(syncLanguage).toHaveBeenLastCalledWith('en');
  });

  it('routes notification clicks only to their owning shell and stops after unmount', async () => {
    const firstTarget = new EventTarget();
    const secondTarget = new EventTarget();
    const first = renderApp({}, firstTarget);
    renderApp({}, secondTarget);
    await flush();
    const click = () =>
      firstTarget.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'target-session',
            sessionContext: { kind: 'workspace', cwd: '/target' },
          },
        }),
      );
    await act(async () => {
      click();
      await Promise.resolve();
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
      'target-session',
      {
        workspaceCwd: '/target',
        sessionContext: { kind: 'workspace', cwd: '/target' },
      },
    );
    first.unmount();
    mockSessionActions.loadSession.mockClear();
    await act(async () => {
      click();
    });
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
  });

  it('rejects an old notification after the host changes its locked workspace', async () => {
    const target = new EventTarget();
    const { rerender } = renderApp({ lockedWorkspaceCwd: '/old' }, target);
    await flush();
    rerender({ lockedWorkspaceCwd: '/new' });
    await flush();
    for (const sessionContext of [
      { kind: 'workspace', cwd: '/old' },
      { kind: 'standalone' },
      { kind: 'live' },
    ]) {
      await act(async () => {
        target.dispatchEvent(
          new CustomEvent('qwen:open-session', {
            detail: { sessionId: 'old-session', sessionContext },
          }),
        );
      });
    }
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    await act(async () => {
      target.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'new-session',
            sessionContext: { kind: 'workspace', cwd: '/new' },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
      'new-session',
      {
        workspaceCwd: '/new',
        sessionContext: { kind: 'workspace', cwd: '/new' },
      },
    );
  });

  it('only opens qualified transcript links within the workspace lock', async () => {
    renderApp({ lockedWorkspaceCwd: '/locked' }, new EventTarget());
    await flush();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'other-session',
            workspaceCwd: '/other',
            source: 'session-link',
          },
        }),
      );
    });
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'locked-session',
            workspaceCwd: '/locked',
            source: 'session-link',
          },
        }),
      );
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
      'locked-session',
      {
        workspaceCwd: '/locked',
        sessionContext: { kind: 'workspace', cwd: '/locked' },
      },
    );
  });

  it('keeps legacy window session links available with a workspace lock', async () => {
    renderApp({ lockedWorkspaceCwd: '/locked' }, new EventTarget());
    await flush();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'linked',
            sessionContext: { kind: 'workspace', cwd: '/other' },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith('linked', {
      workspaceCwd: '/other',
      sessionContext: { kind: 'workspace', cwd: '/other' },
    });
  });

  it.each(['loadingTranscript', 'missingSession'] as const)(
    'reloads the current notification target when %s',
    async (field) => {
      mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
      mockConnection.workspaceCwd = '/workspace';
      mockConnection.status = 'connected';
      mockConnection[field] = true;
      renderApp();
      await flush();
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('qwen:open-session', {
            detail: {
              sessionId: 'session-1',
              sessionContext: { kind: 'workspace', cwd: '/workspace' },
            },
          }),
        );
        await Promise.resolve();
      });
      expect(mockSessionActions.loadSession).toHaveBeenCalled();
    },
  );

  it('loads a different notification session with matching kind and workspace', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.status = 'connected';
    renderApp();
    await flush();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'other-session',
            sessionContext: { kind: 'workspace', cwd: '/workspace' },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
      'other-session',
      {
        workspaceCwd: '/workspace',
        sessionContext: { kind: 'workspace', cwd: '/workspace' },
      },
    );
  });

  it('reveals the current notification target without reloading an active session', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.status = 'connected';
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-settings"]',
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).not.toBeNull();
    notificationScrollToBottom.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'session-1',
            sessionContext: { kind: 'workspace', cwd: '/workspace' },
          },
        }),
      );
    });
    await vi.waitFor(() =>
      expect(notificationScrollToBottom).toHaveBeenCalledWith('auto'),
    );
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).toBeNull();
  });

  it.each([
    { sessionContext: { kind: 'unknown' } },
    { sessionContext: { kind: 'workspace', cwd: ' ' } },
    {
      sessionContext: { kind: 'workspace', cwd: '/target' },
      workspaceCwd: '/other',
    },
    { sessionContext: { kind: 'standalone' }, workspaceCwd: '/other' },
  ])(
    'rejects invalid or conflicting notification contexts: %j',
    async (detail) => {
      renderApp();
      await flush();
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('qwen:open-session', {
            detail: { sessionId: 'notification-session', ...detail },
          }),
        );
      });
      expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    },
  );

  it('opens a Live session through its explicit product context', async () => {
    mockWorkspace.capabilities = {
      features: ['multi_workspace_sessions'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/Users/test/Documents/Qwen Code/Conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'live-coordinator',
            workspaceCwd: '/Users/test/Documents/Qwen Code/Conversations',
          },
        }),
      );
      await Promise.resolve();
    });

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'live-coordinator',
      {
        workspaceCwd: undefined,
        sessionContext: { kind: 'live' },
      },
    );
    expect(mockSessionActions.loadSession).toHaveBeenCalledOnce();
  });

  it('opens a session link through the current standalone product context', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    renderApp();
    await flush();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: 'standalone-child',
        }),
      );
      await Promise.resolve();
    });

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'standalone-child',
      {
        workspaceCwd: undefined,
        sessionContext: { kind: 'standalone' },
      },
    );
    expect(mockSessionActions.loadSession).toHaveBeenCalledOnce();
  });

  it('hides stale standalone recovery state while switching to a workspace session', async () => {
    const load = deferred<void>();
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      creationRecovery: { state: 'creating', sessionId: 'session-1' },
    };
    mockSessionActions.loadSession.mockReturnValueOnce(load.promise);
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="standalone-creation-recovery"]'),
    ).not.toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent('qwen:open-session', {
          detail: {
            sessionId: 'workspace-session',
            workspaceCwd: '/workspace',
          },
        }),
      );
    });
    await flush();

    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'workspace-session',
      {
        workspaceCwd: '/workspace',
        sessionContext: { kind: 'workspace', cwd: '/workspace' },
      },
    );
    expect(
      container.querySelector('[data-testid="standalone-creation-recovery"]'),
    ).toBeNull();

    await act(async () => load.resolve());
  });

  it('does not steal focus when an approval appears before deferred session focus', async () => {
    vi.useFakeTimers();
    const { container, rerender } = renderApp();
    await flush();
    editorFocus.mockClear();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')
        ?.click();
      await Promise.resolve();
    });
    mockConnection.sessionId = 'session-2';
    rerender();

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    editorFocus.mockClear();
    act(() => vi.runOnlyPendingTimers());

    // The editor isn't refocused while an approval is pending; instead the app
    // tells the approval overlay to take focus (keyboardActive), so a stray
    // keystroke can't send a message past the pending approval.
    expect(editorFocus).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(testState.latestToolApprovalKeyboardActive).toBe(true);
  });

  it('hides the composer while a tool approval overlay is pending and restores it after resolution', async () => {
    const { container, rerender } = renderApp();
    await flush();

    const composerWrapper = () =>
      container.querySelector('[data-web-shell-composer]')?.parentElement;
    expect(composerWrapper()?.className).not.toContain('composerHidden');

    await act(async () => {
      testState.blocks = [makePendingPermissionBlock()];
      rerender();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(composerWrapper()?.className).toContain('composerHidden');

    await act(async () => {
      testState.blocks = [];
      rerender();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).toBeNull();
    expect(composerWrapper()?.className).not.toContain('composerHidden');
  });

  it.each([undefined, 'yolo'])(
    'uses only the reported Plan execution policy for approval: %s',
    async (planExecutionMode) => {
      mockConnection.currentMode = 'plan';
      mockConnection.planExecutionMode = planExecutionMode;
      testState.blocks = [
        makePendingPermissionBlock({
          toolName: 'exit_plan_mode',
          kind: 'switch_mode',
        }),
      ];
      const { container } = renderApp();
      await flush();
      expect(
        container
          .querySelector('[data-web-shell-permission-panel]')
          ?.getAttribute('data-plan-execution-mode'),
      ).toBe(planExecutionMode ?? null);
    },
  );

  it('hides the composer during plan approval and restores it after resolution', async () => {
    mockConnection.currentMode = 'plan';
    mockConnection.planExecutionMode = 'default';
    testState.blocks = [
      makePendingPermissionBlock({
        toolName: 'exit_plan_mode',
        kind: 'switch_mode',
      }),
    ];
    const { container, rerender } = renderApp();
    await flush();
    const composerWrapper = () =>
      container.querySelector('[data-web-shell-composer]')?.parentElement;
    expect(composerWrapper()?.className).toContain('composerHidden');
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();

    await act(async () => {
      testState.blocks = [];
      rerender();
      await Promise.resolve();
    });
    expect(composerWrapper()?.className).not.toContain('composerHidden');
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).toBeNull();
  });

  it('hides the composer while an ask-user question overlay is pending', async () => {
    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-composer]')?.parentElement
        ?.className,
    ).toContain('composerHidden');
  });

  it('does not show missing-session state for non-404/410 errors', async () => {
    mockConnection.status = 'disconnected';
    mockConnection.sessionId = undefined;
    mockConnection.error = 'Server error';
    mockConnection.errorStatus = 500;
    mockConnection.missingSession = false;

    const { container } = renderApp({ onSessionIdChange: vi.fn() });
    await flush();

    expect(container.textContent).not.toContain(
      'Current session does not exist',
    );
  });

  it('does not show missing-session state while connecting', async () => {
    mockConnection.status = 'connecting';
    mockConnection.sessionId = undefined;
    mockConnection.error = 'Session load failed';
    mockConnection.errorStatus = 404;
    mockConnection.missingSession = true;

    const { container } = renderApp({ onSessionIdChange: vi.fn() });
    await flush();

    expect(container.textContent).not.toContain(
      'Current session does not exist',
    );
  });

  it('does not notify session change when missing-session new chat fails', async () => {
    mockConnection.status = 'disconnected';
    mockConnection.sessionId = undefined;
    mockConnection.error = 'Session load failed';
    mockConnection.errorStatus = 404;
    mockConnection.missingSession = true;
    mockSessionActions.clearSession.mockRejectedValueOnce(new Error('network'));

    const onSessionIdChange = vi.fn();
    const { container } = renderApp({ onSessionIdChange });
    await flush();

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'New session')
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
    expect(onSessionIdChange).not.toHaveBeenCalled();
  });

  it('exposes canonical goal state to custom footers and clears it after session changes', async () => {
    const snapshots: unknown[] = [];
    const activeGoals: unknown[] = [];
    mockConnection.goalState = activeGoalSnapshot();
    const { rerender } = renderApp({
      renderFooter: (props) => {
        snapshots.push(props.goalSnapshot);
        activeGoals.push(props.activeGoal);
        return null;
      },
    });
    await flush();

    expect(snapshots.at(-1)).toMatchObject({
      v: 2,
      goal: { goalId: 'goal-1', objective: 'ship it' },
    });
    expect(activeGoals.at(-1)).toMatchObject({
      condition: 'ship it',
      setAt: 123,
    });

    mockConnection.errorStatus = 404;
    rerender({
      renderFooter: (props) => {
        snapshots.push(props.goalSnapshot);
        activeGoals.push(props.activeGoal);
        return null;
      },
    });
    await flush();

    expect(snapshots.at(-1)).toMatchObject({
      goal: { goalId: 'goal-1' },
    });
    expect(activeGoals.at(-1)).toMatchObject({
      condition: 'ship it',
      setAt: 123,
    });

    mockConnection.sessionId = 'session-2';
    mockConnection.goalState = undefined;
    rerender({
      renderFooter: (props) => {
        snapshots.push(props.goalSnapshot);
        activeGoals.push(props.activeGoal);
        return null;
      },
    });
    await flush();

    expect(snapshots.at(-1)).toBeNull();
    expect(activeGoals.at(-1)).toBeNull();
  });

  it('offers the strip Goals-page affordance when project features are available', async () => {
    mockConnection.goalState = activeGoalSnapshot();
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).not.toBeNull();
    const openGoals = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-open-goals"]',
    );
    expect(openGoals).not.toBeNull();
    // Rendering is not enough: the button must be bound to the real Goals
    // navigation, not a no-op. A `() => {}` mutant survives a presence-only
    // assertion and ships a dead button.
    await act(async () => {
      openGoals!.click();
      await flush();
    });
    expect(
      container.querySelector('[data-testid="goals-page"]'),
    ).not.toBeNull();
  });

  it('hides the strip Goals-page affordance when project features are unavailable', async () => {
    // The Goals page renders under the same gate; offering the button where
    // the page cannot open would navigate nowhere.
    mockWorkspace.capabilities = {
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    mockConnection.goalState = activeGoalSnapshot();
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="goal-open-goals"]'),
    ).toBeNull();
  });

  it('wires the split-view panes Goals affordance to the Goals page', async () => {
    // SplitView mounts only under project features, so every pane gets the
    // affordance. Pin the App-to-SplitView hop end to end: deleting
    // `onOpenGoals={openGoals}` on the SplitView element must red this case,
    // and the forwarded callback must open the real page, not a no-op.
    mockConnection.goalState = activeGoalSnapshot();
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
        ?.click();
    });
    await flush();
    const openGoals = testState.latestSplitViewProps?.onOpenGoals;
    expect(openGoals).toBeDefined();
    await act(async () => {
      openGoals!();
      await flush();
    });
    expect(
      container.querySelector('[data-testid="goals-page"]'),
    ).not.toBeNull();
  });

  it('refuses /language ui while a Goal owns the session', async () => {
    // The daemon sync is what makes the agent answer in the new language; if
    // it is skipped the chrome switches alone and the agent keeps replying in
    // the old one for the rest of the Goal run.
    const onToast = vi.fn();
    mockConnection.goalState = activeGoalSnapshot('keep working');
    renderApp({ onToast });
    await flush();

    let accepted: boolean | undefined;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/language ui zh');
      await flush();
    });

    expect(accepted).toBe(false);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'Slash commands are unavailable while a Goal owns the session or its state is loading.',
    );
  });

  it('accepts /language ui ru, the locale this PR ships', async () => {
    // The gate and the /language listings both derive from WEB_SHELL_LANGUAGES:
    // a hand-rolled valid list missing ru rejects the locale, and a stale
    // hardcoded listing hides it from the user.
    const onLanguageChange = vi.fn();
    const onToast = vi.fn();
    renderApp({ onLanguageChange, onToast });
    await flush();

    let accepted: boolean | undefined;
    await act(async () => {
      expect(testState.latestChatEditorProps).toBeDefined();
      accepted = testState.latestChatEditorProps?.onSubmit('/language ui ru');
      await Promise.resolve();
    });
    await flush();

    expect(accepted).toBe(true);
    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'ru',
      'user',
      expect.any(String),
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    // The invalid-language toast is the gate rejecting the locale.
    expect(onToast).not.toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Invalid language'),
    );
    // Notify the host after the sessionless settings write succeeds.
    expect(onLanguageChange).toHaveBeenCalledWith('ru');
  });

  it('refuses /rename --auto without a session', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    renderApp();
    await flush();
    let accepted: boolean | undefined;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/rename --auto');
      await flush();
    });
    expect(accepted).toBe(false);
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it.each([
    [
      'hidden command',
      '/internal deploy',
      { hiddenSlashCommands: ['internal'] },
    ],
    ['fast model command', '/model --fast qwen-max', {}],
    ['skill command', '/skills deployer', {}],
    ['delegated rename', '/rename --auto', {}],
  ])(
    'refuses an enqueue-style %s while a Goal owns the session',
    async (_label, command, props) => {
      const onToast = vi.fn();
      mockConnection.goalState = activeGoalSnapshot('keep working');
      renderApp({ ...props, onToast });
      await flush();

      let accepted: boolean | undefined;
      await act(async () => {
        accepted = testState.latestChatEditorProps?.onSubmit(command);
        await flush();
      });

      expect(accepted).toBe(false);
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Slash commands are unavailable while a Goal owns the session or its state is loading.',
      );
    },
  );

  it.each(['idle', 'responding'] as const)(
    'does not enqueue a forwarded command while Goal state is hydrating (%s)',
    async (streamingState) => {
      mockConnection.goalState = undefined;
      testState.streamingState = streamingState;
      renderApp();
      await flush();

      let accepted: boolean | undefined;
      await act(async () => {
        accepted =
          testState.latestChatEditorProps?.onSubmit('/deploy production');
        await flush();
      });

      expect(accepted).toBe(false);
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    },
  );

  it('sends an idle composer prompt while Goal state is still hydrating', async () => {
    mockConnection.goalState = undefined;
    renderApp();
    await flush();

    let accepted: boolean | undefined;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit(
        'hello during hydration',
      );
      await flush();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'hello during hydration',
      expect.objectContaining({ retry: undefined }),
    );
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(accepted).toBe(true);
  });

  it('inserts a hydrating composer prompt while the session is active', async () => {
    mockConnection.goalState = undefined;
    testState.streamingState = 'responding';
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('hello during active turn');
      await flush();
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).toHaveBeenCalledTimes(1);
    expect(rawEnqueuePrompt.mock.calls[0]?.[0]).toBe(
      'hello during active turn',
    );
    expect(mockFollowup.clear).toHaveBeenCalledTimes(1);
  });

  it('renders follow-up suggestions in the App transcript tail and submits only the chosen text', async () => {
    mockFollowup.followupSuggestions = ['Compare costs', 'Show totals'];
    testState.prompt = 'existing draft';
    const { container } = renderApp();
    await flush();

    const chips = container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(Array.from(chips).map((chip) => chip.textContent)).toEqual([
      'Compare costs',
      'Show totals',
    ]);
    expect(chips[0]?.disabled).toBe(false);

    await act(async () => {
      chips[1]!.click();
      await flush();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'Show totals',
      expect.objectContaining({ retry: undefined }),
    );
    expect(testState.prompt).toBe('existing draft');
    expect(mockFollowup.clear).toHaveBeenCalled();
  });

  it('inserts a prompt before the first stream event reaches the client', async () => {
    testState.sessionHasActivePrompt = true;
    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('hello before first token');
      await flush();
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).toHaveBeenCalledTimes(1);
    expect(rawEnqueuePrompt.mock.calls[0]?.[0]).toBe(
      'hello before first token',
    );
    expect(testState.queuedPromptStreamingState).toBe('idle');
    expect(testState.queuedPromptSessionHasActivePrompt).toBe(true);

    mockSessionActions.sendPrompt.mockClear();
    rawEnqueuePrompt.mockClear();
    testState.sessionHasActivePrompt = false;
    rerender();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('hello after completion');
      await flush();
    });

    expect(testState.queuedPromptStreamingState).toBe('idle');
    expect(testState.queuedPromptSessionHasActivePrompt).toBe(false);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('enqueues a forwarded command while the session is active and Goal is idle', async () => {
    testState.streamingState = 'responding';
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/deploy production');
      await flush();
    });

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).toHaveBeenCalledTimes(1);
    expect(rawEnqueuePrompt.mock.calls[0]?.[0]).toBe('/deploy production');
  });

  it('inserts a prompt when the session becomes active before effects run', async () => {
    mockConnection.goalState = undefined;
    const { rerender } = renderApp();
    await flush();

    let submitted = false;
    testState.onChatEditorLayout = (props) => {
      if (!props.isRunning || submitted) return;
      submitted = true;
      props.onSubmit('hello during active transition');
    };
    testState.streamingState = 'responding';

    rerender({});

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).toHaveBeenCalledTimes(1);
    expect(rawEnqueuePrompt.mock.calls[0]?.[0]).toBe(
      'hello during active transition',
    );
  });

  it('sends an idle composer prompt when an active Goal is known', async () => {
    mockConnection.goalState = activeGoalSnapshot();
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('hello during active Goal');
      await flush();
    });

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'hello during active Goal',
      expect.objectContaining({ retry: undefined }),
    );
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('does not locally hold prompts for an active Goal', async () => {
    mockConnection.goalState = activeGoalSnapshot();

    renderApp();
    await flush();

    expect(testState.queuedPromptHoldHistory.length).toBeGreaterThan(0);
    expect(testState.queuedPromptHoldHistory).not.toContain(true);
  });

  it('restores the Goal snapshot when the same session learns its workspace', async () => {
    const snapshots: unknown[] = [];
    mockConnection.workspaceCwd = '';
    mockConnection.goalState = activeGoalSnapshot();
    const { rerender } = renderApp({
      renderFooter: (props) => {
        snapshots.push(props.goalSnapshot);
        return null;
      },
    });
    await flush();

    act(() => {
      mockConnection.workspaceCwd = '/tmp/project';
      rerender({
        renderFooter: (props) => {
          snapshots.push(props.goalSnapshot);
          return null;
        },
      });
    });
    await flush();

    expect(snapshots.at(-1)).toMatchObject({
      goal: { goalId: 'goal-1', objective: 'ship it' },
    });
  });

  describe('MCP App prompt admission', () => {
    function submission(controller = new AbortController()) {
      const owner = mcpAppMessageHost.current!.captureOwner();
      return {
        signal: controller.signal,
        isCurrent: () => owner.isCurrent(),
        onDispatched: vi.fn(),
        onAdmitted: vi.fn(),
      } satisfies McpAppPromptSubmission;
    }

    it('runs host preparation and passes the real receipt without waiting for the turn or touching the draft', async () => {
      const turn = deferred<void>();
      const prepareSubmit = vi.fn(async () => ({
        prompt: 'prepared analysis',
      }));
      const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
      mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
        options.onAdmissionStarted();
        options.beforeDispatch?.('client-1');
        options.onAdmitted({ promptId: 'accepted-app-prompt' });
        return turn.promise;
      });
      renderApp({ prepareSubmit, onSubmitBefore });
      await flush();
      const controller = new AbortController();
      const request = submission(controller);
      let result!: Promise<unknown>;
      act(() => {
        result = mcpAppMessageHost.current!.submit(
          'Analyze selected failures',
          request,
        );
      });
      await flush();

      expect(prepareSubmit).toHaveBeenCalledWith({
        sessionId: 'session-1',
        prompt: 'Analyze selected failures',
        inputAnnotations: [],
        source: 'mcp-app',
      });
      expect(onSubmitBefore).toHaveBeenCalledWith({
        sessionId: 'session-1',
        prompt: 'prepared analysis',
        source: 'mcp-app',
      });
      expect(request.onDispatched).toHaveBeenCalledOnce();
      expect(request.onAdmitted).toHaveBeenCalledWith({
        promptId: 'accepted-app-prompt',
      });
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        'prepared analysis',
        expect.objectContaining({
          optimisticUserMessage: undefined,
          source: 'mcp-app',
        }),
      );
      const options = mockSessionActions.sendPrompt.mock.calls[0][1];
      expect(options).not.toHaveProperty('submittedPrompt');
      expect(options).not.toHaveProperty('humanInput');
      expect(testState.prompt).toBe('hello');
      expect(editorClear).not.toHaveBeenCalled();
      expect(editorCommit).not.toHaveBeenCalled();
      expect(mockFollowup.clear).not.toHaveBeenCalled();
      controller.abort();
      expect(mockSessionActions.cancel).not.toHaveBeenCalled();
      await act(async () => {
        turn.resolve();
        await result;
      });
    });

    it.each([
      'abort',
      'owner',
      'recovery',
      'client',
      'session',
      'workspace',
      'write-block',
    ] as const)(
      'does not dispatch after %s invalidates an asynchronous preparation',
      async (change) => {
        const prepared = deferred<void>();
        const prepareSubmit = vi.fn(() => prepared.promise);
        const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
        const { rerender } = renderApp({ prepareSubmit, onSubmitBefore });
        await flush();
        const controller = new AbortController();
        const request = submission(controller);
        let result!: Promise<unknown>;
        act(() => {
          result = mcpAppMessageHost.current!.submit(
            'Analyze failures',
            request,
          );
        });
        expect(prepareSubmit).toHaveBeenCalledOnce();
        act(() => {
          if (change === 'abort') controller.abort();
          if (change === 'owner') testState.ownerVersion += 1;
          if (change === 'recovery') testState.recoveryVersion += 1;
          if (change === 'client') mockConnection.clientId = 'client-2';
          if (change === 'session') mockConnection.sessionId = 'session-2';
          if (change === 'workspace')
            mockConnection.workspaceCwd = '/tmp/other';
          if (change === 'write-block') mockConnection.loadingTranscript = true;
          rerender({ prepareSubmit, onSubmitBefore });
        });
        if (change === 'write-block') {
          act(() => {
            mockConnection.loadingTranscript = false;
            rerender({ prepareSubmit, onSubmitBefore });
          });
        }
        await act(async () => {
          prepared.resolve();
          await result;
        });

        expect(onSubmitBefore).not.toHaveBeenCalled();
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(request.onDispatched).not.toHaveBeenCalled();
        expect(request.onAdmitted).not.toHaveBeenCalled();
        expect(editorClear).not.toHaveBeenCalled();
        expect(editorCommit).not.toHaveBeenCalled();
        expect(mockFollowup.clear).not.toHaveBeenCalled();
      },
    );

    it.each(['abort', 'recovery', 'client'] as const)(
      'checks %s again at the final transport boundary',
      async (change) => {
        const ready = deferred<void>();
        const daemonDispatch = vi.fn();
        mockSessionActions.sendPrompt.mockImplementationOnce(
          async (_text, options) => {
            await ready.promise;
            options.onAdmissionStarted();
            options.beforeDispatch?.('client-1');
            daemonDispatch();
          },
        );
        const { rerender } = renderApp();
        await flush();
        const controller = new AbortController();
        const request = submission(controller);
        let result!: Promise<unknown>;
        act(() => {
          result = mcpAppMessageHost.current!.submit(
            'Analyze failures',
            request,
          );
        });
        await flush();
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
        act(() => {
          if (change === 'abort') controller.abort();
          if (change === 'recovery') testState.recoveryVersion += 1;
          if (change === 'client') mockConnection.clientId = 'client-2';
          rerender();
        });
        await act(async () => {
          ready.resolve();
          await expect(result).rejects.toMatchObject({ name: 'AbortError' });
        });
        expect(daemonDispatch).not.toHaveBeenCalled();
        expect(request.onDispatched).not.toHaveBeenCalled();
        expect(
          sessionCatalogController.promptAdmissionUncertain,
        ).not.toHaveBeenCalled();
      },
    );

    it.each(['prepareSubmit', 'onSubmitBefore'] as const)(
      'propagates %s rejection without dispatching or restoring App text into the draft',
      async (hook) => {
        const rejected = vi.fn().mockRejectedValue(new Error('Host refused'));
        renderApp({ [hook]: rejected, onToast: vi.fn() });
        await flush();
        const request = submission();
        await act(async () => {
          await expect(
            mcpAppMessageHost.current!.submit('Analyze failures', request),
          ).rejects.toThrow('Host refused');
        });
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(request.onDispatched).not.toHaveBeenCalled();
        expect(request.onAdmitted).not.toHaveBeenCalled();
        expect(testState.prompt).toBe('hello');
        expect(editorClear).not.toHaveBeenCalled();
        expect(editorCommit).not.toHaveBeenCalled();
        expect(mockFollowup.clear).not.toHaveBeenCalled();
      },
    );

    describe.each(['initial', 'retry'] as const)(
      '%s SDK dispatch',
      (attempt) => {
        it.each(['sdk-client', 'rpc-cancel', 'owner-recovery'] as const)(
          'refuses transport after %s changes beyond the admission-start notification',
          async (change) => {
            const ready = deferred<void>();
            const daemonDispatch = vi.fn();
            let dispatchClientId: string | undefined = 'client-1';
            mockSessionActions.sendPrompt.mockImplementationOnce(
              async (_text, options) => {
                options.onAdmissionStarted();
                if (attempt === 'retry') {
                  options.beforeDispatch(dispatchClientId);
                  daemonDispatch();
                }
                await ready.promise;
                options.beforeDispatch(dispatchClientId);
                daemonDispatch();
                options.onAdmitted({ promptId: 'must-not-be-admitted' });
              },
            );
            const { rerender } = renderApp();
            await flush();
            const controller = new AbortController();
            const request = submission(controller);
            let result!: Promise<unknown>;
            act(() => {
              result = mcpAppMessageHost.current!.submit(
                'Analyze failures',
                request,
              );
            });
            await flush();
            const sentAttempts = attempt === 'retry' ? 1 : 0;
            expect(request.onDispatched).toHaveBeenCalledTimes(sentAttempts);
            expect(daemonDispatch).toHaveBeenCalledTimes(sentAttempts);
            act(() => {
              if (change === 'sdk-client')
                dispatchClientId = 'client-recovered';
              if (change === 'rpc-cancel') controller.abort();
              if (change === 'owner-recovery') testState.recoveryVersion += 1;
              rerender();
            });
            expect(mockConnection.clientId).toBe('client-1');
            await act(async () => {
              ready.resolve();
              await expect(result).rejects.toMatchObject({
                name: 'AbortError',
              });
            });
            expect(daemonDispatch).toHaveBeenCalledTimes(sentAttempts);
            expect(request.onAdmitted).not.toHaveBeenCalled();
            expect(
              sessionCatalogController.promptAdmissionUncertain,
            ).not.toHaveBeenCalled();
            expect(testState.prompt).toBe('hello');
          },
        );
      },
    );

    it('permits each SDK dispatch with the same live client and notifies each actual attempt', async () => {
      const daemonDispatch = vi.fn();
      mockSessionActions.sendPrompt.mockImplementationOnce(
        async (_text, options) => {
          options.onAdmissionStarted();
          options.beforeDispatch('client-1');
          daemonDispatch();
          await Promise.resolve();
          options.beforeDispatch('client-1');
          daemonDispatch();
          options.onAdmitted({ promptId: 'accepted-retry' });
        },
      );
      renderApp();
      await flush();
      const request = submission();
      await act(async () => {
        await mcpAppMessageHost.current!.submit('Analyze failures', request);
      });
      expect(daemonDispatch).toHaveBeenCalledTimes(2);
      expect(request.onDispatched).toHaveBeenCalledTimes(2);
      expect(request.onAdmitted).toHaveBeenCalledWith({
        promptId: 'accepted-retry',
      });
    });

    it.each(['streaming', 'active', 'goal', 'queued'] as const)(
      'refuses a known %s session without enqueuing the App text',
      async (busy) => {
        if (busy === 'streaming') testState.streamingState = 'responding';
        if (busy === 'active') testState.sessionHasActivePrompt = true;
        if (busy === 'goal') mockConnection.goalState = activeGoalSnapshot();
        if (busy === 'queued')
          testState.queuedPrompts = [{ id: 1, text: 'follow up' }];
        const prepareSubmit = vi.fn();
        renderApp({ prepareSubmit });
        await flush();
        await expect(
          mcpAppMessageHost.current!.submit('Analyze failures', submission()),
        ).rejects.toThrow();
        expect(prepareSubmit).not.toHaveBeenCalled();
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(rawEnqueuePrompt).not.toHaveBeenCalled();
        expect(testState.prompt).toBe('hello');
      },
    );

    it('refuses App text while shell commands are draining', async () => {
      const running = deferred<void>();
      mockSessionActions.sendShellCommand.mockReturnValueOnce(running.promise);
      const { rerender } = renderApp();
      await flush();
      act(() => {
        testState.streamingState = 'responding';
        rerender();
      });
      await act(async () => {
        testState.latestChatEditorProps!.onSubmit('!first');
        testState.latestChatEditorProps!.onSubmit('!second');
      });
      act(() => {
        testState.streamingState = 'idle';
        rerender();
      });
      await flush();
      expect(mockSessionActions.sendShellCommand).toHaveBeenCalledOnce();
      await expect(
        mcpAppMessageHost.current!.submit('App parameters', submission()),
      ).rejects.toThrow();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      await act(async () => {
        running.resolve();
      });
      await flush();
      expect(mockSessionActions.sendShellCommand).toHaveBeenNthCalledWith(
        2,
        'second',
      );
    });

    it('leaves dispatch without a receipt distinguishable from admission', async () => {
      mockSessionActions.sendPrompt.mockImplementationOnce(
        async (_text, options) => {
          options.onAdmissionStarted();
          options.beforeDispatch?.('client-1');
          throw new TypeError('Lost response');
        },
      );
      renderApp();
      await flush();
      const request = submission();
      await act(async () => {
        await expect(
          mcpAppMessageHost.current!.submit('Analyze failures', request),
        ).rejects.toThrow('Lost response');
      });
      expect(request.onDispatched).toHaveBeenCalledOnce();
      expect(request.onAdmitted).not.toHaveBeenCalled();
      expect(
        sessionCatalogController.promptAdmissionUncertain,
      ).toHaveBeenCalledWith('/tmp/project');
      expect(testState.prompt).toBe('hello');
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });

    it('does not take an accepted App prompt back into an empty composer on cancellation', async () => {
      const turn = deferred<void>();
      mockSessionActions.sendPrompt.mockImplementationOnce((text, options) => {
        testState.blocks = [{ id: 'app-user', kind: 'user', text }];
        options.onAdmissionStarted();
        options.beforeDispatch?.('client-1');
        options.onAdmitted({ promptId: 'app-prompt' });
        return turn.promise;
      });
      mockSessionActions.cancel.mockImplementationOnce(async () =>
        turn.resolve(),
      );
      testState.prompt = '';
      renderApp();
      await flush();
      let result!: Promise<unknown>;
      act(() => {
        result = mcpAppMessageHost.current!.submit(
          'Analyze failures',
          submission(),
        );
      });
      await flush();
      await act(async () => {
        testState.latestChatEditorProps!.onCancel!();
        await result;
        for (const listener of testState.promptSettledListeners) {
          listener({
            sessionId: 'session-1',
            promptId: 'app-prompt',
            outcome: 'cancelled',
            originatorClientId: 'client-1',
          });
        }
      });
      await flush();
      expect(testState.prompt).toBe('');
      expect(mockSessionActions.getRewindSnapshots).not.toHaveBeenCalled();
      expect(mockSessionActions.rewindSession).not.toHaveBeenCalled();
    });

    it.each(['working_directory_missing', 'working_directory_compromised'])(
      'refuses App messages in a session with %s',
      async (errorCode) => {
        const prepareSubmit = vi.fn();
        mockConnection.standaloneSession = { errorCode };
        renderApp({ prepareSubmit });
        await flush();
        await expect(
          mcpAppMessageHost.current!.submit('Analyze failures', submission()),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(prepareSubmit).not.toHaveBeenCalled();
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      },
    );

    it.each(['veto', 'rejected'])(
      'preserves the earlier composer retry after an App request is %s',
      async (reason) => {
        mockSessionActions.sendPrompt.mockImplementationOnce(
          async (text, options) => {
            testState.blocks = [{ id: 'composer-user', kind: 'user', text }];
            options.onAdmissionStarted();
            options.onAdmitted({ promptId: 'composer-prompt' });
          },
        );
        const { rerender } = renderApp();
        await flush();
        const files = [
          {
            name: 'failure.log',
            media_type: 'text/plain',
            text: 'original evidence',
          },
        ];
        await act(async () => {
          testState.latestChatEditorProps!.onSubmit(
            'original composer text',
            undefined,
            files,
          );
        });
        await flush();
        act(() => {
          testState.blocks = [
            ...testState.blocks,
            {
              id: 'composer-error',
              kind: 'error',
              source: 'turn_error',
              message: 'Network error',
            },
          ];
          rerender();
        });
        await flush();
        mockSessionActions.sendPrompt.mockImplementationOnce(
          async (_text, options) => {
            options.onAdmissionStarted();
            if (reason === 'veto')
              throw new PromptDispatchCancelledError('Source changed');
            options.beforeDispatch('client-1');
            throw new DaemonHttpError(403, {}, 'Denied');
          },
        );
        await act(async () => {
          await expect(
            mcpAppMessageHost.current!.submit('App analysis', submission()),
          ).rejects.toThrow();
        });
        expect(
          sessionCatalogController.promptAdmissionUncertain,
        ).not.toHaveBeenCalled();
        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }),
          );
        });
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(3);
        expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
          'original composer text',
          expect.objectContaining({ files, retry: true }),
        );
      },
    );

    it('does not retry an earlier composer prompt for a later App turn error', async () => {
      mockSessionActions.sendPrompt.mockImplementation(
        async (text, options) => {
          testState.blocks = [
            ...testState.blocks,
            { id: `user-${text}`, kind: 'user', text },
          ];
          options.onAdmissionStarted();
          options.beforeDispatch?.('client-1');
          options.onAdmitted({ promptId: `prompt-${text}` });
        },
      );
      const { container, rerender } = renderApp();
      await flush();
      await clickSubmit(container);
      await flush();
      testState.prompt = 'unfinished draft';
      await act(async () => {
        await mcpAppMessageHost.current!.submit(
          'Analyze failures',
          submission(),
        );
      });
      act(() => {
        testState.blocks = [
          ...testState.blocks,
          {
            kind: 'error',
            source: 'turn_error',
            id: 'app-error',
            message: 'Network error',
          },
        ];
        rerender();
      });
      await flush();
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }),
        );
      });
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
      expect(testState.prompt).toBe('unfinished draft');
    });
  });

  it('gates direct submissions and dispatches compatible submit events', async () => {
    const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
    const onSessionChange = vi.fn();
    const { container } = renderApp({ onSubmitBefore, onSessionChange });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(onSubmitBefore).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
    });
    expect(mockFollowup.clear).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({ retry: undefined }),
    );
    expect(
      mockSessionActions.sendPrompt.mock.calls.at(-1)?.[1],
    ).not.toHaveProperty('beforeDispatch');
    expect(
      mockSessionActions.sendPrompt.mock.calls.at(-1)?.[1],
    ).not.toHaveProperty('source');
    expect(editorCommit).toHaveBeenCalledTimes(1);
    expect(editorClear).not.toHaveBeenCalled();
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'submit',
      sessionId: 'session-1',
      prompt: 'hello',
      queued: false,
    });
    const promptOptions = mockSessionActions.sendPrompt.mock.calls.at(
      -1,
    )?.[1] as { onAdmitted?: () => void } | undefined;
    act(() => promptOptions?.onAdmitted?.());
    expect(sessionCatalogController.promptAdmitted).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
    );
  });

  it('prepares direct transport before the submit gate and session event', async () => {
    const order: string[] = [];
    const inputAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 8,
        text: 'resolved',
        reference: { id: 'resolved', kind: 'file' },
      },
    ];
    const prepareSubmit = vi.fn(async () => {
      order.push('prepare');
      return { prompt: 'resolved', inputAnnotations };
    });
    const onSubmitBefore = vi.fn(async ({ prompt }: { prompt: string }) => {
      order.push(`gate:${prompt}`);
    });
    mockSessionActions.sendPrompt.mockImplementationOnce(
      async (prompt: string) => {
        order.push(`transport:${prompt}`);
      },
    );
    const onSessionChange = vi.fn();
    const { container } = renderApp({
      prepareSubmit,
      onSubmitBefore,
      onSessionChange,
    });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
      inputAnnotations: [],
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'resolved',
      expect.objectContaining({ inputAnnotations, submittedPrompt: 'hello' }),
    );
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'submit',
      sessionId: 'session-1',
      prompt: 'resolved',
      queued: false,
    });
    expect(order).toEqual(['prepare', 'gate:resolved', 'transport:resolved']);
  });

  // #9911: a rejected preflight cancels the submission, and used to do it with
  // nothing but a console warning. Hosts put user-facing text in these errors —
  // the VS Code companion throws localized rewind failures here — so a silent
  // cancel leaves the user in front of a composer that appeared to do nothing.
  it('surfaces a rejected preparation instead of cancelling silently', async () => {
    const prepareSubmit = vi
      .fn()
      .mockRejectedValue(
        new Error('The original message can no longer be edited.'),
      );
    const onToast = vi.fn();
    const { container } = renderApp({ prepareSubmit, onToast });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'The original message can no longer be edited.',
    );
  });

  // #9911 queued half: while the assistant is still responding, a rejected
  // preflight cancels the queued submission. The immediate-path witness above
  // never sets `streamingState`, so this branch and its `submissionSessionIsCurrent`
  // guard would otherwise ship unwitnessed — a silent cancel for the exact
  // mid-turn edit the companion's rewind failure hits.
  it('surfaces a queued preparation rejection instead of cancelling silently', async () => {
    const prepareSubmit = vi
      .fn()
      .mockRejectedValue(
        new Error('The original message can no longer be edited.'),
      );
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ prepareSubmit, onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ prepareSubmit, onToast });
    });

    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'The original message can no longer be edited.',
    );
  });

  // #11432: a daemon teardown rejects the preflight with an AbortError, which
  // is a cancellation rather than a failure. reportError suppresses aborts, so
  // no toast should surface — unlike a real (localized) rejection above.
  it('stays silent when preparation rejects with an AbortError', async () => {
    const abortError = new Error('cancelled');
    abortError.name = 'AbortError';
    const prepareSubmit = vi.fn().mockRejectedValue(abortError);
    const onToast = vi.fn();
    const { container } = renderApp({ prepareSubmit, onToast });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('stays silent when a queued preparation rejects with an AbortError', async () => {
    const abortError = new Error('cancelled');
    abortError.name = 'AbortError';
    const prepareSubmit = vi.fn().mockRejectedValue(abortError);
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ prepareSubmit, onToast });
    await flush();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ prepareSubmit, onToast });
    });

    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('keeps the draft when preparation removes all prompt content', async () => {
    const prepareSubmit = vi.fn().mockResolvedValue({
      prompt: '',
      inputAnnotations: [],
    });
    const { container } = renderApp({ prepareSubmit });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
  });

  it('keeps the original payload when preparation resolves without a result', async () => {
    const prepareSubmit = vi.fn().mockResolvedValue(undefined);
    const inputAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 5,
        text: 'hello',
        reference: { id: 'file:hello', kind: 'file', value: 'hello' },
      },
    ];
    testState.inputAnnotations = inputAnnotations;
    const { container } = renderApp({ prepareSubmit });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: 'hello',
      inputAnnotations,
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({ inputAnnotations }),
    );
  });

  it('inherits the original annotations when preparation returns only a prompt', async () => {
    const prepareSubmit = vi.fn().mockResolvedValue({ prompt: 'rewritten' });
    const inputAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 5,
        text: 'hello',
        reference: { id: 'file:hello', kind: 'file', value: 'hello' },
      },
    ];
    testState.inputAnnotations = inputAnnotations;
    const { container } = renderApp({ prepareSubmit });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'rewritten',
      expect.objectContaining({ inputAnnotations }),
    );
  });

  it('cancels a direct submission when the session owner changes while preparing', async () => {
    // No session yet: without the post-prepare staleness check the stale
    // submit would run the host gate and allocate a session before the
    // later guards run.
    mockConnection.sessionId = undefined;
    let finishPrepare: (() => void) | undefined;
    const prepareSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishPrepare = resolve;
        }),
    );
    const onSubmitBefore = vi.fn().mockResolvedValue(undefined);
    const { container, rerender } = renderApp({
      prepareSubmit,
      onSubmitBefore,
    });
    await flush();

    await clickSubmit(container);
    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.workspaceCwd = '/tmp/project-2';
      testState.ownerVersion += 1;
      rerender({ prepareSubmit, onSubmitBefore });
    });
    await act(async () => {
      finishPrepare?.();
      await Promise.resolve();
    });

    expect(onSubmitBefore).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('keeps the draft when prepareSubmit rejects', async () => {
    const prepareSubmit = vi.fn().mockRejectedValue(new Error('host failed'));
    const { container } = renderApp({ prepareSubmit });
    await flush();

    await clickSubmit(container);
    await flush();

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('hello');
    expect(testState.latestChatEditorProps?.isPreparing).toBe(false);
  });

  it('classifies the retry payload from the prepared prompt, not the raw text', async () => {
    const preparedAnnotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 8,
        text: 'prepared',
        reference: { id: 'prepared', kind: 'file' },
      },
    ];
    const prepareSubmit = vi.fn().mockResolvedValue({
      prompt: 'fix the CI pipeline',
      inputAnnotations: preparedAnnotations,
    });
    const { container, rerender } = renderApp({ prepareSubmit });
    await flush();

    testState.prompt = '/fix-ci';
    await clickSubmit(container);

    expect(prepareSubmit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: '/fix-ci',
      inputAnnotations: [],
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'fix the CI pipeline',
      expect.objectContaining({ retry: undefined }),
    );

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-rewritten',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      rerender({ prepareSubmit });
    });

    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
      await Promise.resolve();
    });

    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'fix the CI pipeline',
      expect.objectContaining({
        optimisticUserMessage: false,
        retry: true,
        inputAnnotations: preparedAnnotations,
      }),
    );
  });

  it('disarms retry state when preparation turns the submit into a slash command', async () => {
    const prepareSubmit = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        prompt: '/compact foo',
        inputAnnotations: [],
      });
    const { container, rerender } = renderApp({ prepareSubmit });
    await flush();

    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'hello',
      expect.objectContaining({ retry: undefined }),
    );

    testState.prompt = 'world';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      '/compact foo',
      expect.objectContaining({ retry: undefined }),
    );

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-slash-prepared',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      rerender({ prepareSubmit });
    });

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
  });

  it('keeps attachment retry state disarmed after a slash-prepared submit', async () => {
    const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];
    const files = [{ name: 'app.log', media_type: 'text/plain', text: 'log' }];
    const prepareSubmit = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        prompt: '/compact foo',
        inputAnnotations: [],
      });
    const { container, rerender } = renderApp({ prepareSubmit });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        images,
        files,
        editorCommit,
      );
    });
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      'hello',
      expect.objectContaining({ images, files, retry: undefined }),
    );

    testState.prompt = 'world';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      '/compact foo',
      expect.objectContaining({ retry: undefined }),
    );

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-slash-prepared-attachments',
          errorKind: 'model_stream_interrupted',
          text: 'terminated',
        },
      ];
      rerender({ prepareSubmit });
    });

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
  });

  it('keeps a stashed turn-error retry disarmed after a slash-prepared submit', async () => {
    const retrySend = deferred<void>();
    const prepareSubmit = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        prompt: '/compact foo',
        inputAnnotations: [],
      });
    mockSessionActions.sendPrompt
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(retrySend.promise)
      .mockResolvedValueOnce(undefined);
    const { container, rerender } = renderApp({ prepareSubmit });
    await flush();

    await clickSubmit(container);
    await flush();

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
      ];
      rerender({ prepareSubmit });
    });
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry"]')
        ?.click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
    });
    const retryOptions = mockSessionActions.sendPrompt.mock.calls[1]?.[1];
    act(() => {
      retryOptions?.onAdmissionStarted?.();
      retryOptions?.onAdmitted?.();
    });
    await act(async () => {
      retrySend.reject(
        Object.assign(new Error('retried turn failed'), {
          _daemonTurnError: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();

    testState.prompt = 'world';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenLastCalledWith(
      '/compact foo',
      expect.objectContaining({ retry: undefined }),
    );

    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-1',
          promptId: 'prompt-1',
        },
        {
          kind: 'error',
          source: 'turn_error',
          id: 'turn-error-2',
          promptId: 'prompt-2',
        },
      ];
      rerender({ prepareSubmit });
    });
    await flush();

    expect(container.querySelector('[data-testid="retry"]')).toBeNull();
  });

  it('does not attribute prompt admission when the active owner is unknown', async () => {
    mockConnection.workspaceCwd = undefined;
    const { container } = renderApp();
    await flush();

    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    const promptOptions = mockSessionActions.sendPrompt.mock.calls.at(
      -1,
    )?.[1] as { onAdmitted?: () => void } | undefined;
    act(() => promptOptions?.onAdmitted?.());

    expect(sessionCatalogController.promptAdmitted).not.toHaveBeenCalled();
  });

  it('dispatches direct and queued submit events for image-only prompts', async () => {
    const onSessionChange = vi.fn();
    const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];
    const { rerender } = renderApp({ onSessionChange });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('', images);
    });
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '',
      expect.objectContaining({ images }),
    );
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'submit',
      sessionId: 'session-1',
      prompt: '',
      queued: false,
    });

    onSessionChange.mockClear();
    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('', images);
    });
    expect(rawEnqueuePrompt).toHaveBeenCalledWith(
      '',
      images,
      undefined,
      undefined,
      undefined,
      undefined,
      '',
    );
    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'submit',
      sessionId: 'session-1',
      prompt: '',
      queued: true,
    });
  });
});
