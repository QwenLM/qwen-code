/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  hashLiveSessions,
  projectListSummary,
} from './session-list-live-fingerprint.js';

const bridge = {} as AcpSessionBridge;

function summary(
  sessionId: string,
  extra: Record<string, unknown> = {},
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/project',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:01:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    ...extra,
  };
}

function fingerprint(sessions: readonly BridgeSessionSummary[]): string {
  return hashLiveSessions(bridge, sessions, true, false, 'active') as string;
}

describe('session list live fingerprint', () => {
  it('ignores runtime-only fields without weakening public-field invalidation', () => {
    const before = summary('session-a', { runtimeRevision: 1 });
    const after = summary('session-a', { runtimeRevision: 2 });
    expect(fingerprint([before])).toBe(fingerprint([after]));
    expect(fingerprint([before])).not.toBe(
      fingerprint([
        summary('session-a', {
          runtimeRevision: 1,
          updatedAt: '2026-12-01T00:02:00.000Z',
        }),
      ]),
    );
    expect(fingerprint([before])).not.toBe(
      fingerprint([
        summary('session-a', {
          runtimeRevision: 1,
          hasActivePrompt: true,
        }),
      ]),
    );
  });

  it('is independent of bridge enumeration order and excludes hidden sources', () => {
    const a = summary('session-a');
    const b = summary('session-b');
    expect(fingerprint([a, b])).toBe(fingerprint([b, a]));
    expect(fingerprint([a, b])).toBe(
      fingerprint([a, b, summary('agent-child', { sourceType: 'agent' })]),
    );
  });

  it('changes fingerprint when displayName changes', () => {
    const before = summary('session-a', { displayName: 'title-one' });
    const after = summary('session-a', { displayName: 'title-two' });
    expect(fingerprint([before])).not.toBe(fingerprint([after]));
  });

  it('changes fingerprint when retryStatus appears, updates, or clears', () => {
    const base = summary('session-a');
    const retrying = summary('session-a', {
      retryStatus: {
        attempt: 3,
        maxRetries: 10,
        delayMs: 60_000,
        retryAt: 1_800_000_000_000,
        statusCode: 503,
      },
    });
    const nextAttempt = summary('session-a', {
      retryStatus: {
        attempt: 4,
        maxRetries: 10,
        delayMs: 120_000,
        retryAt: 1_800_000_060_000,
        statusCode: 503,
      },
    });
    expect(fingerprint([base])).not.toBe(fingerprint([retrying]));
    expect(fingerprint([retrying])).not.toBe(fingerprint([nextAttempt]));
    expect(fingerprint([nextAttempt])).not.toBe(fingerprint([base]));
    expect(projectListSummary(retrying).retryStatus).toEqual(
      retrying.retryStatus,
    );
    expect(projectListSummary(base)).not.toHaveProperty('retryStatus');
  });

  it('projects response rows to the exact declared field set used by the fingerprint', () => {
    const raw = summary('session-a', {
      displayName: 'title',
      runtimeRevision: 'v1',
      internalBookkeeping: 42,
    });
    const projected = projectListSummary(raw);
    expect(projected.sessionId).toBe('session-a');
    expect(projected.displayName).toBe('title');
    expect(projected).not.toHaveProperty('runtimeRevision');
    expect(projected).not.toHaveProperty('internalBookkeeping');
    expect(fingerprint([raw])).toBe(fingerprint([projected]));
    expect(fingerprint([raw])).toBe(
      fingerprint([
        summary('session-a', { displayName: 'title', runtimeRevision: 'v2' }),
      ]),
    );
  });

  it('reuses unchanged snapshots while matching fresh recomputation on every edge change', () => {
    const createBridge = (fencedIds = new Set<string>()) =>
      ({
        getSessionRetirement: (id: string) =>
          fencedIds.has(id) ? {} : undefined,
      }) as unknown as AcpSessionBridge;
    const cachedBridge = createBridge();
    const coldHash = (
      sessions: readonly BridgeSessionSummary[],
      pageSessionIds?: readonly string[],
      fencedIds?: Set<string>,
    ) =>
      hashLiveSessions(
        createBridge(fencedIds),
        sessions,
        true,
        false,
        'active',
        pageSessionIds,
      ) as string;
    const liveHash = (
      sessions: readonly BridgeSessionSummary[],
      pageSessionIds?: readonly string[],
    ) =>
      hashLiveSessions(
        cachedBridge,
        sessions,
        true,
        false,
        'active',
        pageSessionIds,
      ) as string;

    const a = summary('session-a', {
      pendingInteractions: [],
      groupSortAt: '2026-12-01T00:02:00.000Z',
    } as Record<string, unknown>);
    const b = summary('session-b', { retryStatus: { attempt: 1 } });
    expect(liveHash([a, b], ['session-a'])).toBe(
      coldHash([a, b], ['session-a']),
    );

    // Fresh objects, reordered rows, and an added hidden source reuse the snapshot.
    const reordered = [
      summary('session-b', { retryStatus: { attempt: 1 } }),
      summary('session-a', {
        pendingInteractions: [],
        groupSortAt: '2026-12-01T00:02:00.000Z',
      } as Record<string, unknown>),
      summary('agent-child', { sourceType: 'agent' }),
    ];
    expect(liveHash(reordered, ['session-a'])).toBe(
      coldHash([a, b], ['session-a']),
    );

    // Nested field mutation invalidates and matches a cold computation.
    const changed = summary('session-b', { retryStatus: { attempt: 2 } });
    expect(liveHash([a, changed], ['session-a'])).toBe(
      coldHash([a, changed], ['session-a']),
    );
    expect(liveHash([a, changed], ['session-a'])).not.toBe(
      coldHash([a, b], ['session-a']),
    );

    // Removal, duplicate ids, workspace changes, and fence changes never go stale.
    expect(liveHash([a], ['session-a'])).toBe(coldHash([a], ['session-a']));
    expect(liveHash([a, a], ['session-a'])).toBe(
      coldHash([a, a], ['session-a']),
    );
    expect(liveHash([a, changed], ['session-a'])).toBe(
      coldHash([a, changed], ['session-a']),
    );
    const movedWorkspace = summary('session-a', {
      workspaceCwd: '/other-project',
      pendingInteractions: [],
      groupSortAt: '2026-12-01T00:02:00.000Z',
    } as Record<string, unknown>);
    expect(liveHash([movedWorkspace, changed], ['session-a'])).toBe(
      coldHash([movedWorkspace, changed], ['session-a']),
    );
    // Toggle fence state on a bridge whose snapshot is already cached.
    const fencedIds = new Set<string>();
    const togglingBridge = createBridge(fencedIds);
    const togglingLive = (
      sessions: readonly BridgeSessionSummary[],
      pageSessionIds?: readonly string[],
    ) =>
      hashLiveSessions(
        togglingBridge,
        sessions,
        true,
        false,
        'active',
        pageSessionIds,
      ) as string;
    const noFence = togglingLive([a, changed], ['session-a', 'session-b']);
    expect(noFence).toBe(
      coldHash([a, changed], ['session-a', 'session-b'], new Set()),
    );
    fencedIds.add('session-a');
    expect(togglingLive([a, changed], ['session-a', 'session-b'])).toBe(
      coldHash(
        [a, changed],
        ['session-a', 'session-b'],
        new Set(['session-a']),
      ),
    );
    expect(togglingLive([a, changed], ['session-a', 'session-b'])).not.toBe(
      noFence,
    );
    fencedIds.clear();
    expect(togglingLive([a, changed], ['session-a', 'session-b'])).toBe(
      noFence,
    );
  });

  it('reuses the cached digest on unchanged reads and matches cold computation across duplicate and empty-array edges', () => {
    const createBridge = (fencedIds = new Set<string>()) =>
      ({
        getSessionRetirement: (id: string) =>
          fencedIds.has(id) ? {} : undefined,
      }) as unknown as AcpSessionBridge;
    const a = (extra: Record<string, unknown> = {}) =>
      summary('session-a', { pendingInteractions: [], ...extra });
    const b = () => summary('session-b', { artifactCount: 1 });
    const run = (
      bridge: AcpSessionBridge,
      sessions: readonly BridgeSessionSummary[],
    ) => hashLiveSessions(bridge, sessions, true, false, 'active') as string;
    const cold = (sessions: readonly BridgeSessionSummary[]) =>
      run(createBridge(), sessions);

    const reuseBridge = createBridge();
    const expected = cold([a(), b()]);
    expect(run(reuseBridge, [a(), b()])).toBe(expected);
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const sortSpy = vi.spyOn(Array.prototype, 'sort');
    try {
      expect(run(reuseBridge, [a(), b()])).toBe(expected);
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(sortSpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
      sortSpy.mockRestore();
    }

    const dup = createBridge();
    expect(run(dup, [a(), b()])).toBe(cold([a(), b()]));
    expect(run(dup, [a(), a()])).toBe(cold([a(), a()]));
    expect(run(dup, [a()])).toBe(cold([a()]));

    const dupSeed = createBridge();
    expect(run(dupSeed, [a(), a()])).toBe(cold([a(), a()]));
    expect(run(dupSeed, [a()])).toBe(cold([a()]));

    const arrBridge = createBridge();
    expect(run(arrBridge, [a()])).toBe(cold([a()]));
    expect(
      run(arrBridge, [a({ pendingInteractions: [{ kind: 'permission' }] })]),
    ).toBe(cold([a({ pendingInteractions: [{ kind: 'permission' }] })]));
  });

  it('reads catalog fields for cache validation, including non-enumerable prototype getters', () => {
    const createBridge = () =>
      ({
        getSessionRetirement: () => undefined,
      }) as unknown as AcpSessionBridge;
    const run = (bridge: AcpSessionBridge, session: BridgeSessionSummary) =>
      hashLiveSessions(bridge, [session], true, false, 'active') as string;
    const cold = (session: BridgeSessionSummary) =>
      run(createBridge(), session);

    let title: string | undefined;
    class PrototypeGetterSession {
      get displayName(): string | undefined {
        return title;
      }
    }
    const makeSession = () =>
      Object.assign(
        new PrototypeGetterSession() as BridgeSessionSummary,
        summary('session-a'),
      );
    const bridge = createBridge();

    title = undefined;
    const before = run(bridge, makeSession());
    expect(before).toBe(cold(makeSession()));
    const sample = makeSession();
    expect('displayName' in sample).toBe(true);
    expect(Object.keys(sample)).not.toContain('displayName');

    title = 'Updated title';
    const after = run(bridge, makeSession());
    expect(after).toBe(cold(makeSession()));
    expect(after).not.toBe(before);

    title = undefined;
    expect(run(bridge, makeSession())).toBe(before);
  });
});
