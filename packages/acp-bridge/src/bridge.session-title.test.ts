/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import type { ChannelFactory } from './channel/channel.js';
import { createInMemoryChannel } from './channel/inMemoryChannel.js';
import { deferred } from './internal/bridge-test-helpers.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import {
  FakeAgent,
  makeBridge,
  makeChannel,
  WS_A,
} from './internal/testUtils.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';

const titleFactory =
  (capture: (conn: AgentSideConnection) => void): ChannelFactory =>
  async () => {
    const { clientStream, agentStream } = createInMemoryChannel();
    capture(new AgentSideConnection(() => new FakeAgent(), agentStream));
    return {
      stream: clientStream,
      exited: new Promise<
        | { exitCode: number | null; signalCode: NodeJS.Signals | null }
        | undefined
      >(() => {}),
      kill: async () => {},
      killSync: () => {},
    };
  };

describe('createAcpSessionBridge session title source', () => {
  it('never lets a late auto title overwrite a live manual rename', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const bridge = makeBridge({
      channelFactory: titleFactory((c) => (capturedConn = c)),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'My manual name',
    });
    expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
      'My manual name',
    );

    const abort = new AbortController();
    const iter = bridge.subscribeEvents(session.sessionId, {
      signal: abort.signal,
    });
    const seen: string[] = [];
    const collecting = (async () => {
      for await (const e of iter) seen.push(e.type);
    })();

    void capturedConn!.extNotification('qwen/notify/session/title-update', {
      v: 1,
      sessionId: session.sessionId,
      title: 'Late auto title',
      titleSource: 'auto',
    });
    await new Promise((r) => setTimeout(r, 10));
    abort.abort();
    await collecting;
    expect(seen.filter((t) => t === 'session_metadata_updated')).toEqual([]);
    expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
      'My manual name',
    );
    await bridge.shutdown();
  });

  it('exposes titleSource on the live session summary', async () => {
    const bridge = makeBridge({ channelFactory: titleFactory(() => {}) });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'Prompt derived',
      titleSource: 'auto',
    });
    expect(bridge.getSessionSummary(session.sessionId)).toMatchObject({
      displayName: 'Prompt derived',
      titleSource: 'auto',
    });
    bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'Manual rename',
    });
    expect(bridge.getSessionSummary(session.sessionId)).toMatchObject({
      displayName: 'Manual rename',
      titleSource: 'manual',
    });
    await bridge.shutdown();
  });

  it('keeps a child manual title over an in-flight initial auto title', async () => {
    const initialWrite = deferred<Record<string, unknown>>();
    const titleUpdates: unknown[] = [];
    let handle: ReturnType<typeof makeChannel> | undefined;
    const bridge = makeBridge({
      channelFactory: async () => {
        handle = makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              titleUpdates.push(params);
              if (params['initialDisplayName'] !== undefined) {
                return initialWrite.promise;
              }
            }
            return { persisted: true };
          },
        });
        return handle.channel;
      },
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const abort = new AbortController();
      const iter = bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      });
      const metadataEvents: Array<Record<string, unknown>> = [];
      const collecting = (async () => {
        for await (const e of iter) {
          if (e.type === 'session_metadata_updated') {
            metadataEvents.push(e.data as Record<string, unknown>);
          }
        }
      })();

      expect(bridge.initializeSessionTitle?.(sessionId, 'Same title')).toEqual({
        displayName: 'Same title',
      });
      await vi.waitFor(() => expect(titleUpdates).toHaveLength(1));

      void handle!.agentConnection.extNotification(
        'qwen/notify/session/title-update',
        {
          v: 1,
          sessionId,
          title: 'Same title',
          titleSource: 'manual',
        },
      );
      await vi.waitFor(() => expect(metadataEvents).toHaveLength(1));

      initialWrite.resolve({ persisted: true });
      await new Promise((r) => setTimeout(r, 20));
      abort.abort();
      await collecting;
      expect(metadataEvents).toEqual([
        { sessionId, displayName: 'Same title', titleSource: 'manual' },
      ]);
      expect(bridge.getSessionSummary(sessionId).displayName).toBe(
        'Same title',
      );
      await bridge.closeSession(sessionId);
    } finally {
      initialWrite.resolve({ persisted: false });
      await bridge.shutdown();
    }
  });

  it('does not publish a superseded initial auto title after a child title update', async () => {
    const initialWrite = deferred<Record<string, unknown>>();
    const titleUpdates: unknown[] = [];
    let handle: ReturnType<typeof makeChannel> | undefined;
    const bridge = makeBridge({
      channelFactory: async () => {
        handle = makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              titleUpdates.push(params);
              if (params['initialDisplayName'] !== undefined) {
                return initialWrite.promise;
              }
            }
            return { persisted: true };
          },
        });
        return handle.channel;
      },
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const abort = new AbortController();
      const iter = bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      });
      const metadataEvents: Array<Record<string, unknown>> = [];
      const collecting = (async () => {
        for await (const e of iter) {
          if (e.type === 'session_metadata_updated') {
            metadataEvents.push(e.data as Record<string, unknown>);
          }
        }
      })();

      expect(
        bridge.initializeSessionTitle?.(sessionId, 'First prompt'),
      ).toEqual({ displayName: 'First prompt' });
      await vi.waitFor(() => expect(titleUpdates).toHaveLength(1));

      void handle!.agentConnection.extNotification(
        'qwen/notify/session/title-update',
        {
          v: 1,
          sessionId,
          title: 'Generated title',
          titleSource: 'auto',
        },
      );
      await vi.waitFor(() => expect(metadataEvents).toHaveLength(1));

      initialWrite.resolve({ persisted: true });
      await new Promise((r) => setTimeout(r, 20));
      abort.abort();
      await collecting;
      expect(metadataEvents).toEqual([
        { sessionId, displayName: 'Generated title', titleSource: 'auto' },
      ]);
      expect(bridge.getSessionSummary(sessionId).displayName).toBe(
        'Generated title',
      );
      await bridge.closeSession(sessionId);
    } finally {
      initialWrite.resolve({ persisted: false });
      await bridge.shutdown();
    }
  });

  it('reverts the optimistic initial title when the child does not persist it', async () => {
    let persisted = false;
    let calls = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              calls++;
              return { persisted };
            }
            return { persisted: true };
          },
        }).channel,
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      expect(
        bridge.initializeSessionTitle?.(sessionId, 'Rejected title'),
      ).toEqual({ displayName: 'Rejected title' });
      await vi.waitFor(() => expect(calls).toBe(1));
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId).displayName).toBeUndefined(),
      );

      persisted = true;
      expect(
        bridge.initializeSessionTitle?.(sessionId, 'Rejected title'),
      ).toEqual({ displayName: 'Rejected title' });
      await vi.waitFor(() => expect(calls).toBe(2));
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId).displayName).toBe(
          'Rejected title',
        ),
      );
      await bridge.closeSession(sessionId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('reverts the optimistic initial title when the child persist rejects', async () => {
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          extMethodImpl: (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              return Promise.reject(new Error('persist failed'));
            }
            return { persisted: true };
          },
        }).channel,
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      expect(
        bridge.initializeSessionTitle?.(sessionId, 'Failed title'),
      ).toEqual({ displayName: 'Failed title' });
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId).displayName).toBeUndefined(),
      );
      await bridge.closeSession(sessionId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('upgrades a same-name manual rename while the initial title is pending', async () => {
    const initialWrite = deferred<Record<string, unknown>>();
    const titleUpdates: Array<Record<string, unknown>> = [];
    let handle: ReturnType<typeof makeChannel> | undefined;
    const bridge = makeBridge({
      channelFactory: async () => {
        handle = makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              titleUpdates.push(params as Record<string, unknown>);
              if (params['initialDisplayName'] !== undefined) {
                return initialWrite.promise;
              }
            }
            return { persisted: true };
          },
        });
        return handle.channel;
      },
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const abort = new AbortController();
      const iter = bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      });
      const metadataEvents: Array<Record<string, unknown>> = [];
      const collecting = (async () => {
        for await (const e of iter) {
          if (e.type === 'session_metadata_updated') {
            metadataEvents.push(e.data as Record<string, unknown>);
          }
        }
      })();

      expect(bridge.initializeSessionTitle?.(sessionId, 'Same title')).toEqual({
        displayName: 'Same title',
      });
      await vi.waitFor(() => expect(titleUpdates).toHaveLength(1));

      bridge.updateSessionMetadata(sessionId, { displayName: 'Same title' });
      await vi.waitFor(() => expect(titleUpdates).toHaveLength(2));
      expect(titleUpdates[1]).toEqual({
        sessionId,
        displayName: 'Same title',
        titleSource: 'manual',
      });
      await vi.waitFor(() => expect(metadataEvents).toHaveLength(1));
      expect(metadataEvents[0]).toMatchObject({
        sessionId,
        displayName: 'Same title',
        titleSource: 'manual',
      });

      initialWrite.resolve({ persisted: false });
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.getSessionSummary(sessionId).displayName).toBe(
        'Same title',
      );

      void handle!.agentConnection.extNotification(
        'qwen/notify/session/title-update',
        {
          v: 1,
          sessionId,
          title: 'Late auto title',
          titleSource: 'auto',
        },
      );
      await new Promise((r) => setTimeout(r, 20));
      abort.abort();
      await collecting;
      expect(metadataEvents).toHaveLength(1);
      expect(bridge.getSessionSummary(sessionId).displayName).toBe(
        'Same title',
      );
      await bridge.closeSession(sessionId);
    } finally {
      initialWrite.resolve({ persisted: false });
      await bridge.shutdown();
    }
  });

  it('keeps a manual child title when the pending initial persist fails', async () => {
    const initialWrite = deferred<Record<string, unknown>>();
    let initialCalls = 0;
    let handle: ReturnType<typeof makeChannel> | undefined;
    const bridge = makeBridge({
      channelFactory: async () => {
        handle = makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              if (params['initialDisplayName'] !== undefined) {
                initialCalls++;
                return initialWrite.promise;
              }
            }
            return { persisted: true };
          },
        });
        return handle.channel;
      },
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const abort = new AbortController();
      const iter = bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      });
      const metadataEvents: Array<Record<string, unknown>> = [];
      const collecting = (async () => {
        for await (const e of iter) {
          if (e.type === 'session_metadata_updated') {
            metadataEvents.push(e.data as Record<string, unknown>);
          }
        }
      })();

      bridge.initializeSessionTitle?.(sessionId, 'Auto title');
      await vi.waitFor(() => expect(initialCalls).toBe(1));
      void handle!.agentConnection.extNotification(
        'qwen/notify/session/title-update',
        {
          v: 1,
          sessionId,
          title: 'Manual child title',
          titleSource: 'manual',
        },
      );
      await vi.waitFor(() => expect(metadataEvents).toHaveLength(1));

      initialWrite.resolve({ persisted: false });
      await new Promise((r) => setTimeout(r, 20));
      abort.abort();
      await collecting;
      expect(metadataEvents).toHaveLength(1);
      expect(bridge.getSessionSummary(sessionId).displayName).toBe(
        'Manual child title',
      );
      await bridge.closeSession(sessionId);
    } finally {
      initialWrite.resolve({ persisted: false });
      await bridge.shutdown();
    }
  });

  it('keeps a child title re-asserting the optimistic name when the initial persist fails', async () => {
    const initialWrite = deferred<Record<string, unknown>>();
    let initialCalls = 0;
    let handle: ReturnType<typeof makeChannel> | undefined;
    const bridge = makeBridge({
      channelFactory: async () => {
        handle = makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              if (params['initialDisplayName'] !== undefined) {
                initialCalls++;
                return initialWrite.promise;
              }
            }
            return { persisted: true };
          },
        });
        return handle.channel;
      },
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const abort = new AbortController();
      const iter = bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      });
      const metadataEvents: Array<Record<string, unknown>> = [];
      const collecting = (async () => {
        for await (const e of iter) {
          if (e.type === 'session_metadata_updated') {
            metadataEvents.push(e.data as Record<string, unknown>);
          }
        }
      })();

      bridge.initializeSessionTitle?.(sessionId, 'Same title');
      await vi.waitFor(() => expect(initialCalls).toBe(1));
      void handle!.agentConnection.extNotification(
        'qwen/notify/session/title-update',
        {
          v: 1,
          sessionId,
          title: 'Same title',
          titleSource: 'auto',
        },
      );
      await vi.waitFor(() => expect(metadataEvents).toHaveLength(1));

      initialWrite.resolve({ persisted: false });
      await new Promise((r) => setTimeout(r, 20));
      abort.abort();
      await collecting;
      expect(metadataEvents).toHaveLength(1);
      expect(bridge.getSessionSummary(sessionId).displayName).toBe(
        'Same title',
      );
      await bridge.closeSession(sessionId);
    } finally {
      initialWrite.resolve({ persisted: false });
      await bridge.shutdown();
    }
  });

  it('accepts an explicit /rename --auto over a live manual title', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const bridge = makeBridge({
      channelFactory: titleFactory((c) => (capturedConn = c)),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'Manual name',
    });
    const abort = new AbortController();
    const iter = bridge.subscribeEvents(session.sessionId, {
      signal: abort.signal,
    });
    const events: Array<Record<string, unknown>> = [];
    const collecting = (async () => {
      for await (const e of iter) {
        if (e.type === 'session_metadata_updated') {
          events.push(e.data as Record<string, unknown>);
        }
      }
    })();
    void capturedConn!.extNotification('qwen/notify/session/title-update', {
      v: 1,
      sessionId: session.sessionId,
      title: 'Explicit auto title',
      titleSource: 'auto',
      explicitRename: true,
    });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    abort.abort();
    await collecting;
    expect(events[0]).toMatchObject({
      displayName: 'Explicit auto title',
      titleSource: 'auto',
    });
    expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
      'Explicit auto title',
    );
    await bridge.shutdown();
  });

  it('accepts a manual child title update when the entry is already manual', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const bridge = makeBridge({
      channelFactory: titleFactory((c) => (capturedConn = c)),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'First manual',
    });
    void capturedConn!.extNotification('qwen/notify/session/title-update', {
      v: 1,
      sessionId: session.sessionId,
      title: 'Second manual',
      titleSource: 'manual',
    });
    await vi.waitFor(() =>
      expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
        'Second manual',
      ),
    );
    await bridge.shutdown();
  });

  describe('session restore title hydration', () => {
    it('reports the persisted title in the summary after restore', async () => {
      const runtime = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-restore-title-'),
      );
      const sid = '550e8400-e29b-41d4-a716-446655440000';
      const service = new SessionService(WS_A, { runtimeBaseDir: runtime });
      const transcriptPath = service.getSessionTranscriptPath(sid);
      await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
      writeSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(transcriptPath), sid),
        'Persisted name',
        'auto',
      );
      const handle = makeChannel({ loadSessionImpl: () => ({}) });
      const bridge = makeBridge({
        artifactSnapshotRuntimeBaseDir: runtime,
        channelFactory: async () => handle.channel,
      });
      try {
        const session = await bridge.loadSession({
          sessionId: sid,
          workspaceCwd: WS_A,
        });
        expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
          'Persisted name',
        );
      } finally {
        await bridge.shutdown();
        await fsp.rm(runtime, { recursive: true, force: true });
      }
    });

    it('keeps a restored manual title against a late auto title update', async () => {
      const runtime = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-restore-manual-title-'),
      );
      const sid = '550e8400-e29b-41d4-a716-446655440001';
      const service = new SessionService(WS_A, { runtimeBaseDir: runtime });
      const transcriptPath = service.getSessionTranscriptPath(sid);
      await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
      writeSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(transcriptPath), sid),
        'Persisted manual name',
        'manual',
      );
      const handle = makeChannel({ loadSessionImpl: () => ({}) });
      const bridge = makeBridge({
        artifactSnapshotRuntimeBaseDir: runtime,
        channelFactory: async () => handle.channel,
      });
      try {
        const session = await bridge.loadSession({
          sessionId: sid,
          workspaceCwd: WS_A,
        });
        expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
          'Persisted manual name',
        );

        const abort = new AbortController();
        const iter = bridge.subscribeEvents(session.sessionId, {
          signal: abort.signal,
        });
        const metadataEvents: unknown[] = [];
        const collecting = (async () => {
          for await (const e of iter) {
            if (e.type === 'session_metadata_updated') {
              metadataEvents.push(e.data);
            }
          }
        })();
        void handle.agentConnection.extNotification(
          'qwen/notify/session/title-update',
          {
            v: 1,
            sessionId: session.sessionId,
            title: 'Late auto title',
            titleSource: 'auto',
          },
        );
        await new Promise((r) => setTimeout(r, 20));
        abort.abort();
        await collecting;
        expect(metadataEvents).toEqual([]);
        expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
          'Persisted manual name',
        );
      } finally {
        await bridge.shutdown();
        await fsp.rm(runtime, { recursive: true, force: true });
      }
    });
  });

  it('does not flip the title source on an unchanged-name PATCH', async () => {
    const titleUpdates: unknown[] = [];
    let handle: ReturnType<typeof makeChannel> | undefined;
    const bridge = makeBridge({
      channelFactory: async () => {
        handle = makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              titleUpdates.push(params);
            }
            return { persisted: true };
          },
        });
        return handle.channel;
      },
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      void handle!.agentConnection.extNotification(
        'qwen/notify/session/title-update',
        {
          v: 1,
          sessionId,
          title: 'Auto title',
          titleSource: 'auto',
        },
      );
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId).displayName).toBe(
          'Auto title',
        ),
      );
      bridge.updateSessionMetadata(sessionId, { displayName: 'Auto title' });
      expect(titleUpdates).toEqual([]);
      void handle!.agentConnection.extNotification(
        'qwen/notify/session/title-update',
        {
          v: 1,
          sessionId,
          title: 'Later auto title',
          titleSource: 'auto',
        },
      );
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId).displayName).toBe(
          'Later auto title',
        ),
      );
      await bridge.closeSession(sessionId);
    } finally {
      await bridge.shutdown();
    }
  });
});
