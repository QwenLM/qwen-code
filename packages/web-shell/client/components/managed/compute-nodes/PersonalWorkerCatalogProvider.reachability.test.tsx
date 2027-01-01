// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../../i18n';
import {
  PersonalWorkerCatalogProvider,
  usePersonalWorkerCatalog,
  type PersonalWorkerCatalogValue,
} from './PersonalWorkerCatalogProvider';
import { PersonalWorkerWorkspaceBadge } from './PersonalWorkerWorkspaceBadge';
import { WorkspaceExecutionTargetSection } from './WorkspaceExecutionTargetSection';
import {
  formatPersonalWorkerBadgeParts,
  formatPersonalWorkerBadgeText,
  formatPersonalWorkerNodeStateLabel,
  formatPersonalWorkerTooltip,
  resolvePersonalWorkerNodeState,
  resolvePersonalWorkerWorkspaceMeta,
  sortPersonalWorkerNodes,
} from './personal-worker-workspace-meta';
import {
  jsonResponse,
  makePersonalWorkspace,
  makeWorkerNode,
} from './personal-worker-test-fixtures';
import type { WorkerGatewayRequester } from './worker-gateway-client';
import { getWorkerWorkspaceMessages } from './worker-workspace-messages';

const workspace = makePersonalWorkspace();
const noLimits = { maxSessions: undefined, maxTurns: undefined };
let catalog: PersonalWorkerCatalogValue;
const meta = () => catalog.getWorkspaceMeta(workspace.workspaceId);

function Probe() {
  catalog = usePersonalWorkerCatalog();
  return null;
}

