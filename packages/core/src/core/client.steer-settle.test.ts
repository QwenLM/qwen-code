/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Settle-by-delivery regressions for the mid-turn steer carrier (#23098):
 * delivery to the model outranks the history-push accounting, so a send
 * whose push broke (never published, rolled back) still settles the carrier
 * as delivered instead of restoring it into an endless redelivery loop, and
 * a Retry-first stream never settles the carrier prematurely.
 * `client.test.ts` holds the rest of the client coverage and is at the CI
 * test-file-size ceiling, so this topic lives beside it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { LlmChat } from './llm-chat.js';
import { userContentPushSnapshotKey } from './llm-chat.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import {
  LlmClient,
  SendMessageType,
  type SendMessageOptions,
} from './client.js';
import { LlmEventType } from './turn.js';
import { collect, streamOf } from '../test-utils/model-fixtures.js';

const turnMocks = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock('./turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./turn.js')>();
  class MockTurn {
    pendingToolCalls: unknown[] = [];
    finishReason: undefined;

    run(...args: unknown[]) {
      return turnMocks.run(...args);
    }
  }
  return { ...actual, Turn: MockTurn };
});

const nextSpeakerMocks = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock('../utils/nextSpeakerChecker.js', () => ({
  checkNextSpeaker: nextSpeakerMocks.check,
}));

/**
 * Miniature of GeminiChat's contract: publish the push counter on the
 * request immediately before pushing it.
 */
const publishPushSnapshot = (request: unknown, pushCount: number) => {
  (request as Record<PropertyKey, unknown>)[userContentPushSnapshotKey] =
    pushCount;
};

/** A one-event model reply stream. */
const textTurn = (value: string) =>
  streamOf({ type: LlmEventType.Content, value });

function setupSteerClient() {
  const pushes = { n: 0 };
  const commitAttributionService = new CommitAttributionService();
  const config = {
    assertCanStartTurn: vi.fn(async () => undefined),
    getChatRecordingService: vi.fn(() => ({
      recordGoalRuntimeMessage: vi.fn(),
      recordUserMessage: vi.fn(),
      recordNotification: vi.fn(),
      recordAttributionSnapshot: vi.fn(),
      recordFileHistorySnapshot: vi.fn(),
      flush: vi.fn(async () => undefined),
    })),
    getDisableAllHooks: vi.fn(() => true),
    getMessageBus: vi.fn(() => undefined),
    getMaxSessionTurns: vi.fn(() => 1),
    getSessionTokenLimit: vi.fn(() => 0),
    getIdeMode: vi.fn(() => false),
    getArenaAgentClient: vi.fn(() => null),
    getModel: vi.fn(() => 'test-model'),
    getSkipNextSpeakerCheck: vi.fn(() => false),
    getMaxToolCallsPerTurn: vi.fn(() => Number.POSITIVE_INFINITY),
    getUsageStatisticsEnabled: vi.fn(() => false),
    getToolRegistry: vi.fn(() => ({
      getAllToolNames: () => [],
      getTool: () => undefined,
    })),
    startActiveTodoWorkChain: vi.fn(),
    startAutomaticActiveTodoWorkChain: vi.fn(),
    endAutomaticActiveTodoWorkChain: vi.fn(),
    takeActiveTodoReminder: vi.fn(() => undefined),
    getActiveTodoReminder: vi.fn(() => undefined),
    getContentGeneratorConfig: vi.fn(() => undefined),
    hasHooksForEvent: vi.fn(() => false),
    getStopHookBlockingCap: vi.fn(() => 8),
    isManagedMemoryAvailable: vi.fn(() => false),
    getManagedAutoMemoryEnabled: vi.fn(() => false),
    getMemoryManager: vi.fn(() => ({
      resetExhaustedBodyRefsForCurrentTurn: vi.fn(),
      reconcileMemoryBodiesPresentInHistory: vi.fn(),
      restoreMemoryBodiesPresentInHistory: vi.fn(),
    })),
    getAutoSkillEnabled: vi.fn(() => false),
    getSessionId: vi.fn(() => 'steer-settle-test-session'),
    getProjectRoot: vi.fn(() => '/tmp'),
    getTargetDir: vi.fn(() => '/tmp'),
    getClearContextOnIdle: vi.fn(() => ({
      toolResultsThresholdMinutes: 60,
      toolResultsNumToKeep: 5,
    })),
    getApprovalMode: vi.fn(() => ApprovalMode.DEFAULT),
    getGoalProposalHostSupported: vi.fn(() => false),
    getSystemPrompt: vi.fn(() => undefined),
    getOutputStyle: vi.fn(() => undefined),
    getExperimentalZedIntegration: vi.fn(() => false),
    isInteractive: vi.fn(() => true),
    getSdkMode: vi.fn(() => false),
    getArenaManager: vi.fn(() => null),
    getFileHistoryService: vi.fn(() => ({
      makeSnapshot: vi.fn(async () => undefined),
      getSnapshots: vi.fn(() => []),
    })),
    getCommitAttributionService: vi.fn(() => commitAttributionService),
  } as unknown as Config;
  const client = new LlmClient(config);
  client['chat'] = {
    getUserContentPushCount: vi.fn(() => pushes.n),
    getHistory: vi.fn(() => []),
    getHistoryLength: vi.fn(() => 0),
    stripOrphanedUserEntriesFromHistory: vi.fn(() => []),
  } as unknown as LlmChat;
  client['drainPendingAddedMcpToolsReminder'] = vi.fn();
  client['drainSkillAndCommandReminders'] = vi.fn(async () => undefined);
  client['drainAgentReminders'] = vi.fn(async () => undefined);
  return { client, pushes };
}

