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

const makeSession = (swarmId: string, getSnapshot = vi.fn()) =>
  ({
    getConfig: () => ({
      getSessionId: () => 'sess-1',
      getSwarmManager: () => ({ getSwarmId: () => swarmId, getSnapshot }),
    }),
  }) as unknown as Session;

describe('handleSessionSwarmStatusExtMethod', () => {
  beforeEach(() => readSwarmSnapshotMock.mockReset());

  it('reads live snapshot from owning manager and falls back to disk for other swarms', async () => {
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
    const live = await handleSessionSwarmStatusExtMethod(
      {
        sessionId: 'sess-1',
        swarmId: 'sw-1',
        sinceSeq: 2,
        etag: 'e0',
        rosterKey: 'rk-1',
      },
      () => makeSession('sw-1', getSnapshot),
    );
    expect(getSnapshot).toHaveBeenCalledWith({
      swarmId: 'sw-1',
      sinceSeq: 2,
      etag: 'e0',
      rosterKey: 'rk-1',
    });
    expect(readSwarmSnapshotMock).not.toHaveBeenCalled();
    expect(live).toMatchObject({
      v: STATUS_SCHEMA_VERSION,
      sessionId: 'sess-1',
    });
    expect(live.snapshot.state).toBe('live');

    const persisted = {
      state: 'persisted',
      unchanged: true,
      etag: 'etag-disk',
      head: 6,
      revision: 6,
      swarmId: 'sw-old',
    };
    readSwarmSnapshotMock.mockResolvedValue(persisted);
    const disk = await handleSessionSwarmStatusExtMethod(
      { sessionId: 'sess-1', swarmId: 'sw-old', etag: 'etag-disk' },
      () => makeSession('sw-active'),
    );
    expect(readSwarmSnapshotMock).toHaveBeenCalledWith('sess-1', {
      swarmId: 'sw-old',
      etag: 'etag-disk',
    });
    expect(disk.snapshot).toEqual(persisted);
  });

  it('rejects invalid parameters with invalidParams error', async () => {
    const fake = {} as Session;
    await expect(
      handleSessionSwarmStatusExtMethod({ sessionId: '' }, () => fake),
    ).rejects.toThrow(/sessionId/i);
    await expect(
      handleSessionSwarmStatusExtMethod(
        { sessionId: 's', swarmId: '../x' },
        () => fake,
      ),
    ).rejects.toThrow(/swarmId/i);
    await expect(
      handleSessionSwarmStatusExtMethod(
        { sessionId: 's', sinceSeq: -1 },
        () => fake,
      ),
    ).rejects.toThrow(/sinceSeq/i);
  });
});
