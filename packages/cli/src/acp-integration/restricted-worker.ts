/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  AgentSideConnection,
  ndJsonStream,
  RequestError,
} from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { runWithRuntimeContentGenerator } from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import { createContentGenerator } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { subscribeModelRouteHealth } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isTurnResultRecordPayload } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  danglingInFlightPromptIds,
  isPromptLedgerTerminalRecord,
  isUndeliveredInboxPrompt,
  readPromptLedgerRecordsAsync,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  RESTRICTED_TURN_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import { notifyDaemon } from './child-protocol.js';
import { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { isReasoningSelectionSupported } from './model-configuration.js';
import { Session } from './session/Session.js';
import { runRestrictedTurn } from './session/tool-ceiling.js';

const route = z.strictObject({
  model: z.string().trim().min(1),
  contextWindowSize: z.number().int().positive(),
  apiKey: z.string().trim().min(1),
  baseUrl: z.url().refine((value) => {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    );
  }),
});

const opening = route.extend({
  cwd: z.string().refine(isAbsolute),
  runtimeBaseDir: z.string().refine(isAbsolute),
  sessionId: z.uuidv4(),
  sourceId: z.uuidv4(),
  restore: z.boolean(),
});
const turnRoute = route.extend({ modelServiceId: z.string().min(1) });

type Opening = z.infer<typeof opening>;
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid restricted history');
}

async function history(service: SessionService, input: Opening) {
  const { sessionId, cwd, sourceId } = input;
  const path = service.getSessionTranscriptPath(sessionId);
  const stat = await lstat(path);
  check(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.size <= 4 * 1024 * 1024 &&
      (await service.getMaintainableSessionLocation(sessionId)) === 'active',
  );
  const ledger = await readPromptLedgerRecordsAsync(
    service.getPromptLedgerPath(sessionId),
    { maxBytes: 1024 * 1024, strict: true },
  );
  check(!danglingInFlightPromptIds(ledger).length);
  // Keep this restore validator aligned with the daemon's cold-reconcile
  // transcript scan in packages/serve/src/inbox/session-lifecycle.ts.
  const lines = (await readFile(path, 'utf8')).split('\n');
  check(lines.pop() === '');
  let parent: string | null = null;
  let lastUuid = '';
  let trailingSourceUuid: string | null = null;
  const turns: Array<{ promptId: string; turnId: string }> = [];
  let turn: string | undefined;
  let sawCheckpoint = false;
  let phase = 'session_automatic_memory';
  for (const line of lines) {
    const row = z
      .object({
        uuid: z.uuid(),
        parentUuid: z.uuid().nullable(),
        sessionId: z.literal(sessionId),
        cwd: z.literal(cwd),
        type: z.enum(['system', 'user', 'assistant']),
        subtype: z
          .enum([
            'session_automatic_memory',
            'session_source',
            'branch_checkpoint',
            'turn_result',
          ])
          .optional(),
        promptId: z.string().optional(),
        systemPayload: z.unknown().optional(),
        message: z.unknown().optional(),
        backgroundTurn: z.never().optional(),
        goalContext: z.never().optional(),
      })
      .parse(JSON.parse(line));
    check(
      row.parentUuid === parent ||
        (trailingSourceUuid !== null && row.parentUuid === trailingSourceUuid),
    );
    check((row.type === 'system') === (row.subtype !== undefined));
    lastUuid = row.uuid;
    const kind = row.type === 'system' ? row.subtype : row.type;
    if (kind === 'session_source') {
      check(phase !== 'session_automatic_memory');
      z.strictObject({
        sourceType: z.literal('inbox-agent'),
        sourceId: z.literal(sourceId),
      }).parse(row.systemPayload);
      // Recorder re-anchors are side records while writing, but after a cold
      // restore the leaf anchor becomes the active tail for the next record.
      if (phase !== 'session_source') {
        trailingSourceUuid = row.uuid;
        continue;
      }
    }
    trailingSourceUuid = null;
    parent = row.uuid;
    if (
      kind === 'branch_checkpoint' &&
      phase === 'turn_result' &&
      !sawCheckpoint
    ) {
      sawCheckpoint = true;
      continue;
    }
    check(kind === phase);
    if (kind === 'session_automatic_memory') {
      z.strictObject({ policy: z.literal('off') }).parse(row.systemPayload);
      phase = 'session_source';
    } else if (kind === 'session_source') {
      phase = 'user';
    } else if (kind === 'user' || kind === 'assistant') {
      z.object({
        role: z.literal(kind === 'user' ? 'user' : 'model'),
        parts: z.array(z.strictObject({ text: z.string() })).length(1),
      }).parse(row.message);
      if (kind === 'user') turn = row.promptId;
      else sawCheckpoint = false;
      phase = kind === 'user' ? 'assistant' : 'turn_result';
    } else {
      check(
        turn &&
          row.promptId === turn &&
          isTurnResultRecordPayload(row.systemPayload) &&
          row.systemPayload.state === 'completed' &&
          row.systemPayload.stopReason === 'end_turn',
      );
      turns.push({
        promptId: row.systemPayload.promptId,
        turnId: turn,
      });
      sawCheckpoint = false;
      phase = 'user';
    }
  }
  check(phase === 'user');
  check(
    new Set(turns.map((entry) => entry.promptId)).size === turns.length &&
      new Set(turns.map((entry) => entry.turnId)).size === turns.length,
  );
  const allTerminals = ledger.filter(isPromptLedgerTerminalRecord);
  check(
    new Set(allTerminals.map((entry) => entry.promptId)).size ===
      allTerminals.length,
  );
  const terminals = allTerminals.filter(
    (entry) =>
      !isUndeliveredInboxPrompt(entry) &&
      !(
        entry.terminal === 'interrupted' &&
        entry.code === 'daemon_lost' &&
        entry.turnId === undefined
      ),
  );
  check(
    terminals.length === turns.length &&
      terminals.every(
        (entry, index) =>
          entry.terminal === 'completed' &&
          entry.promptId === turns[index]!.promptId &&
          entry.turnId === turns[index]!.turnId,
      ),
  );
  const projection = await service.readRestoreProjection(sessionId, {
    replay: { kind: 'none' },
  });
  check(
    projection &&
      projection.runtime.sourceReadComplete &&
      !projection.runtime.historyGaps?.length &&
      !projection.runtime.goalRecords.length &&
      !projection.runtime.backgroundNotificationTaskIds.length &&
      !projection.runtime.pendingBackgroundNotificationTaskIds?.length &&
      !projection.runtime.completedToolCallIds?.length &&
      projection.runtime.initialTurn === turns.length &&
      projection.runtime.recording.sourceId === sourceId &&
      projection.runtime.apiHistory.length === turns.length * 2 &&
      projection.runtime.recording.lastCompletedUuid === lastUuid,
  );
  return projection;
}

