/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAcpSessionBridge } from '../../bridge.js';
import type { ChannelFactory } from '../../channel.js';
import { SESSION_INITIAL_CWD_META_KEY } from '../../bridgeTypes.js';
import {
  type ChannelHandle,
  makeBridge,
  makeChannel,
  WS_A,
} from '../../internal/testUtils.js';

const WORKTREE_ROOT = path.join(WS_A, '.qwen', 'worktrees');
const WORKTREE_PATH = path.join(WORKTREE_ROOT, 'task-alpha');

describe('createAcpSessionBridge — restore initialCwd pass-through', () => {
  it.each(['load', 'resume'] as const)(
    '%sSession forwards SESSION_INITIAL_CWD_META_KEY and syncs currentCwd from the child receipt',
    async (action) => {
      let handle!: ChannelHandle;
      const factory: ChannelFactory = async () => {
        handle = makeChannel({
          loadSessionImpl: () => ({
            _meta: { [SESSION_INITIAL_CWD_META_KEY]: WORKTREE_PATH },
          }),
          resumeSessionImpl: () => ({
            _meta: { [SESSION_INITIAL_CWD_META_KEY]: WORKTREE_PATH },
          }),
        });
        return handle.channel;
      };
      const bridge = makeBridge({ channelFactory: factory });
      try {
        const req = {
          sessionId: `sess-${action}`,
          workspaceCwd: WS_A,
          initialCwd: { path: WORKTREE_PATH, allowedRoots: [WORKTREE_ROOT] },
        };
        const restored =
          action === 'load'
            ? await bridge.loadSession(req)
            : await bridge.resumeSession(req);

        expect(restored.attached).toBe(false);
        expect(restored.currentCwd).toBe(WORKTREE_PATH);
        expect(bridge.getSessionCurrentCwd(req.sessionId)).toBe(WORKTREE_PATH);

        const calls =
          action === 'load'
            ? handle.agent.loadSessionCalls
            : handle.agent.resumeSessionCalls;
        expect(calls).toHaveLength(1);
        expect(calls[0]!._meta?.[SESSION_INITIAL_CWD_META_KEY]).toEqual({
          path: WORKTREE_PATH,
          allowedRoots: [WORKTREE_ROOT],
        });

        // A follow-up warm attach sees the persisted effectiveCwd without
        // sending another RPC to the child.
        const warm =
          action === 'load'
            ? await bridge.loadSession({
                sessionId: req.sessionId,
                workspaceCwd: WS_A,
              })
            : await bridge.resumeSession({
                sessionId: req.sessionId,
                workspaceCwd: WS_A,
              });
        expect(warm.attached).toBe(true);
        expect(warm.currentCwd).toBe(WORKTREE_PATH);
        expect(calls).toHaveLength(1);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%sSession omits allowedRoots when unset and keeps currentCwd undefined when an older child omits the receipt',
    async (action) => {
      let handle!: ChannelHandle;
      const factory: ChannelFactory = async () => {
        handle = makeChannel({
          loadSessionImpl: () => ({}),
          resumeSessionImpl: () => ({}),
        });
        return handle.channel;
      };
      const bridge = makeBridge({ channelFactory: factory });
      try {
        const req = {
          sessionId: `sess-legacy-${action}`,
          workspaceCwd: WS_A,
          initialCwd: { path: WORKTREE_PATH },
        };
        const restored =
          action === 'load'
            ? await bridge.loadSession(req)
            : await bridge.resumeSession(req);

        expect(restored.attached).toBe(false);
        expect(restored.currentCwd).toBeUndefined();
        expect(bridge.getSessionCurrentCwd(req.sessionId)).toBe(WS_A);

        const calls =
          action === 'load'
            ? handle.agent.loadSessionCalls
            : handle.agent.resumeSessionCalls;
        expect(calls[0]!._meta?.[SESSION_INITIAL_CWD_META_KEY]).toEqual({
          path: WORKTREE_PATH,
        });
        expect(
          Object.prototype.hasOwnProperty.call(
            calls[0]!._meta?.[SESSION_INITIAL_CWD_META_KEY] as object,
            'allowedRoots',
          ),
        ).toBe(false);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it.each([
    { label: 'relative path', receipt: 'relative/worktree' },
    { label: 'null byte', receipt: `${WORKTREE_PATH}\0evil` },
    { label: 'non-string', receipt: 42 },
  ])(
    'ignores malformed initialCwd receipt ($label) and falls back to workspaceCwd',
    async ({ receipt }) => {
      const factory: ChannelFactory = async () =>
        makeChannel({
          loadSessionImpl: () => ({
            _meta: { [SESSION_INITIAL_CWD_META_KEY]: receipt },
          }),
        }).channel;
      const bridge = makeBridge({ channelFactory: factory });
      try {
        const restored = await bridge.loadSession({
          sessionId: 'sess-bad-receipt',
          workspaceCwd: WS_A,
          initialCwd: { path: WORKTREE_PATH, allowedRoots: [WORKTREE_ROOT] },
        });
        expect(restored.currentCwd).toBeUndefined();
        expect(bridge.getSessionCurrentCwd('sess-bad-receipt')).toBe(WS_A);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('ignores an unsolicited initialCwd receipt when initialCwd was not requested', async () => {
    const factory: ChannelFactory = async () =>
      makeChannel({
        loadSessionImpl: () => ({
          _meta: { [SESSION_INITIAL_CWD_META_KEY]: WORKTREE_PATH },
        }),
      }).channel;
    const bridge = makeBridge({ channelFactory: factory });
    try {
      const restored = await bridge.loadSession({
        sessionId: 'sess-unsolicited',
        workspaceCwd: WS_A,
      });
      expect(restored.currentCwd).toBeUndefined();
      expect(bridge.getSessionCurrentCwd('sess-unsolicited')).toBe(WS_A);
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not forward initialCwd when restoring under the managed execution engine', async () => {
    let managedHandle!: ChannelHandle;
    const factory: ChannelFactory = async () => {
      managedHandle = makeChannel({
        loadSessionImpl: () => ({
          _meta: { 'qwen.session.executionEngine': 'managed' },
        }),
      });
      return managedHandle.channel;
    };
    const bridge = createAcpSessionBridge({
      boundWorkspace: WS_A,
      executionEngines: {
        legacy: factory,
        managed: factory,
        select: () => 'managed',
      },
    });
    try {
      const restored = await bridge.loadSession({
        sessionId: 'sess-managed',
        workspaceCwd: WS_A,
        initialCwd: { path: WORKTREE_PATH, allowedRoots: [WORKTREE_ROOT] },
      });
      expect(restored.currentCwd).toBeUndefined();
      expect(managedHandle.agent.loadSessionCalls).toHaveLength(1);
      expect(
        managedHandle.agent.loadSessionCalls[0]!._meta?.[
          SESSION_INITIAL_CWD_META_KEY
        ],
      ).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });
});
