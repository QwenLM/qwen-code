/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import type { ChannelFactory } from './channel/channel.js';
import { createInMemoryChannel } from './channel/inMemoryChannel.js';
import { FakeAgent, makeBridge, WS_A } from './internal/testUtils.js';

vi.mock('./channel/channel-process-sample.js', () => ({
  sampleChannelProcess: vi.fn(() => undefined),
}));

const prBindingFactory =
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
      close: () => {},
      kill: async () => {},
      killSync: () => {},
    };
  };

describe('AcpSessionBridge PR unbind', () => {
  it('removes a live binding, handles child action: unbind, and supports forceNotify reconciliation', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const bridge = makeBridge({
      channelFactory: prBindingFactory((conn) => {
        capturedConn = conn;
      }),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const url1 = 'https://github.com/o/r/pull/101';
    const url2 = 'https://github.com/o/r/pull/102';

    bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 101, url: url1, state: 'open' },
    });
    bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 102, url: url2, state: 'open' },
    });

    const observed: Array<Record<string, unknown>> = [];
    const abort = new AbortController();
    const consume = (async () => {
      for await (const event of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      })) {
        if (event.type === 'session_metadata_updated') {
          observed.push(event.data as Record<string, unknown>);
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 15));

    const beforeBridgeUnbind = bridge.getSessionCatalogVersion();
    const afterFirst = bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: 101 },
    });
    expect(afterFirst.prs?.map((p) => p.number)).toEqual([102]);
    expect(afterFirst.unboundPr).toMatchObject({ number: 101, url: url1 });
    expect(bridge.getSessionCatalogVersion().revision).toBeGreaterThan(
      beforeBridgeUnbind.revision,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(observed.at(-1)).toMatchObject({
      sessionId: session.sessionId,
      prs: [{ number: 102, url: url2, state: 'open' }],
    });

    // R1-4: child action: unbind with a different repo URL for the same PR
    // number must preserve the live binding and avoid broadcasting a shortened list.
    const observedBeforeMismatch = observed.length;
    const beforeMismatchRev = bridge.getSessionCatalogVersion().revision;
    void capturedConn!.extNotification('qwen/notify/session/pr-binding', {
      v: 1,
      sessionId: session.sessionId,
      pr: { number: 102, url: 'https://github.com/other/repo/pull/102' },
      action: 'unbind',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.getSessionCatalogVersion().revision).toBeGreaterThan(
      beforeMismatchRev,
    );
    expect(observed.length).toBe(observedBeforeMismatch);
    expect(bridge.getSessionSummary(session.sessionId).prs).toEqual([
      expect.objectContaining({ number: 102, url: url2 }),
    ]);

    const beforeChildUnbind = bridge.getSessionCatalogVersion();
    void capturedConn!.extNotification('qwen/notify/session/pr-binding', {
      v: 1,
      sessionId: session.sessionId,
      pr: { number: 102, url: `${url2}/files` },
      action: 'unbind',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.getSessionCatalogVersion().revision).toBeGreaterThan(
      beforeChildUnbind.revision,
    );
    expect(observed.at(-1)).toMatchObject({
      sessionId: session.sessionId,
      prs: [],
    });

    const beforeBadAction = bridge.getSessionCatalogVersion();
    void capturedConn!.extNotification('qwen/notify/session/pr-binding', {
      v: 1,
      sessionId: session.sessionId,
      pr: { number: 102, url: url2 },
      action: 'unknown',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.getSessionCatalogVersion()).toEqual(beforeBadAction);

    const observedBeforeForce = observed.length;
    const revBeforeSilent = bridge.getSessionCatalogVersion().revision;
    bridge.setSessionPrs?.(session.sessionId, []);
    await new Promise((r) => setTimeout(r, 15));
    expect(bridge.getSessionCatalogVersion().revision).toBe(revBeforeSilent);
    expect(observed.length).toBe(observedBeforeForce);

    bridge.setSessionPrs?.(session.sessionId, [], { forceNotify: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(bridge.getSessionCatalogVersion().revision).toBeGreaterThan(
      revBeforeSilent,
    );
    expect(observed.length).toBe(observedBeforeForce + 1);

    abort.abort();
    await consume.catch(() => {});
    await bridge.shutdown();
  });

  it('preserves auto-generated title across child and control-plane unbind events (R1-5)', async () => {
    let capturedConn: AgentSideConnection | undefined;
    const bridge = makeBridge({
      channelFactory: prBindingFactory((conn) => {
        capturedConn = conn;
      }),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const url1 = 'https://github.com/o/r/pull/201';
    const url2 = 'https://github.com/o/r/pull/202';

    bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 201, url: url1, state: 'open' },
    });
    bridge.updateSessionMetadata(session.sessionId, {
      pr: { number: 202, url: url2, state: 'open' },
    });

    const observed: Array<Record<string, unknown>> = [];
    const abort = new AbortController();
    const consume = (async () => {
      for await (const event of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      })) {
        if (event.type === 'session_metadata_updated') {
          observed.push(event.data as Record<string, unknown>);
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 15));

    void capturedConn!.extNotification('qwen/notify/session/title-update', {
      sessionId: session.sessionId,
      title: 'Auto title',
      titleSource: 'auto',
    });
    await new Promise((r) => setTimeout(r, 30));

    void capturedConn!.extNotification('qwen/notify/session/pr-binding', {
      v: 1,
      sessionId: session.sessionId,
      pr: { number: 201, url: url1 },
      action: 'unbind',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(observed.at(-1)).toMatchObject({
      sessionId: session.sessionId,
      displayName: 'Auto title',
      prs: [{ number: 202, url: url2, state: 'open' }],
    });

    bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: 202 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(observed.at(-1)).toMatchObject({
      sessionId: session.sessionId,
      displayName: 'Auto title',
      prs: [],
    });

    // A late auto title-update must not overwrite an existing displayName.
    bridge.updateSessionMetadata(session.sessionId, {
      displayName: 'Manual title',
    });
    void capturedConn!.extNotification('qwen/notify/session/title-update', {
      sessionId: session.sessionId,
      title: 'Stale auto title',
      titleSource: 'auto',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.getSessionSummary(session.sessionId).displayName).toBe(
      'Manual title',
    );

    abort.abort();
    await consume.catch(() => {});
    await bridge.shutdown();
  });

  it('returns explicit empty prs array when unbinding on a fresh session with undefined prs (R1-6)', async () => {
    const bridge = makeBridge({
      channelFactory: prBindingFactory(() => {}),
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const result = bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: 42 },
    });
    expect(result.prs).toEqual([]);
    expect(result.unboundPr).toBeUndefined();
    await bridge.shutdown();
  });
});