async function open(input: Opening, client: AgentSideConnection) {
  const {
    cwd,
    runtimeBaseDir,
    sessionId,
    sourceId,
    model,
    apiKey,
    baseUrl,
    restore,
  } = input;
  Storage.setRuntimeBaseDir(runtimeBaseDir);
  const service = new SessionService(cwd, { runtimeBaseDir });
  const config = new Config({
    sessionId,
    cwd,
    targetDir: cwd,
    debugMode: false,
    model,
    authType: AuthType.USE_OPENAI,
    generationConfig: {
      model,
      apiKey,
      baseUrl,
      contextWindowSize: input.contextWindowSize,
    },
    experimentalZedIntegration: true,
    sessionWriterLeaseEnabled: true,
    chatRecording: true,
    sessionRestoreProjectionSource: async () => {
      if (restore) return history(service, input);
      check(!(await service.findSessionIdIgnoringCase(sessionId)));
      return undefined;
    },
    safeMode: true,
    bareMode: true,
    skipStartupContext: true,
    trustedFolder: false,
    disableAllHooks: true,
    disableAllHooksLocked: true,
    mcpServers: {},
    overrideExtensions: [],
    cronEnabled: false,
    automaticMemory: 'off',
    enableManagedAutoMemory: false,
    usageStatisticsEnabled: false,
    modelCatalogRefreshEnabled: false,
    telemetry: { enabled: false },
  });
  try {
    config.setSessionSource('inbox-agent', sourceId);
    await config.initialize({
      skipLlmInitialization: true,
      skipHooks: true,
      skipFileWatching: true,
      skipMcpDiscovery: true,
      skipSkillManager: true,
      skipFileCheckpointing: true,
      skipBuiltinTools: true,
    });
    await config.refreshAuth(AuthType.USE_OPENAI, true);
    const auth = config.getContentGeneratorConfig();
    check(
      auth.baseUrl === baseUrl &&
        auth.apiKey === apiKey &&
        config.getModel() === model &&
        !config.getToolRegistry().getAllToolNames().length,
    );
    const llm = config.getLlmClient();
    await llm.initialize();
    const restored = config.getSessionRestoreRuntime();
    check(!!restored === restore);
    llm.setHistory(restored?.apiHistory ?? []);
    config.finalizeSessionRestore();
    await config.getGoalRuntimeReady();
    const empty = { settings: {}, originalSettings: {}, path: '' };
    const session = new Session(
      sessionId,
      config,
      client,
      new LoadedSettings(empty, empty, empty, empty, false, new Set()),
    );
    if (restored) session.primeTurnState(restored.initialTurn, []);
    check(session.isIdle());
    if (!restore) {
      const recorder = config.getChatRecordingService();
      check(recorder);
      await client.extMethod('inbox/authorize', { sessionId });
      await recorder.recordSessionAutomaticMemory('off');
      check(await recorder.recordSessionSource('inbox-agent', sourceId));
      await recorder.flush();
    }
    return session;
  } catch (error) {
    await config.shutdown();
    throw error;
  }
}

