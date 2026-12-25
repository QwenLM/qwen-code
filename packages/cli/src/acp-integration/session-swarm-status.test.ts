/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { STATUS_SCHEMA_VERSION } from '@qwen-code/acp-bridge/status';
import type { Session } from './session/Session.js';

const { readSwarmSnapshotMock } = vi.hoisted(() => ({
  readSwarmSnapshotMock: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/agents/swarm/swarm-store.js', () => ({
  readSwarmSnapshot: readSwarmSnapshotMock,
}));

import { handleSessionSwarmStatusExtMethod } from './session-swarm-status.js';

describe('handleSessionSwarmStatusExtMethod', () => {
  beforeEach(() => {
    readSwarmSnapshotMock.mockReset();
  });

  it('reads live snapshot from owning Session SwarmManager without mutating cursors', async () => {
    const getSnapshot = vi.fn().mockResolvedValue({
      state: 'live',
      unchanged: false,
      etag: 'etag-live',
      revision: 4,
      rosterKey: 'rk-1',
      swarm: {
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        title: 'Live Swarm',
        createdAt: 1000,
        updatedAt: 2000,
        head: 3,
        revision: 4,
        rosterKey: 'rk-1',
      },
      members: [],
      plan: null,
      head: 3,
      posts: [],
      incremental: true,
    });
    const fakeSession = {
      getConfig: () => ({
        getSessionId: () => 'sess-1',
        getSwarmManager: () => ({
          getSwarmId: () => 'sw-1',
          getSnapshot,
        }),
      }),
    } as unknown as Session;

    const result = await handleSessionSwarmStatusExtMethod(
      {
        sessionId: 'sess-1',
        swarmId: 'sw-1',
        sinceSeq: 2,
        etag: 'etag-prev',
        rosterKey: 'rk-1',
      },
      () => fakeSession,
    );

    expect(getSnapshot).toHaveBeenCalledWith({
      swarmId: 'sw-1',
      sinceSeq: 2,
      etag: 'etag-prev',
      rosterKey: 'rk-1',
    });
    expect(readSwarmSnapshotMock).not.toHaveBeenCalled();
    expect(result.v).toBe(STATUS_SCHEMA_VERSION);
    expect(result.sessionId).toBe('sess-1');
    expect(result.snapshot.state).toBe('live');
  });

  it('falls back to persisted readSwarmSnapshot when no manager is active or querying a different swarmId', async () => {
    readSwarmSnapshotMock.mockResolvedValue({
      state: 'persisted',
      unchanged: true,
      etag: 'etag-disk',
      head: 6,
      revision: 6,
      swarmId: 'sw-old',
    });
    const fakeSession = {
      getConfig: () => ({
        getSessionId: () => 'sess-1',
        getSwarmManager: () => ({
          getSwarmId: () => 'sw-active',
          getSnapshot: vi.fn(),
        }),
      }),
    } as unknown as Session;

    const result = await handleSessionSwarmStatusExtMethod(
      {
        sessionId: 'sess-1',
        swarmId: 'sw-old',
        etag: 'etag-disk',
      },
      () => fakeSession,
    );

    expect(readSwarmSnapshotMock).toHaveBeenCalledWith('sess-1', {
      swarmId: 'sw-old',
      etag: 'etag-disk',
    });
    expect(result.snapshot).toEqual({
      state: 'persisted',
      unchanged: true,
      etag: 'etag-disk',
      head: 6,
      revision: 6,
      swarmId: 'sw-old',
    });
  });

  it('rejects invalid parameters with invalidParams error', async () => {
    const fakeSession = {} as Session;
    await expect(
      handleSessionSwarmStatusExtMethod({ sessionId: '' }, () => fakeSession),
    ).rejects.toThrow(/sessionId/i);
    await expect(
      handleSessionSwarmStatusExtMethod(
        { sessionId: 'sess-1', swarmId: '../escape' },
        () => fakeSession,
      ),
    ).rejects.toThrow(/swarmId/i);
    await expect(
      handleSessionSwarmStatusExtMethod(
        { sessionId: 'sess-1', sinceSeq: -1 },
        () => fakeSession,
      ),
    ).rejects.toThrow(/sinceSeq/i);
  });
});
