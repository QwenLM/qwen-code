/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Content, Part } from '@google/genai';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { parseHistoryMaintenance } from '@qwen-code/qwen-code-core/managed-runtime/managed-history-maintenance-record.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { enableManagedSessionDiagnostics } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { ChatCompressionService } from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import { estimateContentTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { startModelInvocationObservation } from '@qwen-code/qwen-code-core/telemetry/model-observation.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCliConfig } from './support/config/config.js';
import { HostedContextCompression } from './hosted-context-compression.js';
import { resolveHostedResumeTokenCounts } from './hosted-turn-token-counts.js';

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: () => ({
    merged: {},
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  }),
}));
vi.mock('./support/config/config.js', () => ({
  loadCliConfig: vi.fn(),
}));

let root: string;
let session: ManagedSession;
let compression: HostedContextCompression;
let onCompactionCommitted: ReturnType<typeof vi.fn>;

function createCompression(target: ManagedSession): HostedContextCompression {
  return new HostedContextCompression({
    session: target,
    cwd: root,
    instructions: async () => 'instructions',
    busy: () => false,
    hasPendingHooks: () => false,
    onCompactionCommitted,
  });
}

function mockRealCompression(
  text: string,
  usage: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    totalTokenCount: number;
  },
  observe = false,
) {
  let history: Content[] = [];
  const generateText = vi.fn().mockImplementation(async () => {
    if (observe) {
      const observation = startModelInvocationObservation({
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        executionId: randomUUID(),
        model: 'model',
        startedAt: Date.now(),
        retryAttempt: 1,
      });
      observation!.update({
        ...usage,
        cachedContentTokenCount: 0,
        thoughtsTokenCount: 0,
      });
      observation!.finish('success');
    }
    return { text, usage };
  });
  const chat = {
    setHistory: vi.fn((next: Content[]) => {
      history = next;
    }),
    getHistoryShallow: () => [...history],
    getLastPromptTokenCount: () => 0,
  };
  vi.mocked(loadCliConfig).mockResolvedValue({
    initialize: vi.fn(),
    shutdown: vi.fn(),
    setUserMemory: vi.fn(),
    getAllConfiguredModels: () => [],
    getModel: () => 'model',
    getContentGeneratorConfig: () => ({
      model: 'model',
      authType: AuthType.USE_OPENAI,
      contextWindowSize: 128_000,
    }),
    getChatCompression: () => undefined,
    getCompactionModel: () => undefined,
    getFastModel: () => undefined,
    getModelsConfig: () => ({ getCurrentAuthType: () => 'openai' }),
    refreshAuth: vi.fn(),
    switchModel: vi.fn(),
    getDebugLogger: () => ({ debug: vi.fn(), warn: vi.fn() }),
    getTargetDir: () => root,
    getSessionId: () => session.authority.sessionHeader.sessionKey.sessionId,
    getUsageStatisticsEnabled: () => false,
    getBaseLlmClient: () => ({ generateText }),
    getLlmClient: () => ({ getChat: () => chat }),
    getHookSystem: () => undefined,
  } as never);
  return generateText;
}

async function reopen() {
  const sessionKey = session.authority.sessionHeader.sessionKey;
  await session.close();
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'replacement',
    activationLeaseDurationMs: 60_000,
  });
  compression = createCompression(session);
}

beforeEach(async () => {
  vi.clearAllMocks();
  onCompactionCommitted = vi.fn();
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-compression-noop-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const ref = await resources.publish('definition', Buffer.from('{}'));
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'test' },
  });
  await writeTurn([{ text: 'ALPHA-42' }]);
  compression = createCompression(session);
});

async function writeTurn(assistantParts: Part[]) {
  const { sessionKey } = session.authority.sessionHeader;
  const promptId = randomUUID();
  for (const type of ['user', 'assistant'] as const) {
    await session.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      cwd: root,
      version: 'test',
      type,
      daemonPromptId: promptId,
      message: {
        role: type === 'user' ? 'user' : 'model',
        parts:
          type === 'user'
            ? [{ text: 'Echo marker ALPHA-42.' }]
            : assistantParts,
      },
    });
  }
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    cwd: root,
    version: 'test',
    type: 'system',
    subtype: 'turn_result',
    systemPayload: {
      promptId,
      state: 'completed',
      stopReason: 'end_turn',
      endedAt: Date.now(),
    },
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await compression?.wait();
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

