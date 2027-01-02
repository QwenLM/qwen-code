/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
  DaemonSessionClient,
  type DaemonEvent,
} from '@qwen-code/sdk/daemon';
import { DaemonWorkspaceProvider } from '../workspace/DaemonWorkspaceProvider.js';
import {
  DaemonSessionProvider,
  useDaemonSession,
  useDaemonPromptSettled,
} from './DaemonSessionProvider.js';
import {
  requireWorkspaceSession,
  type WebShellSessionAdapter,
  type WebShellWorkspaceSessionAdapter,
} from './session-adapter.js';
import type { DaemonSessionContextValue } from './types.js';

class FakeAdapterClient extends DaemonClient {
  readonly detachMock = vi.fn(async () => undefined);
  readonly disposeMock = vi.fn();
  readonly promptEvents = Promise.withResolvers<DaemonEvent[]>();
  readonly streamReady = Promise.withResolvers<void>();

  override async capabilities() {
    return {
      v: 1 as const,
      mode: 'native' as const,
      features: [],
      modelServices: [],
      workspaces: [],
    };
  }

  override async brand() {
    return undefined;
  }

  override async detachSession(sessionId: string) {
    await this.detachMock(sessionId);
  }

  override async *subscribeEvents(
    _sessionId: string,
    opts: Parameters<DaemonClient['subscribeEvents']>[1],
  ): AsyncGenerator<DaemonEvent> {
    const { promise: aborted, resolve: onAbort } =
      Promise.withResolvers<void>();
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    await Promise.race([this.streamReady.promise, aborted]);
    if (opts.signal?.aborted) return;
    opts.onEventStreamReady?.();
    const events = await Promise.race([this.promptEvents.promise, aborted]);
    if (events) yield* events;
    await aborted;
  }

  override dispose() {
    this.disposeMock();
  }
}

