/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions.js';
import type { DaemonScheduledTask } from './types.js';

describe('workspace actions', () => {
  it('loads authenticated observed contacts from the task workspace without ambient fallback', async () => {
    const contacts = {
      users: [],
      groups: [
        {
          channelName: 'bot',
          id: 'chat-1',
          label: 'Team',
          lastObservedAt: '2026-11-07T00:00:00Z',
          users: [],
          topics: [],
        },
      ],
    };
    const fetch = vi
      .fn()
      .mockImplementation(async () => Response.json(contacts));
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/unrelated-workspace',
      baseUrl: 'http://daemon',
      token: 'test-token',
    });

    await expect(
      actions.listChannelObservedContacts('workspace/b'),
    ).resolves.toEqual(contacts);
    await actions.listChannelObservedContacts();
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/workspaces/workspace%2Fb/channel/observed-contacts',
      '/workspace/channel/observed-contacts',
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init.headers).get('Authorization')).toBe(
        'Bearer test-token',
      );
    }
    client.dispose();
  });

  it('reports contact discovery failure without returning an empty successful result', async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async () =>
        Response.json(
          { error: 'Observed channel contacts are unavailable.' },
          { status: 500 },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/ws',
      baseUrl: 'http://daemon',
    });
    await expect(actions.listChannelObservedContacts('ws')).rejects.toThrow(
      'Observed channel contacts are unavailable.',
    );
    client.dispose();
  });

  it('preserves delivery on reads and sends set, omitted and clear updates to the task workspace', async () => {
    const delivery: NonNullable<DaemonScheduledTask['delivery']> = {
      kind: 'channel',
      target: { channelName: 'bot', type: 'chat', id: 'chat-1' },
    };
    const fetch = vi
      .fn()
      .mockImplementation(async (_url, init) =>
        Response.json(
          init?.method
            ? { id: 'task-1', delivery }
            : { tasks: [{ id: 'task-1', delivery }] },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/unrelated-workspace',
      baseUrl: 'http://daemon',
    });
    expect((await actions.listScheduledTasks('ws-b'))[0].delivery).toEqual(
      delivery,
    );
    await actions.createScheduledTask(
      { cron: '0 9 * * *', prompt: 'Summary', delivery },
      'ws-b',
    );
    await actions.updateScheduledTask('task-1', { delivery }, 'ws-b');
    await actions.updateScheduledTask('task-1', { name: 'Renamed' }, 'ws-b');
    await actions.updateScheduledTask('task-1', { delivery: null }, 'ws-b');
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/workspaces/ws-b/scheduled-tasks',
      '/workspaces/ws-b/scheduled-tasks',
      '/workspaces/ws-b/scheduled-tasks/task-1',
      '/workspaces/ws-b/scheduled-tasks/task-1',
      '/workspaces/ws-b/scheduled-tasks/task-1',
    ]);
    expect(
      fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body)),
    ).toEqual([
      { cron: '0 9 * * *', prompt: 'Summary', delivery },
      { delivery },
      { name: 'Renamed' },
      { delivery: null },
    ]);
    client.dispose();
  });

  it('uses authenticated process-global subscription routes without a workspace', async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async (_url, init) =>
        init?.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : Response.json({ enabled: true, id: 'flow-1', status: 'waiting' }),
      );
    vi.stubGlobal('fetch', fetch);
    const owner = new DaemonClient({ baseUrl: 'http://localhost:3001' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => owner,
      getWorkspaceCwd: () => undefined,
      baseUrl: 'http://localhost:3001',
      token: 'test-daemon-token',
    });
    const options = { signal: new AbortController().signal };
    await actions.getSubscriptionConfig(options);
    await actions.startSubscriptionLogin();
    await actions.getSubscriptionLogin('flow-1', options);
    await actions.cancelSubscriptionLogin('flow-1');
    await actions.getSubscriptionUserInfo(options);
    await actions.signOutSubscription();
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/auth/subscription',
      '/auth/subscription/flows',
      '/auth/subscription/flows/flow-1',
      '/auth/subscription/flows/flow-1',
      '/auth/subscription/userinfo',
      '/auth/subscription/revoke',
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init.headers).get('Authorization')).toBe(
        'Bearer test-daemon-token',
      );
    }
    owner.dispose();
  });

  it('activates only the explicitly selected workspace and rejects a missing selection', async () => {
    const activateSubscription = vi.fn().mockResolvedValue({
      authType: 'qwen-subscription',
      modelId: 'qwen3.8-max',
      runtimeSync: { status: 'applied' },
    });
    const workspaceByCwd = vi.fn().mockReturnValue({ activateSubscription });
    let cwd: string | undefined = '/primary';
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => cwd,
      baseUrl: 'http://localhost:3001',
    });
    const options = { signal: new AbortController().signal };
    await actions.activateSubscription({
      ...options,
      workspaceCwd: '/secondary',
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(activateSubscription).toHaveBeenCalledWith(options);
    cwd = undefined;
    expect(() => actions.activateSubscription()).toThrow(
      'workspace is not connected',
    );
    expect(activateSubscription).toHaveBeenCalledOnce();
  });

  it('cancels a late start on its original daemon after the workspace client is disposed', async () => {
    let finishStart!: (response: Response) => void;
    const fetch = vi.fn().mockImplementation((url, init) => {
      if (
        url === 'http://localhost:3001/auth/subscription/flows' &&
        init.method === 'POST'
      ) {
        return new Promise<Response>((resolve) => {
          finishStart = resolve;
        });
      }
      return Promise.resolve(
        init?.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : Response.json({ id: 'flow-b', status: 'waiting' }),
      );
    });
    vi.stubGlobal('fetch', fetch);
    const original = new DaemonClient({ baseUrl: 'http://localhost:3001' });
    const replacement = new DaemonClient({ baseUrl: 'http://localhost:3002' });
    let current = original;
    const makeActions = (baseUrl: string, token: string) =>
      createDaemonWorkspaceActions({
        getClient: () => current,
        getWorkspaceCwd: () => undefined,
        baseUrl,
        token,
      });
    const oldActions = makeActions('http://localhost:3001', 'token-a');
    const start = oldActions.startSubscriptionLogin();
    original.dispose();
    current = replacement;
    const newActions = makeActions('http://localhost:3002', 'token-b');
    finishStart(Response.json({ id: 'flow-a', status: 'waiting' }));
    const flow = await start;
    await oldActions.cancelSubscriptionLogin(flow.id);
    await newActions.startSubscriptionLogin();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://localhost:3001/auth/subscription/flows',
      'http://localhost:3001/auth/subscription/flows/flow-a',
      'http://localhost:3002/auth/subscription/flows',
    ]);
    expect(fetch.mock.calls[1][1].method).toBe('DELETE');
    expect(
      new Headers(fetch.mock.calls[1][1].headers).get('Authorization'),
    ).toBe('Bearer token-a');
    replacement.dispose();
  });

  it('changes UI language without a session and targets the requested workspace', async () => {
    const result = {
      language: 'en',
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 1, failed: 1 },
    };
    const setUserLanguage = vi.fn().mockResolvedValue(result);
    const setUiLanguage = vi.fn().mockResolvedValue(result);
    const workspaceByCwd = vi.fn(() => ({ setUiLanguage }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ setUserLanguage, workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/primary',
      baseUrl: '',
    });
    await expect(actions.setUiLanguage('ru', 'user')).resolves.toEqual(result);
    expect(setUserLanguage).toHaveBeenCalledWith('ru');
    await expect(
      actions.setUiLanguage('ru', 'user', '/secondary'),
    ).resolves.toEqual(result);
    expect(setUserLanguage).toHaveBeenCalledTimes(2);
    expect(workspaceByCwd).not.toHaveBeenCalled();
    await expect(
      actions.setUiLanguage('ru', 'workspace', '/secondary'),
    ).resolves.toEqual(result);
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(setUiLanguage).toHaveBeenCalledWith('ru');
    await expect(actions.setUiLanguage('ru', 'workspace')).rejects.toThrow(
      'unavailable',
    );
    expect(setUserLanguage).toHaveBeenCalledTimes(2);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('forwards workspace updates to the daemon client', async () => {
    const workspace = {
      id: 'secondary',
      cwd: '/ws/secondary',
      displayName: 'Payments',
      primary: false,
      trusted: true,
    };
    const updateWorkspace = vi.fn().mockResolvedValue(workspace);
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ updateWorkspace }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(
      actions.updateWorkspace('secondary', { displayName: 'Payments' }),
    ).resolves.toEqual(workspace);
    expect(updateWorkspace).toHaveBeenCalledWith('secondary', {
      displayName: 'Payments',
    });
  });

  it('preheats ACP with the requested timeout', async () => {
    const workspaceAcpPreheat = vi.fn().mockResolvedValue({
      ready: true,
      channelLive: true,
      durationMs: 2,
    });
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceAcpPreheat }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.preheatAcp(5_000)).resolves.toMatchObject({
      ready: true,
      channelLive: true,
    });
    expect(workspaceAcpPreheat).toHaveBeenCalledWith(5_000);
  });

  it('allows the SDK archive timeout to run before the wrapper timeout', async () => {
    vi.useFakeTimers();
    const installExtensionArchive = vi.fn(() => new Promise<never>(() => {}));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ installExtensionArchive }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });
    const result = actions
      .installExtensionArchive({
        archive: new Blob(['archive']),
        filename: 'demo.zip',
        consent: true,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    await vi.advanceTimersByTimeAsync(130_000);

    await expect(result).resolves.toMatchObject({
      message: 'Install extension timed out after 130000ms',
    });
  });

  it('leaves model-provider mutation timeouts to the SDK client', async () => {
    vi.useFakeTimers();
    let resolveInstall!: (value: {
      v: 1;
      providerId: string;
      providerLabel: string;
      authType: string;
      message: string;
    }) => void;
    let resolveDelete!: (value: {
      removed: true;
      clearedActiveModel: false;
      requiresRestart: false;
    }) => void;
    const installAuthProvider = vi.fn(
      () =>
        new Promise<{
          v: 1;
          providerId: string;
          providerLabel: string;
          authType: string;
          message: string;
        }>((resolve) => {
          resolveInstall = resolve;
        }),
    );
    const deleteModel = vi.fn(
      () =>
        new Promise<{
          removed: true;
          clearedActiveModel: false;
          requiresRestart: false;
        }>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ installAuthProvider, deleteModel }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });
    let installSettled = false;
    let deleteSettled = false;
    const install = actions
      .installAuthProvider({ providerId: 'openai', apiKey: 'key' })
      .finally(() => {
        installSettled = true;
      });
    const deletion = actions
      .deleteModel({ authType: 'openai', modelId: 'gpt-4o' })
      .finally(() => {
        deleteSettled = true;
      });

    await vi.advanceTimersByTimeAsync(50_000);
    expect(installSettled).toBe(false);
    expect(deleteSettled).toBe(false);

    resolveInstall({
      v: 1,
      providerId: 'openai',
      providerLabel: 'OpenAI',
      authType: 'openai',
      message: 'saved',
    });
    resolveDelete({
      removed: true,
      clearedActiveModel: false,
      requiresRestart: false,
    });
    await Promise.all([install, deletion]);
  });

  it('applies the action timeout to workspace removal', async () => {
    vi.useFakeTimers();
    const remove = vi.fn(() => new Promise<never>(() => {}));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceById: () => ({ remove }) }) as never,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    const result = actions
      .removeWorkspace('secondary', { force: true, timeoutMs: 10 })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(10);

    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: 'Remove workspace timed out after 10ms',
    });
    expect(remove).toHaveBeenCalledWith({ force: true, timeoutMs: 10 });
  });

  it('forwards successful workspace removal results', async () => {
    const removal = {
      removed: true as const,
      workspaceId: 'secondary',
      workspaceCwd: '/ws/secondary',
      forced: false,
      persistedRegistrationRemoved: true,
      activity: {
        sessions: 0,
        activePrompts: 0,
        pendingSessionStarts: 0,
        acpConnections: 0,
        memoryTasks: 0,
        channelWorkers: 0,
      },
    };
    const remove = vi.fn().mockResolvedValue(removal);
    const workspaceById = vi.fn(() => ({ remove }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceById }) as never,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(
      actions.removeWorkspace('secondary', { force: false }),
    ).resolves.toEqual(removal);
    expect(workspaceById).toHaveBeenCalledWith('secondary');
    expect(remove).toHaveBeenCalledWith({ force: false });
  });

  it('rejects workspace removal without a connected client', async () => {
    const actions = createDaemonWorkspaceActions({
      getClient: () => undefined,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.removeWorkspace('secondary')).rejects.toThrow(
      'Remove workspace failed: DaemonClient is not connected',
    );
  });

  it('preserves zero as the disabled timeout sentinel', async () => {
    vi.useFakeTimers();
    const removal = {
      removed: true as const,
      workspaceId: 'secondary',
      workspaceCwd: '/ws/secondary',
      forced: false,
      persistedRegistrationRemoved: false,
      activity: {
        sessions: 0,
        activePrompts: 0,
        pendingSessionStarts: 0,
        acpConnections: 0,
        memoryTasks: 0,
        channelWorkers: 0,
      },
    };
    const remove = vi.fn().mockResolvedValue(removal);
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceById: () => ({ remove }) }) as never,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(
      actions.removeWorkspace('secondary', { timeoutMs: 0 }),
    ).resolves.toEqual(removal);
    expect(remove).toHaveBeenCalledWith({ timeoutMs: 0 });
  });

  it('does not preempt SDK timeouts for channel mutations', async () => {
    vi.useFakeTimers();
    let resolveUpsert!: () => void;
    let resolveApproval!: () => void;
    const upsertWorkspaceChannel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpsert = resolve;
        }),
    );
    const approveWorkspaceChannelPairing = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveApproval = resolve;
        }),
    );
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({
          workspaceByCwd: () => ({
            upsertWorkspaceChannel,
            approveWorkspaceChannelPairing,
          }),
        }) as never,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });
    let upsertStatus = 'pending';
    let approvalStatus = 'pending';
    const upsert = actions
      .upsertChannel('bot', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      })
      .then(
        () => {
          upsertStatus = 'resolved';
        },
        () => {
          upsertStatus = 'rejected';
        },
      );
    const approval = actions.channelPairing.approve('bot', 'ABCDEFGH').then(
      () => {
        approvalStatus = 'resolved';
      },
      () => {
        approvalStatus = 'rejected';
      },
    );

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(upsertStatus).toBe('pending');
    expect(approvalStatus).toBe('pending');

    resolveUpsert();
    resolveApproval();
    await Promise.all([upsert, approval]);
    expect(upsertStatus).toBe('resolved');
    expect(approvalStatus).toBe('resolved');
  });

  it('loads active extension operations from the daemon client', async () => {
    const activeExtensionOperations = vi
      .fn()
      .mockResolvedValue({ v: 1, operations: [] });
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ activeExtensionOperations }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(actions.activeExtensionOperations()).resolves.toEqual({
      v: 1,
      operations: [],
    });
    expect(activeExtensionOperations).toHaveBeenCalledOnce();
  });

  it('reloads MCP through the selected workspace runtime client', async () => {
    const reloadRuntimeMcp = vi.fn().mockResolvedValue({ accepted: true });
    const workspaceByCwd = vi.fn(() => ({ reloadRuntimeMcp }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(actions.reloadMcp()).resolves.toEqual({ accepted: true });
    expect(workspaceByCwd).toHaveBeenCalledWith('/workspace');
    expect(reloadRuntimeMcp).toHaveBeenCalledOnce();
  });

  it('loads the configured endpoint status without changing the SDK status row', async () => {
    const server = {
      name: 'docs',
      status: 'ok',
      mcpStatus: 'connected',
      transportState: 'live',
      configuredEndpointStatus: {
        status: 'error',
        mcpStatus: 'disconnected',
        requiresAuth: true,
      },
    };
    const runtimeMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/secondary',
      initialized: true,
      servers: [server],
    });
    const workspaceByCwd = vi.fn(() => ({ runtimeMcp }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await expect(actions.loadMcpStatus()).resolves.toMatchObject({
      workspaceCwd: '/secondary',
      servers: [
        {
          name: 'docs',
          status: 'error',
          mcpStatus: 'disconnected',
          requiresAuth: true,
          transportState: undefined,
        },
      ],
    });
    expect(server.mcpStatus).toBe('connected');
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
  });

  it.each([true, false])(
    'sends a configured restart through native REST with requestRest support %s',
    async (supportsRequestRest) => {
      const restarted = { serverName: 'docs/calendar', restarted: true };
      const restFetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json(restarted),
      );
      const restartRuntimeMcpServer = vi.fn();
      const workspaceByCwd = vi.fn(() => ({ restartRuntimeMcpServer }));
      const baseUrl = 'https://daemon.example/api';
      const client = supportsRequestRest
        ? new DaemonClient({ baseUrl, token: 'test-token', fetch: restFetch })
        : ({ workspaceByCwd } as unknown as DaemonClient);
      const actions = createDaemonWorkspaceActions({
        getClient: () => client,
        getWorkspaceCwd: () => '/primary',
        baseUrl,
        token: 'test-token',
        restFetch,
      });

      await expect(
        actions.restartMcpServer('docs/calendar', 'configured', {
          workspaceCwd: '/other project',
          client,
        }),
      ).resolves.toEqual(restarted);
      expect(restFetch).toHaveBeenCalledOnce();
      const [url, init] = restFetch.mock.calls[0]!;
      expect(String(url)).toBe(
        'https://daemon.example/api/workspaces/%2Fother%20project/runtime/mcp/docs%2Fcalendar/restart?entryIndex=configured',
      );
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer test-token',
      );
      expect(restartRuntimeMcpServer).not.toHaveBeenCalled();
      if (supportsRequestRest) client.dispose();
    },
  );

  it('uses the legacy SDK restart for an unscoped row in the selected workspace', async () => {
    const restarted = { serverName: 'docs', restarted: true };
    const restartRuntimeMcpServer = vi.fn().mockResolvedValue(restarted);
    const workspaceByCwd = vi.fn(() => ({ restartRuntimeMcpServer }));
    const client = { workspaceByCwd } as unknown as DaemonClient;
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/primary',
      baseUrl: 'https://daemon.example',
    });

    await expect(
      actions.restartMcpServer('docs', undefined, {
        workspaceCwd: '/secondary',
        client,
      }),
    ).resolves.toEqual(restarted);
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(restartRuntimeMcpServer).toHaveBeenCalledExactlyOnceWith('docs');
  });

  it('does not send a restart after the daemon client changes', async () => {
    const activeClient = { requestRest: vi.fn() } as unknown as DaemonClient;
    const oldClient = { requestRest: vi.fn() } as unknown as DaemonClient;
    const actions = createDaemonWorkspaceActions({
      getClient: () => activeClient,
      getWorkspaceCwd: () => '/primary',
      baseUrl: 'https://daemon.example',
    });

    await expect(
      actions.restartMcpServer('docs', 'configured', {
        workspaceCwd: '/primary',
        client: oldClient,
      }),
    ).rejects.toThrow('daemon connection changed');
    expect(activeClient.requestRest).not.toHaveBeenCalled();
    expect(oldClient.requestRest).not.toHaveBeenCalled();
  });

  it('persists MCP configuration in the requested scope', async () => {
    const setUserMcpServer = vi
      .fn()
      .mockResolvedValue({ activation: 'reconciling' });
    const setMcpServer = vi
      .fn()
      .mockResolvedValue({ activation: 'reconciling' });
    const workspaceByCwd = vi.fn(() => ({ setMcpServer }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ setUserMcpServer, workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await actions.setMcpServer('user-docs', 'user', { command: 'user' });
    await actions.setMcpServer('workspace-docs', 'workspace', {
      command: 'workspace',
    });

    expect(setUserMcpServer).toHaveBeenCalledWith('user-docs', {
      command: 'user',
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(setMcpServer).toHaveBeenCalledWith('workspace-docs', {
      command: 'workspace',
    });
  });

  it('enables an MCP server in every disabled scope', async () => {
    const setUserMcpServerEnabled = vi
      .fn()
      .mockResolvedValue({ changed: true, activation: 'reconciling' });
    const setMcpServerEnabled = vi
      .fn()
      .mockResolvedValue({ changed: true, activation: 'reconciling' });
    const workspaceByCwd = vi.fn(() => ({
      mcpConfig: vi.fn().mockResolvedValue({
        user: {},
        workspace: {},
      }),
      setMcpServerEnabled,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({
          setUserMcpServerEnabled,
          workspaceByCwd,
        }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await expect(actions.manageMcpServer('docs', 'enable')).resolves.toEqual({
      serverName: 'docs',
      action: 'enable',
      ok: true,
      changed: true,
    });
    expect(setUserMcpServerEnabled).toHaveBeenCalledWith('docs', true);
    expect(setMcpServerEnabled).toHaveBeenCalledWith('docs', true);
    expect(setUserMcpServerEnabled.mock.invocationCallOrder[0]!).toBeLessThan(
      setMcpServerEnabled.mock.invocationCallOrder[0]!,
    );
  });

  it('disables a user MCP server in user scope', async () => {
    const setUserMcpServerEnabled = vi
      .fn()
      .mockResolvedValue({ changed: true, activation: 'reconciling' });
    const setMcpServerEnabled = vi.fn();
    const workspaceByCwd = vi.fn(() => ({
      mcpConfig: vi.fn().mockResolvedValue({
        user: { docs: { command: 'docs' } },
        workspace: {},
      }),
      setMcpServerEnabled,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({
          setUserMcpServerEnabled,
          workspaceByCwd,
        }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await actions.manageMcpServer('docs', 'disable');

    expect(setUserMcpServerEnabled).toHaveBeenCalledWith('docs', false);
    expect(setMcpServerEnabled).not.toHaveBeenCalled();
  });

  it('forwards an extension interaction response to the daemon client', async () => {
    const respondToExtensionInteraction = vi
      .fn()
      .mockResolvedValue({ accepted: true });
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ respondToExtensionInteraction }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(
      actions.respondToExtensionInteraction(
        'op-1',
        'interaction-1',
        { value: 'answer' },
        'client-1',
      ),
    ).resolves.toEqual({ accepted: true });
    expect(respondToExtensionInteraction).toHaveBeenCalledWith(
      'op-1',
      'interaction-1',
      { value: 'answer' },
      'client-1',
    );
  });

  it('rejects when no daemon client is connected', async () => {
    const actions = createDaemonWorkspaceActions({
      getClient: () => undefined,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(
      actions.respondToExtensionInteraction('op-1', 'interaction-1', {
        cancelled: true,
      }),
    ).rejects.toThrow('Respond to extension interaction failed');
  });

  it('routes Channel management and pairing through the current workspace', async () => {
    let cwd = '/workspace-a';
    const catalog = [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ];
    const snapshot = { revision: '1', instances: {} };
    const mutation = {
      snapshot,
      instance: {
        name: 'bot',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'stopped' as const },
      },
    };
    const pairing = { requests: [] };
    const approval = {
      ...pairing,
      approved: {
        senderId: 'sender-1',
        senderName: 'Alice',
        code: 'ABCDEFGH',
        createdAt: 1,
      },
    };
    const pairingApprovals = { senderIds: ['sender-1', 'sender-2'] };
    const pairingRevocation = {
      revoked: 'sender-1',
      senderIds: ['sender-2'],
    };
    const workspace = {
      workspaceChannelTypes: vi.fn().mockResolvedValue(catalog),
      workspaceChannels: vi.fn().mockResolvedValue(snapshot),
      upsertWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      deleteWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      setWorkspaceChannelStartup: vi.fn().mockResolvedValue(mutation),
      startWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      stopWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      restartWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      workspaceChannelPairingRequests: vi.fn().mockResolvedValue(pairing),
      approveWorkspaceChannelPairing: vi.fn().mockResolvedValue(approval),
      workspaceChannelPairingApprovals: vi
        .fn()
        .mockResolvedValue(pairingApprovals),
      revokeWorkspaceChannelPairingApproval: vi
        .fn()
        .mockResolvedValue(pairingRevocation),
    };
    const workspaceByCwd = vi.fn(() => workspace);
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => cwd,
      baseUrl: 'http://daemon',
    });

    await expect(actions.loadChannels()).resolves.toEqual({
      catalog,
      snapshot,
    });
    cwd = '/workspace-b';
    await actions.upsertChannel('bot', {
      expectedRevision: '1',
      config: { type: 'dingtalk' },
    });
    await actions.removeChannel('bot', { expectedRevision: '1' });
    await actions.setChannelStartup('bot', {
      expectedRevision: '1',
      enabled: true,
    });
    await actions.startChannel('bot');
    await actions.stopChannel('bot');
    await actions.restartChannel('bot');
    await expect(actions.channelPairing.list('bot')).resolves.toBe(pairing);
    await expect(
      actions.channelPairing.approve('bot', 'abcdefgh'),
    ).resolves.toBe(approval);
    await expect(actions.channelPairing.approvals('bot')).resolves.toBe(
      pairingApprovals,
    );
    await expect(
      actions.channelPairing.revoke('bot', { senderId: 'sender-1' }),
    ).resolves.toBe(pairingRevocation);
    await expect(
      actions.channelPairing.revoke('bot', { groupId: 'group-1' }),
    ).resolves.toBe(pairingRevocation);

    expect(workspaceByCwd).toHaveBeenNthCalledWith(1, '/workspace-a');
    expect(workspaceByCwd).toHaveBeenLastCalledWith('/workspace-b');
    expect(workspace.upsertWorkspaceChannel).toHaveBeenCalledWith('bot', {
      expectedRevision: '1',
      config: { type: 'dingtalk' },
    });
    expect(workspace.deleteWorkspaceChannel).toHaveBeenCalledWith('bot', {
      expectedRevision: '1',
    });
    expect(workspace.setWorkspaceChannelStartup).toHaveBeenCalledWith('bot', {
      expectedRevision: '1',
      enabled: true,
    });
    expect(workspace.startWorkspaceChannel).toHaveBeenCalledWith('bot');
    expect(workspace.stopWorkspaceChannel).toHaveBeenCalledWith('bot');
    expect(workspace.restartWorkspaceChannel).toHaveBeenCalledWith('bot');
    expect(workspace.approveWorkspaceChannelPairing).toHaveBeenCalledWith(
      'bot',
      { code: 'abcdefgh' },
    );
    expect(workspace.workspaceChannelPairingApprovals).toHaveBeenCalledWith(
      'bot',
    );
    expect(
      workspace.revokeWorkspaceChannelPairingApproval,
    ).toHaveBeenCalledWith('bot', { senderId: 'sender-1' });
    expect(
      workspace.revokeWorkspaceChannelPairingApproval,
    ).toHaveBeenCalledWith('bot', { groupId: 'group-1' });
  });

  it('rejects Channel management without a selected workspace', async () => {
    const workspaceByCwd = vi.fn();
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => undefined,
      baseUrl: 'http://daemon',
    });

    await expect(actions.loadChannels()).rejects.toThrow(
      'Daemon workspace is not connected',
    );
    expect(workspaceByCwd).not.toHaveBeenCalled();
  });

  it('forwards the directory picker to the daemon client', async () => {
    const pickerResult = {
      kind: 'workspace-directory-picker',
      selected: true,
      path: '/Users/me/code',
    };
    const workspaceDirectoryPicker = vi.fn().mockResolvedValue(pickerResult);
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ workspaceDirectoryPicker }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.pickWorkspaceDirectory()).resolves.toEqual(
      pickerResult,
    );
    expect(workspaceDirectoryPicker).toHaveBeenCalledOnce();
  });

  it('applies the 320s timeout to the directory picker', async () => {
    vi.useFakeTimers();
    const workspaceDirectoryPicker = vi.fn(() => new Promise<never>(() => {}));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ workspaceDirectoryPicker }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    const result = actions.pickWorkspaceDirectory().then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(320_000);

    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: 'Open directory picker timed out after 320000ms',
    });
  });

  it('rejects the directory picker without a connected client', async () => {
    const actions = createDaemonWorkspaceActions({
      getClient: () => undefined,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.pickWorkspaceDirectory()).rejects.toThrow(
      'Open directory picker failed: DaemonClient is not connected',
    );
  });

  it('forwards workspace directory operations to the selected workspace', async () => {
    const directories = vi.fn().mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: [],
    });
    const addDirectory = vi.fn().mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: ['/extra'],
      changed: true,
      warnings: [],
    });
    const removeDirectory = vi.fn().mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: [],
      changed: true,
      warnings: [],
    });
    const workspaceByCwd = vi.fn(() => ({
      directories,
      addDirectory,
      removeDirectory,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await actions.listWorkspaceDirectories('/ws');
    await actions.addWorkspaceDirectory('/ws', '/extra');
    await actions.removeWorkspaceDirectory('/ws', '/extra');

    expect(workspaceByCwd).toHaveBeenCalledTimes(3);
    expect(workspaceByCwd).toHaveBeenCalledWith('/ws');
    expect(directories).toHaveBeenCalledOnce();
    expect(addDirectory).toHaveBeenCalledWith('/extra');
    expect(removeDirectory).toHaveBeenCalledWith('/extra');
  });

  it('forwards artifactLibrary and artifactLibraryStream to the selected workspace client', async () => {
    const libraryResult = { v: 1 as const, sessions: [], errors: [] };
    const artifactLibrary = vi.fn().mockResolvedValue(libraryResult);
    const artifactLibraryStream = vi.fn(async function* () {
      yield { type: 'start' as const, v: 1 as const, total: 0 };
      yield {
        type: 'complete' as const,
        v: 1 as const,
        total: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      };
    });
    const workspaceByCwd = vi.fn(() => ({
      artifactLibrary,
      artifactLibraryStream,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    const controller = new AbortController();
    await expect(
      actions.artifactLibrary('/ws-target', { signal: controller.signal }),
    ).resolves.toEqual(libraryResult);
    const events = [];
    for await (const ev of actions.artifactLibraryStream('/ws-target', {
      signal: controller.signal,
    })) {
      events.push(ev.type);
    }

    expect(workspaceByCwd).toHaveBeenCalledWith('/ws-target');
    expect(artifactLibrary).toHaveBeenCalledWith({ signal: controller.signal });
    expect(artifactLibraryStream).toHaveBeenCalledWith({
      signal: controller.signal,
    });
    expect(events).toEqual(['start', 'complete']);
  });

  it('coalesces concurrent loadUsageDashboard requests per client without overriding SDK timeout policy', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const usageDashboard1 = vi.fn(() => firstPromise);
    const usageDashboard2 = vi.fn(async () => ({ range: 'today' }));
    const client1 = {
      usageDashboard: usageDashboard1,
    } as unknown as DaemonClient;
    const client2 = {
      usageDashboard: usageDashboard2,
    } as unknown as DaemonClient;
    let activeClient = client1;
    const actions = createDaemonWorkspaceActions({
      getClient: () => activeClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    const pA = actions.loadUsageDashboard({ range: 'today', heatmapDays: 365 });
    const pB = actions.loadUsageDashboard({ range: 'today', heatmapDays: 365 });
    const pRefresh = actions.loadUsageDashboard({
      range: 'today',
      heatmapDays: 365,
      refresh: true,
    });
    expect(usageDashboard1).toHaveBeenCalledTimes(2);
    expect(usageDashboard1).toHaveBeenNthCalledWith(1, {
      range: 'today',
      heatmapDays: 365,
    });
    expect(usageDashboard1).toHaveBeenNthCalledWith(2, {
      range: 'today',
      heatmapDays: 365,
      refresh: true,
    });

    // Switching client isolates in-flight promises.
    activeClient = client2;
    await expect(
      actions.loadUsageDashboard({ range: 'today', heatmapDays: 365 }),
    ).resolves.toEqual({ range: 'today' });
    expect(usageDashboard2).toHaveBeenCalledTimes(1);

    resolveFirst({ range: 'today', summary: { totalTokens: 42 } });
    await expect(Promise.all([pA, pB, pRefresh])).resolves.toEqual([
      { range: 'today', summary: { totalTokens: 42 } },
      { range: 'today', summary: { totalTokens: 42 } },
      { range: 'today', summary: { totalTokens: 42 } },
    ]);

    // After settlement, a subsequent call starts a fresh request.
    activeClient = client1;
    await actions.loadUsageDashboard({ range: 'today', heatmapDays: 365 });
    expect(usageDashboard1).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent usage requests only for the same date', async () => {
    const usageDashboard = vi.fn(async ({ date }: { date: string }) => ({
      date,
    }));
    const client = { usageDashboard } as unknown as DaemonClient;
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });
    const dates = ['2026-03-01', '2026-03-02', '2026-03-01', '', undefined];
    const results = await Promise.all(
      dates.map((date) => actions.loadUsageDashboard({ date })),
    );
    expect(results.map((result) => result.date)).toEqual(dates);
    expect(usageDashboard).toHaveBeenCalledTimes(4);
    usageDashboard
      .mockResolvedValueOnce({ date: '2026-03-01' })
      .mockResolvedValueOnce({ date: '2026-03-02' });
    const relative = await Promise.all([
      actions.loadUsageDashboard({ date: 'yesterday' }),
      actions.loadUsageDashboard({ date: 'yesterday' }),
    ]);
    expect(relative.map((result) => result.date)).toEqual([
      '2026-03-01',
      '2026-03-02',
    ]);
  });

  it('separates coalescing by range and heatmapDays and clears rejected in-flight entries', async () => {
    const usageDashboard = vi
      .fn()
      .mockResolvedValueOnce({ range: 'today' })
      .mockResolvedValueOnce({ range: 'week' })
      .mockResolvedValueOnce({ range: 'today', heatmapDays: 183 })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ range: 'month', ok: true });
    const client = { usageDashboard } as unknown as DaemonClient;
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(
      actions.loadUsageDashboard({ range: 'today', heatmapDays: 365 }),
    ).resolves.toEqual({ range: 'today' });
    await expect(
      actions.loadUsageDashboard({ range: 'week', heatmapDays: 365 }),
    ).resolves.toEqual({ range: 'week' });
    await expect(
      actions.loadUsageDashboard({ range: 'today', heatmapDays: 183 }),
    ).resolves.toEqual({ range: 'today', heatmapDays: 183 });
    expect(usageDashboard).toHaveBeenCalledTimes(3);
    expect(usageDashboard).toHaveBeenNthCalledWith(1, {
      range: 'today',
      heatmapDays: 365,
    });
    expect(usageDashboard).toHaveBeenNthCalledWith(2, {
      range: 'week',
      heatmapDays: 365,
    });
    expect(usageDashboard).toHaveBeenNthCalledWith(3, {
      range: 'today',
      heatmapDays: 183,
    });

    await expect(
      actions.loadUsageDashboard({ range: 'month', heatmapDays: 365 }),
    ).rejects.toThrow('boom');
    await expect(
      actions.loadUsageDashboard({ range: 'month', heatmapDays: 365 }),
    ).resolves.toEqual({ range: 'month', ok: true });
    expect(usageDashboard).toHaveBeenCalledTimes(5);
  });
});
