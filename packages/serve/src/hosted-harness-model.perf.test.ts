/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LlmChat,
  llmPreparedProviderPin,
} from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type { ContentGeneratorConfig } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookCatalog } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import * as sessionApiHistory from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { HostedHookSession } from './hosted-hook-session.js';
import {
  hostedToolOutputBudget,
  runHostedHarnessTextTurn,
} from './hosted-harness-model.js';
import {
  clearHostedSettingsCacheForTesting,
  loadHostedSettings,
} from './hosted-settings-cache.js';
import {
  extractHostedFinalTokenCounts,
  resolveHostedResumeTokenCounts,
  type HostedTurnTokenCounts,
} from './hosted-turn-token-counts.js';
import { executeHostedTurn } from './hosted-harness-session/turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import type { HostedSession } from './hosted-harness-session/session-state.js';

describe('Hosted Harness per-turn performance invariants', () => {
  let root: string;
  let server: Server;
  let port: number;
  let promptTokens: number;

  beforeEach(async () => {
    clearHostedSettingsCacheForTesting();
    root = await mkdtemp(path.join(tmpdir(), 'hosted-harness-perf-'));
    promptTokens = 1234;
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString('utf8'))
        : {};
      const callTool =
        body.tools?.length > 0 &&
        !body.messages.some(({ role }: { role: string }) => role === 'tool');
      for (const [delta, finishReason] of [
        [
          callTool
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'perf-call',
                    type: 'function',
                    function: { name: 'perf_tool', arguments: '{}' },
                  },
                ],
              }
            : { role: 'assistant', content: 'PERF_OK' },
          null,
        ],
        [{}, callTool ? 'tool_calls' : 'stop'],
      ]) {
        res.write(
          `data: ${JSON.stringify({
            id: 'perf-fixture',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'perf-fixture-model',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: 'perf-fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'perf-fixture-model',
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 42,
            total_tokens: promptTokens + 42,
          },
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    port = address.port;
    vi.stubEnv('QWEN_HOME', path.join(root, 'config'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
    vi.stubEnv('OPENAI_API_KEY', 'perf-fixture-key');
    vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${port}/v1`);
    vi.stubEnv('OPENAI_MODEL', 'perf-fixture-model');
    vi.stubEnv('QWEN_MODEL', 'perf-fixture-model');
    await mkdir(path.join(root, 'config'), { recursive: true });
    await writeFile(
      path.join(root, 'config', 'settings.json'),
      JSON.stringify({
        $version: 4,
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'perf-fixture-model' },
        telemetry: { enabled: false },
        tools: { toolOutputBatchBudget: 42_000 },
        modelProviders: {
          openai: [
            {
              id: 'perf-fixture-model',
              envKey: 'OPENAI_API_KEY',
              baseUrl: `http://127.0.0.1:${port}/v1`,
              generationConfig: { contextWindowSize: 65_536 },
            },
            {
              id: 'other-model',
              envKey: 'OPENAI_API_KEY',
              baseUrl: `http://127.0.0.1:${port}/v1`,
              generationConfig: { contextWindowSize: 32_768 },
            },
          ],
        },
      }),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearHostedSettingsCacheForTesting();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  function historyRecord(
    type: 'user' | 'assistant',
    text: string,
    uuid = randomUUID(),
  ): ChatRecord {
    return {
      uuid,
      parentUuid: null,
      sessionId: randomUUID(),
      timestamp: '2026-12-19T00:00:00.000Z',
      type,
      cwd: root,
      version: 'hosted-harness/1',
      message: {
        role: type === 'user' ? 'user' : 'model',
        parts: [{ text }],
      },
    };
  }

  function countHistoryClones(cloneSpy: ReturnType<typeof vi.spyOn>): number {
    return cloneSpy.mock.calls.filter(
      ([value]) =>
        Array.isArray(value) &&
        value.some(
          (entry) =>
            typeof entry === 'object' &&
            entry !== null &&
            'role' in entry &&
            'parts' in entry,
        ),
    ).length;
  }

  async function createRealHostedHookSession(
    hooksCatalog: ManagedHookCatalog['hooks'],
  ) {
    const hookRoot = path.join(root, `hooks-${randomUUID()}`);
    await mkdir(hookRoot, { recursive: true });
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: hookRoot,
      sessionKey,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: hookRoot,
      cwd: hookRoot,
      transcriptPath: path.join(hookRoot, 'session.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'perf-test',
      workerId: 'perf-worker',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'perf-test',
      },
    });
    const pin = {
      catalogId: 'deployment',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const catalog: ManagedHookCatalog = { ...pin, hooks: hooksCatalog };
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:9999', token: 'test' },
      managed,
      pin,
    );
    vi.spyOn(hooks.broker, 'warm').mockResolvedValue();
    vi.spyOn(hooks.broker, 'acquire').mockImplementation(async () => {
      hooks.broker.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
      Object.defineProperty(hooks.broker, 'acquired', {
        value: true,
        configurable: true,
      });
    });
    vi.spyOn(hooks.broker, 'authorizeLifecycle').mockResolvedValue();
    vi.spyOn(hooks.broker, 'hookControl').mockImplementation(
      async (operation) => {
        if (operation.kind === 'hook-catalog') {
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: structuredClone(catalog),
          };
        }
        if (operation.kind === 'hook-execute') {
          return {
            operationId: operation.operationId,
            state: 'settled',
            result: { success: true, outcome: 'success', duration: 1 },
          };
        }
        return {
          operationId: operation.operationId,
          state: 'settled',
        };
      },
    );
    return { managed, hooks, sessionId: sessionKey.sessionId };
  }

  it('skips local tool registration/unregistration and builds conversation history once', async () => {
    const registerFactorySpy = vi.spyOn(
      ToolRegistry.prototype,
      'registerFactory',
    );
    const unregisterToolSpy = vi.spyOn(
      ToolRegistry.prototype,
      'unregisterTool',
    );
    const ensureToolSpy = vi.spyOn(ToolRegistry.prototype, 'ensureTool');
    const buildHistorySpy = vi.spyOn(
      sessionApiHistory,
      'buildSessionHistoryFromConversation',
    );

    const history = [
      historyRecord('user', 'first prompt'),
      historyRecord('assistant', 'first reply'),
    ];
    let reportedCounts: HostedTurnTokenCounts | undefined;
    const result = await runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history,
      prompt: 'second prompt',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
      onFinalTokenCounts: (counts) => {
        reportedCounts = counts;
      },
    });

    expect(result.text).toBe('PERF_OK');
    expect(registerFactorySpy).not.toHaveBeenCalled();
    expect(unregisterToolSpy).not.toHaveBeenCalled();
    expect(ensureToolSpy).not.toHaveBeenCalled();
    expect(buildHistorySpy).toHaveBeenCalledTimes(1);
    expect(reportedCounts).toMatchObject({
      promptTokenCount: 1234,
      outputTokenCount: 42,
      isEstimated: false,
    });
  });

  it('copies the Session history only to build the request', async () => {
    const tailUuid = randomUUID();
    const history = [
      historyRecord('user', 'first prompt'),
      historyRecord('assistant', 'first reply', tailUuid),
    ];
    const copySpy = vi.spyOn(LlmChat.prototype, 'getHistoryShallow');
    const seedSpy = vi.spyOn(LlmChat.prototype, 'seedResumeTokenCounts');
    let counts: HostedTurnTokenCounts | undefined;
    const run = (
      input: Pick<
        Parameters<typeof runHostedHarnessTextTurn>[0],
        'resumeTokenCounts' | 'toolTurn'
      > = {},
    ) =>
      runHostedHarnessTextTurn({
        ...input,
        sessionId: randomUUID(),
        cwd: root,
        history,
        prompt: 'second prompt',
        promptId: randomUUID(),
        signal: AbortSignal.timeout(15_000),
        onFinalTokenCounts: (reported) => {
          counts = reported;
        },
        prepareModel: async (prepared) => {
          const stored = JSON.stringify(prepared.history);
          for (const content of prepared.request.contents)
            content.parts!.push({ text: 'added' });
          expect(stored).toContain('first prompt');
          expect(JSON.stringify(prepared.history)).toBe(stored);
          for (const content of prepared.request.contents) content.parts!.pop();
          return undefined;
        },
      });

    await run();
    expect(seedSpy).not.toHaveBeenCalled();
    await run({ resumeTokenCounts: { ...counts!, lastRecordUuid: tailUuid } });
    expect(seedSpy).toHaveBeenCalledOnce();
    const execute = vi.fn(async () => [
      {
        functionResponse: {
          id: 'perf-call',
          name: 'perf_tool',
          response: { output: 'done' },
        },
      },
    ]);
    const result = await run({
      toolTurn: {
        declarations: async () => [{ name: 'perf_tool' }],
        execute,
        consumeResults: async () => {},
      },
    });
    expect(result.text).toBe('PERF_OK');
    expect(execute).toHaveBeenCalledOnce();
    expect(copySpy).not.toHaveBeenCalled();
  });

  it('deep-clones hook history only for events present in the HostedHookSession catalog', async () => {
    const history = [
      historyRecord('user', 'first prompt'),
      historyRecord('assistant', 'first reply'),
    ];

    // (a) No HostedHookSession -> 0 history clones.
    const noHooksCloneSpy = vi.spyOn(globalThis, 'structuredClone');
    await runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history,
      prompt: 'no hooks prompt',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
    });
    expect(countHistoryClones(noHooksCloneSpy)).toBe(0);
    noHooksCloneSpy.mockRestore();

    // (b) Real HostedHookSession with empty catalog -> 0 history clones
    // (on base, SessionStart + UserPromptSubmit + Stop + MessageDisplay cloned 4 times).
    const empty = await createRealHostedHookSession([]);
    try {
      const fireSpy = vi.spyOn(empty.hooks, 'fire');
      const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
      const res = await runHostedHarnessTextTurn({
        sessionId: empty.sessionId,
        cwd: root,
        history,
        prompt: 'empty catalog prompt',
        promptId: randomUUID(),
        hooks: empty.hooks,
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.text).toBe('PERF_OK');
      expect(fireSpy).toHaveBeenCalledTimes(4);
      expect(countHistoryClones(cloneSpy)).toBe(0);
      cloneSpy.mockRestore();
    } finally {
      await empty.managed.close();
    }

    // (c) Real HostedHookSession with only a UserPromptSubmit hook -> exactly 1
    // history clone (for UserPromptSubmit), while SessionStart / Stop / MessageDisplay skip cloning.
    const single = await createRealHostedHookSession([
      {
        hookId: 'submit-only',
        eventName: HookEventName.UserPromptSubmit,
        sequential: false,
        async: false,
        failClosed: true,
        onceKey: null,
        config: { type: 'command' },
      },
    ]);
    try {
      const fireSpy = vi.spyOn(single.hooks, 'fire');
      const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
      const res = await runHostedHarnessTextTurn({
        sessionId: single.sessionId,
        cwd: root,
        history,
        prompt: 'single hook prompt',
        promptId: randomUUID(),
        hooks: single.hooks,
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.text).toBe('PERF_OK');
      expect(fireSpy).toHaveBeenCalledTimes(4);
      expect(countHistoryClones(cloneSpy)).toBe(1);
      const userPromptCall = fireSpy.mock.calls.find(
        ([event]) => event === HookEventName.UserPromptSubmit,
      );
      expect(Array.isArray(userPromptCall?.[2]['messages'])).toBe(true);
      const stopCall = fireSpy.mock.calls.find(
        ([event]) => event === HookEventName.Stop,
      );
      expect(stopCall?.[2]['messages']).toBeUndefined();
      cloneSpy.mockRestore();
    } finally {
      await single.managed.close();
    }
  });

  it('seeds LlmChat resume token counts on Turn 2 when anchored, and skips when route or tail record changes', async () => {
    const seedSpy = vi.spyOn(LlmChat.prototype, 'seedResumeTokenCounts');
    const tailUuid = randomUUID();
    const history = [
      historyRecord('user', 'turn 1'),
      historyRecord('assistant', 'reply 1', tailUuid),
    ];

    let anchorCounts: HostedTurnTokenCounts | undefined;
    await runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history: [],
      prompt: 'turn 1',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
      onFinalTokenCounts: (counts) => {
        anchorCounts = counts;
      },
    });
    expect(anchorCounts).toBeDefined();
    expect(seedSpy).not.toHaveBeenCalled();

    // Matching tailRecord UUID + providerPin seeds LlmChat cleanly.
    await runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history,
      prompt: 'turn 2',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
      resumeTokenCounts: { ...anchorCounts!, lastRecordUuid: tailUuid },
    });
    expect(seedSpy).toHaveBeenCalledTimes(1);
    expect(seedSpy).toHaveBeenCalledWith(1234, 42, false);

    // Mismatched tailRecord UUID (e.g. compaction/rewind/different session) does NOT seed.
    seedSpy.mockClear();
    await runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history,
      prompt: 'turn 3',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
      resumeTokenCounts: {
        ...anchorCounts!,
        lastRecordUuid: randomUUID(),
      },
    });
    expect(seedSpy).not.toHaveBeenCalled();

    // Mismatched providerPin (model switch) does NOT seed.
    seedSpy.mockClear();
    await runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history,
      prompt: 'turn 4',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
      modelSelection: { modelId: 'other-model', revision: 1 },
      resumeTokenCounts: { ...anchorCounts!, lastRecordUuid: tailUuid },
    });
    expect(seedSpy).not.toHaveBeenCalled();
  });

  it('invalidates hosted settings for shell references but not escaped exec paths', async () => {
    await writeFile(
      path.join(root, 'config', 'settings.json'),
      JSON.stringify({
        $version: 4,
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command: '/opt/$$DEMO_PATH/tool',
                  args: ['$$DEMO_PATH'],
                },
                { type: 'command', command: 'echo $$SHELL_VALUE' },
              ],
            },
          ],
        },
      }),
    );
    vi.stubEnv('DEMO_PATH', 'one');
    vi.stubEnv('SHELL_VALUE', 'one');
    const first = loadHostedSettings(root);
    vi.stubEnv('DEMO_PATH', 'two');
    expect(loadHostedSettings(root)).toBe(first);
    vi.stubEnv('SHELL_VALUE', 'two');
    expect(loadHostedSettings(root)).not.toBe(first);
  });

  it('caches loadHostedSettings across intra-turn and inter-turn calls and invalidates on disk, env, and QWEN_HOME changes', async () => {
    const settingsPath = path.join(root, 'config', 'settings.json');
    const parseSpy = vi.spyOn(JSON, 'parse');

    const first = loadHostedSettings(root);
    const parsesAfterFirst = parseSpy.mock.calls.length;
    expect(parsesAfterFirst).toBeGreaterThan(0);
    expect(hostedToolOutputBudget(root)).toBe(42_000);

    const second = loadHostedSettings(root);
    expect(second).toBe(first);
    // Both hostedToolOutputBudget() and second loadHostedSettings() hit cache
    // without re-reading or re-parsing any settings JSON.
    expect(parseSpy.mock.calls.length).toBe(parsesAfterFirst);

    // Editing settings.json on disk invalidates immediately.
    await writeFile(
      settingsPath,
      JSON.stringify({
        $version: 4,
        security: { auth: { selectedType: 'openai' } },
        model: { name: '${DYNAMIC_MODEL_NAME}' },
        tools: { toolOutputBatchBudget: 99_000 },
      }),
    );
    vi.stubEnv('DYNAMIC_MODEL_NAME', 'model-v1');
    const afterDiskEdit = loadHostedSettings(root);
    expect(afterDiskEdit).not.toBe(first);
    expect(hostedToolOutputBudget(root)).toBe(99_000);
    expect(afterDiskEdit.merged.model?.name).toBe('model-v1');

    // Mutating a referenced ${VAR} in process.env invalidates immediately.
    vi.stubEnv('DYNAMIC_MODEL_NAME', 'model-v2');
    const afterEnvChange = loadHostedSettings(root);
    expect(afterEnvChange).not.toBe(afterDiskEdit);
    expect(afterEnvChange.merged.model?.name).toBe('model-v2');

    // Switching QWEN_HOME (cross-tenant / isolated test dir) invalidates immediately.
    const otherHome = path.join(root, 'other-config');
    await mkdir(otherHome, { recursive: true });
    await writeFile(
      path.join(otherHome, 'settings.json'),
      JSON.stringify({
        $version: 4,
        tools: { toolOutputBatchBudget: 12_345 },
      }),
    );
    vi.stubEnv('QWEN_HOME', otherHome);
    expect(hostedToolOutputBudget(root)).toBe(12_345);

    // Distinct cwd keys remain isolated.
    const otherCwd = path.join(root, 'other-cwd');
    await mkdir(otherCwd, { recursive: true });
    const otherCwdSettings = loadHostedSettings(otherCwd);
    expect(otherCwdSettings.workspace.path).toContain('other-cwd');
  });

  it('projects turn history in one pass inside executeHostedTurn without calling project() + projectModelRecords()', async () => {
    const runtimeBaseDir = path.join(root, 'runtime');
    const sessionId = randomUUID();
    const sessionKey = {
      tenantId: 'tenant-perf',
      workspaceId: 'ws-perf',
      sessionId,
    };
    const transcriptPath = path.join(
      runtimeBaseDir,
      'projects',
      'perf',
      'chats',
      `${sessionId}.jsonl`,
    );
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    const managed = await openManagedSession({
      runtimeBaseDir,
      sessionId,
      transcriptPath,
      sessionKey,
      cwd: root,
      version: 'hosted-harness/1',
      workerId: 'worker-perf',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await resources.publish(
          'managed-session-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-session-root-snapshot',
          Buffer.from('{}'),
        ),
        createdBy: 'daemon',
      },
    });
    try {
      const session: HostedSession = {
        streamOwner: { bootId: 'boot-1', eventEpoch: 'epoch-1' },
        managed,
        storeBaseUrl: 'http://127.0.0.1:1',
        definition: {},
        clientId: 'client-1',
        cwd: root,
        streams: new Set(),
        admissions: new Map(),
        blocked: false,
        waiters: new HostedApprovalWaiters(),
        heldRuntimeTurns: new Set(),
        childConsumption: new Set(),
        mcpRecovering: 0,
        storeDescriptor: {
          baseUrl: 'http://127.0.0.1:1',
          tenantId: 'tenant-perf',
          workspaceId: 'ws-perf',
          writerId: 'worker-perf',
          leaseDurationMs: 60_000,
        },
      };

      const projectSpy = vi.spyOn(managed.sink, 'project');
      const projectModelSpy = vi.spyOn(managed.sink, 'projectModelRecords');
      const projectTurnSpy = vi.spyOn(managed.sink, 'projectTurnRecords');

      const promptId1 = randomUUID();
      await executeHostedTurn(
        session,
        sessionId,
        root,
        promptId1,
        'hello one',
        new AbortController(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          input: {
            text: 'hello one',
            parts: [{ text: 'hello one' }],
            attachments: [],
          },
        },
      );

      expect(projectSpy).not.toHaveBeenCalled();
      expect(projectModelSpy).not.toHaveBeenCalled();
      expect(projectTurnSpy).toHaveBeenCalledTimes(1);
      expect(session.lastTurnTokenCounts).toMatchObject({
        promptTokenCount: 1234,
        outputTokenCount: 42,
        isEstimated: false,
      });

      // Second turn reuses the session's anchored token counts and still projects once.
      const seedSpy = vi.spyOn(LlmChat.prototype, 'seedResumeTokenCounts');
      projectTurnSpy.mockClear();
      const promptId2 = randomUUID();
      await executeHostedTurn(
        session,
        sessionId,
        root,
        promptId2,
        'hello two',
        new AbortController(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          input: {
            text: 'hello two',
            parts: [{ text: 'hello two' }],
            attachments: [],
          },
        },
      );
      expect(projectSpy).not.toHaveBeenCalled();
      expect(projectModelSpy).not.toHaveBeenCalled();
      expect(projectTurnSpy).toHaveBeenCalledTimes(1);
      expect(seedSpy).toHaveBeenCalledWith(1234, 42, false);

      // After a compaction commits, the next turn skips reading pre-compaction
      // message bodies while still chaining parentUuid to the last message.
      const preCompactionMessages = await managed.sink.project();
      const lastPreCompactionUuid = preCompactionMessages.at(-1)!.uuid;
      const preCompactionResourceIds = new Set(
        managed.authority
          .eventsInSequenceRange(1, managed.authority.committedSequence)
          .filter((event) => event.kind === 'message.committed')
          .map(
            (event) =>
              (event.payload['contentRef'] as { resourceId: string })
                .resourceId,
          ),
      );
      expect(preCompactionResourceIds.size).toBeGreaterThanOrEqual(4);
      await managed.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-20T00:00:00.000Z',
        type: 'system',
        subtype: 'chat_compression',
        cwd: root,
        version: 'hosted-harness/1',
        systemPayload: {
          info: {
            originalTokenCount: 2000,
            newTokenCount: 300,
            compressionStatus: 1,
          },
          compressedHistory: [
            { role: 'user', parts: [{ text: 'compacted summary' }] },
            { role: 'model', parts: [{ text: 'Understood.' }] },
          ],
          summaryPrefixLength: 2,
          promptIds: [null, null],
        },
      });
      // Reopen cold so the body cache starts empty and any pre-compaction
      // body read would hit the underlying resource store.
      await managed.close();
      const reopened = await openManagedSession({
        runtimeBaseDir,
        sessionId,
        transcriptPath,
        sessionKey,
        cwd: root,
        version: 'hosted-harness/1',
        workerId: 'worker-perf-2',
        activationLeaseDurationMs: 60_000,
      });
      try {
        session.managed = reopened;
        const readSpy = vi.spyOn(reopened.resources, 'read');
        const reopenedTurnSpy = vi.spyOn(reopened.sink, 'projectTurnRecords');
        const promptId3 = randomUUID();
        await executeHostedTurn(
          session,
          sessionId,
          root,
          promptId3,
          'hello after compaction',
          new AbortController(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            input: {
              text: 'hello after compaction',
              parts: [{ text: 'hello after compaction' }],
              attachments: [],
            },
          },
        );
        expect(reopenedTurnSpy).toHaveBeenCalledTimes(1);
        const turnProjection = await reopenedTurnSpy.mock.results[0]!.value;
        expect(turnProjection.records).toEqual([]);
        expect(turnProjection.modelRecords).toHaveLength(1);
        expect(turnProjection.modelRecords[0]?.subtype).toBe(
          'chat_compression',
        );
        const readIds = readSpy.mock.calls.map(([ref]) => ref.resourceId);
        for (const oldId of preCompactionResourceIds) {
          expect(readIds).not.toContain(oldId);
        }
        const afterCompactionUser = (await reopened.sink.project()).find(
          (entry) =>
            entry.daemonPromptId === promptId3 && entry.type === 'user',
        );
        expect(afterCompactionUser?.parentUuid).toBe(lastPreCompactionUuid);
      } finally {
        await reopened.close();
      }
    } finally {
      await managed.close();
    }
  });
});

