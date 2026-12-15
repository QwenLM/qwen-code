// @vitest-environment jsdom
import {
  mockConnection,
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
  recapAwayThresholdSetting,
  mockRecapAwayCycle,
  triggerAutoRecap,
} from './test/app-fixture';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

function getAutoRecap(container: HTMLElement) {
  return container.querySelector('[data-web-shell-automatic-recap]');
}

describe('App automatic recap', () => {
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
    testState.settings = [recapSetting(false)];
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
      ['missing', [recapSetting(true)]],
      ['not positive', [recapSetting(true), recapAwayThresholdSetting(0)]],
      ['negative', [recapSetting(true), recapAwayThresholdSetting(-3)]],
      [
        'non-numeric string',
        [recapSetting(true), recapAwayThresholdSetting('abc')],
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
    testState.settings = [recapSetting(true), recapAwayThresholdSetting(5)];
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
    testState.settings = [recapSetting(true), recapAwayThresholdSetting(30)];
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
    testState.settings = [recapSetting(true), recapAwayThresholdSetting(10)];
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
    testState.settings = [recapSetting(true), recapAwayThresholdSetting('10')];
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
    testState.settings = [recapSetting(false)];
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
    testState.settings = [recapSetting(true)];
    rerender();
    await flush();

    // The already-mounted tab picks up the new gate on its next away cycle.
    hidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 10 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
  });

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
    expect(visibleRecapTexts()).toEqual([
      expect.stringContaining('Manual recap'),
    ]);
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

  it('reads and writes the active workspace away threshold with the recap preference', async () => {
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
    testState.settings = [recapSetting(true), recapAwayThresholdSetting(5)];
    testState.blocks = [{}, {}, {}, {}];
    qualifiedWorkspaceSettings.mockResolvedValue({
      v: 1,
      settings: [recapSetting(true), recapAwayThresholdSetting(30)],
    });
    const returnFromAway = mockRecapAwayCycle(10);
    const { container } = renderApp();
    await flush();
    expect(qualifiedWorkspaceSettings).toHaveBeenCalled();

    returnFromAway();
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();

    testState.prompt = '/settings';
    await clickSubmit(container);
    expect(testState.latestSettingsState?.settings).toContainEqual(
      recapAwayThresholdSetting(30),
    );
    await act(async () => {
      await testState.latestSettingsState?.setValue(
        'workspace',
        'general.sessionRecapAwayThresholdMinutes',
        15,
      );
      qualifiedWorkspaceSettings.mockResolvedValue({
        v: 1,
        settings: [recapSetting(true), recapAwayThresholdSetting(15)],
      });
      await testState.latestSettingsState?.reload();
    });
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'general.sessionRecapAwayThresholdMinutes',
      15,
    );
    expect(settingsSetValue).not.toHaveBeenCalled();

    returnFromAway(15);
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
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

    testState.blocks = Array.from({ length: 8 }, () => ({}));
    returnFromAway();
    expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({ sessionId: 'session-1', recap: 'Second away recap' });
      await second.promise;
    });

    expect(getAutoRecap(container)?.textContent).toContain('Second away recap');
    expect(container.textContent).not.toContain('First away recap');
  });

  it('dismisses the automatic hint when the user requests a manual recap', async () => {
    const { recap, container } = await triggerAutoRecap();
    await act(async () => {
      recap.resolve({ sessionId: 'session-1', recap: 'Automatic recap' });
      await recap.promise;
    });
    expect(getAutoRecap(container)?.textContent).toContain('Automatic recap');

    const manual = deferred<{ sessionId: string; recap: string | null }>();
    mockSessionActions.recapSession.mockReturnValueOnce(manual.promise);
    testState.prompt = '/recap';
    await clickSubmit(container);
    expect(getAutoRecap(container)).toBeNull();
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
