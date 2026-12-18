/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Content } from '@google/genai';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedHookDescriptor } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedPromptDeltaBuffer } from './hosted-ephemeral-deltas.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HostedTextDeltaStream } from './hosted-text-deltas.js';

const state = vi.hoisted(() => ({
  config: undefined as unknown as Record<string, unknown>,
  stopHookBlockingCap: undefined as number | undefined,
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: () => ({
    merged: { stopHookBlockingCap: state.stopHookBlockingCap },
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  }),
}));

vi.mock('../config/config.js', () => ({
  loadCliConfig: vi.fn(async () => state.config),
}));

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';

const baseInput = {
  sessionId: SESSION_ID,
  cwd: '/workspace',
  history: [],
  prompt: 'hello',
  promptId: PROMPT_ID,
  signal: new AbortController().signal,
};

function setupConfig(
  events: Array<{ type: LlmEventType; value?: unknown }>,
  options: { unifiedAgentLoop?: boolean } = {},
) {
  const tools = new Set(['run_shell_command']);
  const getHistory = vi.fn<() => Content[]>(() => [
    { role: 'model', parts: [{ text: 'answer' }] },
  ]);
  const sendMessageStream = vi.fn(async function* (..._args: unknown[]) {
    for (const event of events) yield event;
  });
  const budget = new TurnBudget();
  state.config = {
    initialize: vi.fn(async () => undefined),
    getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
    refreshAuth: vi.fn(async () => undefined),
    getToolRegistry: () => ({
      warmAll: vi.fn(async () => undefined),
      getAllTools: () => [...tools].map((name) => ({ name })),
      unregisterTool: vi.fn((name: string) => tools.delete(name)),
      getFunctionDeclarations: () => [...tools],
    }),
    getLlmClient: () => ({
      initialize: vi.fn(async () => undefined),
      setTools: vi.fn(async () => undefined),
      refreshSystemInstruction: vi.fn(async () => undefined),
      getChat: () => ({ setHistory: vi.fn(), setTools: vi.fn() }),
      getHistory,
      sendMessageStream,
      sendRound: (
        round: { parts: unknown; promptId: string; options: unknown },
        signal: AbortSignal,
      ) =>
        sendMessageStream(
          round.parts as never,
          signal as never,
          round.promptId as never,
          round.options as never,
        ),
    }),
    getModel: () => 'test-model',
    getMaxSessionTurns: () => -1,
    isUnifiedAgentLoopEnabled: () => options.unifiedAgentLoop ?? false,
    getContentGeneratorConfig: () => undefined,
    getEffectiveInputModalities: () => ({ image: false }),
    setUserMemory: vi.fn(),
    setPromptToolSnapshot: vi.fn(),
    setPromptAgentReachable: vi.fn(),
    getTurnBudget: () => budget,
    shutdown: vi.fn(async () => undefined),
  };
  return { getHistory, sendMessageStream };
}

function makeHooks(descriptors: Array<Partial<ManagedHookDescriptor>>) {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  const session = {
    ensureReady: vi.fn().mockResolvedValue(undefined),
    getCatalog: () => ({ hooks: descriptors }),
    hasCompletedOccurrence: vi.fn().mockReturnValue(false),
    getStopContinuationOccurrences: vi.fn(async () => new Set<string>()),
    setMessagesProvider: vi.fn(),
    fire,
  } as unknown as HostedHookSession;
  return { session, fire };
}

async function openSession(root: string) {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const resourceStore = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  return openManagedSession({
    runtimeBaseDir: root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey,
    cwd: root,
    version: 'hosted-harness/1',
    workerId: 'boot-1',
    activationLeaseDurationMs: 60_000,
    journalStore: new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: root,
      sessionId: SESSION_ID,
      transcriptPath: path.join(root, `${SESSION_ID}.jsonl`),
    }),
    resourceStore,
    create: {
      definitionRef: await resourceStore.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({ engine: 'managed', sessionId: SESSION_ID }),
        ),
      ),
      rootSnapshotRef: await resourceStore.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: root })),
      ),
      createdBy: 'hosted-harness',
    },
    requireNew: true,
  });
}

