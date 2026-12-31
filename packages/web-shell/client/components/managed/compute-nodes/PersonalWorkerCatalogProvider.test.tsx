// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  subscribeManagedWorkspaceRefresh,
  subscribeManagedWorkspaceRemoval,
} from '../local-workspace-managed-import-state';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import { useAppPersonalWorkerBridge } from './AppPersonalWorkerBridge';
import {
  PersonalWorkerCatalogProvider,
  usePersonalWorkerCatalog,
  type PersonalWorkerCatalogValue,
} from './PersonalWorkerCatalogProvider';
import {
  flushMicrotasks,
  jsonResponse,
  makePersonalWorkspace,
  makeWorkerNode,
} from './personal-worker-test-fixtures';
import type {
  PersonalWorkspaceRecord,
  WorkerGatewayRequester,
} from './worker-gateway-client';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('PersonalWorkerCatalogProvider & AppPersonalWorkerBridge', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: PersonalWorkerCatalogValue;

  function Probe() {
    latest = usePersonalWorkerCatalog();
    return null;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    document
      .querySelectorAll('meta[name="qwen-managed-app"]')
      .forEach((el) => el.remove());
    vi.restoreAllMocks();
    await act(async () => {
      root.unmount();
    });
    vi.useRealTimers();
    container.remove();
  });

  it('refreshes only nodes while visible and stops without limits', async () => {
    vi.useFakeTimers();
    const ws = makePersonalWorkspace();
    let node = makeWorkerNode({ activeSessions: 8 });
    const request = vi.fn<WorkerGatewayRequester>(async (path) =>
      path.includes('/nodes')
        ? jsonResponse({ nodes: [node] })
        : jsonResponse({ workspaces: [ws] }),
    );
    const capacity = () => latest.getWorkspaceMeta(ws.workspaceId)?.capacity;
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    expect(capacity()?.activeSessions).toBe(8);

    node = makeWorkerNode();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(capacity()?.activeSessions).toBe(0);
    hidden.mockReturnValue(true);
    node = makeWorkerNode({ activeTurns: 4 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(request).toHaveBeenCalledTimes(3);
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(capacity()?.activeTurns).toBe(4);

    node = makeWorkerNode({ maxSessions: undefined, maxTurns: undefined });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // Without capacity limits, fast 10s capacity polling stops; reachability
    // checks slow down to 30s instead of stopping permanently.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(request).toHaveBeenCalledTimes(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(request).toHaveBeenCalledTimes(6);
    expect(
      request.mock.calls.filter(([path]) => path.endsWith('/workspaces')),
    ).toHaveLength(1);
  });

  it('clears stale active counts silently on poll failure and skips overlapping polls', async () => {
    vi.useFakeTimers();
    const ws = makePersonalWorkspace();
    let failNodes = false;
    let releasePoll: (() => void) | undefined;
    let nodeCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        nodeCalls += 1;
        if (nodeCalls === 2) {
          return new Promise<Response>((resolve) => {
            releasePoll = () =>
              resolve(
                jsonResponse({
                  nodes: [makeWorkerNode({ activeSessions: 8 })],
                }),
              );
          });
        }
        return failNodes
          ? jsonResponse({ error: 'Restarting' }, 503)
          : jsonResponse({ nodes: [makeWorkerNode({ activeSessions: 8 })] });
      }
      return jsonResponse({ workspaces: [ws] });
    });
    const capacity = () => latest.getWorkspaceMeta(ws.workspaceId)?.capacity;
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(capacity()?.activeSessions).toBe(8);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(nodeCalls).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(nodeCalls).toBe(2);

    await act(async () => {
      releasePoll?.();
      await flushMicrotasks();
    });
    expect(capacity()?.activeSessions).toBe(8);

    failNodes = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flushMicrotasks();
    });
    expect(capacity()).toMatchObject({ maxSessions: 8 });
    expect(capacity()?.activeSessions).toBeUndefined();
    expect(latest.error).toBeNull();

    await act(async () => {
      latest.refresh();
      await flushMicrotasks();
    });
    expect(latest.error).toBeTruthy();
  });

  it('retries a failed initial workspaces lookup during capacity polling until it recovers', async () => {
    vi.useFakeTimers();
    const ws = makePersonalWorkspace();
    let workspacesOk = false;
    let nodeActive = 4;
    let workspacesCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        return jsonResponse({
          nodes: [
            makeWorkerNode({ activeSessions: nodeActive, maxSessions: 8 }),
          ],
        });
      }
      workspacesCalls += 1;
      return workspacesOk
        ? jsonResponse({ workspaces: [ws] })
        : jsonResponse({ error: 'Restarting' }, 503);
    });
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(latest.supported).toBe(true);
    expect(
      latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName,
    ).toBeUndefined();
    expect(workspacesCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flushMicrotasks();
    });
    expect(workspacesCalls).toBe(2);
    expect(
      latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName,
    ).toBeUndefined();

    workspacesOk = true;
    nodeActive = 8;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flushMicrotasks();
    });
    expect(workspacesCalls).toBe(3);
    expect(latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName).toBe(
      'MacBook Pro',
    );
    expect(
      latest.getWorkspaceMeta(ws.workspaceId)?.capacity?.activeSessions,
    ).toBe(8);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      await flushMicrotasks();
    });
    expect(workspacesCalls).toBe(3);
  });

  it('makes zero requests when disabled and still falls back on 16-hex pw_ IDs', async () => {
    const request = vi.fn<WorkerGatewayRequester>();
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled={false} request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();

    expect(request).not.toHaveBeenCalled();
    expect(latest.active).toBe(false);
    expect(latest.supported).toBe(false);
    expect(latest.hasPersonalWorkerContext).toBe(false);
    expect(latest.getWorkspaceMeta('pw_e3690eef6ced117d')).toEqual({
      workspaceId: 'pw_e3690eef6ced117d',
    });
    expect(latest.getWorkspaceMeta('pw_not_a_worker')).toBeUndefined();
  });

  it('loads sorted nodes/workspaces, treats 404 as unsupported, and degrades gracefully on 503', async () => {
    let mode: 'ok' | '503' | '404' = 'ok';
    const offlineNode = makeWorkerNode({
      nodeId: 'node-offline',
      displayName: 'Old Linux',
      online: false,
      onlineState: 'OFFLINE',
    });
    const onlineNode = makeWorkerNode();
    const ws = makePersonalWorkspace();

    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (mode === '404') return jsonResponse({ error: 'Not Found' }, 404);
      if (mode === '503') return jsonResponse({ error: 'Restarting' }, 503);
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [offlineNode, onlineNode] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [ws] });
      }
      return jsonResponse({}, 404);
    });

    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();

    expect(latest.supported).toBe(true);
    expect(latest.nodes.map((n) => n.nodeId)).toEqual([
      'node-mac-128',
      'node-offline',
    ]);
    expect(latest.getWorkspaceMeta(ws.workspaceId)).toMatchObject({
      nodeId: 'node-mac-128',
      nodeDisplayName: 'MacBook Pro',
      canonicalRoot: '/Users/wenshao/git/fastjson2',
    });

    // Transient 503 preserves previously loaded metadata.
    mode = '503';
    await act(async () => {
      latest.refresh();
    });
    await flushMicrotasks();
    expect(latest.error).toBeTruthy();
    expect(latest.nodes).toHaveLength(2);
    expect(latest.getWorkspaceMeta(ws.workspaceId)?.capacity).toEqual({
      maxSessions: 8,
      maxTurns: 4,
    });
    expect(latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName).toBe(
      'MacBook Pro',
    );

    // 404 disables cleanly without surfacing an error.
    mode = '404';
    await act(async () => {
      latest.refresh();
    });
    await flushMicrotasks();
    expect(latest.supported).toBe(false);
    expect(latest.error).toBeNull();
    expect(latest.nodes).toEqual([]);
  });

  it('does not loop on unmemoized request functions, supports enabled false->true, and does not let a disabled outer provider shadow an inner enabled provider (C6)', async () => {
    let calls = 0;
    const node = makeWorkerNode();
    const makeInlineRequester = (): WorkerGatewayRequester => async (path) => {
      calls += 1;
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse({}, 404);
    };

    // 1. Start disabled, then toggle enabled false -> true with unmemoized request.
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider
          enabled={false}
          request={makeInlineRequester()}
        >
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(latest.supported).toBe(false);
    expect(calls).toBe(0);

    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={makeInlineRequester()}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(latest.supported).toBe(true);
    expect(calls).toBe(2); // 1 listNodes + 1 listWorkspaces

    // Re-rendering with a brand-new inline request callback does not trigger refetch loops.
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={makeInlineRequester()}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(calls).toBe(2);

    // 2. Disabled outer provider must NOT shadow an inner enabled provider.
    let innerCalls = 0;
    const innerRequest: WorkerGatewayRequester = async (path) => {
      innerCalls += 1;
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      return jsonResponse({ workspaces: [] });
    };

    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled={false}>
          <PersonalWorkerCatalogProvider enabled request={innerRequest}>
            <Probe />
          </PersonalWorkerCatalogProvider>
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(innerCalls).toBe(2);
    expect(latest.active).toBe(true);
    expect(latest.supported).toBe(true);
    expect(latest.nodes).toHaveLength(1);
  });

  it('resets cached catalog across scopeKey changes and binds App bridge strictly to page origin even when a remote daemon host is focused (C3)', async () => {
    const scopeANode = makeWorkerNode({
      nodeId: 'node-a',
      displayName: 'Mac A',
    });
    const scopeBNode = makeWorkerNode({
      nodeId: 'node-b',
      displayName: 'Mac B',
    });
    let activeScope = 'scope-a';

    let resolveScopeB: (() => void) | undefined;
    const scopeBReady = new Promise<void>((resolve) => {
      resolveScopeB = resolve;
    });
    const wsA = makePersonalWorkspace({ nodeId: 'node-a' });
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (activeScope === 'scope-b') {
        await scopeBReady;
      }
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({
          nodes: [activeScope === 'scope-a' ? scopeANode : scopeBNode],
        });
      }
      return jsonResponse({
        workspaces: activeScope === 'scope-a' ? [wsA] : [],
      });
    });

    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider
          enabled
          scopeKey="scope-a"
          request={request}
        >
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(latest.nodes.map((n) => n.nodeId)).toEqual(['node-a']);
    expect(latest.workspaces).toHaveLength(1);
    expect(latest.supported).toBe(true);

    // Switching scopeKey clears cached nodes/workspaces/supported immediately before new data resolves (C2).
    activeScope = 'scope-b';
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider
          enabled
          scopeKey="scope-b"
          request={request}
        >
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    expect(latest.supported).toBeNull();
    expect(latest.nodes).toEqual([]);
    expect(latest.workspaces).toEqual([]);

    resolveScopeB?.();
    await flushMicrotasks();
    expect(latest.supported).toBe(true);
    expect(latest.nodes.map((n) => n.nodeId)).toEqual(['node-b']);
    expect(latest.workspaces).toEqual([]);

    // Verify useAppPersonalWorkerBridge targets page origin (C3) and reloads on local token rotation (S5).
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'qwen-managed-app');
    meta.setAttribute('content', 'true');
    document.head.appendChild(meta);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.split('?')[0].endsWith('/v1/personal-workers/nodes')) {
          return jsonResponse({ nodes: [scopeANode] });
        }
        return jsonResponse({ workspaces: [] });
      });

    const stubProvider = {
      storageKey: 'managed:local',
    } as ManagedAgentProvider;
    function BridgeProbe({
      baseUrl,
      token,
    }: {
      baseUrl: string;
      token: string;
    }) {
      useAppPersonalWorkerBridge({
        managedAgentProvider: stubProvider,
        managedProviderKey: stubProvider.storageKey,
        workspaceBaseUrl: baseUrl,
        workspaceToken: token,
        selectedLanguage: 'en',
        managedModeLabel: 'Managed',
      });
      return null;
    }

    await act(async () => {
      root.render(
        <BridgeProbe
          baseUrl="https://remote-fanout.example:4170"
          token="remote-fanout-secret-token"
        />,
      );
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalled();
    for (const [calledUrl, calledInit] of fetchSpy.mock.calls) {
      expect(String(calledUrl)).not.toContain('remote-fanout.example');
      expect(String(calledUrl)).toContain(window.location.origin);
      const authHeader = new Headers(calledInit?.headers).get('authorization');
      expect(authHeader ?? '').not.toContain('remote-fanout-secret-token');
    }

    // Local token rotation on page origin triggers a fresh reload with the rotated token.
    fetchSpy.mockClear();
    await act(async () => {
      root.render(
        <BridgeProbe baseUrl={window.location.origin} token="tok-v1" />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      root.render(
        <BridgeProbe baseUrl={window.location.origin} token="tok-v2" />,
      );
    });
    await flushMicrotasks();
    const authHeaders = fetchSpy.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('authorization'),
    );
    expect(authHeaders).toContain('Bearer tok-v1');
    expect(authHeaders).toContain('Bearer tok-v2');
  });

  it('refreshes workspace lists on both success and failure and keeps server state', async () => {
    const ws = makePersonalWorkspace();
    let serverWorkspaces: PersonalWorkspaceRecord[] = [ws];
    let succeed = false;
    const request: WorkerGatewayRequester = async (path) => {
      if (path.endsWith('/manage')) {
        return succeed ? jsonResponse({ ok: true }) : jsonResponse({}, 409);
      }
      if (path.endsWith('/workspaces')) {
        return jsonResponse({ workspaces: serverWorkspaces });
      }
      return jsonResponse({ nodes: [makeWorkerNode()] });
    };
    const refresh = vi.fn();
    const unsubscribeRefresh = subscribeManagedWorkspaceRefresh(
      'provider:local',
      refresh,
    );
    const unsubscribeRemoval = subscribeManagedWorkspaceRemoval(
      'provider:local',
      refresh,
    );
    try {
      await act(async () => {
        root.render(
          <PersonalWorkerCatalogProvider
            enabled
            request={request}
            managedProviderStorageKey="provider:local"
          >
            <Probe />
          </PersonalWorkerCatalogProvider>,
        );
      });
      await flushMicrotasks();
      const remove = () =>
        latest.manageWorkspace!(ws.workspaceId, { operation: 'remove' });
      await act(async () => {
        await expect(remove()).rejects.toMatchObject({ status: 409 });
      });
      await flushMicrotasks();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(latest.workspaces).toEqual([ws]);

      serverWorkspaces = [];
      await act(async () => {
        await expect(remove()).rejects.toMatchObject({ status: 409 });
      });
      await flushMicrotasks();
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(refresh.mock.calls.flat().filter(Boolean)).toEqual([]);
      expect(latest.workspaces).toEqual([]);

      // A new binding may not be visible in list responses yet.
      await act(async () => {
        latest.notifyWorkspaceBound(ws);
      });
      await flushMicrotasks();
      expect(latest.workspaces).toEqual([ws]);

      succeed = true;
      await act(async () => {
        await remove();
      });
      await flushMicrotasks();
      expect(refresh).toHaveBeenCalledTimes(4);
      expect(refresh).toHaveBeenLastCalledWith(ws.workspaceId);
      expect(latest.workspaces).toEqual([]);
    } finally {
      unsubscribeRefresh();
      unsubscribeRemoval();
    }
  });

  it('optimistically inserts bound workspaces and notifies managed workspace subscribers', async () => {
    const node = makeWorkerNode();
    const initialWorkspaces: PersonalWorkspaceRecord[] = [];
    const bound = makePersonalWorkspace({
      workspaceId: 'pw_aaaaaaaaaaaaaaaa',
      canonicalRoot: '/Users/wenshao/git/new-repo',
      displayName: 'new-repo',
    });

    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: initialWorkspaces });
      }
      return jsonResponse({}, 404);
    });

    const managedRefreshSpy = vi.fn();
    const unsubscribe = subscribeManagedWorkspaceRefresh(
      'provider:local',
      managedRefreshSpy,
    );

    try {
      await act(async () => {
        root.render(
          <PersonalWorkerCatalogProvider
            enabled
            request={request}
            managedProviderStorageKey="provider:local"
          >
            <Probe />
          </PersonalWorkerCatalogProvider>,
        );
      });
      await flushMicrotasks();

      initialWorkspaces.push(bound);
      await act(async () => {
        latest.notifyWorkspaceBound(bound);
      });
      await flushMicrotasks();

      expect(managedRefreshSpy).toHaveBeenCalledTimes(1);
      expect(latest.getWorkspaceMeta(bound.workspaceId)).toMatchObject({
        nodeDisplayName: 'MacBook Pro',
        canonicalRoot: '/Users/wenshao/git/new-repo',
      });
    } finally {
      unsubscribe();
    }
  });

  it('preserves loaded workspaces when a later /workspaces lookup reports unsupported', async () => {
    const ws = makePersonalWorkspace();
    let wsSupported = true;
    let workspacesCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        return jsonResponse({
          nodes: [makeWorkerNode({ activeSessions: 4, maxSessions: 8 })],
        });
      }
      workspacesCalls += 1;
      return wsSupported
        ? jsonResponse({ workspaces: [ws] })
        : jsonResponse({ error: 'Not Found' }, 404);
    });
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(latest.workspaces).toHaveLength(1);

    wsSupported = false;
    await act(async () => {
      latest.refresh();
      await flushMicrotasks();
    });
    await flushMicrotasks();
    expect(workspacesCalls).toBe(2);
    expect(latest.workspaces).toHaveLength(1);
    expect(latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName).toBe(
      'MacBook Pro',
    );
  });

  it('stops retrying /workspaces after a failed lookup turns unsupported on a poll', async () => {
    vi.useFakeTimers();
    const ws = makePersonalWorkspace();
    let wsMode: 'ok' | '503' | '404' = 'ok';
    let workspacesCalls = 0;
    let nodeCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        nodeCalls += 1;
        return jsonResponse({
          nodes: [makeWorkerNode({ activeSessions: 4, maxSessions: 8 })],
        });
      }
      workspacesCalls += 1;
      return wsMode === 'ok'
        ? jsonResponse({ workspaces: [ws] })
        : wsMode === '503'
          ? jsonResponse({ error: 'Restarting' }, 503)
          : jsonResponse({ error: 'Not Found' }, 404);
    });
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(workspacesCalls).toBe(1);
    expect(latest.workspaces).toHaveLength(1);

    wsMode = '503';
    await act(async () => {
      latest.refresh();
      await flushMicrotasks();
    });
    expect(workspacesCalls).toBe(2);
    expect(latest.workspaces).toHaveLength(1);

    wsMode = '404';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flushMicrotasks();
    });
    expect(workspacesCalls).toBe(3);
    const nodesAfterFirstPoll = nodeCalls;

    for (let i = 0; i < 2; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await flushMicrotasks();
      });
    }
    expect(workspacesCalls).toBe(3);
    expect(nodeCalls).toBeGreaterThan(nodesAfterFirstPoll);
  });

  it('stops retrying /workspaces on permanent 4xx failures', async () => {
    vi.useFakeTimers();
    let workspacesCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        return jsonResponse({
          nodes: [makeWorkerNode({ maxSessions: 8 })],
        });
      }
      workspacesCalls += 1;
      return jsonResponse({ error: 'Forbidden' }, 403);
    });
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(workspacesCalls).toBe(1);

    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await flushMicrotasks();
      });
    }
    expect(workspacesCalls).toBe(1);
  });

  it('publishes updated node allowedRoots, capabilities and limits on polls and manual refresh', async () => {
    vi.useFakeTimers();
    let allowedRoots = ['/old-root'];
    let capabilities = ['git'];
    let maxSessions = 8;
    const ws = makePersonalWorkspace();
    const request = vi.fn<WorkerGatewayRequester>(async (path) =>
      path.includes('/nodes')
        ? jsonResponse({
            nodes: [
              makeWorkerNode({
                allowedRoots,
                capabilities,
                maxSessions,
                activeSessions: 1,
              }),
            ],
          })
        : jsonResponse({ workspaces: [ws] }),
    );
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(latest.nodes[0].allowedRoots).toEqual(['/old-root']);

    allowedRoots = ['/new-root'];
    capabilities = ['git', 'fg-shell/1'];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flushMicrotasks();
    });
    expect(latest.nodes[0].allowedRoots).toEqual(['/new-root']);
    expect(latest.nodes[0].capabilities).toEqual(['git', 'fg-shell/1']);

    allowedRoots = ['/manual-root'];
    maxSessions = 16;
    await act(async () => {
      latest.refresh();
      await flushMicrotasks();
    });
    expect(latest.nodes[0].allowedRoots).toEqual(['/manual-root']);
    expect(latest.nodes[0].maxSessions).toBe(16);
  });

  it('aborts an in-flight poll when refresh is triggered manually', async () => {
    vi.useFakeTimers();
    const ws = makePersonalWorkspace();
    let nodeCalls = 0;
    let workspacesCalls = 0;
    let releasePoll: (() => void) | undefined;
    const request = vi.fn<WorkerGatewayRequester>((path) => {
      if (path.includes('/nodes')) {
        nodeCalls += 1;
        if (nodeCalls === 2) {
          return new Promise<Response>((resolve) => {
            releasePoll = () =>
              resolve(
                jsonResponse({
                  nodes: [makeWorkerNode({ activeSessions: 8 })],
                }),
              );
          });
        }
        return Promise.resolve(
          jsonResponse({ nodes: [makeWorkerNode({ activeSessions: 3 })] }),
        );
      }
      workspacesCalls += 1;
      return Promise.resolve(jsonResponse({ workspaces: [ws] }));
    });
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(nodeCalls).toBe(1);
    expect(workspacesCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(nodeCalls).toBe(2);
    expect(workspacesCalls).toBe(1);

    await act(async () => {
      latest.refresh();
      await flushMicrotasks();
    });
    expect(nodeCalls).toBe(3);
    expect(workspacesCalls).toBe(2);

    await act(async () => {
      releasePoll?.();
      await flushMicrotasks();
    });
    expect(
      latest.getWorkspaceMeta(ws.workspaceId)?.capacity?.activeSessions,
    ).toBe(3);
  });

  it('keeps an optimistically bound workspace until /workspaces snapshots confirm it', async () => {
    vi.useFakeTimers();
    const ws = makePersonalWorkspace();
    let serverWorkspaces = [] as (typeof ws)[];
    let nodeCalls = 0;
    let workspacesCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        nodeCalls += 1;
        return jsonResponse({
          nodes: [makeWorkerNode({ activeSessions: 2, maxSessions: 8 })],
        });
      }
      workspacesCalls += 1;
      return jsonResponse({ workspaces: serverWorkspaces });
    });
    await act(async () => {
      root.render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
    });
    await flushMicrotasks();
    expect(latest.workspaces).toHaveLength(0);

    await act(async () => {
      latest.notifyWorkspaceBound(ws);
      await flushMicrotasks();
    });
    await flushMicrotasks();
    expect(workspacesCalls).toBeGreaterThanOrEqual(2);
    expect(latest.workspaces).toHaveLength(1);
    expect(latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName).toBe(
      'MacBook Pro',
    );

    const nodesBeforePoll = nodeCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flushMicrotasks();
    });
    expect(nodeCalls).toBeGreaterThan(nodesBeforePoll);
    expect(latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName).toBe(
      'MacBook Pro',
    );

    serverWorkspaces = [ws];
    await act(async () => {
      latest.refresh();
      await flushMicrotasks();
    });
    expect(latest.workspaces).toHaveLength(1);
    expect(latest.getWorkspaceMeta(ws.workspaceId)?.nodeDisplayName).toBe(
      'MacBook Pro',
    );
  });
});