export async function runRestrictedWorker() {
  if (!process.connected || !process.send)
    throw new Error('Private IPC required');
  process.once('disconnect', () => process.exit(1));
  const deny = async (): Promise<never> => {
    throw RequestError.invalidParams();
  };
  let session: Session | undefined;
  let started = false;
  let busy = false;
  const connection = new AgentSideConnection(
    (client) => ({
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      authenticate: deny,
      newSession: deny,
      prompt: deny,
      cancel: deny,
      async extMethod(method, params) {
        if (busy) return deny();
        busy = true;
        try {
          if (method === 'inbox/open' && !started) {
            started = true;
            session = await open(opening.parse(params), client);
            return { sessionId: session.config.getSessionId() };
          }
          const current = session;
          if (!current || method !== RESTRICTED_TURN_METHOD) return deny();
          const { modelRoute, ...turn } = params;
          return await runRestrictedTurn(
            turn,
            current.config,
            () => current.isIdle(),
            async (request, capture) => {
              const prompt = () =>
                current.prompt(
                  request,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  capture,
                );
              const override = capture.modelOverride;
              if (!override && modelRoute === undefined) return prompt();
              const parsed = turnRoute.safeParse(modelRoute);
              if (
                !override ||
                !parsed.success ||
                parsed.data.modelServiceId !== override.modelServiceId
              ) {
                throw RequestError.invalidParams({
                  errorKind: 'model_config_invalid',
                });
              }
              const { model, apiKey, baseUrl, contextWindowSize } = parsed.data;
              const effort = override.reasoningEffort;
              if (effort && !isReasoningSelectionSupported(model, effort)) {
                throw RequestError.invalidParams({
                  errorKind: 'model_context_incompatible',
                });
              }
              const contentGeneratorConfig = {
                model,
                apiKey,
                baseUrl,
                contextWindowSize,
                authType: AuthType.USE_OPENAI,
                isolatedRoute: true,
                ...(effort ? { reasoning: { effort } } : {}),
              };
              const contentGenerator = await createContentGenerator(
                contentGeneratorConfig,
                current.config,
              );
              const unsubscribe = subscribeModelRouteHealth((event) => {
                void notifyDaemon(
                  client,
                  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
                  event,
                ).catch(() => undefined);
              });
              try {
                return await runWithRuntimeContentGenerator(
                  { contentGenerator, contentGeneratorConfig },
                  prompt,
                );
              } finally {
                unsubscribe();
              }
            },
          );
        } catch {
          throw RequestError.invalidParams(
            undefined,
            'Restricted session unavailable',
          );
        } finally {
          busy = false;
        }
      },
    }),
    ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
  await connection.closed;
  session?.dispose();
  await session?.config.shutdown();
  process.exit(0);
}