describe('WebShellSessionAdapter provider lifecycle', () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = undefined;
    }
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  it('renders and finishes adapter turns without a terminal event, reuses the client, and detaches on unmount', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
    const clients: FakeAdapterClient[] = [];
    const createClient = vi.fn((opts: { baseUrl: string; token?: string }) => {
      const client = new FakeAdapterClient(opts);
      clients.push(client);
      return client;
    });
    const load = vi.fn(
      async (client: DaemonClient, sessionId: string) =>
        new DaemonSessionClient({
          client,
          session: {
            sessionId,
            attached: false,
            sourceType: 'standalone',
            context: { kind: 'standalone' },
          },
        }),
    );
    const completion = Promise.withResolvers<void>();
    const buildAdapter = (): WebShellSessionAdapter => ({
      createClient,
      create: async (client) => load(client, 'sa-created'),
      load,
      submitPrompt: async (_session, request) => {
        clients[0]!.promptEvents.resolve([
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: request.prompt[0],
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Host reply' },
              },
            },
          },
        ]);
        return { promptId: 'p-1', completion: completion.promise };
      },
    });
    let session: DaemonSessionContextValue | undefined;
    const onSettled = vi.fn();
    function Harness() {
      session = useDaemonSession();
      useDaemonPromptSettled(onSettled);
      return null;
    }
    const renderTree = () => (
      <DaemonWorkspaceProvider
        baseUrl="http://host.example"
        clientType="vscode"
        sessionAdapter={buildAdapter()}
      >
        <DaemonSessionProvider
          sessionContext={{ kind: 'standalone' }}
          sessionId="sa-42"
          sessionAdapter={buildAdapter()}
        >
          <Harness />
        </DaemonSessionProvider>
      </DaemonWorkspaceProvider>
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => root!.render(renderTree()));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createClient.mock.calls[0]?.[0]).toMatchObject({
      clientType: 'vscode',
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => root!.render(renderTree()));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(clients[0]!.disposeMock).not.toHaveBeenCalled();

    const onAdmitted = vi.fn();
    const turn = Promise.withResolvers<void>();
    await act(async () => {
      void session!.actions
        .sendPrompt('Host-owned prompt', { onAdmitted })
        .then(() => turn.resolve(), turn.reject);
    });
    expect(onAdmitted).not.toHaveBeenCalled();
    await act(async () => clients[0]!.streamReady.resolve());
    await vi.waitFor(() => {
      expect(session!.store.getSnapshot().blocks).toMatchObject([
        { kind: 'user', text: 'Host-owned prompt' },
        { kind: 'assistant', text: 'Host reply', streaming: true },
      ]);
    });
    await act(async () => completion.resolve());
    await expect(turn.promise).resolves.toBeUndefined();
    expect(session!.promptStatus).toBe('idle');
    expect(session!.store.getSnapshot().blocks.at(-1)).toMatchObject({
      kind: 'assistant',
      streaming: false,
    });
    expect(onSettled).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'sa-42',
      promptId: 'p-1',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    await act(async () => root!.unmount());
    root = undefined;
    await act(async () => new Promise((r) => setTimeout(r, 10)));

    expect(clients[0]!.detachMock).toHaveBeenCalledTimes(1);
    expect(
      fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes('/detach'),
      ),
    ).toHaveLength(0);
  });

  it('stops reconnecting when a workspace adapter reports a retained worktree', async () => {
    const baseUrl = 'http://host.example';
    const client = new FakeAdapterClient({ baseUrl });
    const cwd = '/registered';
    const sessionId = 'existing';
    const adapter: WebShellWorkspaceSessionAdapter = {
      supportsWorkspace: true,
      createClient: () => client,
      create: vi.fn(),
      submitPrompt: vi.fn(),
      load: vi
        .fn()
        .mockRejectedValue(
          new DaemonHttpError(
            409,
            { code: 'worktree_restore_unavailable', sessionId },
            'retained',
          ),
        ),
    };
    let session: DaemonSessionContextValue | undefined;
    function Harness() {
      session = useDaemonSession();
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () =>
      root!.render(
        <DaemonWorkspaceProvider baseUrl={baseUrl} sessionAdapter={adapter}>
          <DaemonSessionProvider
            sessionContext={{ kind: 'workspace', cwd }}
            sessionId={sessionId}
            sessionAdapter={adapter}
            prefetchSkills={false}
            prefetchGitBranch={false}
          >
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      ),
    );
    expect(session?.connection.retainedWorktree).toEqual({
      sessionId,
      workspaceCwd: cwd,
    });
    expect(adapter.load).toHaveBeenCalledOnce();
  });

  it('routes workspace restore, prompt, cancel and create through one adapter client', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', { status: 404 }),
    );
    const client = new FakeAdapterClient({ baseUrl: 'http://host.example' });
    const capabilities = vi.spyOn(client, 'capabilities');
    const nativeCreate = vi.spyOn(client, 'createOrAttachSession');
    const nativeLoad = vi.spyOn(client, 'loadSession');
    const cancel = vi.spyOn(client, 'cancel').mockResolvedValue(undefined);
    const cwd = '/registered';
    const owner = (sessionId: string) =>
      new DaemonSessionClient({
        client,
        session: { sessionId, workspaceCwd: cwd, attached: false },
      });
    const load = vi.fn<WebShellWorkspaceSessionAdapter['load']>(async (_, id) =>
      owner(id),
    );
    const create = vi.fn<WebShellWorkspaceSessionAdapter['create']>(async () =>
      owner('next'),
    );
    const submitPrompt = vi.fn<WebShellSessionAdapter['submitPrompt']>(
      async () => ({
        promptId: 'p-1',
        completion: Promise.resolve(),
      }),
    );
    const adapter: WebShellWorkspaceSessionAdapter = {
      supportsWorkspace: true,
      createClient: () => client,
      create,
      load,
      submitPrompt,
    };
    let session: DaemonSessionContextValue | undefined;
    function Harness() {
      session = useDaemonSession();
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl="http://host.example"
          sessionAdapter={adapter}
        >
          <DaemonSessionProvider
            sessionContext={{ kind: 'workspace', cwd }}
            sessionId="existing"
            sessionAdapter={adapter}
            prefetchSkills={false}
            prefetchGitBranch={false}
          >
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(session?.connection.status).toBe('connected'),
    );
    expect(capabilities).toHaveBeenCalled();
    expect(load.mock.calls[0]?.[2].workspaceCwd).toBe(cwd);
    expect(session!.connection.workspaceCwd).toBe(cwd);
    await act(async () => {
      client.streamReady.resolve();
      await session!.actions.sendPrompt('hello');
      await session!.actions.cancel();
      await session!.actions.createSession();
    });
    expect(submitPrompt.mock.calls[0]?.[0].sessionId).toBe('existing');
    expect(cancel.mock.calls[0]?.[0]).toBe('existing');
    expect(create.mock.calls[0]?.[1]).toMatchObject({
      workspaceCwd: cwd,
      sessionScope: 'thread',
    });
    expect(nativeCreate).not.toHaveBeenCalled();
    expect(nativeLoad).not.toHaveBeenCalled();
  });

  it('parks a retained worktree 409 raised by workspace adapter load', async () => {
    const client = new FakeAdapterClient({
      baseUrl: 'http://host.example',
    });
    const cwd = '/registered';
    const load = vi
      .fn<WebShellWorkspaceSessionAdapter['load']>()
      .mockRejectedValue(
        new DaemonHttpError(
          409,
          { code: 'worktree_restore_unavailable', sessionId: 'retained' },
          'retained',
        ),
      );
    const adapter: WebShellWorkspaceSessionAdapter = {
      supportsWorkspace: true,
      createClient: () => client,
      create: vi.fn(),
      load,
      submitPrompt: vi.fn(),
    };
    let session: DaemonSessionContextValue | undefined;
    function Harness() {
      session = useDaemonSession();
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl="http://host.example"
          sessionAdapter={adapter}
        >
          <DaemonSessionProvider
            sessionContext={{ kind: 'workspace', cwd }}
            sessionId="retained"
            sessionAdapter={adapter}
            prefetchSkills={false}
            prefetchGitBranch={false}
            autoReconnect
            reconnectDelayMs={1}
            maxReconnectDelayMs={1}
          >
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(session?.connection).toMatchObject({
        status: 'error',
        sessionId: 'retained',
        workspaceCwd: cwd,
        retainedWorktree: { sessionId: 'retained', workspaceCwd: cwd },
      }),
    );
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([
    ['existing', '/other'],
    ['different', '/registered'],
  ])(
    'detaches a mismatched workspace result (%s, %s)',
    (sessionId, workspaceCwd) => {
      const client = new FakeAdapterClient({ baseUrl: 'http://host.example' });
      const owner = new DaemonSessionClient({
        client,
        session: { sessionId, workspaceCwd, attached: false },
      });
      expect(() =>
        requireWorkspaceSession(owner, '/registered', 'existing'),
      ).toThrow('different session or workspace');
      expect(client.detachMock).toHaveBeenCalledWith(sessionId);
    },
  );

  it('detaches an action-created adapter session whose host omits clientId', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
    const client = new FakeAdapterClient({
      baseUrl: 'http://host.example',
    });
    const loadPromise = Promise.withResolvers<DaemonSessionClient>();
    const load = vi.fn(async () => loadPromise.promise);
    const adapter: WebShellSessionAdapter = {
      createClient: () => client,
      create: async (daemonClient) =>
        new DaemonSessionClient({
          client: daemonClient,
          session: {
            sessionId: 'sa-created-no-client-id',
            attached: false,
            sourceType: 'standalone',
            context: { kind: 'standalone' },
          },
        }),
      load,
      submitPrompt: async () => {
        throw new Error('unused');
      },
    };
    let session: DaemonSessionContextValue | undefined;
    function Harness() {
      session = useDaemonSession();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <DaemonWorkspaceProvider
          baseUrl="http://host.example"
          sessionAdapter={adapter}
        >
          <DaemonSessionProvider
            sessionContext={{ kind: 'standalone' }}
            sessionId="sa-pending-no-client-id"
            sessionAdapter={adapter}
          >
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      ),
    );
    expect(session).toBeDefined();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await act(async () => {
      await session!.actions.createSession({
        sessionContext: { kind: 'standalone' },
      });
    });
    await vi.waitFor(() =>
      expect(session!.connection.sessionId).toBe('sa-created-no-client-id'),
    );
    loadPromise.resolve(
      new DaemonSessionClient({
        client,
        session: {
          sessionId: 'sa-pending-no-client-id',
          attached: false,
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      }),
    );
    await act(async () => root!.unmount());
    root = undefined;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(client.detachMock).toHaveBeenCalledTimes(2);
    expect(client.detachMock).toHaveBeenCalledWith('sa-created-no-client-id');
    expect(
      fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes('/detach'),
      ),
    ).toHaveLength(0);
  });

  it('detaches a pending adapter session after the adapter prop disappears', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
    const client = new FakeAdapterClient({
      baseUrl: 'http://host.example',
    });
    const loaded = Promise.withResolvers<DaemonSessionClient>();
    const load = vi.fn(async () => loaded.promise);
    const adapter: WebShellSessionAdapter = {
      createClient: () => client,
      create: async () => {
        throw new Error('unused');
      },
      load,
      submitPrompt: async () => {
        throw new Error('unused');
      },
    };
    const renderTree = (currentAdapter?: WebShellSessionAdapter) => (
      <DaemonWorkspaceProvider
        baseUrl="http://host.example"
        {...(currentAdapter ? { sessionAdapter: currentAdapter } : {})}
      >
        <DaemonSessionProvider
          sessionContext={{ kind: 'standalone' }}
          sessionId="sa-pending"
          {...(currentAdapter ? { sessionAdapter: currentAdapter } : {})}
        />
      </DaemonWorkspaceProvider>
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(renderTree(adapter)));
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));

    await act(async () => root!.render(renderTree()));
    loaded.resolve(
      new DaemonSessionClient({
        client,
        session: {
          sessionId: 'sa-pending',
          attached: false,
          clientId: 'client-adapter-1',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      }),
    );
    await vi.waitFor(() => expect(client.detachMock).toHaveBeenCalledTimes(1));

    expect(
      fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes('/detach'),
      ),
    ).toHaveLength(0);
  });
});
