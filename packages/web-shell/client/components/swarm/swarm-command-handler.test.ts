/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  handleWebShellSwarmCommand,
  parseWebShellSwarmCommand,
} from './swarm-command-handler';
import type { SwarmSnapshotResponse } from './swarm-types';

const LIVE_SNAPSHOT: SwarmSnapshotResponse = {
  state: 'live',
  unchanged: false,
  etag: 'e1',
  revision: 1,
  rosterKey: 'rk1',
  head: 1,
  incremental: false,
  swarm: {
    swarmId: 'swarm-abc',
    sessionId: 'sess-1',
    title: 'Ship Swarm',
    createdAt: 1000,
    updatedAt: 1000,
    head: 1,
    revision: 1,
    rosterKey: 'rk1',
  },
  members: [],
  posts: [],
  plan: null,
};

describe('swarm-command-handler', () => {
  it('parses /swarm subcommands and goals accurately', () => {
    expect(parseWebShellSwarmCommand('hello')).toBeNull();
    expect(parseWebShellSwarmCommand('/swarm')).toEqual({ kind: 'board' });
    expect(parseWebShellSwarmCommand('/swarm board')).toEqual({
      kind: 'board',
    });
    expect(parseWebShellSwarmCommand('/swarm status')).toEqual({
      kind: 'board',
    });
    expect(parseWebShellSwarmCommand('/swarm stop')).toEqual({ kind: 'stop' });
    expect(parseWebShellSwarmCommand('/swarm refactor auth module')).toEqual({
      kind: 'start',
      goal: 'refactor auth module',
    });
  });

  it('activates Swarm and opens panel on /swarm <goal>, and stops on /swarm stop', async () => {
    const activateSwarm = vi.fn(async () => LIVE_SNAPSHOT);
    const stopSwarm = vi.fn(async () => ({ stopped: true }));
    const getSwarm = vi.fn(async () => LIVE_SNAPSHOT);
    const onOpenSwarm = vi.fn();
    const pushToast = vi.fn();

    const handledStart = handleWebShellSwarmCommand({
      text: '/swarm refactor auth module',
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      getSwarm,
      activateSwarm,
      stopSwarm,
      onOpenSwarm,
      pushToast,
    });
    expect(handledStart).toBe(true);
    await vi.waitFor(() => {
      expect(activateSwarm).toHaveBeenCalledWith({
        title: 'refactor auth module',
        goal: 'refactor auth module',
      });
      expect(onOpenSwarm).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'swarm',
          swarmId: 'swarm-abc',
          title: 'Ship Swarm',
        }),
      );
    });

    const handledStop = handleWebShellSwarmCommand({
      text: '/swarm stop',
      sessionId: 'sess-1',
      getSwarm,
      activateSwarm,
      stopSwarm,
      onOpenSwarm,
      pushToast,
    });
    expect(handledStop).toBe(true);
    await vi.waitFor(() => {
      expect(stopSwarm).toHaveBeenCalledTimes(1);
      expect(pushToast).toHaveBeenCalledWith(
        'info',
        expect.stringContaining('Swarm stopped'),
      );
    });
  });
});
