/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  mockChat,
  chatRecord,
  mockChatRecordingService,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  setTestSession,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { Session } from './Session.js';
import type { Content } from '@google/genai';
import type {
  PromptLedgerRecord,
  PromptLedgerTerminalRecord,
} from '@qwen-code/acp-bridge/promptLedger';

describe('settled closed tool-result tail (recovery banner false positive)', () => {
  setupSessionTests();

  // A turn that settles `end_turn` on a final tool call (e.g.
  // `todo_write`) leaves the history tail as a `user`
  // `functionResponse` with no trailing model text. The tail
  // classifier cannot tell that from a crash after the tool run, so it
  // reads it as an interrupted tool-result submission — the only
  // witness that the turn settled is the prompt terminal ledger.
  const closedToolTail: Content[] = [
    { role: 'user', parts: [{ text: 'pin the turn prompt' }] },
    { role: 'model', parts: [{ text: 'working on it' }] },
    {
      role: 'model',
      parts: [
        { thought: true, text: 'Desktop is still running, pn=1.' },
        {
          functionCall: {
            id: 'call-settled-1',
            name: 'todo_write',
            args: { todos: [] },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call-settled-1',
            name: 'todo_write',
            response: { output: { error: false } },
          },
        },
      ],
    },
  ];

  const completedTerminal = (
    overrides: Partial<PromptLedgerTerminalRecord> = {},
  ): PromptLedgerRecord => ({
    v: 1,
    promptId: 'prompt-1',
    terminal: 'completed',
    stopReason: 'end_turn',
    at: 1,
    ...overrides,
  });

  function recordedTurn(daemonPromptId: string | undefined) {
    return [
      chatRecord({
        type: 'user',
        promptId: 'history-id',
        daemonPromptId,
        message: closedToolTail[0],
      }),
      chatRecord({ type: 'assistant', message: closedToolTail[2] }),
      chatRecord({ type: 'tool_result', message: closedToolTail[3] }),
    ];
  }

  function createSessionWithLedger(
    records?: () => readonly PromptLedgerRecord[] | undefined,
    history: typeof closedToolTail = closedToolTail,
  ): void {
    mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue(
      recordedTurn('prompt-1'),
    );
    session.dispose();
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [],
        () => false,
        undefined,
        [],
        undefined,
        undefined,
        records === undefined ? undefined : async () => records(),
      ),
    );
  }

  it('reports clean for a turn that settled end_turn on a closed tool pair', async () => {
    // The bounded tail window normally holds the WHOLE admission pair —
    // the `in_flight` record and its terminal (multi-record is the
    // normal shape, not the edge case) — so the guard must read the
    // NEWEST record, and must not treat the same prompt's superseded
    // `in_flight` line as a dangling admission.
    createSessionWithLedger(() => [
      { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
      completedTerminal(),
    ]);

    // The conservative synchronous classification is unchanged...
    expect(session.getRecoveryStatus()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
    // ...and the ledger-backed client view certifies the tail.
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'clean',
      canContinue: false,
    });
    expect(await session.continueLastTurn()).toEqual({
      accepted: false,
      interruption: 'none',
    });
  });

  it.each([
    [
      'a later prompt without a ledger append',
      [...recordedTurn('prompt-1'), ...recordedTurn('prompt-2')],
    ],
    ['missing daemon identity', recordedTurn(undefined)],
    [
      'a later automatic turn',
      [
        ...recordedTurn('prompt-1'),
        chatRecord({ type: 'user', subtype: 'notification' }),
        ...recordedTurn(undefined).slice(1),
      ],
    ],
    [
      'a result belonging to another call',
      [
        ...recordedTurn('prompt-1').slice(0, 2),
        chatRecord({
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [{ functionResponse: { id: 'another' } }],
          },
        }),
      ],
    ],
    [
      'a call before the current prompt',
      [
        recordedTurn('prompt-1')[1]!,
        recordedTurn('prompt-1')[0]!,
        recordedTurn('prompt-1')[2]!,
      ],
    ],
    [
      'a later attempt',
      [
        ...recordedTurn('prompt-1'),
        chatRecord({
          type: 'system',
          subtype: 'turn_attempt',
          daemonPromptId: 'prompt-2',
        }),
        ...recordedTurn(undefined).slice(1),
      ],
    ],
    [
      'a terminal before the tool result',
      [
        ...recordedTurn('prompt-1'),
        chatRecord({
          type: 'system',
          subtype: 'turn_result',
          systemPayload: { promptId: 'prompt-1' },
        }),
        ...recordedTurn(undefined).slice(1),
      ],
    ],
    [
      'a conflicting turn result',
      [
        ...recordedTurn('prompt-1'),
        chatRecord({
          type: 'system',
          subtype: 'turn_result',
          systemPayload: { promptId: 'other' },
        }),
      ],
    ],
    [
      'a newer cron',
      [
        ...recordedTurn('prompt-1'),
        chatRecord({ type: 'system', subtype: 'cron' }),
      ],
    ],
    ['no transcript', []],
  ] as const)('rejects stale end_turn for %s', async (_label, chain) => {
    createSessionWithLedger(() => [completedTerminal()]);
    mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue(chain);
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
  });

  it('rechecks the current prompt after waiting for the ledger', async () => {
    createSessionWithLedger(() => {
      vi.mocked(mockChat.getHistory).mockReturnValue([
        ...closedToolTail,
        { role: 'user', parts: [{ text: 'new question' }] },
      ]);
      return [completedTerminal()];
    });
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
  });

  it('matches a retry by its daemon admission, even without a tool-loop marker', async () => {
    createSessionWithLedger(() => [completedTerminal()]);
    mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue([
      ...recordedTurn('previous'),
      chatRecord({
        type: 'system',
        subtype: 'turn_attempt',
        daemonPromptId: 'prompt-1',
      }),
      ...recordedTurn(undefined).slice(1),
    ]);
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'clean',
      canContinue: false,
    });
    expect(
      mockChatRecordingService.readActiveTranscriptChain,
    ).toHaveBeenCalledTimes(1);
  });

  it('keeps the banner when a terminal record sits beside a still in_flight admission', async () => {
    // A queued prompt legitimately has no terminal yet (`in_flight` is
    // written at admission, before dispatch): the tail may belong to
    // ITS turn, so the newest prompt's terminal cannot certify it.
    // File order: prompt-1 admitted, prompt-2 admitted (queued),
    // prompt-1 settled last — the newest record is a terminal, so only
    // the dangling-admission veto keeps the banner here.
    createSessionWithLedger(() => [
      { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'prompt-2', state: 'in_flight', at: 2 },
      completedTerminal(),
    ]);
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
  });

  it('keeps the banner when the tail mixes a closed tool result with prompt text', async () => {
    createSessionWithLedger(
      () => [
        { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
        completedTerminal(),
      ],
      [
        { role: 'user', parts: [{ text: 'pin the turn prompt' }] },
        { role: 'model', parts: [{ text: 'working on it' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-mixed-1',
                name: 'todo_write',
                args: { todos: [] },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-mixed-1',
                name: 'todo_write',
                response: { output: { error: false } },
              },
            },
            { text: 'and while you are at it, the real question' },
          ],
        },
      ],
    );
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
  });

  it('keeps the banner when the tail answers a tool call that is not in the history', async () => {
    createSessionWithLedger(
      () => [
        { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
        completedTerminal(),
      ],
      [
        { role: 'user', parts: [{ text: 'do the thing' }] },
        { role: 'model', parts: [{ text: 'ok' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-ghost',
                name: 'todo_write',
                response: { output: { error: false } },
              },
            },
          ],
        },
      ],
    );
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
  });

  it('keeps the banner when the ledger has no witness', async () => {
    const witnesses: Array<
      (() => readonly PromptLedgerRecord[] | undefined) | undefined
    > = [
      undefined,
      () => undefined,
      () => {
        throw new Error('I/O error');
      },
      () => [{ v: 1, promptId: 'prompt-1', state: 'in_flight', at: 2 }],
      () => [completedTerminal({ terminal: 'cancelled' })],
      () => [completedTerminal({ terminal: 'error' })],
      () => [completedTerminal({ stopReason: 'max_tokens' })],
      // A completed terminal without a stop reason is ambiguous: the
      // turn ended, but not necessarily end_turn.
      () => [completedTerminal({ stopReason: undefined })],
    ];
    for (const witness of witnesses) {
      createSessionWithLedger(witness);
      expect(await session.getRecoveryStatusForClient()).toEqual({
        kind: 'interrupted_prompt',
        canContinue: true,
      });
    }
  });

  it('keeps the banner when the tail carries a real prompt, not tool results', async () => {
    createSessionWithLedger(
      () => [completedTerminal()],
      [{ role: 'user', parts: [{ text: 'unanswered prompt' }] }],
    );
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
  });

  it('leaves a genuinely interrupted tool turn classified', async () => {
    createSessionWithLedger(
      () => [completedTerminal()],
      [
        { role: 'user', parts: [{ text: 'do the thing' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-dangling',
                name: 'run_shell_command',
                args: { command: 'ls' },
              },
            },
          ],
        },
      ],
    );
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_turn',
      canContinue: true,
    });
  });

  // While a turn is running, the tail after a tool batch is the same
  // `user[functionResponse]` shape a genuinely interrupted turn leaves
  // behind, and the classifier cannot tell them apart. `kind` must not
  // report `interrupted_prompt` for an active turn: the web shell renders
  // the recovery banner from `kind`, not `canContinue`, so an in-flight
  // turn would pin the spurious "interrupted before the response
  // completed" banner the moment a client fetches its context.
  function withPendingPrompt(controller: AbortController | null): void {
    (
      session as unknown as { pendingPrompt: AbortController | null }
    ).pendingPrompt = controller;
  }

  it('reports clean, not interrupted_prompt, while a turn is in flight', async () => {
    createSessionWithLedger(() => [completedTerminal()]);
    withPendingPrompt(new AbortController());

    expect(session.getRecoveryStatus()).toEqual({
      kind: 'clean',
      canContinue: false,
    });
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'clean',
      canContinue: false,
    });
    expect(await session.continueLastTurn()).toEqual({
      accepted: false,
      interruption: 'none',
    });
  });

  it('masks the interrupted_turn kind for a dangling tool call while a turn is in flight', async () => {
    // A healthy tool run keeps `pendingPrompt` set while the history
    // tail is the still-running model functionCall: the active-turn
    // gate must mask `interrupted_turn` like `interrupted_prompt`, or
    // a client polling the context would report an interruption on
    // every poll. The ledger clear cannot rescue the shape — it only
    // runs when `status.canContinue` is true, which an active turn
    // already negates.
    createSessionWithLedger(undefined, [
      { role: 'user', parts: [{ text: 'do the thing' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-inflight',
              name: 'run_shell_command',
              args: { command: 'ls' },
            },
          },
        ],
      },
    ]);
    withPendingPrompt(new AbortController());

    expect(session.getRecoveryStatus()).toEqual({
      kind: 'clean',
      canContinue: false,
    });
  });

  it('keeps the settled-tail certification once the turn settles', async () => {
    createSessionWithLedger(() => [completedTerminal()]);
    withPendingPrompt(null);

    expect(session.getRecoveryStatus()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'clean',
      canContinue: false,
    });
  });

  it('keeps a closed tool tail recoverable without a ledger terminal', async () => {
    createSessionWithLedger(() => []);
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
  });

  it('keeps the banner for a non-forked session with an empty ledger', async () => {
    // Only the serve sink writes a ledger, so a missing file also
    // happens for a session that ran without a sink (TUI/headless
    // loaded through the daemon), for a first append that failed
    // before creating the file, and for sessions that predate the
    // ledger. Missing evidence cannot clear an interruption.
    createSessionWithLedger(
      () => [],
      [{ role: 'user', parts: [{ text: 'unanswered prompt' }] }],
    );
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });

    createSessionWithLedger(
      () => [],
      [
        { role: 'user', parts: [{ text: 'do the thing' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-nonforked',
                name: 'run_shell_command',
                args: { command: 'ls' },
              },
            },
          ],
        },
      ],
    );
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_turn',
      canContinue: true,
    });
  });

  it('keeps the banner for a dangling tool call with any ledger record', async () => {
    const danglingHistory: Content[] = [
      { role: 'user', parts: [{ text: 'do the thing' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-dangling-2',
              name: 'run_shell_command',
              args: { command: 'ls' },
            },
          },
        ],
      },
    ];
    const ledgers: Array<readonly PromptLedgerRecord[]> = [
      [{ v: 1, promptId: 'prompt-1', state: 'in_flight', at: 2 }],
      [completedTerminal()],
    ];
    for (const records of ledgers) {
      createSessionWithLedger(() => records, danglingHistory);
      expect(await session.getRecoveryStatusForClient()).toEqual({
        kind: 'interrupted_turn',
        canContinue: true,
      });
    }
  });

  it('keeps the banner for a dangling tool call when the witness reports no evidence', async () => {
    // Runtimes without a ledger sink (non-serve, the Conversations
    // runtime) read `undefined`, not `[]` — the absence of a ledger
    // file proves nothing there.
    createSessionWithLedger(undefined, [
      { role: 'user', parts: [{ text: 'do the thing' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-dangling-3',
              name: 'run_shell_command',
              args: { command: 'ls' },
            },
          },
        ],
      },
    ]);
    expect(await session.getRecoveryStatusForClient()).toEqual({
      kind: 'interrupted_turn',
      canContinue: true,
    });
  });

  it('keeps the degraded_history kind while a turn is in flight', async () => {
    // The active-turn kind gate must not mask kinds the banner renders
    // while `canContinue` is false: `degraded_history` is a real,
    // non-transient condition and stays visible for a running turn.
    createSessionWithLedger();
    withPendingPrompt(new AbortController());
    Object.assign(mockConfig, {
      getSessionRestoreRuntime: vi.fn().mockReturnValue({
        historyGaps: [{ childUuid: 'child', missingParentUuid: 'missing' }],
      }),
    });

    expect(session.getRecoveryStatus()).toEqual({
      kind: 'degraded_history',
      canContinue: false,
    });
  });
});
