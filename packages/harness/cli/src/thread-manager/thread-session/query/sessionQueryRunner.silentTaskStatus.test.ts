/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  AssistantMessage,
  BackgroundTaskStatusAttachment,
  Message,
  QueryEvent,
  QueryParams,
  SDKMessage,
  Terminal,
  TranscriptWriterHandle,
} from '@qwen-code/core';
import type {
  SessionQueryRunner,
  SessionQueryRunnerConfig,
} from './sessionQueryRunner.js';

const mockQuery = vi.hoisted(() =>
  vi.fn<(params: QueryParams) => AsyncGenerator<QueryEvent, Terminal>>(),
);

vi.mock('../../../../../core/src/core/agent-loop.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  query: mockQuery,
}));

let core: typeof import('@qwen-code/core');
let conversions: typeof import('../../../../../core/src/protocol/transcript/conversions.js');
let cloneUsage: typeof import('../../../../../core/src/protocol/provider/empty-usage.js').cloneUsage;
let modelResolution: typeof import('../../../../../core/src/test-utils/model-resolution.js');
let createTestTranscriptWriter: typeof import('../../../../../core/src/services/transcript/testing/fixtures.js').createTestTranscriptWriter;
let normalizeMessagesForAPI: typeof import('../../../../../core/src/protocol/provider/request-converter.js').normalizeMessagesForAPI;
let convertMessages: typeof import('../../../../../core/src/protocol/provider/request-converter.js').convertMessages;
let SessionQueryRunnerCtor: typeof SessionQueryRunner;

beforeAll(async () => {
  vi.resetModules();
  const [pkg, msgConv, usage, resolution, fixtures, converter, runner] =
    await Promise.all([
      import('@qwen-code/core'),
      import('../../../../../core/src/protocol/transcript/conversions.js'),
      import('../../../../../core/src/protocol/provider/empty-usage.js'),
      import('../../../../../core/src/test-utils/model-resolution.js'),
      import('../../../../../core/src/services/transcript/testing/fixtures.js'),
      import('../../../../../core/src/protocol/provider/request-converter.js'),
      import('./sessionQueryRunner.js'),
    ]);
  core = pkg;
  conversions = msgConv;
  cloneUsage = usage.cloneUsage;
  modelResolution = resolution;
  createTestTranscriptWriter = fixtures.createTestTranscriptWriter;
  normalizeMessagesForAPI = converter.normalizeMessagesForAPI;
  convertMessages = converter.convertMessages;
  SessionQueryRunnerCtor = runner.SessionQueryRunner;
});

const MODEL_KEY = 'test-model';
const tempDirs: string[] = [];

beforeEach(() => mockQuery.mockReset());
afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempWriter(sessionId: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-silent-status-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const { writer } = await createTestTranscriptWriter({
    filePath,
    sessionId,
    cwd: os.tmpdir(),
    entrypoint: 'sdk',
  });
  return { filePath, writer };
}

