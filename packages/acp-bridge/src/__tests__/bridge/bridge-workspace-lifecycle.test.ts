/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import type { Agent, InitializeResponse } from '@agentclientprotocol/sdk';
import {
  InvalidSessionScopeError,
  WorkspaceMismatchError,
  WorkspaceDrainingError,
} from '../../bridgeErrors.js';
import { MAX_WORKSPACE_PATH_LENGTH } from '../../workspacePaths.js';
import type { ChannelFactory } from '../../channel.js';
import {
  type ChannelHandle,
  makeBridge,
  makeChannel,
  WS_A,
  WS_B,
  SESS_A,
} from '../../internal/testUtils.js';
import { deferred } from '../../internal/bridge-test-helpers.js';

describe('createAcpSessionBridge — workspace scope and channel lifecycle', () => {
  it('rejects cross-workspace requests with WorkspaceMismatchError (#3803 §02)', async () => {
    // One bridge owns one workspace runtime, so `spawnOrAttach` calls whose
    // canonical `workspaceCwd` doesn't match `boundWorkspace`
    // throw `WorkspaceMismatchError`. The server route translates
    // this to a 400 with `code: 'workspace_mismatch'` so clients can
    // select or register the correct runtime.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel();
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    const a = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(a.sessionId).toBe(SESS_A);

    // Cross-workspace POST throws before touching the channel.
    // Single `.catch` capture — assert instance + carried fields off
    // the same caught value rather than firing the rejection twice.
    const err = await bridge
      .spawnOrAttach({ workspaceCwd: WS_B })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceMismatchError);
    expect((err as WorkspaceMismatchError).bound).toBe(WS_A);
    expect((err as WorkspaceMismatchError).requested).toBe(WS_B);

    // Only the original WS_A spawn succeeded — no channel spawned for WS_B.
    expect(handles).toHaveLength(1);
    expect(bridge.sessionCount).toBe(1);

    await bridge.shutdown();
  });

  it('WorkspaceMismatchError truncates oversized `requested` to MAX_WORKSPACE_PATH_LENGTH (defense-in-depth)', () => {
    // The route-level cap in `server.ts` rejects oversized `cwd`
    // bodies before reaching the bridge, but `WorkspaceMismatchError`
    // can be constructed directly by other callers (tests, embeds,
    // future entry points) or by passing pre-validated paths that
    // somehow grew. The constructor interpolates `requested` into
    // `.message` twice + downstream code echoes it on stderr +
    // `res.json` — without truncation a 10 MB string amplifies
    // ~6× per request. The truncation here is the cross-caller
    // belt-and-suspenders defense.
    const oversized = '/' + 'a'.repeat(MAX_WORKSPACE_PATH_LENGTH * 2);
    const err = new WorkspaceMismatchError('/work/bound', oversized);
    expect(err.requested.length).toBeLessThanOrEqual(
      MAX_WORKSPACE_PATH_LENGTH + 32, // truncation marker overhead
    );
    expect(err.requested.endsWith('…[truncated]')).toBe(true);
    // `.message` interpolates `requested` twice; both go through the
    // truncated form, so the message is bounded too.
    expect(err.message.length).toBeLessThan(
      MAX_WORKSPACE_PATH_LENGTH * 2 + 1024,
    );
    // Bound is operator-controlled — not truncated.
    expect(err.bound).toBe('/work/bound');
  });

  it('WorkspaceMismatchError passes through `requested` shorter than MAX_WORKSPACE_PATH_LENGTH untouched', () => {
    // Common case: legitimate `requested` paths (PATH_MAX is 4096 on
    // Linux, 1024 on macOS) should not be modified.
    const normal = '/work/different';
    const err = new WorkspaceMismatchError('/work/bound', normal);
    expect(err.requested).toBe(normal);
    expect(err.requested.endsWith('…[truncated]')).toBe(false);
    expect(err.message).toContain('Select a registered runtime');
    expect(err.message).toContain(
      'will not fall back to the primary workspace',
    );
  });

  it('creates fresh session per call under sessionScope:thread (Stage 1.5 multi-session: shares channel)', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ sessionIdPrefix: `s${handles.length}` });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: factory,
    });

    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    // Distinct sessions, both freshly created (neither is an attach).
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.attached).toBe(false);
    expect(second.attached).toBe(false);
    // Stage 1.5 multi-session: the two thread-scope calls SHARE the
    // workspace's `qwen --acp` child. Only one `channelFactory` call.
    // Each `newSession()` call to the agent produces a distinct id.
    expect(handles).toHaveLength(1);
    expect(bridge.sessionCount).toBe(2);

    await bridge.shutdown();
  });

  it('per-request sessionScope:thread overrides daemon-wide single (#4175 PR 5)', async () => {
    // The daemon-wide default is `'single'` (the production default), so
    // a second `spawnOrAttach` against the same workspace WITHOUT a
    // per-request override would normally reuse the first session.
    // With `sessionScope: 'thread'` on the request, the bridge must
    // create a distinct session — proving the per-request override
    // wins over the construction-time default.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ sessionIdPrefix: `s${handles.length}` });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      sessionScope: 'single',
      channelFactory: factory,
    });

    const first = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const second = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });

    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.attached).toBe(false);
    expect(second.attached).toBe(false);
    expect(handles).toHaveLength(1); // shared channel, distinct sessions
    expect(bridge.sessionCount).toBe(2);

    await bridge.shutdown();
  });

  it('per-request sessionScope:single overrides daemon-wide thread (#4175 PR 5)', async () => {
    // Symmetric coverage: a daemon launched with `--sessionScope thread`
    // (uncommon but supported) must still honor `'single'` on the
    // request. The second call must reuse the first session.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel();
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: factory,
    });

    const first = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    const second = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });

    expect(first.sessionId).toBe(second.sessionId);
    expect(first.attached).toBe(false);
    expect(second.attached).toBe(true);
    expect(handles).toHaveLength(1);
    expect(bridge.sessionCount).toBe(1);

    await bridge.shutdown();
  });

  it('thread-scope first call does NOT pollute the single-scope attach slot (#4175 PR 5 mixed-scope leak)', async () => {
    // Regression for the leak the code-reviewer flagged: pre-fix, a
    // thread-scope spawn ALSO claimed the empty `defaultEntry` slot,
    // so a subsequent omitted-scope call (`effectiveScope = 'single'`
    // under the daemon default) would attach to what the first caller
    // was told was an isolated session. The fix gates the
    // `defaultEntry` stamp on `effectiveScope === 'single'` inside
    // `doSpawn`. This test exercises the exact mixed sequence and
    // asserts the omitted call gets a FRESH session.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ sessionIdPrefix: `s${handles.length}` });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      sessionScope: 'single', // daemon-wide default, the production shape
      channelFactory: factory,
    });

    const isolated = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'thread',
    });
    const shared = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(isolated.sessionId).not.toBe(shared.sessionId);
    expect(isolated.attached).toBe(false);
    expect(shared.attached).toBe(false); // fresh, NOT attached to `isolated`
    expect(bridge.sessionCount).toBe(2);

    // A second omitted-scope call MUST attach to `shared` (the first
    // single-scope session), proving the slot is correctly populated
    // by the second call rather than by the thread-scope first call.
    const reattach = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(reattach.sessionId).toBe(shared.sessionId);
    expect(reattach.attached).toBe(true);

    await bridge.shutdown();
  });

  it('symmetric mixed-scope leak: single-first does NOT trap a later thread call into the single slot', async () => {
    // Mirror of the daemon-default-`'single'` + thread-first leak
    // regression: under daemon-default-`'thread'` an explicit `'single'`
    // first call legitimately claims the attach slot, and a SECOND
    // omitted-scope call (`effectiveScope = 'thread'` under the daemon
    // default) must then create a fresh session, NOT attach to the
    // single-scope first session. Confirms `effectiveScope` is what
    // gates attach-reuse, not just the daemon-wide default.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ sessionIdPrefix: `s${handles.length}` });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: factory,
    });

    const single = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    const omitted = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(single.attached).toBe(false);
    expect(omitted.attached).toBe(false); // thread under daemon default
    expect(omitted.sessionId).not.toBe(single.sessionId);
    expect(bridge.sessionCount).toBe(2);

    // A second explicit `'single'` MUST attach to `single`, proving
    // the slot stayed correctly populated by the first call.
    const reattachSingle = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionScope: 'single',
    });
    expect(reattachSingle.sessionId).toBe(single.sessionId);
    expect(reattachSingle.attached).toBe(true);

    await bridge.shutdown();
  });

  it("concurrent mixed-scope spawns don't collide on the in-flight tracker (#4175 PR 5)", async () => {
    // The in-flight coalescing key is `workspaceKey` for `'single'` and
    // `${workspaceKey}#${randomUUID()}` for `'thread'`. A simultaneous
    // single+thread pair against the same workspace must not collide:
    // the `'single'` caller's `inFlightSpawns.get(workspaceKey)` must
    // not match the `'thread'` caller's tracker, and vice versa.
    //
    // Slow `initialize` so both calls reach `inFlightSpawns` before
    // either's spawn resolves — exercises the actual race window. The
    // shared workspace channel is created once (Stage 1.5
    // multi-session); the slow init also serializes the second
    // `ensureChannel` waiter under the same mutex, but the
    // `inFlightSpawns` tracker key differs by scope so the two
    // resolutions stay isolated.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        sessionIdPrefix: `s${handles.length}`,
        initializeDelayMs: 30,
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      sessionScope: 'single', // production default
      channelFactory: factory,
    });

    // Fire both calls before either's spawn has resolved.
    const [singleSess, threadSess] = await Promise.all([
      bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'single',
      }),
      bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      }),
    ]);

    // Distinct sessions — the thread caller did NOT attach to the
    // in-flight single spawn (or vice versa).
    expect(singleSess.sessionId).not.toBe(threadSess.sessionId);
    expect(singleSess.attached).toBe(false);
    expect(threadSess.attached).toBe(false);
    expect(bridge.sessionCount).toBe(2);

    await bridge.shutdown();
  });

  it('rejects an invalid per-request sessionScope with InvalidSessionScopeError', async () => {
    // Defense-in-depth: the route-layer validates strings, but a direct
    // bridge caller (test, embed, future entry point) could pass a
    // non-enum value. Throw a typed `InvalidSessionScopeError` so the
    // route's `sendBridgeError` translator returns the same 400
    // `code: 'invalid_session_scope'` it would have if the route had
    // caught the bad value first — keeping both layers in agreement
    // on the wire shape.
    const bridge = makeBridge();
    const err = await bridge
      .spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'bogus' as unknown as 'single',
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidSessionScopeError);
    expect((err as InvalidSessionScopeError).sessionScope).toBe('bogus');
    expect((err as InvalidSessionScopeError).message).toMatch(
      /Invalid sessionScope/,
    );
  });

  it('rejects relative workspace paths', async () => {
    const bridge = makeBridge({
      channelFactory: async () => {
        throw new Error('factory should not be called');
      },
    });
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: 'relative/path' }),
    ).rejects.toThrow(/absolute path/);
  });

  it('canonicalizes the workspace key (single-scope reuses normalized paths)', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel();
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    const a = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const aNoisy = await bridge.spawnOrAttach({ workspaceCwd: '/work/./a' });

    expect(a.sessionId).toBe(aNoisy.sessionId);
    expect(aNoisy.attached).toBe(true);
    expect(handles).toHaveLength(1);

    await bridge.shutdown();
  });

  it('waits for custom channel teardown when connection construction fails', async () => {
    const constructionError = new Error('stream unavailable');
    const teardown = deferred<void>();
    const handle = makeChannel();
    const killSync = vi.fn();
    const kill = vi.fn(async () => {
      await teardown.promise;
      await handle.channel.kill();
    });
    const channel = {
      ...handle.channel,
      kill,
      killSync,
    };
    Object.defineProperty(channel, 'stream', {
      get: () => {
        throw constructionError;
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => channel,
    });
    const settled = vi.fn();

    const spawn = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    void spawn.then(settled, settled);

    await vi.waitFor(() => {
      expect(killSync).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledOnce();
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();

    teardown.resolve();
    await expect(spawn).rejects.toBe(constructionError);
  });

  it('reports both construction and custom channel teardown failures', async () => {
    const constructionError = new Error('stream unavailable');
    const teardownError = new Error('raw exit was not confirmed');
    const handle = makeChannel();
    const channel = {
      ...handle.channel,
      kill: vi.fn().mockRejectedValue(teardownError),
      killSync: vi.fn(),
    };
    Object.defineProperty(channel, 'stream', {
      get: () => {
        throw constructionError;
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => channel,
    });

    const error = await bridge
      .spawnOrAttach({ workspaceCwd: WS_A })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      constructionError,
      teardownError,
    ]);
    await handle.channel.kill();
  });

  it('kills the spawned channel and rejects when initialize fails', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({
        initializeThrows: new Error('handshake refused'),
      });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });

    // ACP SDK rewrites unhandled exceptions to a JSON-RPC Internal error
    // object (code -32603); the original message text is intentionally not
    // forwarded. Assert on rejection + resource cleanup.
    const err = await bridge.spawnOrAttach({ workspaceCwd: WS_A }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(handles[0]?.killed).toBe(true);
    expect(bridge.sessionCount).toBe(0);
  });

  it('times out a stuck initialize', async () => {
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ initializeDelayMs: 5_000 });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      channelFactory: factory,
      initializeTimeoutMs: 50,
    });

    await expect(bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
      /initialize timed out/,
    );
    expect(handles[0]?.killed).toBe(true);
    expect(bridge.sessionCount).toBe(0);
  });

  it('shutdown kills the live channel and its multiplexed sessions', async () => {
    // One workspace bridge hosts one channel with N sessions multiplexed on it.
    // Shutdown kills that one channel and tears down every multiplexed
    // session.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ sessionIdPrefix: 's' });
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: factory,
    });

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(bridge.sessionCount).toBe(2);
    expect(handles).toHaveLength(1); // one channel multiplexing two sessions

    await bridge.shutdown();
    expect(handles[0]?.killed).toBe(true);
    expect(bridge.sessionCount).toBe(0);
  });

  it('retries a shutdown whose channel kill failed until the child exit is observed', async () => {
    const handle = makeChannel();
    const failure = new Error('raw exit was not confirmed');
    const retryFailure = new Error('raw exit was still not confirmed');
    const kill = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(retryFailure)
      .mockRejectedValue(new Error('teardown ran after the exit was observed'));
    // Like the real one, this forced kill only signals; the exit arrives below.
    const killSync = vi.fn();
    handle.channel = {
      ...handle.channel,
      kill,
      killSync,
    };
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });
    const { sessionId } = await bridge.spawnOrAttach({
      workspaceCwd: WS_A,
    });

    const first = bridge.shutdown();
    const second = bridge.shutdown();

    expect(second).toBe(first);
    await expect(first).rejects.toBe(failure);
    expect(killSync).toHaveBeenCalledOnce();
    // A channel-only failure is not cached: until the exit is observed, the
    // next shutdown attempts the teardown again and reports its own failure.
    const retry = bridge.shutdown();
    expect(retry).not.toBe(first);
    expect(bridge.shutdown()).toBe(retry);
    await expect(retry).rejects.toBe(retryFailure);
    expect(kill).toHaveBeenCalledTimes(2);
    handle.crash({ exitCode: null, signalCode: 'SIGKILL' });
    await handle.channel.exited;
    // With the exit observed there is nothing left to tear down: the next
    // shutdown resolves without running the teardown again.
    await expect(bridge.shutdown()).resolves.toBeUndefined();
    expect(kill).toHaveBeenCalledTimes(2);
    await expect(bridge.closeSession(sessionId)).rejects.toBeInstanceOf(
      WorkspaceDrainingError,
    );
  });

  it('waits for every live channel before reporting a shutdown failure', async () => {
    const handles: ChannelHandle[] = [];
    const teardowns = [deferred<void>(), deferred<void>()];
    const factory: ChannelFactory = async () => {
      const index = handles.length;
      const handle = makeChannel({ sessionIdPrefix: `c${index}` });
      handle.channel = {
        ...handle.channel,
        kill: vi.fn(() => teardowns[index]!.promise),
      };
      handles.push(handle);
      return handle.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });
    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const retiring = bridge.killSession(first.sessionId).catch(() => undefined);
    await vi.waitFor(() => expect(handles[0]!.channel.kill).toHaveBeenCalled());
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    const failure = new Error('first channel was not reaped');
    const shutdown = bridge.shutdown();
    let shutdownSettled = false;
    void shutdown.then(
      () => {
        shutdownSettled = true;
      },
      () => {
        shutdownSettled = true;
      },
    );
    teardowns[0]!.reject(failure);
    await retiring;
    await new Promise((resolve) => setImmediate(resolve));

    expect(shutdownSettled).toBe(false);

    teardowns[1]!.resolve();
    await expect(shutdown).rejects.toBe(failure);
  });

  it('killAllSync force-kills the live channel mid-shutdown (BkUyD)', async () => {
    // tanzhenxin BkUyD regression: pre-fix, `shutdown()` cleared the
    // live-channel reference BEFORE awaiting the child's SIGTERM
    // grace. A mid-drain double-Ctrl+C invoked `killAllSync`, found
    // nothing to force-kill, and `process.exit(1)` orphaned the
    // child. The bridge has at most one channel, but the invariant is the
    // same: `channelInfo` MUST stay set until
    // `channel.exited` fires (OS-level reap), not be eagerly cleared
    // by `shutdown()`.
    const killSyncInvoked: string[] = [];
    const teardown = deferred<void>();
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ sessionIdPrefix: 's' });
      const realKill = h.channel.kill;
      const realKillSync = h.channel.killSync;
      h.channel = {
        ...h.channel,
        kill: async () => {
          await teardown.promise;
          await realKill();
        },
        killSync: () => {
          killSyncInvoked.push('called');
          realKillSync();
        },
      };
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    // Kick off shutdown — its `channel.kill()` is held below, so the entry maps clear but
    // the channel-kill await never finishes. This is the mid-drain
    // state.
    const shutdownPromise = bridge.shutdown();
    // Yield twice so shutdown's sync prefix runs (clear maps,
    // publish session_died, start awaits).
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Operator double-Ctrl+C arrives now.
    bridge.killAllSync();

    // The channel's killSync fired. Pre-fix this would have been an
    // empty array because `channelInfo` was cleared in shutdown's
    // sync prefix.
    expect(killSyncInvoked).toHaveLength(1);

    teardown.resolve();
    await shutdownPromise;
  });

  it('killAllSync force-kills the channel during the initialize handshake (tanzhenxin cold-spawn-window)', async () => {
    // tanzhenxin cold-spawn-window finding: the agent child exists
    // from the moment `channelFactory(boundWorkspace)` returns, but
    // pre-fix `aliveChannels.add(info)` ran only AFTER the
    // `initialize` handshake completed (up to `initTimeoutMs`,
    // default 10s). A double-Ctrl+C in that handshake window played
    // out as: first SIGINT entered `shutdown()` and awaited the
    // in-flight spawn; second SIGINT called `killAllSync()` against
    // an empty `aliveChannels` (the channel hadn't been added yet)
    // and `process.exit(1)` orphaned the child. The fix moves the
    // add + the `channel.exited` handler registration BEFORE the
    // `initialize` await; this test pins that the channel is
    // reachable via `killAllSync` during the handshake.
    const killSyncCalls: string[] = [];
    const factory: ChannelFactory = async () => {
      // Bespoke agent whose `initialize` never resolves — that's the
      // handshake-hanging window the finding is about. A real agent
      // can spend up to `initTimeoutMs` ms here before the bridge's
      // `withTimeout` aborts it.
      const ab = new TransformStream<Uint8Array, Uint8Array>();
      const ba = new TransformStream<Uint8Array, Uint8Array>();
      const clientStream = ndJsonStream(ab.writable, ba.readable);
      const agentStream = ndJsonStream(ba.writable, ab.readable);
      let resolveExited:
        | ((
            info?:
              | {
                  exitCode: number | null;
                  signalCode: NodeJS.Signals | null;
                }
              | undefined,
          ) => void)
        | undefined;
      const exited = new Promise<
        | { exitCode: number | null; signalCode: NodeJS.Signals | null }
        | undefined
      >((r) => {
        resolveExited = r;
      });
      const stuckAgent: Agent = {
        async initialize() {
          // Hang forever — the bridge's `withTimeout` would normally
          // bound this, but the test asserts behavior DURING the
          // handshake, so we let it sit until killAllSync resolves
          // `exited` and tears the channel down externally.
          return new Promise<InitializeResponse>(() => {});
        },
        async newSession() {
          throw new Error('newSession should not be reached');
        },
        async loadSession() {
          throw new Error('loadSession should not be reached');
        },
        async authenticate() {
          throw new Error('authenticate should not be reached');
        },
        async prompt() {
          throw new Error('prompt should not be reached');
        },
        async cancel() {
          /* no-op */
        },
        async setSessionMode() {
          throw new Error('setSessionMode should not be reached');
        },
        async setSessionConfigOption() {
          throw new Error('setSessionConfigOption should not be reached');
        },
      };
      new AgentSideConnection(() => stuckAgent, agentStream);
      return {
        stream: clientStream,
        exited,
        kill: async () => {
          resolveExited!(undefined);
        },
        killSync: () => {
          killSyncCalls.push('called');
          resolveExited!(undefined);
        },
      };
    };
    const bridge = makeBridge({
      channelFactory: factory,
      // Bump initializeTimeoutMs so it doesn't race with the
      // killAllSync we fire below. We're NOT testing the timeout
      // path — we're testing the cold-spawn window before it.
      initializeTimeoutMs: 30_000,
    });

    // Kick off a spawn — `initialize` hangs forever in this fake,
    // so the spawn promise never resolves naturally. Don't await
    // (would block the test); `.catch` keeps the rejection from
    // being unhandled when killAllSync eventually tears things down.
    const spawnPromise = bridge
      .spawnOrAttach({ workspaceCwd: WS_A })
      .catch(() => undefined);

    // Yield enough microtasks for `channelFactory` to return AND the
    // bridge's `info` creation + `aliveChannels.add(info)` + the
    // `channel.exited` handler registration to all run BEFORE the
    // bridge enters `await initialize`. Pre-fix the alive-set add
    // sat AFTER initialize, so any number of yields here would still
    // find an empty set when killAllSync fires below.
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
    }

    // Operator double-Ctrl+C arrives during the handshake window.
    bridge.killAllSync();

    // Post-fix expectation: channel was added to `aliveChannels`
    // BEFORE the `initialize` await, so killAllSync iterates a set
    // containing it and fires killSync. Pre-fix this array would
    // have been empty — and `process.exit(1)` after this would have
    // orphaned the agent child.
    expect(killSyncCalls).toEqual(['called']);

    // Cleanup: spawnPromise resolves on its own once killSync's
    // `resolveExited` propagates through the bridge's
    // `channel.exited` handler and the IIFE's catch reaps the half-
    // initialized channel.
    void spawnPromise;
  });

  it('killSession marks the channel dying so concurrent spawnOrAttach gets a fresh channel', async () => {
    // After the last session is killed, `channel.kill()` runs through
    // its SIGTERM grace window before SIGKILL — up to 10s in the real
    // factory. During that window a concurrent `spawnOrAttach` MUST
    // get a FRESH channel, never the dying one. Pre-fix: `channelInfo`
    // stayed set with no `isDying` flag, so `ensureChannel` returned
    // the dying channel and `newSession()` either succeeded onto a
    // transport about to close (landing a sessionId that 404s on the
    // next request when `channel.exited` fires) or hung until the
    // newSession timeout. Fix: `killSession` sets `isDying = true`
    // synchronously before `await ci.channel.kill()`; `ensureChannel`
    // skips dying channels and spawns a fresh one.
    const handles: ChannelHandle[] = [];
    const factory: ChannelFactory = async () => {
      const h = makeChannel({ sessionIdPrefix: `s${handles.length}` });
      // Make kill() hang forever so the SIGTERM grace window stays
      // open for the test (simulates a slow-to-exit child).
      h.channel = { ...h.channel, kill: () => new Promise(() => {}) };
      handles.push(h);
      return h.channel;
    };
    const bridge = makeBridge({ channelFactory: factory });
    const first = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(handles).toHaveLength(1);

    // Kick off killSession (the only session leaving triggers the
    // channel teardown). The kill() Promise never resolves, so the
    // method's await hangs — we fire-and-forget.
    const killPromise = bridge.killSession(first.sessionId);
    // Yield once so killSession's sync prefix runs (it marks
    // `isDying = true` synchronously before `await ci.channel.kill()`).
    await new Promise((r) => setImmediate(r));

    // A new spawn MUST get a FRESH channel, not reuse the dying one.
    const second = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(handles).toHaveLength(2);
    expect(second.sessionId).not.toBe(first.sessionId);
    // The second session is on the fresh channel (handles[1]), not
    // multiplexed onto the dying one (handles[0]).
    expect(handles[1]?.agent.newSessionCalls).toHaveLength(1);

    // Cleanup: both channels' kill() never resolves (factory above
    // overrides it). Don't await killSession or shutdown — same
    // pattern as the BkUyD test above. The test runner GCs the
    // dangling promises when this `it` returns.
    void killPromise;
  });
});