/** Spies for an attached ToolResult steer and the send options carrying it. */
const steerCarrier = () => {
  const accept = vi.fn();
  const restore = vi.fn();
  return {
    accept,
    restore,
    options: {
      type: SendMessageType.ToolResult,
      steerInput: { parts: [{ text: 'steer' }], accept, restore },
    } satisfies SendMessageOptions,
  };
};

const steerRun = (
  client: LlmClient,
  promptId: string,
  options: SendMessageOptions,
) =>
  collect(
    client.sendMessageStream(
      [{ text: 'tool result plus steer' }],
      new AbortController().signal,
      promptId,
      options,
    ),
  );

describe('LlmClient steer carrier settlement by delivery', () => {
  beforeEach(() => {
    turnMocks.run.mockReset();
  });

  it.each([
    ['the push snapshot never published', false],
    ["this send's push rolled back", true],
  ])(
    'accepts an attached steer on model-input delivery when %s',
    async (_label, rolledBack) => {
      // The mid-turn queue loop: the steer parts rode the request and the
      // model consumed it, but the push accounting broke. Delivery must
      // outrank the counter — settling by push accounting alone would
      // restore a message the model already saw and answered.
      const { client, pushes } = setupSteerClient();
      turnMocks.run.mockImplementation((_model, request) => {
        if (rolledBack) {
          publishPushSnapshot(request, pushes.n);
          pushes.n += 1; // this send's push...
          pushes.n -= 1; // ...rolls back: the counter reads equal to the snapshot
        }
        return textTurn('response');
      });
      const steer = steerCarrier();

      await steerRun(client, 'prompt-attached-steer-delivered', steer.options);

      expect(steer.accept).toHaveBeenCalledOnce();
      expect(steer.restore).not.toHaveBeenCalled();
    },
  );

  it("leaves a Retry-first stream unsettled until the retried attempt's first model input", async () => {
    // A Retry attempt-restart is not model input: the model has not
    // consumed the request yet, so the carrier must stay unsettled (neither
    // accepted nor restored) until a real model-input event arrives —
    // otherwise a Retry-first stream settles the carrier prematurely on an
    // undelivered request.
    const { client } = setupSteerClient();
    turnMocks.run.mockImplementationOnce(() =>
      streamOf(
        { type: LlmEventType.Retry },
        { type: LlmEventType.Content, value: 'response' },
      ),
    );
    const { accept, restore, options } = steerCarrier();

    const stream = client.sendMessageStream(
      [{ text: 'tool result plus steer' }],
      new AbortController().signal,
      'prompt-steer-retry-first',
      options,
    );
    const iter = stream[Symbol.asyncIterator]();

    const retry = await iter.next();
    expect(retry.done).toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();

    const content = await iter.next();
    expect(content.done).toBe(false);
    expect(accept).toHaveBeenCalledOnce();
    expect(restore).not.toHaveBeenCalled();

    await iter.return(undefined as never);
    expect(accept).toHaveBeenCalledOnce();
    expect(restore).not.toHaveBeenCalled();
  });

  it('restores the attached carrier when the stream exits after a Retry with no model input', async () => {
    // The Retry-exit arm: the stream ends without any model-input event,
    // so the outer settle runs with delivered = false and no published
    // snapshot — the send provably never pushed, so the carrier restores
    // instead of being accepted.
    const { client } = setupSteerClient();
    turnMocks.run.mockImplementationOnce(() =>
      streamOf({ type: LlmEventType.Retry }),
    );
    const { accept, restore, options } = steerCarrier();

    await steerRun(client, 'prompt-steer-retry-exit', options);

    expect(restore).toHaveBeenCalledOnce();
    expect(accept).not.toHaveBeenCalled();
  });
});
