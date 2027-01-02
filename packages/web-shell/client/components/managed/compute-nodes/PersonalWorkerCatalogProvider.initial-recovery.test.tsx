// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PersonalWorkerCatalogProvider,
  usePersonalWorkerCatalog,
  type PersonalWorkerCatalogValue,
} from './PersonalWorkerCatalogProvider';
import {
  jsonResponse,
  makePersonalWorkspace,
  makeWorkerNode,
} from './personal-worker-test-fixtures';
import type {
  WorkerGatewayNode,
  WorkerGatewayRequester,
} from './worker-gateway-client';

const workspace = makePersonalWorkspace();
const noLimits = { maxSessions: undefined, maxTurns: undefined };
let catalog: PersonalWorkerCatalogValue;

function Probe() {
  catalog = usePersonalWorkerCatalog();
  return null;
}

describe('PersonalWorkerCatalogProvider initial transient /nodes recovery', () => {
  let hidden = false;

  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  const dispatchVisibility = () =>
    act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

  it.each(['visibility', 'refresh'])(
    'renews an exhausted workspace budget even if the first %s node probe fails',
    async (trigger) => {
      let nodes = 0;
      let lists = 0;
      const request: WorkerGatewayRequester = async (path) => {
        if (path.includes('/nodes')) {
          return ++nodes === 4
            ? jsonResponse({}, 503)
            : jsonResponse({ nodes: [makeWorkerNode()] });
        }
        return ++lists <= 3
          ? jsonResponse({}, 503)
          : jsonResponse({ workspaces: [workspace] });
      };
      render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
      await tick(0);
      await tick(40_000);
      expect([nodes, lists]).toEqual([3, 3]);
      if (trigger === 'visibility') await dispatchVisibility();
      else await act(async () => catalog.refresh());
      expect([nodes, lists]).toEqual([4, 3]);
      hidden = true;
      await tick(20_000);
      expect(nodes).toBe(4);
      hidden = false;
      await tick(10_000);
      expect([nodes, lists]).toEqual([5, 4]);
      expect(catalog.getWorkspaceMeta(workspace.workspaceId)?.nodeState).toBe(
        'ONLINE',
      );
      await tick(20_000);
      expect([nodes, lists]).toEqual([7, 4]);
    },
  );

  it.each([
    'nodes-first',
    'workspaces-first',
    'loaded',
    'empty',
    'access-denied-401',
    'access-denied-403',
    'unsupported',
  ] as const)('rechecks on visibility only when needed (%s)', async (arm) => {
    let failed = true;
    let phase = 'open';
    const calls: string[] = [];
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      const isNodes = path.includes('/nodes');
      calls.push(`${phase}:${isNodes ? 'nodes' : 'workspaces'}`);
      if (
        failed &&
        ((isNodes &&
          (arm === 'nodes-first' ||
            arm === 'access-denied-401' ||
            arm === 'access-denied-403' ||
            arm === 'unsupported')) ||
          (!isNodes && arm === 'workspaces-first'))
      ) {
        const status =
          arm === 'access-denied-401'
            ? 401
            : arm === 'access-denied-403'
              ? 403
              : arm === 'unsupported'
                ? 404
                : 503;
        return jsonResponse({ error: `err-${status}` }, status);
      }
      return jsonResponse(
        isNodes
          ? { nodes: [makeWorkerNode(noLimits)] }
          : { workspaces: arm === 'empty' ? [] : [workspace] },
      );
    });

    render(
      <PersonalWorkerCatalogProvider
        enabled
        request={request}
        scopeKey="tenant-1"
      >
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    const initialCalls = calls.length;

    // Stay completely silent while hidden.
    hidden = true;
    phase = 'hidden';
    await dispatchVisibility();
    await tick(60_000);
    expect(calls).toHaveLength(initialCalls);

    // Return to foreground with gateway healthy.
    phase = 'visible';
    hidden = false;
    failed = false;
    await dispatchVisibility();
    await tick(0);

    if (
      arm === 'nodes-first' ||
      arm === 'workspaces-first' ||
      arm === 'loaded'
    ) {
      expect(catalog.getWorkspaceMeta(workspace.workspaceId)?.nodeState).toBe(
        'ONLINE',
      );
      expect(catalog.workspaces).toEqual([workspace]);
      expect(catalog.error).toBeNull();
      if (arm === 'loaded') {
        expect(calls).toEqual([
          'open:nodes',
          'open:workspaces',
          'visible:nodes',
        ]);
      } else {
        expect(calls.slice(initialCalls)).toEqual([
          'visible:nodes',
          'visible:workspaces',
        ]);
      }

      // Subsequent poll switches to 30s reachability (not 10s retry) and refreshes only /nodes.
      phase = 'next';
      const afterRecovery = calls.length;
      await tick(20_000);
      expect(calls).toHaveLength(afterRecovery);
      await tick(10_000);
      expect(calls.slice(afterRecovery)).toEqual(['next:nodes']);
      expect(calls.filter((c) => c.endsWith(':workspaces'))).toHaveLength(
        arm === 'workspaces-first' ? 2 : 1,
      );
    } else {
      expect(calls).toHaveLength(initialCalls);
      phase = 'later';
      await tick(60_000);
      expect(calls).toHaveLength(initialCalls);
    }
  });

  it('becomes silent once initial transient /nodes failure recovers and confirms zero bound workspaces', async () => {
    let failNodes = true;
    const calls: string[] = [];
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      const isNodes = path.includes('/nodes');
      calls.push(isNodes ? 'nodes' : 'workspaces');
      if (isNodes && failNodes) return jsonResponse({ error: 'down' }, 503);
      return jsonResponse(
        isNodes ? { nodes: [makeWorkerNode(noLimits)] } : { workspaces: [] },
      );
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    expect(calls).toEqual(['nodes']);

    hidden = true;
    await dispatchVisibility();
    await tick(60_000);
    expect(calls).toEqual(['nodes']);

    failNodes = false;
    hidden = false;
    await dispatchVisibility();
    await tick(0);
    expect(calls).toEqual(['nodes', 'nodes', 'workspaces']);
    expect(catalog.supported).toBe(true);
    expect(catalog.error).toBeNull();
    expect(catalog.workspaces).toEqual([]);

    // Confirmed empty: no periodic polling and no visibility re-probes.
    await tick(90_000);
    await dispatchVisibility();
    await tick(0);
    expect(calls).toEqual(['nodes', 'nodes', 'workspaces']);

    // A manual refresh that fails transiently after confirmed-empty stays silent.
    failNodes = true;
    await act(async () => catalog.refresh());
    await tick(0);
    const afterRefresh = [...calls];
    expect(afterRefresh).toEqual(['nodes', 'nodes', 'workspaces', 'nodes']);
    await tick(60_000);
    await dispatchVisibility();
    await tick(0);
    expect(calls).toEqual(afterRefresh);
  });

  it('keeps the foreground node update when a workspace binds before the empty retry renders', async () => {
    let node: WorkerGatewayNode | undefined;
    const request: WorkerGatewayRequester = async (path) => {
      if (!path.includes('/nodes')) return jsonResponse({ workspaces: [] });
      return node ? jsonResponse({ nodes: [node] }) : jsonResponse({}, 503);
    };
    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);

    // Keep the retry, binding and visibility event in one React batch.
    await act(async () => {
      node = makeWorkerNode({ online: false, onlineState: 'OFFLINE' });
      await vi.advanceTimersByTimeAsync(10_000);
      node = makeWorkerNode();
      catalog.notifyWorkspaceBound(workspace);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      node = undefined;
    });

    // The failed refresh should preserve the foreground probe's result.
    expect(catalog.getWorkspaceMeta(workspace.workspaceId)).toMatchObject({
      nodeState: 'UNKNOWN',
      lastKnownNodeState: 'ONLINE',
    });
  });

  it('renews the node retry budget after a failed manual refresh exhausts it', async () => {
    let nodeCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (!path.includes('/nodes')) {
        return jsonResponse({ workspaces: [workspace] });
      }
      nodeCalls += 1;
      return jsonResponse({ error: 'down' }, 503);
    });
    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    await tick(60_000);
    expect(nodeCalls).toBe(3);
    await tick(60_000);
    expect(nodeCalls).toBe(3);

    await act(async () => catalog.refresh());
    await tick(0);
    expect(nodeCalls).toBe(4);
    await tick(10_000);
    expect(nodeCalls).toBe(5);
    await tick(10_000);
    expect(nodeCalls).toBe(6);
    await tick(60_000);
    expect(nodeCalls).toBe(6);
  });

  it('stops visibility retries when a pending workspace failure meets a permanent node 403', async () => {
    let nodeCalls = 0;
    let wsCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (!path.includes('/nodes')) {
        wsCalls += 1;
        return jsonResponse({ error: '503' }, 503);
      }
      nodeCalls += 1;
      return nodeCalls === 1
        ? jsonResponse({ nodes: [makeWorkerNode(noLimits)] })
        : jsonResponse({ error: '403' }, 403);
    });
    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    expect([nodeCalls, wsCalls]).toEqual([1, 1]);
    await tick(10_000);
    expect([nodeCalls, wsCalls]).toEqual([2, 1]);
    await dispatchVisibility();
    await tick(0);
    await tick(60_000);
    expect(nodeCalls).toBe(2);
  });

  it('classifies a timed-out initial node probe as transient and retries', async () => {
    let nodeCalls = 0;
    let firstSignal: AbortSignal | undefined;
    const request = vi.fn<WorkerGatewayRequester>((path, init) => {
      if (!path.includes('/nodes')) {
        return Promise.resolve(jsonResponse({ workspaces: [] }));
      }
      nodeCalls += 1;
      if (nodeCalls === 1) {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(jsonResponse({ error: 'down' }, 503));
    });
    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    expect(nodeCalls).toBe(1);
    expect(catalog.error).toBeNull();
    await tick(30_000);
    expect(firstSignal?.aborted).toBe(true);
    expect(catalog.error).toMatch(/timed out/);
    expect(catalog.supported).toBeNull();
    await tick(10_000);
    expect(nodeCalls).toBe(2);
  });

  it('bounds retries on persistent initial 503, retries boundedly after visibility return, and stops permanently on 403', async () => {
    let status = 503;
    let nodeCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        nodeCalls += 1;
        return jsonResponse({ error: `http-${status}` }, status);
      }
      return jsonResponse({ workspaces: [workspace] });
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    expect(nodeCalls).toBe(1);

    // Bounded to 3 total attempts (initial + 2 timed retries), then stops.
    await tick(60_000);
    expect(nodeCalls).toBe(3);

    // Visibility return gets one fresh bounded budget (3 attempts), then stops again.
    hidden = true;
    await dispatchVisibility();
    hidden = false;
    await dispatchVisibility();
    await tick(0);
    expect(nodeCalls).toBe(4);
    await tick(60_000);
    expect(nodeCalls).toBe(6);

    // Turning into permanent 403 stops both timed retries and visibility re-probes.
    status = 403;
    hidden = true;
    await dispatchVisibility();
    hidden = false;
    await dispatchVisibility();
    await tick(0);
    expect(nodeCalls).toBe(7);

    await tick(60_000);
    hidden = true;
    await dispatchVisibility();
    hidden = false;
    await dispatchVisibility();
    await tick(60_000);
    expect(nodeCalls).toBe(7);
  });

  it('recovers through chained initial /nodes 503 followed by transient /workspaces 503', async () => {
    let failNodes = true;
    let failWorkspaces = true;
    const calls: string[] = [];
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      const isNodes = path.includes('/nodes');
      calls.push(isNodes ? 'nodes' : 'workspaces');
      if (isNodes && failNodes) return jsonResponse({ error: '503' }, 503);
      if (!isNodes && failWorkspaces)
        return jsonResponse({ error: '503' }, 503);
      return jsonResponse(
        isNodes
          ? { nodes: [makeWorkerNode(noLimits)] }
          : { workspaces: [workspace] },
      );
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    expect(calls).toEqual(['nodes']);

    // Nodes recover on visibility return, workspaces transiently fail -> bounded retry recovers.
    failNodes = false;
    await dispatchVisibility();
    await tick(0);
    expect(calls).toEqual(['nodes', 'nodes', 'workspaces']);
    expect(catalog.workspaces).toEqual([]);

    failWorkspaces = false;
    await tick(10_000);
    expect(calls).toEqual([
      'nodes',
      'nodes',
      'workspaces',
      'nodes',
      'workspaces',
    ]);
    expect(catalog.workspaces).toEqual([workspace]);
    expect(catalog.getWorkspaceMeta(workspace.workspaceId)?.nodeState).toBe(
      'ONLINE',
    );

    // Once workspaces succeeded, further polls only refresh /nodes at 30s.
    await tick(30_000);
    expect(calls).toEqual([
      'nodes',
      'nodes',
      'workspaces',
      'nodes',
      'workspaces',
      'nodes',
    ]);
  });

  it('prevents overlapping visibility probes and drops stale in-flight recovery across scopeKey changes', async () => {
    let scope = 'scope-a';
    let resolvePending: ((res: Response) => void) | null = null;
    let pendingSignal: AbortSignal | null | undefined;
    let scopeANodeCalls = 0;
    let scopeBNodeCalls = 0;

    const request = vi.fn<WorkerGatewayRequester>(async (path, init) => {
      if (scope === 'scope-a') {
        if (path.includes('/nodes')) {
          scopeANodeCalls += 1;
          if (scopeANodeCalls === 1) {
            return jsonResponse({ error: '503' }, 503);
          }
          pendingSignal = init?.signal;
          return new Promise<Response>((resolve) => {
            resolvePending = resolve;
          });
        }
        return jsonResponse({ workspaces: [workspace] });
      }
      if (path.includes('/nodes')) {
        scopeBNodeCalls += 1;
        return jsonResponse({
          nodes: [makeWorkerNode({ nodeId: 'node-b', ...noLimits })],
        });
      }
      return jsonResponse({ workspaces: [] });
    });

    const { rerender } = render(
      <PersonalWorkerCatalogProvider
        enabled
        scopeKey="scope-a"
        request={request}
      >
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    expect(scopeANodeCalls).toBe(1);

    // First visibility event starts probe; second event and timer while in-flight do not overlap.
    await dispatchVisibility();
    expect(scopeANodeCalls).toBe(2);
    await dispatchVisibility();
    await tick(10_000);
    expect(scopeANodeCalls).toBe(2);

    // Switching scopeKey aborts the in-flight recovery and resets cleanly.
    scope = 'scope-b';
    rerender(
      <PersonalWorkerCatalogProvider
        enabled
        scopeKey="scope-b"
        request={request}
      >
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(0);
    expect(pendingSignal?.aborted).toBe(true);
    expect(scopeBNodeCalls).toBe(1);
    expect(catalog.workspaces).toEqual([]);
    expect(catalog.nodes.map((n) => n.nodeId)).toEqual(['node-b']);

    // Resolving the aborted scope-a response cannot leak into scope-b.
    await act(async () => {
      resolvePending?.(
        jsonResponse({ nodes: [makeWorkerNode({ nodeId: 'node-a' })] }),
      );
      await Promise.resolve();
    });
    expect(catalog.nodes.map((n) => n.nodeId)).toEqual(['node-b']);
    expect(catalog.workspaces).toEqual([]);

    // Scope-b confirmed empty -> completely silent.
    await tick(60_000);
    await dispatchVisibility();
    await tick(0);
    expect(scopeBNodeCalls).toBe(1);
  });

  it('stays completely silent when disabled', async () => {
    const request = vi.fn<WorkerGatewayRequester>();
    render(
      <PersonalWorkerCatalogProvider enabled={false} request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await tick(60_000);
    await dispatchVisibility();
    await tick(0);
    expect(request).not.toHaveBeenCalled();
  });
});
