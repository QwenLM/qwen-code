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
import type { ChannelFactory } from './channel.js';
import { createInMemoryChannel } from './inMemoryChannel.js';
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

  it('pins a same-title manual rename against an in-flight initial auto title', async () => {
    const initialWrite = deferred<Record<string, unknown>>();
    const titleUpdates: unknown[] = [];
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionTitle) {
              titleUpdates.push(params);
              if (params['initialDisplayName'] !== undefined) {
                return initialWrite.promise;
              }
            }
            return { persisted: true };
          },
        }).channel,
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      const abort = new AbortController();
      const iter = bridge.subscribeEvents(sessionId, {
        signal: abort.signal,
      });
      const metadataEvents: unknown[] = [];
      const collecting = (async () => {
        for await (const e of iter) {
          if (e.type === 'session_metadata_updated')
            metadataEvents.push(e.data);
        }
      })();

      expect(bridge.initializeSessionTitle?.(sessionId, 'Same title')).toEqual({
        displayName: 'Same title',
      });
      await vi.waitFor(() => expect(titleUpdates).toHaveLength(1));

      // Same visible text: flips the source to manual without touching the
      // child, which must still block the late auto-title event below.
      bridge.updateSessionMetadata(sessionId, { displayName: 'Same title' });
      expect(titleUpdates).toHaveLength(1);

      const beforeReply = bridge.getSessionCatalogVersion().revision;
      initialWrite.resolve({ persisted: true });
      await vi.waitFor(() =>
        expect(bridge.getSessionCatalogVersion().revision).toBe(
          beforeReply + 1,
        ),
      );
      abort.abort();
      await collecting;
      expect(metadataEvents).toEqual([]);
      expect(bridge.getSessionSummary(sessionId).displayName).toBe(
        'Same title',
      );
      await bridge.closeSession(sessionId);
    } finally {
      initialWrite.resolve({ persisted: false });
      await bridge.shutdown();
    }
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
});