describe('Hosted Harness model boundary (Stop streaming and MessageDisplay gating)', () => {
  let root: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    state.stopHookBlockingCap = undefined;
  });

  afterEach(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it.each([false, true])(
    'streams text incrementally when a Stop hook allows stopping (unified=%s)',
    async (unifiedAgentLoop) => {
      setupConfig(
        [
          { type: LlmEventType.Content, value: 'part 1 ' },
          { type: LlmEventType.Content, value: 'part 2' },
          { type: LlmEventType.Finished },
        ],
        { unifiedAgentLoop },
      );
      const hooks = makeHooks([{ eventName: HookEventName.Stop }]);
      const textDeltas = {
        delta: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
        retract: vi.fn(async () => undefined),
      };

      await expect(
        runHostedHarnessTextTurn({
          ...baseInput,
          hooks: hooks.session,
          textDeltas,
        }),
      ).resolves.toMatchObject({ text: 'part 1 part 2' });

      expect(textDeltas.delta.mock.calls).toEqual([['part 1 '], ['part 2']]);
      expect(textDeltas.retract).not.toHaveBeenCalled();
    },
  );

  it('retracts blocked Stop drafts (including additionalContext) and keeps the capped round', async () => {
    state.stopHookBlockingCap = 2;
    const model = setupConfig([]);
    const hooks = makeHooks([{ eventName: HookEventName.Stop }]);
    let attempt = 0;
    model.sendMessageStream.mockImplementation(async function* () {
      const text = `round-${++attempt}`;
      model.getHistory.mockReturnValue([{ role: 'model', parts: [{ text }] }]);
      yield { type: LlmEventType.Content, value: text };
      yield { type: LlmEventType.Finished };
    });
    hooks.fire.mockImplementation(async (event) => {
      if (event !== HookEventName.Stop) return undefined;
      return attempt === 1
        ? {
            hookSpecificOutput: {
              hookEventName: HookEventName.Stop,
              additionalContext: 'Try once more',
            },
          }
        : { decision: 'block', reason: 'Still blocked at cap' };
    });
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };

    await expect(
      runHostedHarnessTextTurn({
        ...baseInput,
        hooks: hooks.session,
        textDeltas,
      }),
    ).resolves.toMatchObject({ text: 'round-2' });

    expect(textDeltas.delta.mock.calls).toEqual([['round-1'], ['round-2']]);
    expect(textDeltas.retract).toHaveBeenCalledOnce();
    expect(textDeltas.retract.mock.invocationCallOrder[0]).toBeGreaterThan(
      textDeltas.delta.mock.invocationCallOrder[0],
    );
    expect(textDeltas.retract.mock.invocationCallOrder[0]).toBeLessThan(
      textDeltas.delta.mock.invocationCallOrder[1],
    );
  });

  it('retracts only the blocked Stop draft with HostedTextDeltaStream while preserving earlier tool-round deltas', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hosted-stop-stream-'));
    const session = await openSession(root);
    try {
      const ephemeral = new HostedPromptDeltaBuffer();
      const deltas = new HostedTextDeltaStream(
        session,
        PROMPT_ID,
        undefined,
        ephemeral,
      );
      const model = setupConfig([]);
      const hooks = makeHooks([{ eventName: HookEventName.Stop }]);
      let attempt = 0;
      model.sendMessageStream.mockImplementation(async function* () {
        attempt += 1;
        if (attempt === 1) {
          model.getHistory.mockReturnValue([
            {
              role: 'model',
              parts: [
                { text: 'Checking files...' },
                { functionCall: { name: 'read_file', args: {} } },
              ],
            },
          ]);
          yield { type: LlmEventType.Content, value: 'Checking files...' };
          yield {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'call-1',
              name: 'read_file',
              args: {},
              isClientInitiated: false,
              prompt_id: PROMPT_ID,
            },
          };
        } else if (attempt === 2) {
          model.getHistory.mockReturnValue([
            { role: 'model', parts: [{ text: 'blocked draft' }] },
          ]);
          yield { type: LlmEventType.Content, value: 'blocked draft' };
        } else {
          model.getHistory.mockReturnValue([
            { role: 'model', parts: [{ text: 'final answer' }] },
          ]);
          yield { type: LlmEventType.Content, value: 'final answer' };
        }
        yield { type: LlmEventType.Finished };
      });
      hooks.fire.mockImplementation(async (event) =>
        event === HookEventName.Stop && attempt === 2
          ? { decision: 'block', reason: 'Refine the answer' }
          : undefined,
      );
      let toolMessageId: string | undefined;
      const toolTurn = {
        execute: vi.fn(async () => {
          toolMessageId = await deltas.takeMessageId();
          return [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'file body' },
              },
            },
          ];
        }),
        consumeResults: vi.fn(async () => undefined),
        declarations: vi.fn(async () => []),
        setPromptHookRunner: vi.fn(),
      };

      const result = await runHostedHarnessTextTurn({
        ...baseInput,
        hooks: hooks.session,
        toolTurn,
        textDeltas: deltas,
      });
      const finalMessageId = await deltas.takeMessageId();

      expect(result.text).toBe('final answer');
      expect(toolMessageId).toBeDefined();
      expect(finalMessageId).toBeDefined();
      expect(finalMessageId).not.toBe(toolMessageId);

      const retractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(retractions).toHaveLength(1);
      const retractedMessageId = retractions[0]!.payload['messageId'];
      expect(retractedMessageId).not.toBe(toolMessageId);
      expect(retractedMessageId).not.toBe(finalMessageId);

      const remaining = ephemeral.unacknowledged(0, 0);
      expect(remaining.map((item) => item.text)).toEqual([
        'Checking files...',
        'final answer',
      ]);
      expect(remaining.map((item) => item.messageId)).toEqual([
        toolMessageId,
        finalMessageId,
      ]);
    } finally {
      await session.close();
    }
  });

  it('still buffers when an eligible MessageDisplay hook is registered alongside Stop', async () => {
    setupConfig([
      { type: LlmEventType.Content, value: 'secret' },
      { type: LlmEventType.Finished },
    ]);
    const hooks = makeHooks([
      { eventName: HookEventName.Stop },
      { eventName: HookEventName.MessageDisplay },
    ]);
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.MessageDisplay
        ? { suppressOutput: true }
        : undefined,
    );
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };

    await expect(
      runHostedHarnessTextTurn({
        ...baseInput,
        hooks: hooks.session,
        textDeltas,
      }),
    ).resolves.toMatchObject({ text: '', parts: [] });

    expect(textDeltas.delta).not.toHaveBeenCalled();
    expect(textDeltas.retract).not.toHaveBeenCalled();
  });

  it.each<{ label: string; hook: Partial<ManagedHookDescriptor> }>([
    {
      label: 'disabled',
      hook: { eventName: HookEventName.MessageDisplay, enabled: false },
    },
    {
      label: 'untrusted',
      hook: { eventName: HookEventName.MessageDisplay, sourceTrusted: false },
    },
    {
      label: 'owned by another session',
      hook: {
        eventName: HookEventName.MessageDisplay,
        owner: {
          sessionId: '99999999-9999-4999-8999-999999999999',
          agentId: null,
        },
      },
    },
    {
      label: 'agent-scoped',
      hook: {
        eventName: HookEventName.MessageDisplay,
        agentScope: 'reviewer',
        owner: { sessionId: SESSION_ID, agentId: 'child-1' },
      },
    },
  ])(
    'streams when the only MessageDisplay hook in the catalog is $label',
    async ({ hook }) => {
      setupConfig([
        { type: LlmEventType.Content, value: 'streamed' },
        { type: LlmEventType.Finished },
      ]);
      const hooks = makeHooks([hook]);
      const textDeltas = {
        delta: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
        retract: vi.fn(async () => undefined),
      };

      await expect(
        runHostedHarnessTextTurn({
          ...baseInput,
          hooks: hooks.session,
          textDeltas,
        }),
      ).resolves.toMatchObject({ text: 'streamed' });

      expect(textDeltas.delta).toHaveBeenCalledExactlyOnceWith('streamed');
      expect(textDeltas.retract).not.toHaveBeenCalled();
    },
  );

  it('retracts streamed text if a replayed MessageDisplay occurrence suppresses output', async () => {
    setupConfig([
      { type: LlmEventType.Content, value: 'replayed secret' },
      { type: LlmEventType.Finished },
    ]);
    const hooks = makeHooks([
      { eventName: HookEventName.MessageDisplay, enabled: false },
    ]);
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.MessageDisplay
        ? { suppressOutput: true }
        : undefined,
    );
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };

    await expect(
      runHostedHarnessTextTurn({
        ...baseInput,
        hooks: hooks.session,
        textDeltas,
      }),
    ).resolves.toMatchObject({ text: '', parts: [] });

    expect(textDeltas.delta).toHaveBeenCalledExactlyOnceWith('replayed secret');
    expect(textDeltas.retract).toHaveBeenCalledOnce();
    expect(textDeltas.retract.mock.invocationCallOrder[0]).toBeGreaterThan(
      textDeltas.delta.mock.invocationCallOrder[0],
    );
  });
});