describe('hosted-turn-token-counts unit helpers', () => {
  const cgConfig: ContentGeneratorConfig = {
    model: 'test-model',
    authType: AuthType.USE_OPENAI,
    baseUrl: 'http://127.0.0.1:9999/v1',
  };

  function makeRecord(overrides: Partial<ChatRecord>): ChatRecord {
    return {
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: 'sess-1',
      timestamp: '2026-12-19T00:00:00.000Z',
      type: 'assistant',
      cwd: '/tmp',
      version: '1',
      ...overrides,
    };
  }

  it('seeds from tail chat_compression or assistant usageMetadata, and refuses stale earlier counts', () => {
    const compressed = makeRecord({
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 1000,
          newTokenCount: 250,
          newTokenCountIsEstimated: false,
          compressionStatus: 1,
        },
        compressedHistory: [
          { role: 'user', parts: [{ text: 'summary' }] },
          { role: 'model', parts: [{ text: 'ack' }] },
        ],
      },
    });
    const turnResult = makeRecord({
      type: 'system',
      subtype: 'turn_result',
    });
    expect(
      resolveHostedResumeTokenCounts(
        [compressed, turnResult],
        cgConfig,
        undefined,
      ),
    ).toEqual({
      promptTokenCount: 250,
      outputTokenCount: 0,
      isEstimated: false,
    });

    // A later assistant record without usage invalidates the earlier compression count.
    const laterAssistant = makeRecord({ type: 'assistant' });
    expect(
      resolveHostedResumeTokenCounts(
        [compressed, laterAssistant],
        cgConfig,
        undefined,
      ),
    ).toBeUndefined();

    // A later microcompaction invalidates an earlier assistant usage count.
    const assistantWithUsage = makeRecord({
      type: 'assistant',
      usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 50 },
    });
    expect(
      resolveHostedResumeTokenCounts([assistantWithUsage], cgConfig, undefined),
    ).toEqual({
      promptTokenCount: 800,
      outputTokenCount: 50,
      isEstimated: false,
    });
    const micro = makeRecord({
      type: 'system',
      subtype: 'microcompaction',
    });
    expect(
      resolveHostedResumeTokenCounts(
        [assistantWithUsage, micro],
        cgConfig,
        undefined,
      ),
    ).toBeUndefined();

    // Resident anchor matches only when both UUID and providerPin match.
    const extracted = extractHostedFinalTokenCounts(
      { promptTokenCount: 900, candidatesTokenCount: 30 },
      cgConfig,
    );
    expect(extracted?.providerPin).toBe(llmPreparedProviderPin(cgConfig));
    expect(
      resolveHostedResumeTokenCounts([laterAssistant], cgConfig, {
        ...extracted!,
        lastRecordUuid: laterAssistant.uuid,
      }),
    ).toEqual({
      promptTokenCount: 900,
      outputTokenCount: 30,
      isEstimated: false,
    });

    // When the anchor matches the tail UUID on a different providerPin (e.g.
    // after a model or endpoint switch), do not fall back to that same
    // record's usageMetadata.
    const otherRouteConfig = {
      ...cgConfig,
      model: 'qwen-other',
    };
    expect(
      resolveHostedResumeTokenCounts([assistantWithUsage], otherRouteConfig, {
        ...extracted!,
        lastRecordUuid: assistantWithUsage.uuid,
      }),
    ).toBeUndefined();

    // Without an anchor, an assistant record from a different model is also skipped.
    const differentModelAssistant = makeRecord({
      type: 'assistant',
      model: 'qwen-old',
      usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 50 },
    });
    expect(
      resolveHostedResumeTokenCounts(
        [differentModelAssistant],
        cgConfig,
        undefined,
      ),
    ).toBeUndefined();
  });
});
