/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Content } from '@google/genai';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  ChatCompressionService,
  type ChatCompressionCandidate,
} from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import { loadCliConfig } from './support/config/config.js';
import { HostedContextCompression } from './hosted-context-compression.js';
import { readManagedMessageBody } from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { enableManagedSessionDiagnostics } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import { startModelInvocationObservation } from '@qwen-code/qwen-code-core/telemetry/model-observation.js';

let mockedSettingsMerged: Record<string, unknown> = {};
vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: () => ({
    merged: mockedSettingsMerged,
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  }),
}));
vi.mock('./support/config/config.js', () => ({
  loadCliConfig: vi.fn(),
}));

const chat = {
  setHistory:
    vi.fn<(history: Content[], completed?: readonly string[]) => void>(),
  getLastPromptTokenCount: () => 0,
};
const config = {
  initialize: vi.fn(),
  shutdown: vi.fn(),
  setUserMemory: vi.fn(),
  getAllConfiguredModels: () => [],
  getContentGeneratorConfig: () => ({ model: 'model' }),
  getChatCompression: () => undefined,
  getCompactionModel: () => undefined,
  getFastModel: () => undefined,
  getModelsConfig: () => ({ getCurrentAuthType: () => 'openai' }),
  refreshAuth: vi.fn(),
  switchModel: vi.fn(),
  getLlmClient: () => ({ getChat: () => chat }),
  getHookSystem: () => undefined,
};
let root: string;
let session: ManagedSession;
let compression: HostedContextCompression;
let busy = false;
let pendingHooks = false;
let onCompactionCommitted: ReturnType<typeof vi.fn>;

const candidate: ChatCompressionCandidate = {
  newHistory: [
    { role: 'user', parts: [{ text: 'remember: blue' }] },
    { role: 'model', parts: [{ text: 'Understood.' }] },
  ],
  summary: 'remember: blue',
  info: {
    compressionStatus: CompressionStatus.COMPRESSED,
    originalTokenCount: 1000,
    newTokenCount: 20,
    newTokenCountIsEstimated: true,
  },
};