function createRunnerConfig(
  overrides: Partial<SessionQueryRunnerConfig> = {},
): SessionQueryRunnerConfig {
  const sessionId = overrides.sessionId ?? 'silent-task-status-session';
  const modelProviderManager = {
    getModel: async () => modelResolution.testProviderModel(MODEL_KEY),
    select: async () => modelResolution.testModelResolution(MODEL_KEY),
  };
  return {
    sessionId,
    promptSurface: 'sdk',
    customSystemPrompt: 'silent task status test',
    defaultModel: MODEL_KEY,
    permissionMode: 'acceptEdits',
    config: {
      storage: {
        getProjectTempDir: () => os.tmpdir(),
        getPlansDir: () => os.tmpdir(),
      },
      getSessionId: () => sessionId,
      getPermissionMode: () => 'acceptEdits',
      getModel: () => MODEL_KEY,
      getBusinessType: () => undefined,
      getBusinessModelKey: () => undefined,
      hasModelProviderManager: () => true,
      getModelProviderManager: () => modelProviderManager,
      getReasoningEffort: () => undefined,
      getCliReasoningEffort: () => undefined,
      getSkillManager: () => ({
        getModelVisibleSkills: () => [],
        activateSkill: vi.fn(),
        clearInvokedSkillsForAgent: vi.fn(),
      }),
      getToolRegistry: () => ({ hasToolEnabled: () => false }),
      getToolExecutor: () => undefined,
      ...modelResolution.testRequestConfig(),
      getSkillListingMaxDescChars: () => 80,
      getSkillListingBudgetFraction: () => 0.1,
      getSkillVisibilityOverrides: () => undefined,
      getMemoryContextManager: () => undefined,
      getGoalManager: () => undefined,
      getFileHistoryManager: () => undefined,
      noteGoalHumanInput: vi.fn(),
      isWorkflowsEnabled: () => false,
      isAsyncUserInteractionEnabled: () => false,
      getWorkflowKeywordTriggerEnabled: () => false,
      isUltracodeActive: () => false,
      isTasksEnabled: () => false,
      getSessionPersistence: () => false,
      getProjectRoot: () => os.tmpdir(),
      getTargetDir: () => os.tmpdir(),
      getWorkingDir: () => os.tmpdir(),
      onSkillChange: vi.fn().mockReturnValue(() => undefined),
      registerForkContextAccessors: vi.fn(),
      registerSessionRuntimeBinding: vi.fn(),
    } as unknown as SessionQueryRunnerConfig['config'],
    hookCoordinator: {
      fireBefore: vi.fn().mockResolvedValue(null),
      fireAfter: vi.fn().mockResolvedValue(null),
      fireStopFailure: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    },
    toolRegistryFactory: {
      create: vi.fn().mockReturnValue({ getSchema: () => [] }),
    },
    sessionStateStoreFactory: (sid, { persist }) =>
      new core.SessionStateStore({
        projectRoot: os.tmpdir(),
        sessionId: sid,
        configHomeDir: path.join(os.tmpdir(), `qwen-silent-state-${process.pid}`),
        keyProvider: { getMasterKey: async () => Buffer.alloc(32, 7) },
        persist,
      }),
    ...overrides,
  };
}

const makeText = (id: string, text: string): AssistantMessage =>
  conversions.createAssistantMessage({
    messageId: id,
    model: MODEL_KEY,
    stopReason: 'end_turn',
    blocks: [{ type: 'text', text }],
  });

const makeToolUse = (
  id: string,
  toolUseId: string,
  name: string,
): AssistantMessage =>
  conversions.createAssistantMessage({
    messageId: id,
    model: MODEL_KEY,
    stopReason: 'tool_use',
    blocks: [{ type: 'tool_use', id: toolUseId, name, input: {} }],
  });

const makeTerminal = (reason: Terminal['reason'] = 'end_turn'): Terminal => ({
  reason,
  numTurns: 1,
  usage: cloneUsage(),
  durationMs: 1,
});

const makeKilled = (
  taskId: string,
  description: string,
  kind: 'agent' | 'shell' | 'monitor' = 'agent',
): BackgroundTaskStatusAttachment =>
  new core.BackgroundTaskStatusAttachment({
    type: 'background_task_status',
    kind,
    taskId,
    description,
    status: 'killed',
  });

function getKilledTaskIds(messages: readonly Message[]): string[] {
  return messages
    .filter(
      (m): m is Extract<Message, { type: 'attachment' }> =>
        m.type === 'attachment' &&
        m.attachment.type === 'background_task_status' &&
        m.attachment['status'] === 'killed',
    )
    .map((m) =>
      m.attachment.type === 'background_task_status'
        ? String(m.attachment['taskId'])
        : '',
    );
}

async function drainSubmit(runner: SessionQueryRunner, prompt: string) {
  const frames: SDKMessage[] = [];
  for await (const f of runner.submitMessage(prompt, {
    promptSuggestions: false,
  })) {
    frames.push(f);
  }
  return frames;
}