describe('PersonalWorkerCatalogProvider reachability', () => {
  let hiddenSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('marks nodes UNKNOWN with last-known detail on transient 503, bounds retries, and recovers on visibility or refresh', async () => {
    let fail = false;
    let nodeCalls = 0;
    let workspaceCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (!path.includes('/nodes')) {
        workspaceCalls += 1;
        return jsonResponse({ workspaces: [workspace] });
      }
      nodeCalls += 1;
      if (fail) return jsonResponse({ error: 'maintenance' }, 503);
      return jsonResponse({
        nodes: [makeWorkerNode({ activeSessions: 3, maxSessions: 8 })],
      });
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(meta()?.nodeState).toBe('ONLINE');
    expect(meta()?.lastKnownNodeState).toBeUndefined();
    expect(catalog.nodes[0]?.online).toBe(true);

    fail = true;
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(nodeCalls).toBe(2);
    expect(meta()?.nodeState).toBe('UNKNOWN');
    expect(meta()?.lastKnownNodeState).toBe('ONLINE');
    expect(meta()?.nodeDisplayName).toBe('MacBook Pro');
    expect(meta()?.canonicalRoot).toBe(workspace.canonicalRoot);
    expect(meta()?.capacity).toEqual({ maxSessions: 8, maxTurns: 4 });
    expect(catalog.workspaces).toHaveLength(1);
    expect(catalog.nodes[0]?.online).toBe(false);
    expect(catalog.nodes[0]?.onlineState).toBe('UNKNOWN');
    expect(catalog.error).toBeNull();

    // Two more bounded retries (total 3 consecutive failures), then stops polling.
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    expect(nodeCalls).toBe(4);
    expect(workspaceCalls).toBe(1);
    expect(meta()?.nodeState).toBe('UNKNOWN');

    // Visibility return probes once again and recovers cleanly.
    fail = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(nodeCalls).toBe(5);
    expect(workspaceCalls).toBe(1);
    expect(meta()?.nodeState).toBe('ONLINE');
    expect(meta()?.lastKnownNodeState).toBeUndefined();
    expect(meta()?.capacity?.activeSessions).toBe(3);
    expect(catalog.nodes[0]?.online).toBe(true);
  });

  it('refreshes bound workers without capacity limits at 30s and on visibility return, without fast 10s polling', async () => {
    let online = true;
    let fail = false;
    let nodeCalls = 0;
    let workspaceCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (!path.includes('/nodes')) {
        workspaceCalls += 1;
        return jsonResponse({ workspaces: [workspace] });
      }
      nodeCalls += 1;
      if (fail) return jsonResponse({ error: '503' }, 503);
      return jsonResponse({
        nodes: [
          makeWorkerNode({
            ...noLimits,
            online,
            onlineState: online ? 'ONLINE' : 'OFFLINE',
          }),
        ],
      });
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(meta()?.nodeState).toBe('ONLINE');
    expect(nodeCalls).toBe(1);

    online = false;
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(nodeCalls).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(nodeCalls).toBe(2);
    expect(meta()?.nodeState).toBe('OFFLINE');
    expect(meta()?.lastKnownNodeState).toBeUndefined();

    // Hidden tab does not poll.
    hiddenSpy.mockReturnValue(true);
    online = true;
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    expect(nodeCalls).toBe(2);

    // Visibility return immediately picks up recovery without re-fetching /workspaces.
    hiddenSpy.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(nodeCalls).toBe(3);
    expect(workspaceCalls).toBe(1);
    expect(meta()?.nodeState).toBe('ONLINE');

    // A transient failure without capacity limits retries at 10s until the cap.
    fail = true;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(nodeCalls).toBe(4);
    expect(meta()?.nodeState).toBe('UNKNOWN');
    expect(meta()?.lastKnownNodeState).toBe('ONLINE');
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(nodeCalls).toBe(5);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(nodeCalls).toBe(6);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(nodeCalls).toBe(6);
  });

  it.each([408, 429])(
    'treats %i node errors as transient and keeps last-known state',
    async (status) => {
      let fail = false;
      let nodeCalls = 0;
      const request = vi.fn<WorkerGatewayRequester>(async (path) => {
        if (!path.includes('/nodes')) {
          return jsonResponse({ workspaces: [workspace] });
        }
        nodeCalls += 1;
        if (fail) return jsonResponse({ error: 'transient' }, status);
        return jsonResponse({ nodes: [makeWorkerNode()] });
      });
      render(
        <PersonalWorkerCatalogProvider enabled request={request}>
          <Probe />
        </PersonalWorkerCatalogProvider>,
      );
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(nodeCalls).toBe(1);
      fail = true;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(nodeCalls).toBe(2);
      expect(meta()?.nodeState).toBe('UNKNOWN');
      expect(meta()?.lastKnownNodeState).toBe('ONLINE');
      await act(async () => vi.advanceTimersByTimeAsync(50_000));
      expect(nodeCalls).toBe(4);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(nodeCalls).toBe(4);
    },
  );

  it('caps /workspaces retries for a loaded workspace while /nodes keeps polling', async () => {
    let failWs = false;
    let nodeCalls = 0;
    let wsCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        nodeCalls += 1;
        return jsonResponse({ nodes: [makeWorkerNode()] });
      }
      wsCalls += 1;
      return failWs
        ? jsonResponse({ error: '503' }, 503)
        : jsonResponse({ workspaces: [workspace] });
    });
    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect([nodeCalls, wsCalls]).toEqual([1, 1]);
    failWs = true;
    await act(async () => catalog.refresh());
    expect([nodeCalls, wsCalls]).toEqual([2, 2]);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect([nodeCalls, wsCalls]).toEqual([3, 3]);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect([nodeCalls, wsCalls]).toEqual([4, 4]);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(wsCalls).toBe(4);
    expect(nodeCalls).toBeGreaterThan(4);
  });

  it('does not poll periodically or on visibility when there are no bound workspaces', async () => {
    let nodeCalls = 0;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (!path.includes('/nodes')) return jsonResponse({ workspaces: [] });
      nodeCalls += 1;
      return jsonResponse({ nodes: [makeWorkerNode(noLimits)] });
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(nodeCalls).toBe(1);

    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(nodeCalls).toBe(1);
  });

  it('stops polling immediately on permanent 401/403 node errors and preserves REVOKED over UNKNOWN', async () => {
    let mode: 'revoked' | '403' = 'revoked';
    let nodeCalls = 0;
    const revokedNode = makeWorkerNode({
      nodeId: 'node-rev',
      displayName: 'Revoked Mac',
      status: 'REVOKED',
      online: false,
      onlineState: 'OFFLINE',
    });
    const activeNode = makeWorkerNode({
      nodeId: 'node-act',
      displayName: 'Active Mac',
    });
    const wsRev = makePersonalWorkspace({
      workspaceId: 'pw_1111111111111111',
      nodeId: 'node-rev',
    });
    const wsAct = makePersonalWorkspace({
      workspaceId: 'pw_2222222222222222',
      nodeId: 'node-act',
    });
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (!path.includes('/nodes')) {
        return jsonResponse({ workspaces: [wsRev, wsAct] });
      }
      nodeCalls += 1;
      if (mode === '403') return jsonResponse({ error: 'Forbidden' }, 403);
      return jsonResponse({ nodes: [revokedNode, activeNode] });
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(catalog.getWorkspaceMeta(wsRev.workspaceId)?.nodeState).toBe(
      'REVOKED',
    );
    expect(catalog.getWorkspaceMeta(wsAct.workspaceId)?.nodeState).toBe(
      'ONLINE',
    );

    mode = '403';
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(nodeCalls).toBe(2);
    expect(catalog.getWorkspaceMeta(wsRev.workspaceId)?.nodeState).toBe(
      'REVOKED',
    );
    expect(catalog.getWorkspaceMeta(wsAct.workspaceId)?.nodeState).toBe(
      'UNKNOWN',
    );
    expect(
      catalog.getWorkspaceMeta(wsAct.workspaceId)?.lastKnownNodeState,
    ).toBe('ONLINE');

    // Permanent 4xx does not keep burning background retries.
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(nodeCalls).toBe(2);

    // Visibility return probes once without starting periodic 403 retries.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(nodeCalls).toBe(3);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(nodeCalls).toBe(3);
  });

  it('preserves user workspace binding and does not trigger silent work when node status becomes UNKNOWN', async () => {
    let fail = false;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (!path.includes('/nodes'))
        return jsonResponse({ workspaces: [workspace] });
      if (fail) return jsonResponse({ error: '503' }, 503);
      return jsonResponse({ nodes: [makeWorkerNode()] });
    });

    render(
      <PersonalWorkerCatalogProvider enabled request={request}>
        <Probe />
      </PersonalWorkerCatalogProvider>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(catalog.workspaces).toEqual([workspace]);
    expect(catalog.supported).toBe(true);
    expect(catalog.nodes[0]?.online).toBe(true);

    fail = true;
    await act(async () => {
      catalog.refresh();
    });
    expect(catalog.workspaces).toEqual([workspace]);
    expect(catalog.supported).toBe(true);
    expect(catalog.error).toBeTruthy();
    expect(meta()?.nodeId).toBe(workspace.nodeId);
    expect(meta()?.nodeDisplayName).toBe('MacBook Pro');
    expect(meta()?.canonicalRoot).toBe(workspace.canonicalRoot);
    expect(meta()?.nodeState).toBe('UNKNOWN');
    expect(meta()?.lastKnownNodeState).toBe('ONLINE');
    expect(catalog.nodes[0]?.online).toBe(false);
    expect(catalog.nodes[0]?.onlineState).toBe('UNKNOWN');

    // Manual refresh failure also respects bounded retries (2 more polls, then stops).
    const callsAfterRefresh = request.mock.calls.filter(([p]) =>
      p.includes('/nodes'),
    ).length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(
      request.mock.calls.filter(([p]) => p.includes('/nodes')).length,
    ).toBe(callsAfterRefresh + 2);
  });

  it('bounds transient /workspaces retries while nodes succeed, and resets stale state across scopeKey changes', async () => {
    let wsCalls = 0;
    let scope = 'scope-a';
    let failScopeANodes = false;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.includes('/nodes')) {
        if (scope === 'scope-a' && failScopeANodes) {
          return jsonResponse({ error: 'Down' }, 503);
        }
        return jsonResponse({
          nodes: [
            makeWorkerNode({ nodeId: scope === 'scope-a' ? 'n-a' : 'n-b' }),
          ],
        });
      }
      wsCalls += 1;
      if (scope === 'scope-a') {
        return jsonResponse({ error: 'Restarting' }, 503);
      }
      return jsonResponse({
        workspaces: [makePersonalWorkspace({ nodeId: 'n-b' })],
      });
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
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(wsCalls).toBe(1);

    // Bounded to 3 consecutive failed workspace attempts total.
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(wsCalls).toBe(3);

    // Returning to foreground retries /workspaces once again without looping.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(wsCalls).toBe(4);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(wsCalls).toBe(6);

    failScopeANodes = true;
    await act(async () => {
      catalog.refresh();
    });
    expect(catalog.nodes[0]?.onlineState).toBe('UNKNOWN');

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
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(catalog.nodes[0]?.nodeId).toBe('n-b');
    expect(catalog.nodes[0]?.online).toBe(true);
    expect(meta()?.nodeState).toBe('ONLINE');
  });

  it('distinguishes UNKNOWN, last-known state, OFFLINE, and REVOKED across badge, picker, and all 6 locales', () => {
    const en = getWorkerWorkspaceMessages('en');
    const staleMeta = resolvePersonalWorkerWorkspaceMeta(
      workspace.workspaceId,
      [workspace],
      [makeWorkerNode({ activeSessions: undefined, activeTurns: undefined })],
      true,
    )!;
    expect(staleMeta.nodeState).toBe('UNKNOWN');
    expect(staleMeta.lastKnownNodeState).toBe('ONLINE');
    expect(formatPersonalWorkerBadgeParts(staleMeta, en)).toEqual({
      host: 'MacBook Pro',
      status: { state: 'UNKNOWN', suffix: ' (Unknown)' },
    });
    expect(formatPersonalWorkerBadgeText(staleMeta, en)).toBe(
      'MacBook Pro (Unknown)',
    );
    expect(formatPersonalWorkerTooltip('fastjson2', staleMeta, en, '.')).toBe(
      'fastjson2 · Remote worker: MacBook Pro (Status unavailable · last known: Online) · /Users/wenshao/git/fastjson2',
    );
    const alreadyUnknown = resolvePersonalWorkerWorkspaceMeta(
      workspace.workspaceId,
      [workspace],
      [makeWorkerNode({ online: false, onlineState: 'UNKNOWN' })],
      true,
    )!;
    expect(alreadyUnknown.nodeState).toBe('UNKNOWN');
    expect(alreadyUnknown.lastKnownNodeState).toBeUndefined();
    expect(
      formatPersonalWorkerTooltip('fastjson2', alreadyUnknown, en, '.'),
    ).toBe(
      'fastjson2 · Remote worker: MacBook Pro (Unknown) · /Users/wenshao/git/fastjson2',
    );

    const unknownNode = makeWorkerNode({
      nodeId: 'n-unknown',
      online: false,
      onlineState: 'UNKNOWN',
    });
    expect(resolvePersonalWorkerNodeState(unknownNode)).toBe('UNKNOWN');
    expect(
      sortPersonalWorkerNodes([
        makeWorkerNode({
          nodeId: 'n-off',
          online: false,
          onlineState: 'OFFLINE',
        }),
        unknownNode,
        makeWorkerNode({ nodeId: 'n-drain', draining: true }),
      ]).map((n) => n.nodeId),
    ).toEqual(['n-drain', 'n-unknown', 'n-off']);

    const { container } = render(
      <I18nProvider language="en">
        <PersonalWorkerWorkspaceBadge
          workspaceLabel="fastjson2"
          meta={staleMeta}
          variant="inline"
          data-testid="stale-inline"
        />
        <PersonalWorkerWorkspaceBadge
          workspaceLabel="fastjson2"
          meta={staleMeta}
          variant="header"
          data-testid="stale-header"
        />
        <WorkspaceExecutionTargetSection
          target="remote-worker"
          onTargetChange={vi.fn()}
          nodes={[unknownNode]}
          selectedNodeId=""
          onSelectedNodeIdChange={vi.fn()}
          onContinueRemoteBind={vi.fn()}
        />
      </I18nProvider>,
    );

    const inlineBadge = container.querySelector(
      '[data-testid="stale-inline"]',
    )!;
    expect(inlineBadge.getAttribute('data-worker-status')).toBe('UNKNOWN');
    expect(inlineBadge.querySelector('.bg-emerald-500')).toBeNull();
    expect(inlineBadge.querySelector('.bg-muted-foreground')).not.toBeNull();
    expect(inlineBadge.textContent).toBe('MacBook Pro (Unknown)');

    const headerBadge = container.querySelector(
      '[data-testid="stale-header"]',
    )!;
    expect(headerBadge.getAttribute('aria-label')).toContain(
      'MacBook Pro (Unknown)',
    );
    expect(headerBadge.querySelector('.bg-emerald-500')).toBeNull();

    const option = container.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-remote-node-option"]',
    )!;
    expect(option.dataset.nodeState).toBe('UNKNOWN');
    expect(option.disabled).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-remote-continue-bind"]',
      )?.disabled,
    ).toBe(true);
    expect(
      container.querySelector(
        '[data-testid="workspace-target-remote-online-count"]',
      )?.textContent,
    ).toBe('0 online');

    const locales: WebShellLanguage[] = [
      'en',
      'zh-CN',
      'zh-TW',
      'ja',
      'ru',
      'ar',
    ];
    const englishUnknown = formatPersonalWorkerNodeStateLabel('UNKNOWN', en);
    const englishLastKnown = en.statusUnknownLastKnown(en.statusOnline);
    for (const locale of locales) {
      const msg = getWorkerWorkspaceMessages(locale);
      const unknownLabel = formatPersonalWorkerNodeStateLabel('UNKNOWN', msg);
      expect(unknownLabel.length).toBeGreaterThan(0);
      expect(msg.statusUnknownLastKnown(msg.statusOnline)).toContain(
        msg.statusOnline,
      );
      if (locale !== 'en') {
        expect(unknownLabel).not.toBe(englishUnknown);
        expect(msg.statusUnknownLastKnown(msg.statusOnline)).not.toBe(
          englishLastKnown,
        );
      }
    }
  });
});