beforeEach(async () => {
  vi.clearAllMocks();
  mockedSettingsMerged = {};
  busy = false;
  pendingHooks = false;
  onCompactionCommitted = vi.fn();
  vi.mocked(loadCliConfig).mockResolvedValue(config as never);
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-compression-'));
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
  const promptId = randomUUID();
  for (const type of ['user', 'assistant'] as const)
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
        parts: [{ text: 'original blue history' }],
      },
    });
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
  compression = new HostedContextCompression({
    session,
    cwd: root,
    instructions: async () => 'instructions',
    busy: () => busy,
    hasPendingHooks: () => pendingHooks,
    onCompactionCommitted,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await compression?.wait();
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

function engine(prepared = candidate) {
  return vi
    .spyOn(ChatCompressionService.prototype, 'compress')
    .mockImplementation(async (_chat, options) => {
      expect(options.restoreRecentFiles).toBe(false);
      expect(options.originalTokenCount).toBeGreaterThan(0);
      await options.onPreparedCompaction?.(structuredClone(prepared));
      return { newHistory: prepared.newHistory, info: prepared.info };
    });
}

const intent = () => ({
  operationId: randomUUID(),
  expectedCompactionRevision: 0,
});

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
  compression = new HostedContextCompression({
    session,
    cwd: root,
    instructions: async () => 'instructions',
    busy: () => busy,
    hasPendingHooks: () => pendingHooks,
    onCompactionCommitted,
  });
}

describe('Hosted context compression', () => {
  it.each(['noop', 'compressed', 'business-failed'] as const)(
    'commits bounded model statistics for manual %s without a user turn',
    async (mode) => {
      await enableManagedSessionDiagnostics(session);
      vi.spyOn(ChatCompressionService.prototype, 'compress').mockImplementation(
        async (_chat, options) => {
          if (mode === 'noop')
            return {
              newHistory: null,
              info: {
                originalTokenCount: 0,
                newTokenCount: 0,
                compressionStatus: CompressionStatus.NOOP,
              },
            };
          const observation = startModelInvocationObservation({
            sessionId: session.authority.sessionHeader.sessionKey.sessionId,
            executionId: randomUUID(),
            model: 'summary',
            startedAt: Date.now(),
            retryAttempt: 1,
          });
          observation!.update({
            promptTokenCount: 30,
            candidatesTokenCount: 10,
            totalTokenCount: 40,
            cachedContentTokenCount: 0,
            thoughtsTokenCount: 0,
          });
          observation!.finish('success');
          if (mode === 'business-failed') throw new Error('Invalid summary');
          await options.onPreparedCompaction?.(structuredClone(candidate));
          return { newHistory: candidate.newHistory, info: candidate.info };
        },
      );
      const request = intent();
      const before = session.authority.committedSequence;
      await compression.admit(request);
      await compression.wait();
      const maintenance = session.authority.extensionRecord(
        'history_maintenance',
        request.operationId,
      )!.record as {
        schemaVersion: number;
        modelStatsRef: import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js').ManagedSessionDurableRef;
      };
      expect(maintenance.schemaVersion).toBe(3);
      expect(maintenance.modelStatsRef.kind).toBe(
        'managed-session-model-stats',
      );
      const saved = JSON.parse(
        (await session.resources.read(maintenance.modelStatsRef)).toString(),
      );
      expect(saved.statistics.sources.compression.requests.success).toBe(
        mode === 'noop' ? 0 : 1,
      );
      expect(saved.statistics.totals.requests.total).toBe(
        mode === 'noop' ? 0 : 1,
      );
      expect(saved.statistics.sources.main.requests.total).toBe(0);
      expect(saved.context).toBeNull();
      expect(
        session.authority
          .eventsInSequenceRange(
            before + 1,
            session.authority.committedSequence,
          )
          .some(
            (event) =>
              event.kind === 'model.attempt' || event.kind === 'turn.settled',
          ),
      ).toBe(false);
      expect(compression.status(request.operationId)).toMatchObject(
        mode === 'business-failed'
          ? { status: 'failed', failureCode: 'context_compression_failed' }
          : { status: 'completed', outcome: mode },
      );
    },
  );

  it('compresses with the Session connection without a host model registration', async () => {
    const modelConfiguration = {
      authType: AuthType.USE_OPENAI,
      model: 'session-model',
      apiKey: 'session-key',
      baseUrl: 'https://session.example/v1',
    };
    compression = new HostedContextCompression({
      session,
      cwd: root,
      instructions: async () => '',
      busy: () => false,
      hasPendingHooks: () => false,
      modelConfig: async () => modelConfiguration,
    });
    engine();
    const request = {
      ...intent(),
      modelSelection: { modelId: modelConfiguration.model, revision: 1 },
    };
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
    });
    expect(
      vi.mocked(loadCliConfig).mock.calls[0]?.[9]?.modelConfiguration,
    ).toEqual(modelConfiguration);
    expect(config.switchModel).not.toHaveBeenCalled();
  });

  it('applies host-catalog context window across refreshAuth and gates catalog reasoningEfforts in compression', async () => {
    mockedSettingsMerged = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
      modelProviders: {
        openai: [{ id: 'configured-a', baseUrl: 'https://gateway.example/v1' }],
      },
    };
    const activeConfig: {
      model: string;
      authType: AuthType;
      contextWindowSize?: number;
      reasoning?: { effort?: string };
    } = {
      model: 'configured-a',
      authType: AuthType.USE_OPENAI,
      contextWindowSize: 131_072,
    };
    const configSources: Record<string, { kind: string; detail?: string }> = {
      contextWindowSize: { kind: 'computed', detail: 'tokenLimit' },
    };
    const catalogConfig = {
      ...config,
      getAllConfiguredModels: () => [
        { id: 'configured-a', authType: AuthType.USE_OPENAI },
      ],
      getContentGeneratorConfig: () => activeConfig,
      getContentGeneratorConfigSources: () => configSources,
      getResolvedModelConfig: () => undefined,
      getReasoningEffort: () => activeConfig.reasoning?.effort,
      setReasoningEffort: (effort: string | undefined) => {
        activeConfig.reasoning = effort ? { effort } : undefined;
      },
      refreshAuth: vi.fn(async () => {
        // Simulate refreshAuth resetting contextWindowSize back to default.
        activeConfig.contextWindowSize = 131_072;
      }),
    };
    // Reasoning effort outside catalog's declared reasoningEfforts fails closed at admission without leaving a barrier.
    const rejectedShutdown = vi.fn();
    const rejectedConfig = {
      ...catalogConfig,
      shutdown: rejectedShutdown,
      getContentGeneratorConfig: () => ({
        model: 'configured-a',
        authType: AuthType.USE_OPENAI,
      }),
    };
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(rejectedConfig as never)
      .mockResolvedValueOnce(catalogConfig as never)
      .mockResolvedValueOnce(catalogConfig as never);
    compression = new HostedContextCompression({
      session,
      cwd: root,
      instructions: async () => '',
      busy: () => false,
      hasPendingHooks: () => false,
    });
    engine();
    const badRequest = {
      ...intent(),
      operationId: 'op-bad-effort',
      modelSelection: {
        modelId: 'configured-a',
        revision: 1,
        reasoningEffort: 'low' as const,
        hostCatalog: true,
      },
    };
    await expect(compression.admit(badRequest)).rejects.toMatchObject({
      code: 'context_compression_configuration_unavailable',
    });
    expect(rejectedShutdown).toHaveBeenCalledTimes(1);

    const request = {
      ...intent(),
      modelSelection: {
        modelId: 'configured-a',
        revision: 1,
        contextWindowSize: 32_768,
        reasoningEffort: 'high' as const,
        reasoningEfforts: ['low' as const, 'high' as const],
        hostCatalog: true,
      },
    };
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
    });
    expect(activeConfig.contextWindowSize).toBe(32_768);
    expect(activeConfig.reasoning).toEqual({ effort: 'high' });
    const compacted = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .findLast((event) => event.kind === 'context.compacted')!;
    const summaryRef = compacted.payload['summaryRef'] as unknown as Parameters<
      typeof session.resources.read
    >[0];
    expect(
      JSON.parse((await session.resources.read(summaryRef)).toString()),
    ).toMatchObject({ model: 'configured-a' });
    vi.stubEnv('OPENAI_API_KEY', 'gateway-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    mockedSettingsMerged = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
    };
    const unlisted = {
      ...intent(),
      operationId: 'op-unlisted-gateway',
      expectedCompactionRevision: compression.revision,
      modelSelection: {
        modelId: 'unlisted-cat-model',
        revision: 2,
        contextWindowSize: 48_000,
        hostCatalog: true,
      },
    };
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(catalogConfig as never)
      .mockResolvedValueOnce(catalogConfig as never);
    await compression.admit(unlisted);
    await compression.wait();
    expect(compression.status(unlisted.operationId)).toMatchObject({
      status: 'completed',
    });
    expect(
      vi.mocked(loadCliConfig).mock.calls.at(-1)?.[9]?.modelConfiguration,
    ).toMatchObject({ model: 'unlisted-cat-model', contextWindowSize: 48_000 });
    vi.unstubAllEnvs();
  });

  it.each(
    [false, true].flatMap((snapshot) =>
      [
        {
          stopReason: 'harness_interruption',
          work: true,
          expectedRoles: ['user', 'model', 'user'],
        },
        { stopReason: 'harness_interruption', work: false, expectedRoles: [] },
        { stopReason: 'cancelled', work: true, expectedRoles: [] },
      ].map((row) => ({ ...row, snapshot })),
    ),
  )(
    'keeps compact source groups whole: $stopReason, work=$work, snapshot=$snapshot',
    async ({ stopReason, work, expectedRoles, snapshot }) => {
      const promptId = randomUUID();
      const instruction = 'review COMPACT_REPRO then fix findings';
      const callId = `${promptId}:agent`;
      const sessionId = session.authority.sessionHeader.sessionKey.sessionId;
      const messages: Content[] = [
        { role: 'user', parts: [{ text: instruction }] },
        {
          role: 'model',
          parts: [{ functionCall: { id: callId, name: 'agent', args: {} } }],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: callId,
                name: 'agent',
                response: { output: 'Child started' },
              },
            },
          ],
        },
      ];
      if (!work) messages.splice(1);
      for (const [index, message] of messages.entries())
        await session.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          cwd: root,
          version: 'test',
          type: (['user', 'assistant', 'tool_result'] as const)[index]!,
          daemonPromptId: promptId,
          message,
        });
      await session.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        cwd: root,
        version: 'test',
        type: 'system',
        subtype: 'turn_result',
        daemonPromptId: promptId,
        systemPayload: {
          promptId,
          state: 'cancelled',
          stopReason,
          endedAt: Date.now(),
        },
      });
      if (snapshot) {
        const projected = await session.sink.projectModelHistory();
        const group = projected.apiHistory.filter((entry) =>
          entry.parts?.some(
            (part) =>
              part.text === instruction ||
              part.functionCall?.id === callId ||
              part.functionResponse?.id === callId,
          ),
        );
        await session.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          cwd: root,
          version: 'test',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: candidate.info,
            compressedHistory: [...candidate.newHistory, ...group],
            summaryPrefixLength: 2,
            promptIds: [
              null,
              null,
              ...group.map((entry) => getApiHistoryPromptId(entry) ?? null),
            ],
          },
        });
      }
      engine();
      const project = vi.spyOn(session.sink, 'project');
      const projectModel = vi.spyOn(session.sink, 'projectModelRecords');
      const cut = session.authority.committedSequence;
      const request = {
        ...intent(),
        expectedCompactionRevision: compression.revision,
      };
      await compression.admit(request);
      expect(project).not.toHaveBeenCalled();
      expect(projectModel).toHaveBeenCalledTimes(1);
      expect(projectModel.mock.calls[0]?.[0]).toBe(cut);
      expect(typeof projectModel.mock.calls[0]?.[1]?.fromLastCompaction).toBe(
        'function',
      );
      await compression.wait();
      expect(compression.status(request.operationId)?.status).toBe('completed');
      const history = chat.setHistory.mock.calls[0]![0];
      expect(
        history.some((entry) =>
          entry.parts?.some(
            (part) =>
              part.text ===
              (snapshot ? 'remember: blue' : 'original blue history'),
          ),
        ),
      ).toBe(true);
      const interruptedGroup = history.filter((entry) =>
        entry.parts?.some(
          (part) =>
            part.text === instruction ||
            part.functionCall?.id === callId ||
            part.functionResponse?.id === callId,
        ),
      );
      expect(interruptedGroup.map((entry) => entry.role)).toEqual(
        expectedRoles,
      );
    },
  );

  it('durably compresses without a user Turn and replays the exact operation', async () => {
    const summarize = engine();
    const request = intent();
    const before = session.authority.committedSequence;
    await compression.admit(request);
    await compression.wait();
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[1]).toMatchObject({
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      sessionIdGenerated: true,
      chatRecording: false,
      acp: true,
    });
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[1]).not.toHaveProperty(
      'channel',
    );
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[9]).toMatchObject({
      lspDisabled: true,
    });
    const result = compression.status(request.operationId)!;
    expect(result).toMatchObject({
      status: 'completed',
      outcome: 'compressed',
    });
    expect(result.compactionRevision).toBeGreaterThan(before);
    expect(compression.busy).toBe(false);
    const events = session.authority.eventsInSequenceRange(
      before + 1,
      session.authority.committedSequence,
    );
    expect(
      events.filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
    expect(
      events.some(
        (event) =>
          event.kind === 'input.accepted' || event.kind === 'turn.settled',
      ),
    ).toBe(false);
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      candidate.newHistory,
    );
    expect(
      (await session.sink.project()).filter(
        (record) => record.type === 'user' || record.type === 'assistant',
      ),
    ).toHaveLength(2);
    busy = true;
    expect(await compression.admit(request)).toEqual(result);
    await compression.wait();
    expect(summarize).toHaveBeenCalledOnce();
  });

  it('persists the synthetic prefix boundary separately from retained original messages', async () => {
    const prepared: ChatCompressionCandidate = {
      ...candidate,
      newHistory: [
        { role: 'user', parts: [{ text: 'earlier summary' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
        { role: 'user', parts: [{ text: 'Recent operation follows.' }] },
        { role: 'model', parts: [{ text: 'latest original response' }] },
      ],
      info: { ...candidate.info, summaryPrefixLength: 3 },
    };
    engine(prepared);
    const request = intent();

    await compression.admit(request);
    await compression.wait();

    expect(compression.status(request.operationId)?.outcome).toBe('compressed');
    const event = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .findLast((event) => event.kind === 'context.compacted')!;
    const checkpoint = JSON.parse(
      (
        await readManagedMessageBody(
          (ref) => session.resources.read(ref),
          event.payload['summaryRef'] as unknown as ManagedSessionDurableRef,
        )
      ).toString(),
    );
    expect(checkpoint.systemPayload).toMatchObject({
      summaryPrefixLength: 3,
      compressedHistory: prepared.newHistory,
    });
    await reopen();
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      prepared.newHistory,
    );
  });

  it('notifies the loop resolver seam when a route-driven compaction commits', async () => {
    engine();
    const request = intent();
    expect(onCompactionCommitted).not.toHaveBeenCalled();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
      outcome: 'compressed',
    });
    // A committed compaction is fresh context: the loop resolver must reset
    // so the next fire re-delivers the full guidance, not a dangling reminder.
    expect(onCompactionCommitted).toHaveBeenCalledOnce();
  });

  it('refuses busy and stale requests before invoking the model', async () => {
    const summarize = engine();
    busy = true;
    await expect(compression.admit(intent())).rejects.toMatchObject({
      code: 'session_context_busy',
    });
    busy = false;
    await expect(
      compression.admit({ ...intent(), expectedCompactionRevision: 1 }),
    ).rejects.toMatchObject({ code: 'compaction_revision_conflict' });
    expect(summarize).not.toHaveBeenCalled();
  });

  it('persists generation before a hook can leave compression blocked', async () => {
    const summarize = engine();
    summarize.mockImplementationOnce(async () => {
      expect(session.authority.activeHistoryMaintenance).toMatchObject({
        phase: 'generating',
        attempt: 1,
        candidateRef: null,
        run: { state: 'running' },
      });
      pendingHooks = true;
      throw new Error('PreCompact outcome unknown');
    });
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)?.status).toBe(
      'recovery_blocked',
    );
    expect(session.authority.activeHistoryMaintenance).toMatchObject({
      phase: 'generating',
      candidateRef: null,
      run: { state: 'recovery_blocked' },
    });
    expect(compression.busy).toBe(true);
  });

  it('reads the terminal evidence after a lost final reply without committing history twice', async () => {
    const summarize = engine();
    const commit = session.authority.commitHistoryMaintenance.bind(
      session.authority,
    );
    vi.spyOn(session.authority, 'commitHistoryMaintenance').mockImplementation(
      async (...args) => {
        const receipt = await commit(...args);
        if (args[1].compaction) throw new Error('final reply lost');
        return receipt;
      },
    );
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)?.outcome).toBe('compressed');
    await compression.admit(request);
    expect(summarize).toHaveBeenCalledOnce();
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
  });

  it('refuses a known configuration failure without leaving an admission barrier', async () => {
    vi.mocked(loadCliConfig).mockRejectedValueOnce(new Error('missing model'));
    await expect(compression.admit(intent())).rejects.toMatchObject({
      code: 'context_compression_configuration_unavailable',
    });
    expect(compression.busy).toBe(false);
    expect(session.authority.activeHistoryMaintenance).toBeUndefined();
  });

  it('proves a source-resource failure happened before native admission', async () => {
    vi.spyOn(session.resources, 'publish').mockRejectedValueOnce(
      new Error('resource store unavailable'),
    );
    await expect(compression.admit(intent())).rejects.toMatchObject({
      code: 'context_compression_preparation_failed',
    });
    expect(compression.busy).toBe(false);
    expect(session.authority.activeHistoryMaintenance).toBeUndefined();
  });

  it.each([false, true])(
    'excludes cancelled input from the fixed source, including a prior snapshot tail (%s)',
    async (snapshot) => {
      const promptId = randomUUID();
      const envelope = {
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        cwd: root,
        version: 'test',
      };
      await session.sink.write({
        ...envelope,
        uuid: randomUUID(),
        type: 'user',
        daemonPromptId: promptId,
        promptId,
        message: { role: 'user', parts: [{ text: 'cancelled secret input' }] },
      });
      await session.sink.write({
        ...envelope,
        uuid: randomUUID(),
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId,
          state: 'cancelled',
          stopReason: 'cancelled',
          endedAt: Date.now(),
        },
      });
      if (snapshot)
        await session.sink.write({
          ...envelope,
          uuid: randomUUID(),
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: candidate.info,
            compressedHistory: [
              ...candidate.newHistory,
              { role: 'user', parts: [{ text: 'cancelled secret input' }] },
            ],
            summaryPrefixLength: 2,
            promptIds: [null, null, promptId],
          },
        });
      engine();
      await compression.admit({
        ...intent(),
        expectedCompactionRevision: compression.revision,
      });
      await compression.wait();
      const source = chat.setHistory.mock.calls[0]![0];
      expect(JSON.stringify(source)).not.toContain('cancelled secret input');
      expect(source).toHaveLength(2);
    },
  );

  it('does not confuse changed content under an existing operation with a retry', async () => {
    engine();
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    await expect(
      compression.admit({ ...request, expectedCompactionRevision: 1 }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('persists noop and known failure without rewriting history', async () => {
    const summarize = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValue({
        newHistory: null,
        info: {
          compressionStatus: CompressionStatus.NOOP,
          originalTokenCount: 1,
          newTokenCount: 1,
        },
      });
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
      outcome: 'noop',
      compactionRevision: 0,
    });
    summarize.mockRejectedValueOnce(new Error('provider unavailable'));
    const failed = intent();
    await compression.admit(failed);
    await compression.wait();
    expect(compression.status(failed.operationId)).toMatchObject({
      status: 'failed',
      failureCode: 'context_compression_failed',
    });
    expect(compression.revision).toBe(0);
    expect(compression.busy).toBe(false);
  });

  it('carries an allowlisted API error detail into failed status and durable evidence', async () => {
    vi.spyOn(ChatCompressionService.prototype, 'compress').mockResolvedValue({
      newHistory: null,
      info: {
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        originalTokenCount: 10,
        newTokenCount: 10,
        apiErrorDetail: 'HTTP 429 (rate-limit)',
      },
    });
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'failed',
      failureCode: 'context_compression_failed',
      apiErrorDetail: 'HTTP 429 (rate-limit)',
    });
    expect(
      session.authority.extensionRecord(
        'history_maintenance',
        request.operationId,
      )!.record,
    ).toMatchObject({
      schemaVersion: 3,
      apiErrorDetail: 'HTTP 429 (rate-limit)',
    });
  });

  it('stores a large snapshot through chunks and restores it for the next model input', async () => {
    const large = structuredClone(candidate);
    large.newHistory[0]!.parts![0]!.text = '中文记录'.repeat(25_000);
    engine(large);
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)?.status).toBe('completed');
    const event = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .findLast((event) => event.kind === 'context.compacted')!;
    expect(event.payload['summaryRef']).toMatchObject({
      kind: 'managed-message-chunks',
    });
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      large.newHistory,
    );
  });

  it('resumes a saved candidate after reopening without generating the summary again', async () => {
    const commits = vi.spyOn(session.authority, 'commitHistoryMaintenance');
    const summarize = engine();
    summarize.mockImplementationOnce(async (_chat, options) => {
      await options.onPreparedCompaction?.(structuredClone(candidate));
      pendingHooks = true;
      throw new Error('PostCompact delivery unknown');
    });
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    for (const result of commits.mock.results) await result.value;
    expect(compression.status(request.operationId)?.status).toBe(
      'recovery_blocked',
    );
    expect(compression.busy).toBe(true);
    pendingHooks = false;
    await reopen();
    compression.resume();
    await compression.wait();
    expect(compression.status(request.operationId)?.outcome).toBe('compressed');
    expect(summarize).toHaveBeenCalledOnce();
  });

  it('resumes a legacy v1 candidate whose policyPin omits contextWindowSize without wedging', async () => {
    const windowedConfig = {
      ...config,
      getContentGeneratorConfig: () => ({
        model: 'model',
        contextWindowSize: 131_072,
      }),
    };
    vi.mocked(loadCliConfig).mockResolvedValue(windowedConfig as never);
    const summarize = engine();
    summarize.mockImplementationOnce(async (_chat, options) => {
      await options.onPreparedCompaction?.(structuredClone(candidate));
      pendingHooks = true;
      throw new Error('upgrade interruption');
    });
    const internal = compression as unknown as {
      policyPin(cfg: unknown, includeWindow: boolean): string;
      publish(value: Record<string, unknown>): Promise<unknown>;
    };
    const legacyPin = internal.policyPin(windowedConfig, false);
    expect(legacyPin).not.toBe(internal.policyPin(windowedConfig, true));
    const origPublish = internal.publish.bind(compression);
    vi.spyOn(internal, 'publish').mockImplementationOnce((value) =>
      origPublish({ ...value, version: 1, policyPin: legacyPin }),
    );
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    pendingHooks = false;
    await reopen();
    compression.resume();
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
      outcome: 'compressed',
    });
  });

  it('replaces an interrupted summary after writer takeover and fences its late candidate', async () => {
    let finishOld!: () => void;
    const oldResponse = new Promise<void>((resolve) => {
      finishOld = resolve;
    });
    let oldPostCompact = false;
    const summarize = engine().mockImplementationOnce(
      async (_chat, options) => {
        await oldResponse;
        await options.onPreparedCompaction?.(structuredClone(candidate));
        oldPostCompact = true;
        return { newHistory: candidate.newHistory, info: candidate.info };
      },
    );
    const request = intent();
    await compression.admit(request);
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
    const old = compression;
    try {
      await reopen();
      compression.resume();
      await compression.wait();
      expect(compression.status(request.operationId)?.outcome).toBe(
        'compressed',
      );
    } finally {
      finishOld();
      await old.wait();
    }
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(oldPostCompact).toBe(false);
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      candidate.newHistory,
    );
  });
});