describe('SessionQueryRunner.recordSilentBackgroundTaskStatus', () => {
  it('persists while idle without calling query and survives JSONL resume', async () => {
    const sessionId = 'idle-persist-resume';
    const { filePath, writer } = await makeTempWriter(sessionId);

    mockQuery.mockImplementationOnce(async function* () {
      const assistant = makeToolUse('msg-1', 'tu-agent-1', 'Agent');
      yield assistant;
      yield conversions.createToolResultMessage(
        [
          {
            type: 'tool_result',
            tool_use_id: 'tu-agent-1',
            content: 'Async agent launched successfully.\nagentId: agent-42',
            is_error: false,
          },
        ],
        assistant.uuid,
      );
      yield makeText('msg-2', 'Waiting for background tasks.');
      return makeTerminal();
    });

    const runner1 = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId, transcriptWriter: writer }),
    );
    try {
      await drainSubmit(runner1, 'Launch background research');
      expect(mockQuery).toHaveBeenCalledTimes(1);

      await runner1.recordSilentBackgroundTaskStatus(
        makeKilled('agent-42', 'Deep codebase analysis'),
      );
      expect(mockQuery).toHaveBeenCalledTimes(1);
    } finally {
      runner1.dispose();
      await writer.close();
    }

    const loaded = await new core.TranscriptRepository().resolveSession(
      filePath,
      { sessionId },
    );
    expect(getKilledTaskIds(loaded!.messages)).toEqual(['agent-42']);

    let capturedMessages: readonly Message[] = [];
    mockQuery.mockImplementationOnce(async function* (params) {
      capturedMessages = [...(params.messages ?? [])];
      yield makeText('msg-3', 'Understood.');
      return makeTerminal();
    });
    const runner2 = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId }),
    );
    try {
      await runner2.resume([...loaded!.messages], sessionId);
      await drainSubmit(runner2, 'Continue');
      const apiText = JSON.stringify(normalizeMessagesForAPI(capturedMessages));
      expect(apiText).toContain(
        'Background agent \\"agent-42\\" (\\"Deep codebase analysis\\") was stopped.',
      );
    } finally {
      runner2.dispose();
    }
  });

  it('serializes concurrent idle stops into a single linear transcript chain', async () => {
    const sessionId = 'idle-concurrent-linear-chain';
    const { filePath, writer } = await makeTempWriter(sessionId);

    mockQuery.mockImplementationOnce(async function* () {
      yield makeText('msg-1', 'Launched tasks.');
      return makeTerminal();
    });

    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId, transcriptWriter: writer }),
    );
    try {
      await drainSubmit(runner, 'Start tasks');
      await Promise.all([
        runner.recordSilentBackgroundTaskStatus(
          makeKilled('agent-42', 'Deep codebase analysis'),
        ),
        runner.recordSilentBackgroundTaskStatus(
          makeKilled('bshell-9', 'npm run dev', 'shell'),
        ),
      ]);
      expect(mockQuery).toHaveBeenCalledTimes(1);
    } finally {
      runner.dispose();
      await writer.close();
    }

    const loaded = await new core.TranscriptRepository().resolveSession(
      filePath,
      { sessionId },
    );
    expect(getKilledTaskIds(loaded!.messages)).toEqual(['agent-42', 'bshell-9']);
  });

  it('buffers mid-turn stops away from assistant(tool_use)/user(tool_result) pairs and flushes before result', async () => {
    const sessionId = 'mid-turn-buffer';
    const { filePath, writer } = await makeTempWriter(sessionId);

    let releaseToolResult!: () => void;
    const toolResultGate = new Promise<void>((r) => (releaseToolResult = r));
    let toolUseEmitted!: () => void;
    const toolUseReady = new Promise<void>((r) => (toolUseEmitted = r));

    mockQuery.mockImplementationOnce(async function* () {
      const assistant = makeToolUse('msg-tool', 'tu-sleep', 'Bash');
      yield assistant;
      toolUseEmitted();
      await toolResultGate;
      yield conversions.createToolResultMessage(
        [
          {
            type: 'tool_result',
            tool_use_id: 'tu-sleep',
            content: 'interrupted',
            is_error: true,
          },
        ],
        assistant.uuid,
      );
      return makeTerminal('abort');
    });

    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId, transcriptWriter: writer }),
    );
    try {
      let messagesAtResult: readonly Message[] = [];
      const turnPromise = (async () => {
        for await (const frame of runner.submitMessage('Wait', {
          promptSuggestions: false,
        })) {
          if (frame.type === 'result') {
            messagesAtResult = [...runner.getMessages()];
          }
        }
      })();

      await toolUseReady;
      await runner.recordSilentBackgroundTaskStatus(
        makeKilled('agent-mid', 'Background worker'),
      );
      expect(runner.getMessages().at(-1)?.type).toBe('assistant');

      releaseToolResult();
      await turnPromise;

      const toolUseIdx = messagesAtResult.findIndex(
        (m) => m.type === 'assistant',
      );
      const toolResultIdx = messagesAtResult.findIndex(
        (m, idx) => idx > toolUseIdx && m.type === 'user',
      );
      const attachmentIdx = messagesAtResult.findIndex(
        (m) =>
          m.type === 'attachment' &&
          m.attachment.type === 'background_task_status',
      );
      expect(toolResultIdx).toBe(toolUseIdx + 1);
      expect(attachmentIdx).toBe(toolResultIdx + 1);
    } finally {
      runner.dispose();
      await writer.close();
    }

    const loaded = await new core.TranscriptRepository().resolveSession(
      filePath,
      { sessionId },
    );
    expect(getKilledTaskIds(loaded!.messages)).toEqual(['agent-mid']);
  });

  it('drains mid-turn stops once on inter-turn without duplicating at turn end', async () => {
    const sessionId = 'mid-turn-inter-turn-drain';
    let releaseToolResult!: () => void;
    const toolResultGate = new Promise<void>((r) => (releaseToolResult = r));
    let toolUseEmitted!: () => void;
    const toolUseReady = new Promise<void>((r) => (toolUseEmitted = r));

    mockQuery.mockImplementationOnce(async function* (params) {
      const assistant = makeToolUse('msg-1', 'tu-poll', 'Bash');
      yield assistant;
      toolUseEmitted();
      await toolResultGate;
      yield conversions.createToolResultMessage(
        [
          {
            type: 'tool_result',
            tool_use_id: 'tu-poll',
            content: 'still running',
            is_error: false,
          },
        ],
        assistant.uuid,
      );
      const interTurn = await core.getAttachmentMessages(
        null,
        params.attachmentCtx!,
        [],
        null,
        { skipSkillDiscovery: true, isMainThread: true },
      );
      for (const att of interTurn) yield att;
      yield makeText('msg-2', 'Saw stopped agent.');
      return makeTerminal();
    });

    const writer = {
      recordMessages: vi.fn().mockResolvedValue('leaf-uuid'),
    } as unknown as TranscriptWriterHandle;

    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId, transcriptWriter: writer }),
    );
    try {
      const turnPromise = drainSubmit(runner, 'Poll background agent');
      await toolUseReady;
      await runner.recordSilentBackgroundTaskStatus(
        makeKilled('agent-live', 'Live worker'),
      );
      releaseToolResult();
      const frames = await turnPromise;
      expect((frames.at(-1) as { errors?: string[] })?.errors).toBeUndefined();
      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        subtype: 'success',
      });

      const msgs = runner.getMessages();
      const statusMsgs = msgs.filter(
        (m) =>
          m.type === 'attachment' &&
          m.attachment.type === 'background_task_status',
      );
      expect(statusMsgs).toHaveLength(1);
      const idx = msgs.indexOf(statusMsgs[0]!);
      const toolResultIdx = msgs.findIndex(
        (m) => m.type === 'user' && Array.isArray(m.message.content),
      );
      const replyIdx = msgs.findLastIndex((m) => m.type === 'assistant');
      expect(toolResultIdx).toBeGreaterThan(-1);
      expect(idx).toBeGreaterThan(toolResultIdx);
      expect(idx).toBeLessThan(replyIdx);
    } finally {
      runner.dispose();
    }
  });

  it('tolerates transcript writer failures when recording idle silent task statuses', async () => {
    const writer = {
      recordMessages: vi.fn().mockRejectedValueOnce(new Error('EIO')),
    } as unknown as TranscriptWriterHandle;
    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId: 'writer-eio', transcriptWriter: writer }),
    );
    try {
      await expect(
        runner.recordSilentBackgroundTaskStatus(
          makeKilled('agent-eio', 'Disk fail'),
        ),
      ).resolves.toBeUndefined();
      expect(getKilledTaskIds(runner.getMessages())).toEqual(['agent-eio']);
    } finally {
      runner.dispose();
    }
  });

  it('flushes immediately once result is yielded before the generator unwinds', async () => {
    const sessionId = 'post-result-immediate-flush';
    const { filePath, writer } = await makeTempWriter(sessionId);

    mockQuery.mockImplementationOnce(async function* () {
      yield makeText('msg-1', 'Launched shell.');
      return makeTerminal();
    });

    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId, transcriptWriter: writer }),
    );
    try {
      const gen = runner.submitMessage('Start shell', {
        promptSuggestions: false,
      });
      let sawResult = false;
      for (;;) {
        const step = await gen.next();
        if (step.done) break;
        if (step.value.type === 'result') {
          sawResult = true;
          await runner.recordSilentBackgroundTaskStatus(
            makeKilled('agent-after-result', 'Stopped right after result'),
          );
          expect(getKilledTaskIds(runner.getMessages())).toEqual([
            'agent-after-result',
          ]);
          break;
        }
      }
      expect(sawResult).toBe(true);
      await gen.return(undefined);
    } finally {
      runner.dispose();
      await writer.close();
    }

    const loaded = await new core.TranscriptRepository().resolveSession(
      filePath,
      { sessionId },
    );
    expect(getKilledTaskIds(loaded!.messages)).toEqual(['agent-after-result']);
  });

  it('defers stops during manual compressNow until after applyPostCompact and persists them to JSONL', async () => {
    const sessionId = 'manual-compact-defer';
    const { filePath, writer } = await makeTempWriter(sessionId);

    mockQuery.mockImplementationOnce(async function* () {
      yield makeText('msg-1', 'Launched shell.');
      return makeTerminal();
    });

    let releaseCompact!: () => void;
    const compactGate = new Promise<void>((r) => (releaseCompact = r));
    let compactStarted!: () => void;
    const compactStartedPromise = new Promise<void>(
      (r) => (compactStarted = r),
    );
    const compressionPipeline = {
      compress: vi.fn(async () => {
        compactStarted();
        await compactGate;
        const summary = conversions.createUserMessage('Compacted summary', {
          isCompactSummary: true,
        });
        return {
          newHistory: [summary],
          info: {
            originalTokenCount: 100,
            newTokenCount: 20,
            compressionStatus: core.CompressionStatus.COMPRESSED,
          },
        };
      }),
    } as unknown as SessionQueryRunnerConfig['compressionPipeline'];

    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({
        sessionId,
        transcriptWriter: writer,
        compressionPipeline,
      }),
    );
    try {
      await drainSubmit(runner, 'Start shell');

      const compactPromise = runner.compressNow({ force: true });
      await Promise.race([
        compactStartedPromise,
        compactPromise.then(() => {
          throw new Error(
            'compressNow resolved without calling pipeline.compress',
          );
        }),
      ]);
      await runner.recordSilentBackgroundTaskStatus(
        makeKilled('bshell-compact', 'npm run watch', 'shell'),
      );
      releaseCompact();
      await compactPromise;

      expect(getKilledTaskIds(runner.getMessages())).toEqual([
        'bshell-compact',
      ]);
    } finally {
      runner.dispose();
      await writer.close();
    }

    const loaded = await new core.TranscriptRepository().resolveSession(
      filePath,
      { sessionId },
    );
    expect(getKilledTaskIds(loaded!.messages)).toEqual(['bshell-compact']);
  });

  it('guards lastTranscriptParentUuid against stale idle flushes after replaceMessages', async () => {
    let resolveSlowWrite!: (uuid: string) => void;
    const slowWrite = new Promise<string>((r) => (resolveSlowWrite = r));
    const spyWriter = {
      recordMessages: vi
        .fn()
        .mockImplementationOnce(() => slowWrite)
        .mockResolvedValue('next-uuid'),
    } as unknown as TranscriptWriterHandle;
    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({
        sessionId: 'revision-guard',
        transcriptWriter: spyWriter,
      }),
    );
    try {
      const pendingFlush = runner.recordSilentBackgroundTaskStatus(
        makeKilled('agent-stale', 'Stale write'),
      );
      const anchor = conversions.createUserMessage('Rewound anchor');
      runner.replaceMessages([anchor]);
      resolveSlowWrite('stale-pre-rewind-uuid');
      await pendingFlush;

      await runner.recordSilentBackgroundTaskStatus(
        makeKilled('agent-fresh', 'Fresh after rewind'),
      );
      expect(vi.mocked(spyWriter.recordMessages).mock.calls[1]![1]).toBe(
        anchor.uuid,
      );
    } finally {
      runner.dispose();
    }
  });

  it('preserves stops arriving during rewindConversation and chains them onto retainedLeafUuid', async () => {
    const sessionId = 'rewind-mid-stop';
    const { filePath, writer } = await makeTempWriter(sessionId);

    mockQuery
      .mockImplementationOnce(async function* () {
        yield makeText('msg-1', 'First turn complete.');
        return makeTerminal();
      })
      .mockImplementationOnce(async function* () {
        yield makeText('msg-2', 'Second turn complete.');
        return makeTerminal();
      });

    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId, transcriptWriter: writer }),
    );
    const originalRecordActiveLeaf = writer.recordActiveLeaf.bind(writer);
    let injectedDuringRewind = false;
    vi.spyOn(writer, 'recordActiveLeaf').mockImplementation(
      async (leafUuid, options) => {
        if (!injectedDuringRewind) {
          injectedDuringRewind = true;
          await runner.recordSilentBackgroundTaskStatus(
            makeKilled('agent-rewind-race', 'Stopped during rewind'),
          );
        }
        return originalRecordActiveLeaf(leafUuid, options);
      },
    );
    let planLeafUuid: string | null = null;
    try {
      await drainSubmit(runner, 'Turn 1');
      await drainSubmit(runner, 'Turn 2');

      const userMessages = runner
        .getMessages()
        .filter((m) => m.type === 'user');
      expect(userMessages).toHaveLength(2);

      const plan = await runner.rewindConversation(userMessages[1]!.uuid);
      planLeafUuid = plan.retainedLeafUuid;
      expect(injectedDuringRewind).toBe(true);
      expect(planLeafUuid).not.toBeNull();
      expect(getKilledTaskIds(runner.getMessages())).toEqual([
        'agent-rewind-race',
      ]);
    } finally {
      runner.dispose();
      await writer.close();
    }

    const loaded = await new core.TranscriptRepository().resolveSession(
      filePath,
      { sessionId },
    );
    expect(getKilledTaskIds(loaded!.messages)).toEqual(['agent-rewind-race']);
    expect(JSON.stringify(loaded!.messages)).toContain('First turn complete.');
    expect(JSON.stringify(loaded!.messages)).not.toContain('Second turn complete.');
    const killedEntry = loaded!.chain.find(
      (entry) =>
        entry.type === 'attachment' &&
        entry.attachment.type === 'background_task_status' &&
        entry.attachment['taskId'] === 'agent-rewind-race',
    );
    expect(killedEntry?.parentUuid).toBe(planLeafUuid);
  });

  it('flushes buffered stops on submitMessage catch path and keeps API tool pairing valid', async () => {
    const sessionId = 'catch-path-unpaired-tool-use';
    const { filePath, writer } = await makeTempWriter(sessionId);

    let releaseError!: () => void;
    const errorGate = new Promise<void>((r) => (releaseError = r));
    let toolUseEmitted!: () => void;
    const toolUseReady = new Promise<void>((r) => (toolUseEmitted = r));

    mockQuery.mockImplementationOnce(async function* () {
      yield makeToolUse('msg-unpaired', 'tu-unpaired-1', 'Bash');
      toolUseEmitted();
      await errorGate;
      throw new Error('stream interrupted mid-tool');
    });

    const runner = new SessionQueryRunnerCtor(
      createRunnerConfig({ sessionId, transcriptWriter: writer }),
    );
    try {
      let messagesAtErrorResult: readonly Message[] = [];
      const frames: SDKMessage[] = [];
      const turnPromise = (async () => {
        for await (const frame of runner.submitMessage('Run failing tool', {
          promptSuggestions: false,
        })) {
          frames.push(frame);
          if (frame.type === 'result') {
            messagesAtErrorResult = [...runner.getMessages()];
          }
        }
      })();

      await toolUseReady;
      await runner.recordSilentBackgroundTaskStatus(
        makeKilled('agent-on-error', 'Stopped before stream failure'),
      );
      expect(runner.getMessages().at(-1)?.type).toBe('assistant');

      releaseError();
      await turnPromise;

      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        subtype: 'error_during_execution',
      });
      expect(getKilledTaskIds(messagesAtErrorResult)).toEqual([
        'agent-on-error',
      ]);

      // 即使尾部残留未配对的 assistant(tool_use)，经 API 规范化与配对修复后，
      // 必须先补齐 synthetic tool_result 再跟进 stopped <system-reminder>。
      const apiMessages = convertMessages(
        normalizeMessagesForAPI(runner.getMessages()),
      );
      const assistantIdx = apiMessages.findIndex((m) => m.role === 'assistant');
      expect(assistantIdx).toBeGreaterThan(-1);
      expect(apiMessages[assistantIdx + 1]).toMatchObject({
        role: 'tool',
        toolCallId: 'tu-unpaired-1',
        isError: true,
      });
      expect(apiMessages[assistantIdx + 2]?.role).toBe('user');
      expect(JSON.stringify(apiMessages[assistantIdx + 2])).toContain(
        'Background agent \\"agent-on-error\\" (\\"Stopped before stream failure\\") was stopped.',
      );
    } finally {
      runner.dispose();
      await writer.close();
    }

    const loaded = await new core.TranscriptRepository().resolveSession(
      filePath,
      { sessionId },
    );
    expect(getKilledTaskIds(loaded!.messages)).toEqual(['agent-on-error']);
  });
});
