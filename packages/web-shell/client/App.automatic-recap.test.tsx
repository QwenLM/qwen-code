// @vitest-environment jsdom
import {
  mockConnection,
  mockFollowup,
  mockSessionActions,
  mockWorkspace,
  mockStore,
  qualifiedSetWorkspaceSetting,
  qualifiedUnsetWorkspaceSetting,
  qualifiedWorkspaceSettings,
  settingsSetValue,
  settingsUnsetValue,
  testState,
  rawEnqueuePrompt,
  mentionApiSpy,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  visibleRecapTexts,
  recapSetting,
  mockRecapAwayCycle,
  triggerAutoRecap,
  makePendingPermissionBlock,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import * as tasks from './hooks/useSubSessionTasks';
import { statusMessages } from './components/status-actions/messages';

const projectHooksApproval = vi.hoisted(() => ({ active: false }));
vi.mock('./components/ProjectHooksApprovalCard.js', async () => {
  const React = await import('react');
  return {
    ProjectHooksApprovalCard: ({
      onActiveChange,
    }: {
      onActiveChange?: (active: boolean) => void;
    }) => {
      const active = projectHooksApproval.active;
      React.useEffect(() => {
        onActiveChange?.(active);
        return () => {
          if (active) onActiveChange?.(false);
        };
      }, [active, onActiveChange]);
      return null;
    },
  };
});

function getAutoRecap(container: HTMLElement) {
  return container.querySelector('[data-web-shell-automatic-recap]');
}

describe('App automatic recap', () => {
  it('does not request an automatic recap without the advertised capability', async () => {
    const { container } = await triggerAutoRecap({ supported: false });
    expect(getAutoRecap(container)).toBeNull();
  });

  it('shows an automatic recap when the session remains active', async () => {
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Current session recap' });
      await recap.promise;
    });

    expect(getAutoRecap(container)?.textContent).toContain(
      'Current session recap',
    );
    expect(visibleRecapTexts()).toEqual([]);
  });

  it.each(['', ' '])(
    'respects the existing draft %j when an inline suggestion matches the recap',
    async (draft) => {
      mockFollowup.inline = 'Run tests';
      const { recap, container } = await triggerAutoRecap({ draft });
      await act(async () => {
        recap.resolve({ sessionId: 'session-1', recap: 'Run tests' });
        await recap.promise;
      });
      const hint = getAutoRecap(container);
      if (draft) {
        expect(hint?.textContent).toContain('Run tests');
        expect(hint?.textContent).not.toContain('Next step');
      } else {
        expect(hint?.textContent).toBe('Next step in composer');
        act(() => hint?.querySelector('button')?.click());
        expect(getAutoRecap(container)).toBeNull();
      }
    },
  );

  it('dismisses the inline cue when typing a draft', async () => {
    mockFollowup.inline = 'Run tests';
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Run tests' });
      await recap.promise;
    });
    expect(getAutoRecap(container)?.textContent).toBe('Next step in composer');

    act(() => testState.latestChatEditorProps?.onInputTextChange?.('draft'));
    expect(getAutoRecap(container)).toBeNull();

    act(() => testState.latestChatEditorProps?.onInputTextChange?.(''));
    expect(getAutoRecap(container)).toBeNull();
    expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(1);
  });

  it('keeps the inline cue alongside task actions and hides the ranked list', async () => {
    const original = tasks.useEnvironmentSubSessions;
    const spy = vi
      .spyOn(tasks, 'useEnvironmentSubSessions')
      .mockImplementation((deps) => ({
        ...original(deps),
        currentTasks: [
          {
            kind: 'session',
            id: 'one',
            sessionId: 'child',
            workspaceCwd: '/tmp/project',
            label: 'child',
            status: 'completed',
            startTime: Date.now(),
            endTime: Date.now(),
            runtimeMs: 0,
            byPerson: false,
          },
        ],
      }));
    try {
      const { prompt, draft, dismiss } = statusMessages.en;
      mockFollowup.inline = prompt;
      mockFollowup.followupSuggestions = [prompt, 'Other'];
      const { recap, container } = await triggerAutoRecap();
      await act(async () => {
        recap.resolve({ sessionId: 'session-1', recap: prompt });
        await recap.promise;
      });
      expect(container.textContent).toContain(draft);
      expect(container.textContent).not.toContain('Other');
      expect(getAutoRecap(container)?.textContent).toBe(
        'Next step in composer',
      );
      act(() =>
        container
          .querySelector<HTMLButtonElement>(`[aria-label="${dismiss}"]`)!
          .click(),
      );
      expect(container.textContent).toContain('Other');
      expect(getAutoRecap(container)?.textContent).toBe(
        'Next step in composer',
      );
      expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it('switches the recap cue to the reply list when dismissing task actions reveals a matching alternative', async () => {
    const original = tasks.useEnvironmentSubSessions;
    const spy = vi
      .spyOn(tasks, 'useEnvironmentSubSessions')
      .mockImplementation((deps) => ({
        ...original(deps),
        currentTasks: [
          {
            kind: 'session',
            id: 'one',
            sessionId: 'child',
            workspaceCwd: '/tmp/project',
            label: 'child',
            status: 'completed',
            startTime: Date.now(),
            endTime: Date.now(),
            runtimeMs: 0,
            byPerson: false,
          },
        ],
      }));
    try {
      const { prompt, draft, dismiss } = statusMessages.en;
      mockFollowup.inline = prompt;
      mockFollowup.followupSuggestions = [prompt, 'Other'];
      const { recap, container } = await triggerAutoRecap();
      await act(async () => {
        recap.resolve({ sessionId: 'session-1', recap: 'Other' });
        await recap.promise;
      });
      expect(container.textContent).toContain(draft);
      expect(
        container.querySelector('[data-web-shell-followup-chip]'),
      ).toBeNull();
      expect(getAutoRecap(container)?.textContent).toContain('Other');
      expect(container.textContent).toContain('Next step in composer');
      act(() =>
        container
          .querySelector<HTMLButtonElement>(`[aria-label="${dismiss}"]`)!
          .click(),
      );
      expect(
        container.querySelector('[data-web-shell-followup-chip]')?.textContent,
      ).toBe('Other');
      expect(getAutoRecap(container)?.textContent).toBe(
        'Next steps below reply',
      );
      expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it('tracks ready suggestions without a second recap request', async () => {
    mockFollowup.inline = 'Run tests';
    mockFollowup.followupSuggestions = ['Run tests', 'Review changes'];
    const { recap, container, rerender } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Run tests' });
      await recap.promise;
    });
    expect(getAutoRecap(container)?.textContent).toBe('Next step in composer');
    mockFollowup.inline = null;
    mockFollowup.followupSuggestions = [];
    rerender();
    expect(getAutoRecap(container)?.textContent).toContain('Run tests');
    expect(getAutoRecap(container)?.textContent).not.toContain('Next steps');
    expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(1);
  });

  it('keeps the primary chip until the inline ghost is visible and keeps dismiss wired on tailDisabled', async () => {
    mockFollowup.followupSuggestions = ['Run tests', 'Review changes'];
    mockFollowup.inline = null;
    const { container, rerender } = renderApp();
    await flush();
    const chipTexts = () =>
      [...container.querySelectorAll('[data-web-shell-followup-chip]')].map(
        (chip) => chip.textContent,
      );
    const props = () => testState.latestChatEditorProps!;
    expect(chipTexts()).toEqual(['Run tests', 'Review changes']);
    mockFollowup.inline = 'Run tests';
    rerender();
    expect(chipTexts()).toEqual(['Review changes']);
    expect(props().onDismissFollowup).toBeTypeOf('function');
    act(() => props().onSubmitBlockedChange?.(true));
    expect(props().onDismissFollowup).toBeTypeOf('function');
    act(() => props().onSubmitBlockedChange?.(false));
    expect(props().onDismissFollowup).toBeTypeOf('function');
    act(() => props().onShellModeChange?.(true));
    expect(chipTexts()).toEqual([]);
    expect(props().followupState).toBeUndefined();
    act(() => props().onShellModeChange?.(false));
    expect(chipTexts()).toEqual(['Review changes']);
    act(() => props().onToggleShortcuts?.());
    expect(props().disabled).toBe(true);
    expect(chipTexts()).toEqual(['Run tests', 'Review changes']);
  });

  it('dedupes recap against the hidden primary on a matching non-empty prefix', async () => {
    mockFollowup.inline = 'Run tests';
    mockFollowup.followupSuggestions = ['Run tests', 'Review changes'];
    const { recap, container } = await triggerAutoRecap({ draft: 'Run' });
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Run tests' });
      await recap.promise;
    });
    expect(getAutoRecap(container)?.textContent).toBe('Next step in composer');
    act(() => testState.latestChatEditorProps?.onFollowupCursorChange?.(false));
    expect(getAutoRecap(container)?.textContent).toBe('Next steps below reply');
    act(() => testState.latestChatEditorProps?.onFollowupCursorChange?.(true));
    expect(getAutoRecap(container)?.textContent).toBe('Next step in composer');
    act(() => testState.latestChatEditorProps?.onShellModeChange?.(true));
    expect(getAutoRecap(container)?.textContent).toContain('Run tests');
    expect(getAutoRecap(container)?.textContent).not.toContain('Next step');
    act(() => testState.latestChatEditorProps?.onShellModeChange?.(false));
    expect(getAutoRecap(container)?.textContent).toBe('Next step in composer');
  });

  it('leaves manual recap available when automatic recap is off', async () => {
    const { recap, container } = await triggerAutoRecap({ enabled: false });
    expect(getAutoRecap(container)).toBeNull();

    testState.prompt = '/recap';
    await clickSubmit(container);
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Manual recap' });
      await recap.promise;
    });
    expect(visibleRecapTexts()).toEqual(['Manual recap']);
    expect(getAutoRecap(container)).toBeNull();
  });

  it('applies automatic recap setting changes in the current session', async () => {
    const { recap, container, rerender, returnFromAway } =
      await triggerAutoRecap({
        enabled: false,
      });
    testState.settings = [recapSetting(true)];
    rerender();
    await flush();
    returnFromAway();
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Enabled recap' });
      await recap.promise;
    });
    expect(getAutoRecap(container)?.textContent).toContain('Enabled recap');

    testState.settings = [recapSetting(false)];
    rerender();
    await flush();
    expect(getAutoRecap(container)).toBeNull();
  });

  it('reads, writes, and resets the active workspace preference for automatic recap', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.capabilities.features = ['session_recap'];
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_qualified_rest_core', 'workspace_settings'],
      workspaces: [
        { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.settings = [recapSetting(true)];
    testState.blocks = [{}, {}, {}, {}];
    qualifiedWorkspaceSettings.mockResolvedValue({
      v: 1,
      settings: [recapSetting(false)],
    });
    const returnFromAway = mockRecapAwayCycle();
    const { container } = renderApp();
    await flush();
    expect(qualifiedWorkspaceSettings).toHaveBeenCalled();

    returnFromAway();
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();

    testState.prompt = '/settings';
    await clickSubmit(container);
    expect(testState.latestSettingsState?.settings).toContainEqual(
      recapSetting(false),
    );
    await act(async () => {
      await testState.latestSettingsState?.setValue(
        'workspace',
        'general.showSessionRecap',
        true,
      );
      qualifiedWorkspaceSettings.mockResolvedValue({
        v: 1,
        settings: [recapSetting(true)],
      });
      await testState.latestSettingsState?.reload();
    });
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'general.showSessionRecap',
      true,
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(testState.latestSettingsState?.settings).toContainEqual(
      recapSetting(true),
    );
    returnFromAway();
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();

    await testState.latestSettingsState?.unsetValue?.(
      'workspace',
      'general.showSessionRecap',
    );
    expect(qualifiedUnsetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'general.showSessionRecap',
    );
    expect(settingsUnsetValue).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'unsupported', userEnabled: true },
    { source: 'rejected', userEnabled: true },
    { source: 'untrusted', userEnabled: true },
    { source: 'rejected', userEnabled: undefined },
  ])(
    'keeps the user recap setting when workspace settings are $source (user: $userEnabled)',
    async ({ source, userEnabled }) => {
      mockConnection.workspaceCwd = '/work/secondary';
      mockConnection.capabilities.features = ['session_recap'];
      mockWorkspace.capabilities = {
        workspaceCwd: '/work/primary',
        features: [
          'workspace_qualified_rest_core',
          ...(source === 'unsupported' ? [] : ['workspace_settings']),
        ],
        workspaces: [
          { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
          {
            id: 'secondary',
            cwd: '/work/secondary',
            primary: false,
            trusted: source !== 'untrusted',
          },
        ],
      } as typeof mockWorkspace.capabilities;
      testState.settings = [
        {
          ...recapSetting(!userEnabled),
          values: {
            effective: !userEnabled,
            workspace: !userEnabled,
            user: userEnabled,
          },
        },
      ];
      testState.blocks = [{}, {}, {}, {}];
      qualifiedWorkspaceSettings.mockRejectedValue(new Error('Unavailable'));
      const returnFromAway = mockRecapAwayCycle();
      const { container } = renderApp();
      await flush();

      expect(qualifiedWorkspaceSettings).toHaveBeenCalledTimes(
        source === 'rejected' ? 1 : 0,
      );
      returnFromAway();
      expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(
        userEnabled ? 1 : 0,
      );
      testState.prompt = '/settings';
      await clickSubmit(container);
      const settingsState = testState.latestSettingsState!;
      expect(settingsState.settings).toContainEqual({
        ...recapSetting(userEnabled ?? false),
        values: { effective: userEnabled ?? false, user: userEnabled },
      });
      await expect(
        settingsState.setValue('workspace', 'general.showSessionRecap', true),
      ).rejects.toThrow();
      await expect(
        settingsState.unsetValue?.('workspace', 'general.showSessionRecap'),
      ).rejects.toThrow();
      expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
      expect(qualifiedUnsetWorkspaceSetting).not.toHaveBeenCalled();
      expect(settingsSetValue).not.toHaveBeenCalled();
      expect(settingsUnsetValue).not.toHaveBeenCalled();
      await settingsState.setValue('user', 'general.showSessionRecap', true);
      expect(settingsSetValue).toHaveBeenCalledWith(
        'user',
        'general.showSessionRecap',
        true,
      );
    },
  );

  it('uses the user recap preference in a standalone session', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['session_recap'];
    testState.settings = [
      {
        ...recapSetting(true),
        values: { effective: true, user: false, workspace: true },
      },
    ];
    testState.blocks = [{}, {}, {}, {}];
    const returnFromAway = mockRecapAwayCycle();
    const { container } = renderApp();
    await flush();

    returnFromAway();
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-settings"]',
        )
        ?.click();
    });
    await flush();
    expect(testState.latestSettingsState?.settings).toContainEqual({
      ...recapSetting(false),
      values: { effective: false, user: false },
    });
  });

  it('ignores a pending automatic recap after the setting is turned off and back on', async () => {
    const { recap, container, rerender } = await triggerAutoRecap();
    testState.settings = [recapSetting(false)];
    rerender();
    await flush();
    testState.settings = [recapSetting(true)];
    rerender();
    await flush();

    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Stale recap' });
      await recap.promise;
    });
    expect(getAutoRecap(container)).toBeNull();
  });

  it('closes the automatic recap using its dismiss button', async () => {
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    const close = getAutoRecap(container)?.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss recap"]',
    );
    expect(close).not.toBeNull();
    act(() => close?.click());
    expect(getAutoRecap(container)).toBeNull();
  });

  it('disables regeneration without hiding the card while session writes are blocked', async () => {
    const { recap, container, rerender } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    const regenerate = () =>
      getAutoRecap(container)?.querySelector<HTMLButtonElement>(
        'button[aria-label="Regenerate recap"]',
      );
    expect(regenerate()).not.toBeNull();
    mockConnection.loadingTranscript = true;
    try {
      rerender();
      await flush();
      expect(getAutoRecap(container)).not.toBeNull();
      expect(
        container.querySelector('button[aria-label="Copy"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('button[aria-label="Dismiss recap"]'),
      ).not.toBeNull();
      expect(regenerate()?.getAttribute('aria-disabled')).toBe('true');
      act(() => regenerate()?.click());
      expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(1);
    } finally {
      mockConnection.loadingTranscript = false;
    }
    rerender();
    await flush();
    expect(regenerate()?.getAttribute('aria-disabled')).toBeNull();
  });

  it('disables regeneration while an approval overlay owns the composer', async () => {
    const { recap, container, rerender } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    const regenerate = () =>
      getAutoRecap(container)?.querySelector<HTMLButtonElement>(
        'button[aria-label="Regenerate recap"]',
      );
    expect(regenerate()?.getAttribute('aria-disabled')).toBeNull();
    const previousBlocks = testState.blocks;
    testState.blocks = [...previousBlocks, makePendingPermissionBlock()];
    try {
      rerender();
      await flush();
      expect(getAutoRecap(container)).not.toBeNull();
      expect(regenerate()?.getAttribute('aria-disabled')).toBe('true');
      act(() => regenerate()?.click());
      expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(1);
    } finally {
      testState.blocks = previousBlocks;
    }
    rerender();
    await flush();
    expect(regenerate()?.getAttribute('aria-disabled')).toBeNull();
  });

  it('disables regeneration when the project hooks approval overlay is active', async () => {
    const { recap, container, rerender } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    const regenerate = () =>
      getAutoRecap(container)?.querySelector<HTMLButtonElement>(
        'button[aria-label="Regenerate recap"]',
      );
    expect(regenerate()?.getAttribute('aria-disabled')).toBeNull();
    projectHooksApproval.active = true;
    try {
      rerender();
      await flush();
      await flush();
      expect(getAutoRecap(container)).not.toBeNull();
      expect(regenerate()?.getAttribute('aria-disabled')).toBe('true');
      act(() => regenerate()?.click());
      expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(1);
    } finally {
      projectHooksApproval.active = false;
    }
    rerender();
    await flush();
    await flush();
    expect(regenerate()?.getAttribute('aria-disabled')).toBeNull();
  });

  it.each(['idle', 'responding'] as const)(
    'dismisses a displayed automatic recap when a message is submitted while %s',
    async (state) => {
      const { recap, container, rerender } = await triggerAutoRecap();
      await act(async () => {
        recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
        await recap.promise;
      });
      expect(getAutoRecap(container)).not.toBeNull();
      testState.streamingState = state;
      rerender();
      await flush();
      testState.prompt = 'Continue';
      await clickSubmit(container);
      if (state === 'idle') {
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
      } else {
        expect(rawEnqueuePrompt).toHaveBeenCalledOnce();
      }
      expect(getAutoRecap(container)).toBeNull();
    },
  );

  it('dismisses the automatic recap once a mid-message agent mention is accepted', async () => {
    mentionApiSpy.mockClear();
    const mention = deferred<{ recordId: string; runs: [] }>();
    mentionApiSpy.mockReturnValueOnce(mention.promise);
    const { recap, container, rerender } = await triggerAutoRecap();
    mockWorkspace.capabilities = {
      features: ['agent_collaboration_v1'],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => ({
      ok: true,
      json: async () =>
        String(input).includes('/agent/agents')
          ? {
              agents: [
                { id: 'a1', name: 'helper', enabled: true, status: 'idle' },
              ],
            }
          : { squads: [] },
    }));
    try {
      rerender();
      await flush();
      await act(async () => {
        recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
        await recap.promise;
      });
      testState.prompt = 'please ask @helper to review';
      await clickSubmit(container);
      await flush();
      expect(mentionApiSpy).toHaveBeenCalledOnce();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(getAutoRecap(container)).not.toBeNull();

      await act(async () => {
        mention.resolve({ recordId: '', runs: [] });
        await mention.promise;
      });
      expect(getAutoRecap(container)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prevents a pending automatic recap from appearing after submitting a message', async () => {
    const { recap, container } = await triggerAutoRecap();
    testState.prompt = 'Continue';
    await clickSubmit(container);
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Stale recap' });
      await recap.promise;
    });
    expect(getAutoRecap(container)).toBeNull();
  });

  it('discards an automatic recap after a new turn starts in the same session', async () => {
    const { recap, container } = await triggerAutoRecap();
    testState.blocks = [
      ...testState.blocks,
      { id: 'new-turn', kind: 'user', text: 'Start another turn' },
    ];

    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Previous turn recap' });
      await recap.promise;
    });

    expect(getAutoRecap(container)).toBeNull();
  });

  it('discards an automatic recap when the session becomes active without a new user block', async () => {
    const { recap, container, rerender } = await triggerAutoRecap();
    testState.streamingState = 'responding';
    rerender();
    await flush();

    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Previous turn recap' });
      await recap.promise;
    });

    expect(getAutoRecap(container)).toBeNull();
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
    expect(getAutoRecap(container)).toBeNull();
  });

  it('discards an automatic recap tagged for a different session', async () => {
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-2', recap: 'Stale recap' });
      await recap.promise;
    });

    expect(getAutoRecap(container)).toBeNull();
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
    expect(getAutoRecap(container)).toBeNull();
  });

  it('keeps an automatic recap when an existing-session switch fails', async () => {
    const { recap, container } = await triggerAutoRecap();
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

    expect(getAutoRecap(container)?.textContent).toContain(
      'Current session recap',
    );
  });

  it('discards an automatic recap after resuming a session by command', async () => {
    const { recap, container } = await triggerAutoRecap();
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
    expect(getAutoRecap(container)).toBeNull();
  });

  it('discards an automatic recap after clearing the screen', async () => {
    const { recap, container } = await triggerAutoRecap();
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
    expect(getAutoRecap(container)).toBeNull();
  });

  it('discards an automatic recap when the connection session id changes', async () => {
    const { recap, container, rerender } = await triggerAutoRecap();
    await act(async () => {
      mockConnection.sessionId = 'session-reconnected';
      rerender();
      recap.resolve({ sessionId: 'session-1', recap: 'Stale recap' });
      await recap.promise;
    });

    expect(getAutoRecap(container)).toBeNull();
  });

  it('keeps only the newest automatic recap across away cycles', async () => {
    const {
      recap: first,
      container,
      returnFromAway,
    } = await triggerAutoRecap();
    const second = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValueOnce(second.promise);
    await act(async () => {
      first.resolve({ sessionId: 'session-1', recap: 'First away recap' });
      await first.promise;
    });
    expect(getAutoRecap(container)?.textContent).toContain('First away recap');

    returnFromAway();
    expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({ sessionId: 'session-1', recap: 'Second away recap' });
      await second.promise;
    });

    expect(getAutoRecap(container)?.textContent).toContain('Second away recap');
    expect(container.textContent).not.toContain('First away recap');
  });

  it.each(['command', 'button'])(
    'replaces the automatic hint with a manual recap via %s',
    async (source) => {
      const { recap, container } = await triggerAutoRecap();
      await act(async () => {
        recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
        await recap.promise;
      });
      expect(getAutoRecap(container)?.textContent).toContain('Automatic recap');

      const manual = deferred<{ sessionId: string; recap: string | null }>();
      mockSessionActions.recapSession.mockReturnValueOnce(manual.promise);
      if (source === 'command') {
        testState.prompt = '/recap';
        await clickSubmit(container);
      } else {
        const regenerate = getAutoRecap(
          container,
        )?.querySelector<HTMLButtonElement>(
          'button[aria-label="Regenerate recap"]',
        );
        act(() => regenerate?.click());
      }
      expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(2);
      expect(getAutoRecap(container)).toBeNull();
      await act(async () => {
        manual.resolve({ sessionId: 'session-1', recap: 'Manual recap' });
        await manual.promise;
      });

      expect(visibleRecapTexts()).toEqual([
        expect.stringContaining('Manual recap'),
      ]);
    },
  );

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
    expect(getAutoRecap(container)).toBeNull();
  });

  it('keeps the manual recap when a later automatic recap is requested', async () => {
    mockConnection.capabilities.features = ['session_recap'];
    mockConnection.workspaceCwd = '/workspace';
    testState.settings = [recapSetting(true)];
    const manual = deferred<{ sessionId: string; recap: string | null }>();
    const auto = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession
      .mockReturnValueOnce(manual.promise)
      .mockReturnValueOnce(auto.promise);

    const returnFromAway = mockRecapAwayCycle();
    const { container } = renderApp();
    await flush();

    // The manual recap starts and shows its placeholder.
    testState.prompt = '/recap';
    await clickSubmit(container);
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Generating recap'),
    ]);

    testState.blocks = [{}, {}, {}, {}];
    returnFromAway();
    expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(2);

    await act(async () => {
      manual.resolve({ sessionId: 'session-1', recap: 'Manual recap' });
      await manual.promise;
    });

    await act(async () => {
      auto.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await auto.promise;
    });
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Manual recap'),
    ]);
    expect(getAutoRecap(container)?.textContent).toContain('Automatic recap');
  });

  it('clears a displayed automatic recap when the screen is cleared', async () => {
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    expect(getAutoRecap(container)?.textContent).toContain('Automatic recap');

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
    expect(getAutoRecap(container)).toBeNull();
  });
});
