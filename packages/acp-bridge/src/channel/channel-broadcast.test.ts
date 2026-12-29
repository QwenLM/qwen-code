/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { WorkspaceChangePartiallyAppliedError } from '../bridgeErrors.js';
import {
  fanOutWorkspaceCommandToShards,
  finishWorkspaceMcpManage,
  type ShardBroadcastContext,
  type ShardBroadcastTarget,
} from './channel-broadcast.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';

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
  overrides: Partial<ShardBroadcastContext<ShardBroadcastTarget>> = {},
): ShardBroadcastContext<ShardBroadcastTarget> {
  return {
    boundWorkspace: '/ws',
    liveChannels: () => targets,
    withWorkspaceControl: async (_channel, fn) => fn(),
    invokeChannel: (target) => target.connection.extMethod('', {}),
    onWarning: () => {},
    ...overrides,
  };
}

describe('MCP login clear across shards', () => {
  const response = {
    serverName: 'docs',
    action: 'clear-auth',
    changed: true,
    ok: true,
  } as const;
  const endpointId = 'a'.repeat(64);

  it('reports a disconnect without a saved grant for unsharded Clear', async () => {
    const primary = makeTarget('primary', async () => ({}));
    await expect(
      finishWorkspaceMcpManage(
        undefined,
        primary,
        { ...response, changed: false, oauthEndpointId: endpointId },
        1000,
      ),
    ).resolves.toEqual(response);
  });

  it.each([
    ['acknowledges', { v: 1, revision: 0, acknowledged: true }, true],
    ['skips', { v: 1, revision: 0, acknowledged: true, skipped: true }, false],
    ['rejects', undefined, false],
  ] as const)(
    'checks whether a sibling %s the scoped clear',
    async (_label, ack, complete) => {
      const primary = makeTarget('primary', async () => ({}));
      const sibling = makeTarget('sibling', async () => ({}));
      const retireUnacknowledged = vi.fn(async () => {});
      const invokeChannel = vi.fn(async () => {
        if (!ack) throw new Error('Unsupported workspace change');
        return ack;
      });
      const result = await finishWorkspaceMcpManage(
        makeContext([primary, sibling], {
          invokeChannel,
          retireUnacknowledged,
        }),
        primary,
        { ...response, changed: false, oauthEndpointId: endpointId },
        1000,
      );
      expect(invokeChannel).toHaveBeenCalledExactlyOnceWith(
        sibling,
        SERVE_CONTROL_EXT_METHODS.workspaceChange,
        expect.objectContaining({
          serverName: 'docs',
          kind: 'mcpOAuth',
          action: 'clear-auth',
          endpointId,
        }),
        1000,
      );
      expect(result).toEqual(
        complete
          ? response
          : {
              ...response,
              messages: [
                expect.stringContaining(
                  'Other sessions may still be connected',
                ),
              ],
            },
      );
      expect(retireUnacknowledged).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['an older owner with siblings', undefined, true, true],
    ['an older owner without siblings', undefined, false, false],
    ['a clear superseded by a newer login', null, true, false],
  ] as const)(
    'avoids a name-only mutation for %s',
    async (_label, endpoint, hasSibling, partial) => {
      const primary = makeTarget('primary', async () => ({}));
      const targets = hasSibling
        ? [primary, makeTarget('sibling', async () => ({}))]
        : [primary];
      const invokeChannel = vi.fn(async () => ({}));
      const result = await finishWorkspaceMcpManage(
        makeContext(targets, { invokeChannel }),
        primary,
        { ...response, oauthEndpointId: endpoint },
        1000,
      );
      expect(result).toEqual(
        partial
          ? {
              ...response,
              messages: [
                expect.stringContaining(
                  'Other sessions may still be connected',
                ),
              ],
            }
          : response,
      );
      expect(invokeChannel).not.toHaveBeenCalled();
    },
  );
});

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

  it('preserves sibling warnings/errors and validates reason for skills-refresh via generic merge', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const siblingOk = makeTarget('sibling-ok', async () => ({
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 1,
      configsFailed: 0,
      warnings: ['sibling-warn'],
      errors: ['sibling-err'],
    }));
    const siblingFail = makeTarget('sibling-fail', async () => {
      throw new Error('offline');
    });
    const merged = (await fanOutWorkspaceCommandToShards(
      makeContext([primary, siblingOk, siblingFail]),
      primary,
      {
        sessionsRefreshed: 2,
        sessionsFailed: 0,
        warnings: ['primary-warn'],
        reason: 'unexpected',
      },
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      {},
      1000,
    )) as {
      sessionsRefreshed: number;
      sessionsFailed: number;
      configsRefreshed: number;
      configsFailed: number;
      warnings: string[];
      errors: string[];
      reason: string;
    };
    expect(merged.sessionsRefreshed).toBe(3);
    expect(merged.sessionsFailed).toBe(1);
    expect(merged.configsRefreshed).toBe(1);
    expect(merged.configsFailed).toBe(1);
    expect(merged.warnings).toEqual(['primary-warn', 'sibling-warn']);
    expect(merged.errors).toEqual(['sibling-err']);
    expect(merged.reason).toBe('all');
  });

  it('fails closed and retires an unacknowledged sibling on settings workspaceReload', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const sibling = makeTarget('sibling', async () => {
      throw new Error('reload failed');
    });
    const retired: string[] = [];
    const warnings: string[] = [];
    const err = await fanOutWorkspaceCommandToShards(
      makeContext([primary, sibling], {
        onWarning: (msg) => warnings.push(msg),
        retireUnacknowledged: async (target) => {
          retired.push(target.id);
        },
      }),
      primary,
      { sessionsRefreshed: ['s1'] },
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/ws' },
      1000,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect((err as WorkspaceChangePartiallyAppliedError).kind).toBe('settings');
    expect(retired).toEqual(['sibling']);
    expect(warnings.some((w) => w.includes('reload failed'))).toBe(true);
  });

  it('keeps generatedUiOnly workspaceReload best-effort without retiring siblings', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const sibling = makeTarget('sibling', async () => {
      throw new Error('reload failed');
    });
    const retire = vi.fn(async () => {});
    const merged = (await fanOutWorkspaceCommandToShards(
      makeContext([primary, sibling], { retireUnacknowledged: retire }),
      primary,
      { sessionsRefreshed: ['s1'] },
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/ws', generatedUiOnly: true },
      1000,
    )) as { sessionsRefreshed: string[] };
    expect(merged.sessionsRefreshed).toEqual(['s1']);
    expect(retire).not.toHaveBeenCalled();
  });

  it('reports modelPreferencesOnly workspaceReload sibling failures without retiring shards', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const sibling = makeTarget('sibling', async () => {
      throw new Error('reload failed');
    });
    const retire = vi.fn(async () => {});
    const warnings: string[] = [];
    const withWorkspaceControl = vi.fn(async (_channel, fn) => fn());
    const err = await fanOutWorkspaceCommandToShards(
      makeContext([primary, sibling], {
        retireUnacknowledged: retire,
        onWarning: (message) => warnings.push(message),
        withWorkspaceControl,
      }),
      primary,
      { sessionsRefreshed: ['s1'] },
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/ws', modelPreferencesOnly: true },
      1000,
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect((err as WorkspaceChangePartiallyAppliedError).kind).toBe('settings');
    expect(
      (err as WorkspaceChangePartiallyAppliedError).unacknowledgedChannelIds,
    ).toEqual(['sibling']);
    expect(retire).not.toHaveBeenCalled();
    expect(withWorkspaceControl).toHaveBeenCalledWith(
      sibling.harness,
      expect.any(Function),
      true,
      false,
    );
    expect(warnings.some((w) => w.includes('reload failed'))).toBe(true);
  });

  it('validates fulfilled sibling acknowledgements on compiledIndexReload and retires mismatches or refusals', async () => {
    const primary = makeTarget('primary', async () => ({}));
    const okSibling = makeTarget('sibling-ok', async () => ({
      accepted: true,
      rev: 'revA',
    }));
    const retireOk = vi.fn(async () => {});
    const okResult = await fanOutWorkspaceCommandToShards(
      makeContext([primary, okSibling], { retireUnacknowledged: retireOk }),
      primary,
      { accepted: true, rev: 'revA' },
      SERVE_CONTROL_EXT_METHODS.compiledIndexReload,
      { compiledIndexPath: '/store/compiled-index.revA.json' },
      1000,
    );
    expect(okResult).toEqual({ accepted: true, rev: 'revA' });
    expect(retireOk).not.toHaveBeenCalled();

    for (const [label, badResponse, expectedWarning] of [
      ['rev mismatch', { accepted: true, rev: 'revB' }, 'revB instead of revA'],
      ['not accepted', { accepted: false }, 'did not accept'],
    ] as const) {
      const badSibling = makeTarget(`sibling-${label}`, async () => ({
        ...badResponse,
      }));
      const retired: string[] = [];
      const warnings: string[] = [];
      const err = await fanOutWorkspaceCommandToShards(
        makeContext([primary, badSibling], {
          onWarning: (msg) => warnings.push(msg),
          retireUnacknowledged: async (target) => {
            retired.push(target.id);
          },
        }),
        primary,
        { accepted: true, rev: 'revA' },
        SERVE_CONTROL_EXT_METHODS.compiledIndexReload,
        { compiledIndexPath: '/store/compiled-index.revA.json' },
        1000,
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
      expect((err as WorkspaceChangePartiallyAppliedError).kind).toBe(
        'compiledIndexReload',
      );
      expect(retired).toEqual([badSibling.id]);
      expect(warnings.some((w) => w.includes(expectedWarning))).toBe(true);
    }
  });
});
