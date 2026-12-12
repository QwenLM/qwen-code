/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { WorkspaceChangePartiallyAppliedError } from './bridgeErrors.js';
import {
  fanOutWorkspaceCommandToShards,
  type ShardBroadcastContext,
  type ShardBroadcastTarget,
} from './channel-broadcast.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

function makeTarget(
  id: string,
  respond: () => Promise<Record<string, unknown>>,
): ShardBroadcastTarget {
  return {
    id,
    harness: { id, isDying: false } as unknown as HarnessChannel,
    connection: { extMethod: () => respond() },
  };
}

function makeContext(
  targets: ShardBroadcastTarget[],
): ShardBroadcastContext<ShardBroadcastTarget> {
  return {
    boundWorkspace: '/ws',
    liveChannels: () => targets,
    withWorkspaceControl: async (_channel, fn) => fn(),
    invokeChannel: (target) => target.connection.extMethod('', {}),
    onWarning: () => {},
  };
}

describe('shard broadcast result merging', () => {
  it('concatenates sibling sessionsRefreshed ids for the array-valued reload shape', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const sibling = makeTarget('sibling', async () => ({
      sessionsRefreshed: ['b1', 'b2', 'b3'],
    }));
    const merged = (await fanOutWorkspaceCommandToShards(
      makeContext([primary, sibling]),
      primary,
      { sessionsRefreshed: ['a1', 'a2'] },
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      {},
      1000,
    )) as { sessionsRefreshed: string[] };
    // The numeric merge skips arrays, so a hand-listed key set that omits this
    // one would report only the primary's ids.
    expect(merged.sessionsRefreshed).toEqual(['a1', 'a2', 'b1', 'b2', 'b3']);
  });

  it.each(['success', 'refused'] as const)(
    'requires every shard to acknowledge hooks reload: %s',
    async (outcome) => {
      const primary = makeTarget('primary', async () => ({}));
      const retireUnacknowledged = vi.fn(async () => {});
      let calls = 0;
      const sibling = makeTarget('sibling', async () => {
        calls++;
        return { reloaded: outcome === 'success' };
      });
      const merged = await fanOutWorkspaceCommandToShards(
        { ...makeContext([primary, sibling]), retireUnacknowledged },
        primary,
        { reloaded: true },
        SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
        { cwd: '/ws' },
        1000,
      );
      expect(calls).toBe(1);
      expect(merged).toEqual({ reloaded: outcome === 'success' });
      expect(retireUnacknowledged).not.toHaveBeenCalled();
    },
  );

  it.each([{ reloaded: false }, null] as const)(
    'returns reloaded:false when primary hooks reload is %j',
    async (primaryResult) => {
      const primary = makeTarget('primary', async () => ({}));
      const sibling = makeTarget('sibling', async () => ({ reloaded: true }));
      const merged = await fanOutWorkspaceCommandToShards(
        makeContext([primary, sibling]),
        primary,
        primaryResult,
        SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
        { cwd: '/ws' },
        1000,
      );
      expect(merged).toEqual({ reloaded: false });
    },
  );

  it('retires a sibling shard that rejects workspaceHooksReload', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const retireUnacknowledged = vi.fn(async () => {});
    const sibling = makeTarget('sibling', async () => {
      throw new Error('closed');
    });
    await expect(
      fanOutWorkspaceCommandToShards(
        { ...makeContext([primary, sibling]), retireUnacknowledged },
        primary,
        { reloaded: true },
        SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
        { cwd: '/ws' },
        1000,
      ),
    ).rejects.toThrow(WorkspaceChangePartiallyAppliedError);
    expect(retireUnacknowledged).toHaveBeenCalledWith(sibling);
  });

  it('counts a rejected sibling as a failure in the skills-refresh result', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const sibling = makeTarget('sibling', async () => {
      throw new Error('sibling refused the refresh');
    });
    const merged = (await fanOutWorkspaceCommandToShards(
      makeContext([primary, sibling]),
      primary,
      {
        sessionsRefreshed: 2,
        sessionsFailed: 0,
        configsRefreshed: 1,
        configsFailed: 0,
        reason: 'all',
      },
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      {},
      1000,
    )) as { sessionsFailed: number; configsFailed: number };
    // Without the increment the coordinator sees a fully applied refresh and
    // advances skillsUserSettingsApplied for a shard that never refreshed.
    expect(merged.sessionsFailed).toBe(1);
    expect(merged.configsFailed).toBe(1);
  });
});
