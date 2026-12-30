/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import type { PromptLedgerSink } from '../bridgeOptions.js';
import type { PromptLedgerEntry, PromptLedgerRecord } from './prompt-ledger.js';
import type { BridgeEvent } from '../eventBus.js';

function recordingLedger(): {
  records: PromptLedgerRecord[];
  entries: PromptLedgerEntry[];
  sink: PromptLedgerSink;
} {
  const records: PromptLedgerRecord[] = [];
  const entries: PromptLedgerEntry[] = [];
  return {
    records,
    entries,
    sink: {
      appendSync: (_sessionId, record) => {
        records.push(record);
        entries.push(record);
      },
      appendEntrySync: (_sessionId, entry) => {
        entries.push(entry);
      },
    },
  };
}

function terminalRecords(records: readonly PromptLedgerRecord[]) {
  return records.filter(
    (record): record is Extract<PromptLedgerRecord, { terminal: string }> =>
      'terminal' in record,
  );
}

describe('bridge prompt terminal ledger writes', () => {
  it('appends in_flight at admission and completed at settle', async () => {
    const handle = makeChannel();
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const running = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'hello' }],
        },
        undefined,
        { promptId: 'p-ledger-1' },
      );
      const inFlight = ledger.records.filter(
        (record) => !('terminal' in record),
      );
      expect(inFlight).toHaveLength(1);
      expect(inFlight[0]?.promptId).toBe('p-ledger-1');

      const result = await running;
      expect(result.stopReason).toBe('end_turn');
      expect(terminalRecords(ledger.records)).toEqual([
        {
          v: 1,
          promptId: 'p-ledger-1',
          terminal: 'completed',
          stopReason: 'end_turn',
          at: expect.any(Number),
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('stamps the dispatch marker from the sink into the in_flight record', async () => {
    const handle = makeChannel();
    const records: PromptLedgerRecord[] = [];
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: {
        appendSync: (_sessionId, record) => {
          records.push(record);
        },
        transcriptTailUuid: () => 'tail-at-admission',
      },
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'hello' }],
        },
        undefined,
        { promptId: 'p-marker' },
      );
      expect(records).toContainEqual({
        v: 1,
        promptId: 'p-marker',
        state: 'in_flight',
        tailUuid: 'tail-at-admission',
        at: expect.any(Number),
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps admitting when the dispatch marker lookup fails', async () => {
    const handle = makeChannel();
    const records: PromptLedgerRecord[] = [];
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: {
        appendSync: (_sessionId, record) => {
          records.push(record);
        },
        transcriptTailUuid: () => {
          throw new Error('transcript unreadable');
        },
      },
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const result = await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'hello' }],
        },
        undefined,
        { promptId: 'p-no-marker' },
      );
      expect(result.stopReason).toBe('end_turn');
      expect(records).toContainEqual({
        v: 1,
        promptId: 'p-no-marker',
        state: 'in_flight',
        at: expect.any(Number),
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it.each([
    [undefined, 'daemon_shutdown', 'daemon shut down'],
    ['workspace_removed', 'workspace_removed', 'workspace was removed'],
    [
      'trust_reconfigured',
      'trust_reconfigured',
      'workspace trust was reconfigured',
    ],
  ] as const)(
    'uses shutdown reason %s for the prompt, session and ledger',
    async (reason, code, message) => {
      const handle = makeChannel({
        promptImpl: () => new Promise(() => {}),
      });
      const ledger = recordingLedger();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        promptLedger: ledger.sink,
      });
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const events: BridgeEvent[] = [];
      const readEvents = (async () => {
        for await (const event of bridge.subscribeEvents(session.sessionId)) {
          if (event.type === 'turn_error' || event.type === 'session_died')
            events.push(event);
        }
      })();
      const running = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'long work' }],
        },
        undefined,
        { promptId: 'p-ledger-2' },
      );
      void running.catch(() => undefined);
      await bridge.shutdown(reason ? { reason } : undefined);
      await running.catch(() => undefined);
      await readEvents;
      expect(events).toMatchObject([
        {
          type: 'turn_error',
          promptId: 'p-ledger-2',
          data: { code, message: expect.stringContaining(message) },
        },
        { type: 'session_died', data: { reason: code } },
      ]);
      expect(terminalRecords(ledger.records)).toEqual([
        {
          v: 1,
          promptId: 'p-ledger-2',
          terminal: 'error',
          code,
          at: expect.any(Number),
        },
      ]);
    },
  );

  it('records in_flight for queued admissions and flushes both on shutdown', async () => {
    const handle = makeChannel({
      promptImpl: () => new Promise(() => {}),
    });
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'never resolves' }],
      },
      undefined,
      { promptId: 'p-queued-a' },
    );
    void first.catch(() => undefined);
    const second = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'queued behind' }],
      },
      undefined,
      { promptId: 'p-queued-b' },
    );
    void second.catch(() => undefined);

    // Admission is synchronous (write-ahead): both in_flight records are
    // on the ledger before either prompt settles — the queued one included.
    const inFlight = ledger.records.filter((record) => !('terminal' in record));
    expect(inFlight).toHaveLength(2);
    expect(inFlight.map((record) => record.promptId)).toEqual([
      'p-queued-a',
      'p-queued-b',
    ]);

    await bridge.shutdown();
    await first.catch(() => undefined);
    await second.catch(() => undefined);

    const terminals = terminalRecords(ledger.records);
    expect(terminals.map((record) => record.promptId).sort()).toEqual([
      'p-queued-a',
      'p-queued-b',
    ]);
    for (const terminal of terminals) {
      expect(terminal.terminal).toBe('error');
      expect(terminal.code).toBe('daemon_shutdown');
    }
  });

  it('maps a cancelled stopReason to a cancelled terminal record', async () => {
    const handle = makeChannel({
      promptImpl: () => ({ stopReason: 'cancelled' }),
    });
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'stop early' }],
        },
        undefined,
        { promptId: 'p-ledger-3' },
      );
      expect(terminalRecords(ledger.records)).toEqual([
        {
          v: 1,
          promptId: 'p-ledger-3',
          terminal: 'cancelled',
          at: expect.any(Number),
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps prompt execution working when the ledger sink throws', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: {
        appendSync: () => {
          throw new Error('disk full');
        },
      },
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const result = await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      expect(result.stopReason).toBe('end_turn');
    } finally {
      await bridge.shutdown();
    }
  });

  it('writes nothing when no ledger sink is configured', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      // No assertion target beyond "does not throw"; the interesting
      // guarantee is that omitting the sink is valid, exercised by every
      // other bridge test that never configures one.
      expect(bridge.sessionCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('records awaiting_user_input pending=true on permission request and pending=false when resolved normally', async () => {
    const handle = makeChannel({
      promptImpl: async (req) => {
        await (
          handle.agentConnection as unknown as {
            requestPermission(p: unknown): Promise<unknown>;
          }
        ).requestPermission({
          sessionId: req.sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'Run tool' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        return { stopReason: 'end_turn' };
      },
    });
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const running = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'run guarded tool' }],
        },
        undefined,
        { promptId: 'p-perm-normal' },
      );

      let requestId: string | undefined;
      for (let i = 0; i < 50 && requestId === undefined; i++) {
        requestId = bridge.getSessionPendingPermissionIds(session.sessionId)[0];
        if (!requestId) await new Promise((r) => setTimeout(r, 10));
      }
      expect(requestId).toBeDefined();

      expect(
        ledger.entries.filter(
          (e) => 'kind' in e && e.kind === 'awaiting_user_input',
        ),
      ).toEqual([
        {
          v: 1,
          kind: 'awaiting_user_input',
          promptId: 'p-perm-normal',
          pending: true,
          at: expect.any(Number),
        },
      ]);

      bridge.respondToPermission(requestId!, {
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
      await running;

      expect(
        ledger.entries.filter(
          (e) => 'kind' in e && e.kind === 'awaiting_user_input',
        ),
      ).toEqual([
        {
          v: 1,
          kind: 'awaiting_user_input',
          promptId: 'p-perm-normal',
          pending: true,
          at: expect.any(Number),
        },
        {
          v: 1,
          kind: 'awaiting_user_input',
          promptId: 'p-perm-normal',
          pending: false,
          at: expect.any(Number),
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('preserves awaitingUserInput=true and avoids pending=false on daemon_shutdown while a permission is pending', async () => {
    const handle = makeChannel({
      promptImpl: async (req) => {
        await (
          handle.agentConnection as unknown as {
            requestPermission(p: unknown): Promise<unknown>;
          }
        ).requestPermission({
          sessionId: req.sessionId,
          toolCall: { toolCallId: 'tc-2', title: 'Run tool' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        });
        return { stopReason: 'end_turn' };
      },
    });
    const ledger = recordingLedger();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      promptLedger: ledger.sink,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const running = bridge.sendPrompt(
      session.sessionId,
      {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'await approval during shutdown' }],
      },
      undefined,
      { promptId: 'p-perm-shutdown' },
    );
    running.catch(() => {});

    for (
      let i = 0;
      i < 50 &&
      bridge.getSessionPendingPermissionIds(session.sessionId).length === 0;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(
      bridge.getSessionPendingPermissionIds(session.sessionId),
    ).toHaveLength(1);

    await bridge.shutdown();

    expect(
      ledger.entries.filter(
        (e) => 'kind' in e && e.kind === 'awaiting_user_input',
      ),
    ).toEqual([
      {
        v: 1,
        kind: 'awaiting_user_input',
        promptId: 'p-perm-shutdown',
        pending: true,
        at: expect.any(Number),
      },
    ]);
    expect(terminalRecords(ledger.records)).toEqual([
      {
        v: 1,
        promptId: 'p-perm-shutdown',
        terminal: 'error',
        code: 'daemon_shutdown',
        awaitingUserInput: true,
        at: expect.any(Number),
      },
    ]);
  });
});
