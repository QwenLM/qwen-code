/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { BridgeEvent } from '../eventBus.js';
import { WS_A, makeBridge, makeChannel } from '../internal/testUtils.js';

describe('AcpSessionBridge.reconcileSessionPrs', () => {
  it('merges fresher sidecar snapshots into an already-bound live session without bumping catalog revision', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const stale = {
      number: 20427,
      url: 'https://github.com/QwenLM/qwen-code/pull/20427',
      state: 'open' as const,
      source: 'create' as const,
      activity: {
        observedAt: '2026-12-14T00:00:00.000Z',
        commentsObservedAt: '2026-12-14T00:00:00.000Z',
        headSha: '1'.repeat(40),
        checks: 'failing' as const,
        failingChecks: ['CI / unit'],
        unresolvedReviewThreads: 3,
      },
    };
    bridge.seedSessionPrs?.(session.sessionId, [stale]);
    const revBefore = bridge.getSessionCatalogVersion().revision;

    const fresh = {
      ...stale,
      headRefName: 'feat/ops',
      baseRefName: 'main',
      activity: {
        observedAt: '2026-12-14T03:30:00.000Z',
        commentsObservedAt: '2026-12-14T03:30:00.000Z',
        headSha: '2'.repeat(40),
        checks: 'passing' as const,
      },
    };
    bridge.reconcileSessionPrs?.(session.sessionId, [fresh]);

    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([fresh]);
    expect(bridge.getSessionCatalogVersion().revision).toBe(revBefore);

    // Older sidecar must never regress the fresher in-memory snapshot.
    bridge.reconcileSessionPrs?.(session.sessionId, [stale]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([fresh]);

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('protects unpersisted updateSessionMetadata writes from empty tombstones until setSessionPrs confirms persistence', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const bound = {
      number: 20427,
      url: 'https://github.com/QwenLM/qwen-code/pull/20427',
      state: 'open' as const,
    };
    bridge.updateSessionMetadata(session.sessionId, { pr: bound });

    // Before persistence completes (setSessionPrs not yet called), an empty
    // sidecar tombstone on disk must not wipe the in-memory bind.
    bridge.reconcileSessionPrs?.(session.sessionId, []);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([
      { ...bound, source: 'create' },
    ]);

    // Once setSessionPrs confirms persistence (even when identical to live),
    // a subsequent explicit empty tombstone clears the binding.
    bridge.setSessionPrs?.(session.sessionId, [bound]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([bound]);
    bridge.reconcileSessionPrs?.(session.sessionId, []);
    expect(bridge.getSessionSummary(session.sessionId).prs).toBeUndefined();

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('keeps a metadata-bound PR through reconcile against a full provenance-ranked sidecar', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const sidecar = Array.from({ length: 10 }, (_, index) => ({
      number: 1000 + index,
      url: `https://github.com/QwenLM/qwen-code/pull/${1000 + index}`,
      state: 'open' as const,
      source: index === 0 ? ('worktree' as const) : ('create' as const),
    }));
    bridge.seedSessionPrs?.(session.sessionId, sidecar);

    const bound = {
      number: 2000,
      url: 'https://github.com/QwenLM/qwen-code/pull/2000',
      state: 'open' as const,
    };
    bridge.updateSessionMetadata(session.sessionId, { pr: bound });
    bridge.reconcileSessionPrs?.(session.sessionId, sidecar);

    const prs = bridge.getSessionSummary(session.sessionId).prs ?? [];
    expect(prs).toHaveLength(10);
    expect(prs.map((entry) => entry.number)).toContain(1000);
    expect(prs.map((entry) => entry.number)).toContain(2000);
    expect(prs.map((entry) => entry.number)).not.toContain(1001);
    expect(prs.find((entry) => entry.number === 2000)?.source).toBe('create');

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('keeps a stronger persisted source on a same-PR metadata rebind', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const bound = {
      number: 3000,
      url: 'https://github.com/QwenLM/qwen-code/pull/3000',
      state: 'open' as const,
      source: 'worktree' as const,
    };
    bridge.seedSessionPrs?.(session.sessionId, [bound]);
    bridge.updateSessionMetadata(session.sessionId, {
      pr: {
        number: bound.number,
        url: bound.url,
        state: 'open',
        role: 'fix',
      },
    });

    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([
      { ...bound, role: 'fix' },
    ]);

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('preserves explicit dependencies on a same-PR metadata rebind but drops them for review roles', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const url = 'https://github.com/QwenLM/qwen-code/pull/3001';
    const upstream = { number: 7, url: 'https://github.com/other/repo/pull/7' };
    const updatedAt = '2026-12-29T00:00:00.000Z';
    bridge.seedSessionPrs?.(session.sessionId, [
      {
        number: 3001,
        url,
        source: 'create',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: updatedAt,
      },
    ]);

    bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 3001, url: `${url}/files`, state: 'open' },
    });
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([
      expect.objectContaining({
        url,
        state: 'open',
        source: 'create',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: updatedAt,
      }),
    ]);

    bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 3001, url, state: 'open', role: 'review' },
    });
    expect(bridge.getSessionSummary(session.sessionId).prs?.[0]).toEqual(
      expect.objectContaining({ role: 'review' }),
    );
    expect(
      bridge.getSessionSummary(session.sessionId).prs?.[0],
    ).not.toHaveProperty('dependsOnPrs');
    expect(
      bridge.getSessionSummary(session.sessionId).prs?.[0],
    ).not.toHaveProperty('dependsOnPrsUpdatedAt');

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('treats a URL-variant rebind of the same state as unchanged metadata', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const url = 'https://github.com/QwenLM/qwen-code/pull/3003';
    const upstream = { number: 8, url: 'https://github.com/other/repo/pull/8' };
    const marker = '2026-12-29T00:00:00.000Z';
    bridge.seedSessionPrs?.(session.sessionId, [
      {
        number: 3003,
        url,
        state: 'open',
        source: 'create',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: marker,
      },
    ]);
    const revision = bridge.getSessionCatalogVersion().revision;
    const events: BridgeEvent[] = [];
    const subscription = bridge.subscribeEvents(session.sessionId);
    const drain = (async () => {
      for await (const event of subscription) events.push(event);
    })();
    await new Promise((resolve) => setImmediate(resolve));

    bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 3003, url: `${url}/files`, state: 'open' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(bridge.getSessionCatalogVersion().revision).toBe(revision);
    expect(
      events.filter((event) => event.type === 'session_metadata_updated'),
    ).toEqual([]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([
      expect.objectContaining({
        number: 3003,
        url,
        state: 'open',
        source: 'create',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: marker,
      }),
    ]);
    await bridge.closeSession(session.sessionId);
    await drain;
    await bridge.shutdown();
  });

  it('publishes a source upgrade on a metadata rebind with unchanged state', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const url = 'https://github.com/QwenLM/qwen-code/pull/3004';
    bridge.seedSessionPrs?.(session.sessionId, [
      {
        number: 3004,
        url,
        state: 'open',
        source: 'review',
      },
    ]);
    const revision = bridge.getSessionCatalogVersion().revision;
    const events: BridgeEvent[] = [];
    const subscription = bridge.subscribeEvents(session.sessionId);
    const drain = (async () => {
      for await (const event of subscription) events.push(event);
    })();
    await new Promise((resolve) => setImmediate(resolve));

    const effective = bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 3004, url, state: 'open' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(effective.prs?.[0]).toMatchObject({
      number: 3004,
      url,
      state: 'open',
      source: 'create',
    });
    expect(bridge.getSessionCatalogVersion().revision).toBeGreaterThan(
      revision,
    );
    expect(
      events.filter(
        (event) =>
          event.type === 'session_metadata_updated' &&
          (event.data as { prs?: unknown }).prs !== undefined,
      ),
    ).toHaveLength(1);
    await bridge.closeSession(session.sessionId);
    await drain;
    await bridge.shutdown();
  });

  it('notifies when persisted explicit dependencies change or clear', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const url = 'https://github.com/QwenLM/qwen-code/pull/3002';
    const upstream = { number: 8, url: 'https://github.com/other/repo/pull/8' };
    bridge.seedSessionPrs?.(session.sessionId, [
      { number: 3002, url, source: 'create' },
    ]);

    const beforeAdd = bridge.getSessionCatalogVersion().revision;
    const firstMarker = '2026-12-29T00:00:00.000Z';
    bridge.setSessionPrs?.(session.sessionId, [
      {
        number: 3002,
        url,
        source: 'create',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: firstMarker,
      },
    ]);
    expect(
      bridge.getSessionSummary(session.sessionId).prs?.[0]?.dependsOnPrs,
    ).toEqual([upstream]);
    const afterAdd = bridge.getSessionCatalogVersion().revision;
    expect(afterAdd).toBeGreaterThan(beforeAdd);

    const refreshedMarker = '2026-12-29T00:01:00.000Z';
    bridge.setSessionPrs?.(session.sessionId, [
      {
        number: 3002,
        url,
        source: 'create',
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: refreshedMarker,
      },
    ]);
    expect(
      bridge.getSessionSummary(session.sessionId).prs?.[0]
        ?.dependsOnPrsUpdatedAt,
    ).toBe(refreshedMarker);
    const afterRefresh = bridge.getSessionCatalogVersion().revision;
    expect(afterRefresh).toBeGreaterThan(afterAdd);

    bridge.setSessionPrs?.(session.sessionId, [
      {
        number: 3002,
        url,
        source: 'create',
        dependsOnPrsUpdatedAt: '2026-12-29T00:02:00.000Z',
      },
    ]);
    expect(
      bridge.getSessionSummary(session.sessionId).prs?.[0],
    ).not.toHaveProperty('dependsOnPrs');
    expect(bridge.getSessionCatalogVersion().revision).toBeGreaterThan(
      afterRefresh,
    );

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('keeps seedSessionPrs no-op when live bindings already exist', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const bound = {
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      state: 'open' as const,
    };
    bridge.seedSessionPrs?.(session.sessionId, [bound]);
    bridge.seedSessionPrs?.(session.sessionId, [
      { ...bound, state: 'merged' as const },
    ]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([bound]);

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('does not resurrect an unpersisted unbind from a stale sidecar until persistence is confirmed', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const prA = {
      number: 20427,
      url: 'https://github.com/QwenLM/qwen-code/pull/20427',
      state: 'open' as const,
    };
    const prB = {
      number: 20428,
      url: 'https://github.com/QwenLM/qwen-code/pull/20428',
      state: 'open' as const,
    };
    bridge.updateSessionMetadata(session.sessionId, { pr: prA });
    bridge.updateSessionMetadata(session.sessionId, { pr: prB });

    bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: prA.number },
    });
    bridge.reconcileSessionPrs?.(session.sessionId, [prA, prB]);
    expect(
      bridge.getSessionSummary(session.sessionId).prs?.map((p) => p.number),
    ).toEqual([prB.number]);

    bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: prB.number },
    });
    bridge.seedSessionPrs?.(session.sessionId, [prA, prB]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toBeUndefined();
    bridge.reconcileSessionPrs?.(session.sessionId, [prA, prB]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toBeUndefined();

    // Persistence confirmation clears the suppression; later reads follow disk.
    bridge.setSessionPrs?.(session.sessionId, []);
    bridge.reconcileSessionPrs?.(session.sessionId, [prA]);
    expect(
      bridge.getSessionSummary(session.sessionId).prs?.map((p) => p.number),
    ).toEqual([prA.number]);

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('does not suppress a same-number PR in another repository after an unpersisted unbind', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const repoA = {
      number: 20427,
      url: 'https://github.com/acme/api/pull/20427',
      state: 'open' as const,
    };
    const repoB = {
      number: 20427,
      url: 'https://github.com/acme/web/pull/20427',
      state: 'open' as const,
    };
    bridge.updateSessionMetadata(session.sessionId, { pr: repoA });
    bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: repoA.number },
    });

    bridge.reconcileSessionPrs?.(session.sessionId, [repoB]);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([
      expect.objectContaining({ number: repoB.number, url: repoB.url }),
    ]);

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });

  it('clears an unbind suppression when the same PR is rebound before persistence', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const pr = {
      number: 20427,
      url: 'https://github.com/QwenLM/qwen-code/pull/20427',
      state: 'open' as const,
    };
    bridge.updateSessionMetadata(session.sessionId, { pr });
    bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: pr.number },
    });
    bridge.updateSessionMetadata(session.sessionId, { pr });

    bridge.reconcileSessionPrs?.(session.sessionId, [
      { ...pr, state: 'merged' as const },
    ]);
    expect(bridge.getSessionSummary(session.sessionId).prs?.[0]?.state).toBe(
      'merged',
    );

    await bridge.closeSession(session.sessionId);
    await bridge.shutdown();
  });
});