describe('Hosted context compression inflated summary handling', () => {
  it.each([
    [815, 423],
    [817, 470],
    [815, 492],
  ] as const)(
    'settles as completed noop for short session usage (%i prompt, %i output)',
    async (promptTokenCount, candidatesTokenCount) => {
      await enableManagedSessionDiagnostics(session);
      const generateText = mockRealCompression(
        '<state_snapshot><primary_request_and_intent>Echo marker ALPHA-42.</primary_request_and_intent></state_snapshot>',
        {
          promptTokenCount,
          candidatesTokenCount,
          totalTokenCount: promptTokenCount + candidatesTokenCount,
        },
        true,
      );
      const request = {
        operationId: randomUUID(),
        expectedCompactionRevision: 0,
      };
      const beforeHistory = (await session.sink.projectModelHistory())
        .apiHistory;

      await compression.admit(request);
      await compression.wait();

      const settled = compression.status(request.operationId);
      expect(settled).toEqual({
        operationId: request.operationId,
        status: 'completed',
        outcome: 'noop',
        compactionRevision: 0,
      });
      expect(compression.revision).toBe(0);
      expect(compression.busy).toBe(false);
      expect(onCompactionCommitted).not.toHaveBeenCalled();
      expect(
        session.authority
          .eventsInSequenceRange(1, session.authority.committedSequence)
          .filter((event) => event.kind === 'context.compacted'),
      ).toHaveLength(0);
      expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
        beforeHistory,
      );

      const maintenance = parseHistoryMaintenance(
        session.authority.extensionRecord(
          'history_maintenance',
          request.operationId,
        )!.record,
      );
      expect(maintenance).toMatchObject({
        schemaVersion: 3,
        phase: 'settled',
        attempt: 1,
        candidateRef: null,
        outcome: 'noop',
        failureCode: null,
        apiErrorDetail: null,
        compactionRevision: null,
      });
      const statsRef =
        maintenance.schemaVersion === 3 ? maintenance.modelStatsRef : null;
      expect(statsRef).not.toBeNull();
      const stats = JSON.parse(
        (await session.resources.read(statsRef!)).toString(),
      );
      expect(stats.statistics.sources.compression.requests.success).toBe(1);

      expect(await compression.admit(request)).toEqual(settled);
      await compression.wait();
      expect(generateText).toHaveBeenCalledOnce();

      await reopen();
      expect(compression.status(request.operationId)).toEqual(settled);
      expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
        beforeHistory,
      );
    },
  );

  it("settles as completed noop when the summary is not smaller than the history it replaced on the provider's numbers", async () => {
    // The provider counts this history far above its local estimate, so the
    // two counts are not on one scale and the summary is judged by the
    // provider's numbers alone: 2,500 output tokens for 2,000 summarized.
    // The dense turn is old enough to be summarized away, and the short one
    // after it is kept, so the rebuilt history is far smaller than this one.
    await writeTurn([{ text: 'dense prior answer '.repeat(100) }]);
    await writeTurn([{ text: 'short follow-up' }]);
    await enableManagedSessionDiagnostics(session);
    mockRealCompression(
      '<state_snapshot><primary_request_and_intent>Echo marker ALPHA-42.</primary_request_and_intent></state_snapshot>',
      {
        promptTokenCount: 3_000,
        candidatesTokenCount: 2_500,
        totalTokenCount: 5_500,
      },
      true,
    );
    const request = {
      operationId: randomUUID(),
      expectedCompactionRevision: 0,
    };
    const beforeHistory = (await session.sink.projectModelHistory()).apiHistory;

    await compression.admit(request);
    await compression.wait();

    expect(compression.status(request.operationId)).toEqual({
      operationId: request.operationId,
      status: 'completed',
      outcome: 'noop',
      compactionRevision: 0,
    });
    expect(onCompactionCommitted).not.toHaveBeenCalled();
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      beforeHistory,
    );
  });

  it('excludes unsent signatures from the resumed OpenAI prompt count', async () => {
    await writeTurn([
      {
        thought: true,
        text: 'prior reasoning',
        thoughtSignature: 's'.repeat(80_000),
      },
      { text: 'visible history '.repeat(500) },
    ]);
    await writeTurn([{ text: 'Done.' }]);
    mockRealCompression(
      '<state_snapshot><overall_goal>Echo ALPHA-42.</overall_goal></state_snapshot>',
      {
        promptTokenCount: 3000,
        candidatesTokenCount: 20,
        totalTokenCount: 3020,
      },
    );
    const operationId = randomUUID();
    await compression.admit({ operationId, expectedCompactionRevision: 0 });
    await compression.wait();
    expect(compression.status(operationId)?.outcome).toBe('compressed');

    await reopen();
    const counts = resolveHostedResumeTokenCounts(
      await session.sink.projectModelRecords(),
      { model: 'model', authType: AuthType.USE_OPENAI },
      undefined,
    );
    const { apiHistory } = await session.sink.projectModelHistory();
    expect(counts?.promptTokenCount).toBe(estimateContentTokens(apiHistory));
  });

  it('commits once and advances revision for a beneficial summary', async () => {
    const generateText = mockRealCompression(
      '<state_snapshot><primary_request_and_intent>Summary of long history.</primary_request_and_intent></state_snapshot>',
      {
        promptTokenCount: 3800,
        candidatesTokenCount: 423,
        totalTokenCount: 4223,
      },
    );
    const request = {
      operationId: randomUUID(),
      expectedCompactionRevision: 0,
    };

    await compression.admit(request);
    await compression.wait();

    const settled = compression.status(request.operationId)!;
    expect(settled).toMatchObject({
      operationId: request.operationId,
      status: 'completed',
      outcome: 'compressed',
    });
    expect(settled.compactionRevision).toBeGreaterThan(0);
    expect(onCompactionCommitted).toHaveBeenCalledOnce();
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
    expect(
      JSON.stringify((await session.sink.projectModelHistory()).apiHistory),
    ).toContain('Summary of long history.');

    expect(await compression.admit(request)).toEqual(settled);
    await compression.wait();
    expect(generateText).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: 'non-growing window-overflow inflation',
      info: {
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        originalTokenCount: 200_000,
        newTokenCount: 150_000,
      },
    },
    {
      label: 'empty summary',
      info: {
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        originalTokenCount: 100,
        newTokenCount: 100,
      },
    },
    {
      label: 'truncated summary',
      info: {
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        originalTokenCount: 100,
        newTokenCount: 100,
      },
    },
    {
      label: 'provider API error',
      info: {
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        originalTokenCount: 100,
        newTokenCount: 100,
        apiErrorDetail: 'HTTP 503 (service-unavailable)',
      },
    },
  ])(
    'preserves failed semantics for $label without rewriting history',
    async ({ info }) => {
      mockRealCompression('', {
        promptTokenCount: 0,
        candidatesTokenCount: 0,
        totalTokenCount: 0,
      });
      vi.spyOn(ChatCompressionService.prototype, 'compress').mockResolvedValue({
        newHistory: null,
        info,
      });
      const request = {
        operationId: randomUUID(),
        expectedCompactionRevision: 0,
      };
      const beforeHistory = (await session.sink.projectModelHistory())
        .apiHistory;

      await compression.admit(request);
      await compression.wait();

      expect(compression.status(request.operationId)).toEqual({
        operationId: request.operationId,
        status: 'failed',
        compactionRevision: 0,
        failureCode: 'context_compression_failed',
        ...('apiErrorDetail' in info && info.apiErrorDetail
          ? { apiErrorDetail: info.apiErrorDetail }
          : {}),
      });
      expect(compression.revision).toBe(0);
      expect(onCompactionCommitted).not.toHaveBeenCalled();
      expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
        beforeHistory,
      );
    },
  );
});
