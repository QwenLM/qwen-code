// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { modelRouteKeys, modelShortcutKey } from './components/model-shortcuts';
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App model shortcut recording', () => {
  it('exposes shortcut scope for a same-origin daemon with an empty baseUrl', async () => {
    mockWorkspace.baseUrl = '';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    const key = modelShortcutKey({
      daemonBaseUrl: '',
      workspaceCwd: '/tmp/project',
    })!;
    expect(key).toMatch(/^qwen:model-shortcuts:daemon:[a-f0-9]{64}$/);
    renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.modelShortcutsKey).toBe(key);
  });

  it('does not promote a failed model selection to recents', async () => {
    mockWorkspace.baseUrl = 'https://daemon.example';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    const key = modelShortcutKey({
      daemonBaseUrl: mockWorkspace.baseUrl,
      workspaceCwd: '/tmp/project',
    })!;
    localStorage.removeItem(key);
    mockSessionActions.setModel.mockRejectedValueOnce(new Error('Denied'));
    renderApp();
    await flush();
    await act(async () => {
      await testState.latestChatEditorProps?.onSelectModel?.('failed');
    });
    await flush();
    expect(mockSessionActions.setModel).toHaveBeenCalledWith('failed', {});
    expect(localStorage.getItem(key)).toBeNull();
    await act(async () => {
      await testState.latestChatEditorProps?.onSelectModel?.('accepted');
    });
    await flush();
    expect(JSON.parse(localStorage.getItem(key)!).recent).toHaveLength(1);
  });

  it('records acknowledged /model command switches and ignores stale owners', async () => {
    mockWorkspace.baseUrl = 'https://command.example';
    mockConnection.workspaceCwd = '/tmp/command';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/command' };
    const key = modelShortcutKey({
      daemonBaseUrl: mockWorkspace.baseUrl,
      workspaceCwd: '/tmp/command',
    })!;
    localStorage.removeItem(key);
    mockSessionActions.setModel.mockResolvedValueOnce({});
    const { container } = renderApp();
    await flush();
    testState.prompt = '/model accepted';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.setModel).toHaveBeenCalledWith('accepted', {});
    expect(JSON.parse(localStorage.getItem(key)!).recent).toHaveLength(1);

    const pending = deferred<void>();
    mockSessionActions.setModel.mockReturnValueOnce(pending.promise);
    testState.prompt = '/model stale';
    await clickSubmit(container);
    await flush();
    testState.ownerVersion += 1;
    await act(async () => {
      pending.resolve();
      await flush();
    });
    expect(JSON.parse(localStorage.getItem(key)!).recent).toHaveLength(1);
  });

  it('records App model switches with the route digest and passes routes to the composer', async () => {
    mockWorkspace.baseUrl = 'https://routes.example/daemon';
    mockConnection.workspaceCwd = '/tmp/routes';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/routes' };
    const models = [
      {
        id: 'route-one',
        label: 'Same',
        authType: 'openai',
        baseUrl: 'https://one.example/v1',
        envKey: 'ONE',
      },
      {
        id: 'route-two',
        label: 'Same',
        authType: 'openai',
        baseUrl: 'https://two.example/v1',
        envKey: 'TWO',
      },
    ];
    mockConnection.models = models as unknown as typeof mockConnection.models;
    const routes = modelRouteKeys(models);
    const key = modelShortcutKey({
      daemonBaseUrl: mockWorkspace.baseUrl,
      workspaceCwd: '/tmp/routes',
    })!;
    localStorage.removeItem(key);
    mockSessionActions.setModel.mockResolvedValueOnce({});
    renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.modelRoutes?.get('route-two')).toBe(
      routes.get('route-two'),
    );
    await act(async () => {
      await testState.latestChatEditorProps?.onSelectModel?.('route-two');
    });
    await flush();
    expect(JSON.parse(localStorage.getItem(key)!).recent).toEqual([
      routes.get('route-two'),
    ]);
  });

  it('does not record welcome model preselection', async () => {
    mockWorkspace.baseUrl = 'https://welcome.example';
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.models = [
      { id: 'welcome-model', label: 'Welcome' },
      { id: 'welcome-command', label: 'Welcome Command' },
    ] as unknown as typeof mockConnection.models;
    const shortcutKeys = () =>
      Object.keys(localStorage).filter((key) =>
        key.startsWith('qwen:model-shortcuts:'),
      );
    const before = shortcutKeys();
    const { container } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.modelShortcutsKey).toMatch(
      /^qwen:model-shortcuts:daemon:[a-f0-9]{64}$/,
    );
    expect(testState.latestChatEditorProps?.onSelectModel).toBeTypeOf(
      'function',
    );
    await act(async () => {
      await testState.latestChatEditorProps?.onSelectModel?.('welcome-model');
    });
    expect(testState.latestChatEditorProps?.currentModel).toBe('welcome-model');
    testState.prompt = '/model welcome-command';
    await clickSubmit(container);
    await flush();
    expect(testState.latestChatEditorProps?.currentModel).toBe(
      'welcome-command',
    );
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(shortcutKeys()).toEqual(before);
  });

  it('records only the latest acknowledged App model selection', async () => {
    mockWorkspace.baseUrl = 'https://race.example';
    mockConnection.sessionId = 'session-race';
    mockConnection.workspaceCwd = '/tmp/race';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/race' };
    const models = [
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B' },
    ];
    mockConnection.models = models as unknown as typeof mockConnection.models;
    const routes = modelRouteKeys(models);
    const key = modelShortcutKey({
      daemonBaseUrl: mockWorkspace.baseUrl,
      workspaceCwd: '/tmp/race',
    })!;
    localStorage.removeItem(key);
    const first = deferred<void>();
    const second = deferred<void>();
    mockSessionActions.setModel
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    renderApp();
    await flush();
    await act(async () => {
      const firstReceipt =
        testState.latestChatEditorProps?.onSelectModel?.('model-a');
      const secondReceipt =
        testState.latestChatEditorProps?.onSelectModel?.('model-b');
      second.resolve();
      expect(await secondReceipt).toBe(true);
      first.resolve();
      expect(await firstReceipt).toBe(false);
    });
    await flush();
    expect(JSON.parse(localStorage.getItem(key)!).recent).toEqual([
      routes.get('model-b'),
    ]);
    localStorage.removeItem(key);
    const pending = deferred<void>();
    mockSessionActions.setModel.mockReturnValueOnce(pending.promise);
    await act(async () => {
      const receipt =
        testState.latestChatEditorProps?.onSelectModel?.('model-a');
      testState.ownerVersion += 1;
      pending.resolve();
      expect(await receipt).toBe(false);
    });
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('does not record a cancelled next-turn model switch', async () => {
    mockWorkspace.baseUrl = 'https://cancel.example';
    mockConnection.sessionId = 'session-cancel';
    mockConnection.workspaceCwd = '/tmp/cancel';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/cancel' };
    const key = modelShortcutKey({
      daemonBaseUrl: mockWorkspace.baseUrl,
      workspaceCwd: '/tmp/cancel',
    })!;
    localStorage.removeItem(key);
    mockSessionActions.setModel.mockResolvedValueOnce({});
    renderApp();
    await flush();
    await act(async () => {
      await testState.latestChatEditorProps?.onSelectModel?.('model-b', {
        cancelPending: 'pending-1',
      });
    });
    expect(mockSessionActions.setModel).toHaveBeenCalledWith('model-b', {
      cancelPending: 'pending-1',
    });
    expect(localStorage.getItem(key)).toBeNull();
  });
});
