/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { getManagedSessionDiagnostics } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import { MANAGED_MODEL_STATISTICS_KINDS } from '@qwen-code/qwen-code-core/managed-runtime/managed-model-statistics.js';
import type { Content } from '@google/genai';
import { llmPreparedProviderPin } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import {
  getStartupContextLength,
  markCompressedHistory,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { resolveSlimmingConfig } from '@qwen-code/qwen-code-core/services/compactionInputSlimming.js';
import { estimateContentTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { forceFlushTraces } from '@qwen-code/qwen-code-core/telemetry/sdk.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  ChatCompressionService,
  firePostCompact,
  type ChatCompressionCandidate,
} from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  parseHistoryMaintenance,
  type HistoryMaintenance,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-history-maintenance-record.js';
import {
  publishManagedMessageBody,
  readManagedMessageBody,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  createHookOutput,
  HookEventName,
  type HookInput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { loadCliConfig, type CliArgs } from './support/config/config.js';
import type { HostedModelConfigReader } from './hosted-model-config.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { getSeparatedHookSettings } from './support/config/hook-approvals.js';
import {
  applyHostedCatalogContextWindow,
  applyHostedModelPin,
  prepareHostedCatalogContextWindow,
  readExplicitSettingsContextWindow,
  resolveHostedCatalogModelConfiguration,
} from './hosted-harness-model.js';
import type { HostedAgentDefinition } from './hosted-agent-definition.js';
import {
  canProjectHostedHistoryFromCompaction,
  excludedHostedPrompts,
  filterHostedTurnHistory,
  isExcludedHostedRecord,
  normalizeHostedTurnRecords,
} from './hosted-turn-history.js';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import {
  applyHostedReasoningEffort,
  type HostedModelSelection,
} from './hosted-model-selection.js';

const debugLogger = createDebugLogger('HOSTED_CONTEXT_COMPRESSION');

export interface HostedCompressionIntent {
  operationId: string;
  expectedCompactionRevision: number;
  modelSelection?: HostedModelSelection;
}

interface CompressionRequest extends HostedCompressionIntent {
  version: 1 | 2;
  historyCutSequence: number;
  providerPin: string;
  policyPin: string;
  instructions: string;
  history: Content[];
  completedToolCallIds: string[];
  historyPromptIds: Array<string | null>;
  contextPrefixLength: number;
}

interface PersistedCandidate extends ChatCompressionCandidate {
  promptIds: Array<string | null>;
  contextPrefixLength: number;
}

interface CompressionOptions {
  session: ManagedSession;
  cwd: string;
  agentDefinition?: HostedAgentDefinition;
  modelConfig?: HostedModelConfigReader;
  instructions: () => Promise<string>;
  busy: () => boolean;
  hasPendingHooks: () => boolean;
  fireHook?: (
    event: HookEventName,
    operationId: string,
    fields: HookInput,
  ) => Promise<unknown>;
  /** A route-driven compaction is fresh context too: the loop resolver must
   * re-deliver the full guidance on the next fire, not a dangling reminder. */
  onCompactionCommitted?: () => void;
}

export interface HostedCompressionStatus {
  operationId: string;
  status: 'pending' | 'running' | 'recovery_blocked' | 'completed' | 'failed';
  outcome?: 'compressed' | 'noop';
  compactionRevision: number;
  failureCode?: string;
  apiErrorDetail?: string;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class HostedCompressionRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export class HostedContextCompression {
  private admitting = false;
  private running?: Promise<void>;

  constructor(private readonly options: CompressionOptions) {}

  get busy(): boolean {
    return (
      this.admitting ||
      !!this.options.session.authority.activeHistoryMaintenance
    );
  }

  get revision(): number {
    const authority = this.options.session.authority;
    return (
      authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .findLast((event) => event.kind === 'context.compacted')?.sequence ?? 0
    );
  }

  private record(operationId: string): HistoryMaintenance | undefined {
    const saved = this.options.session.authority.extensionRecord(
      'history_maintenance',
      operationId,
    );
    return saved ? parseHistoryMaintenance(saved.record) : undefined;
  }

  status(operationId: string): HostedCompressionStatus | undefined {
    const record = this.record(operationId);
    if (!record) return undefined;
    return {
      operationId,
      status:
        record.phase === 'settled'
          ? record.outcome === 'failed'
            ? 'failed'
            : 'completed'
          : record.run.state === 'recovery_blocked'
            ? 'recovery_blocked'
            : record.phase === 'admitted'
              ? 'pending'
              : 'running',
      ...(record.outcome === 'compressed' || record.outcome === 'noop'
        ? { outcome: record.outcome }
        : {}),
      compactionRevision:
        record.compactionRevision ?? record.expectedCompactionRevision,
      ...(record.failureCode ? { failureCode: record.failureCode } : {}),
      ...(record.schemaVersion === 3 && record.apiErrorDetail
        ? { apiErrorDetail: record.apiErrorDetail }
        : {}),
    };
  }

  private async read<T>(ref: ManagedSessionDurableRef): Promise<T> {
    return JSON.parse(
      (
        await readManagedMessageBody(
          (part) => this.options.session.resources.read(part),
          ref,
        )
      ).toString('utf8'),
    ) as T;
  }

  private publish(value: unknown): Promise<ManagedSessionDurableRef> {
    return publishManagedMessageBody(
      this.options.session.resources,
      Buffer.from(JSON.stringify(value)),
    );
  }

  async admit(
    intent: HostedCompressionIntent,
  ): Promise<HostedCompressionStatus> {
    const previous = this.record(intent.operationId);
    if (previous) {
      const saved = await this.read<CompressionRequest>(previous.requestRef);
      if (
        saved.expectedCompactionRevision !==
          intent.expectedCompactionRevision ||
        JSON.stringify(saved.modelSelection) !==
          JSON.stringify(intent.modelSelection)
      )
        throw new HostedCompressionRefusal('idempotency_conflict');
      this.resume();
      return this.status(intent.operationId)!;
    }
    if (this.busy || this.options.busy())
      throw new HostedCompressionRefusal('session_context_busy');
    if (this.revision !== intent.expectedCompactionRevision)
      throw new HostedCompressionRefusal('compaction_revision_conflict');
    this.admitting = true;
    let committing = false;
    try {
      const session = this.options.session;
      const historyCutSequence = session.authority.committedSequence;
      const cutEvents = session.authority.eventsInSequenceRange(
        1,
        historyCutSequence,
      );
      const settled = new Set(
        cutEvents
          .filter((event) => event.kind === 'turn.settled')
          .map((event) => event.payload['turnId']),
      );
      const projected = await session.sink.projectModelRecords(
        historyCutSequence,
        {
          fromLastCompaction: (summary, compactionSequence) =>
            canProjectHostedHistoryFromCompaction(
              cutEvents,
              summary,
              compactionSequence,
            ),
        },
      );
      const unanswered = excludedHostedPrompts(cutEvents, projected);
      const records = normalizeHostedTurnRecords(projected, unanswered);
      const history = buildSessionHistoryFromConversation({
        messages: records.filter(
          (entry) =>
            entry.subtype === 'chat_compression' ||
            ((entry.type === 'system' || settled.has(entry.daemonPromptId)) &&
              !isExcludedHostedRecord(entry, unanswered)),
        ),
      });
      history.apiHistory = filterHostedTurnHistory(
        history.apiHistory,
        unanswered,
      );
      const instructions = await this.options.instructions();
      const config = await this.createConfig(intent, instructions).catch(() => {
        throw new HostedCompressionRefusal(
          'context_compression_configuration_unavailable',
        );
      });
      let requestRef: ManagedSessionDurableRef;
      try {
        requestRef = await this.publish({
          ...intent,
          version: 2,
          historyCutSequence,
          instructions,
          providerPin: llmPreparedProviderPin(
            config.getContentGeneratorConfig(),
          ),
          policyPin: this.policyPin(config, true),
          history: history.apiHistory,
          historyPromptIds: history.apiHistory.map(
            (entry) => getApiHistoryPromptId(entry) ?? null,
          ),
          contextPrefixLength: getStartupContextLength(history.apiHistory, {
            includeCompressed: true,
          }),
          completedToolCallIds: [...(history.completedToolCallIds ?? [])],
        } satisfies CompressionRequest);
      } finally {
        await config.shutdown({
          shutdownTelemetry: false,
          strictResourceCleanup: true,
        });
      }
      if (this.options.busy())
        throw new HostedCompressionRefusal('session_context_busy');
      const record: HistoryMaintenance = {
        schemaVersion: 3 as const,
        modelStatsRef: null,
        apiErrorDetail: null,
        kind: 'context_compression',
        operationId: intent.operationId,
        expectedCompactionRevision: intent.expectedCompactionRevision,
        historyCutSequence,
        requestRef,
        phase: 'admitted',
        attempt: 0,
        candidateRef: null,
        outcome: null,
        failureCode: null,
        compactionRevision: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: null,
          executionCallId: null,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: null,
          runtime: null,
          delivery: null,
        },
      };
      committing = true;
      await this.commit(record);
      this.resume();
      return this.status(intent.operationId)!;
    } catch (cause) {
      if (!committing && !(cause instanceof HostedCompressionRefusal))
        throw new HostedCompressionRefusal(
          'context_compression_preparation_failed',
        );
      throw cause;
    } finally {
      this.admitting = false;
    }
  }

  resume(): void {
    if (this.running || this.options.session.authority.writesStopped) return;
    const current = this.options.session.authority.activeHistoryMaintenance;
    if (!current) return;
    this.running = this.execute(current)
      .catch((cause: unknown) => {
        debugLogger.debug('Context compression needs durable recovery', cause);
      })
      .finally(() => {
        this.running = undefined;
      });
  }

  async wait(): Promise<void> {
    await this.running;
  }

  private policyPin(
    config: Awaited<ReturnType<typeof loadCliConfig>>,
    includeContextWindow = true,
  ): string {
    return digest({
      compression: config.getChatCompression(),
      compactionModel: config.getCompactionModel(),
      fastModel: config.getFastModel(),
      ...(includeContextWindow
        ? {
            contextWindowSize:
              config.getContentGeneratorConfig()?.contextWindowSize,
          }
        : {}),
      models: config
        .getAllConfiguredModels()
        .map(({ id, authType, registryBaseUrl }) => ({
          id,
          authType,
          registryBaseUrl,
        })),
    });
  }

  private async createConfig(
    intent: HostedCompressionIntent,
    instructions: string,
  ) {
    const settings = loadSettings(this.options.cwd, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    });
    const argv = {
      acp: true,
      safeMode: true,
      chatRecording: false,
      sessionIdGenerated: true,
      sessionId:
        this.options.session.authority.sessionHeader.sessionKey.sessionId,
    } as CliArgs;
    const sessionModelConfig = await this.options.modelConfig?.();
    if (
      sessionModelConfig &&
      intent.modelSelection &&
      sessionModelConfig.model !== intent.modelSelection.modelId
    ) {
      throw new Error('Session model configuration conflicts.');
    }
    const catalogModelConfig = !sessionModelConfig
      ? resolveHostedCatalogModelConfiguration(
          settings.merged,
          intent.modelSelection,
        )
      : undefined;
    const effectiveModelConfig = sessionModelConfig ?? catalogModelConfig;
    const config = await loadCliConfig(
      settings.merged,
      argv,
      this.options.cwd,
      undefined,
      getSeparatedHookSettings(settings),
      undefined,
      undefined,
      undefined,
      true,
      {
        toolInvocationGuard: () => ({ allowed: false }),
        lspDisabled: true,
        ...(effectiveModelConfig
          ? { modelConfiguration: effectiveModelConfig }
          : {}),
      },
    );
    try {
      if (!effectiveModelConfig)
        await applyHostedModelPin(
          config,
          intent.modelSelection
            ? { id: intent.modelSelection.modelId }
            : this.options.agentDefinition?.model,
          {
            excludeAccountAuthTypes: Boolean(
              intent.modelSelection?.hostCatalog,
            ),
          },
        );
      const effectiveCatalogWindow = !effectiveModelConfig
        ? prepareHostedCatalogContextWindow(
            config,
            intent.modelSelection?.contextWindowSize,
            readExplicitSettingsContextWindow(settings.merged),
          )
        : undefined;
      config.setUserMemory(instructions);
      await config.initialize({
        skipHooks: true,
        skipMcpDiscovery: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        lenientToolWarmup: true,
        ...(this.options.fireHook
          ? {
              managedHookDispatcher: {
                hasHooksForEvent: (event) =>
                  event === HookEventName.PreCompact ||
                  event === HookEventName.PostCompact,
                execute: async (event, fields) => {
                  const result = await this.options.fireHook!(
                    event,
                    intent.operationId,
                    fields,
                  );
                  const output = result
                    ? createHookOutput(event, result)
                    : undefined;
                  return {
                    success: true,
                    allOutputs: output ? [output] : [],
                    errors: [],
                    totalDuration: 0,
                    finalOutput: output,
                  };
                },
              },
            }
          : {}),
      });
      config.setUserMemory(instructions);
      const authType = config.getModelsConfig().getCurrentAuthType();
      if (!authType)
        throw new Error('Hosted compression authentication is unavailable.');
      await config.refreshAuth(authType, true);
      applyHostedCatalogContextWindow(config, effectiveCatalogWindow);
      const requestedReasoningEffort = sessionModelConfig
        ? sessionModelConfig.reasoning
          ? sessionModelConfig.reasoning.effort
          : undefined
        : intent.modelSelection?.reasoningEffort;
      applyHostedReasoningEffort(
        config,
        requestedReasoningEffort,
        sessionModelConfig ? undefined : intent.modelSelection,
      );
      return config;
    } catch (cause) {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
      throw cause;
    }
  }

  private async commit(
    record: HistoryMaintenance,
    compaction?: {
      summaryRef: ManagedSessionDurableRef;
      compactionId: string;
      fromSequence: number;
      toSequence: number;
      replacedMessageIds: string[];
    },
  ): Promise<void> {
    const session = this.options.session;
    const diagnostics = getManagedSessionDiagnostics(session.authority);
    const commit = () => this.commitOwned(record, compaction);
    return diagnostics ? diagnostics.serialCommit(commit) : commit();
  }

  private async commitOwned(
    record: HistoryMaintenance,
    compaction?: {
      summaryRef: ManagedSessionDurableRef;
      compactionId: string;
      fromSequence: number;
      toSequence: number;
      replacedMessageIds: string[];
    },
  ): Promise<void> {
    const session = this.options.session;
    const diagnostics = getManagedSessionDiagnostics(session.authority);
    if (
      record.schemaVersion !== 1 &&
      record.modelStatsRef === null &&
      (record.phase === 'candidate' ||
        record.phase === 'settled' ||
        record.run.state === 'recovery_blocked') &&
      diagnostics
    ) {
      record = {
        ...record,
        modelStatsRef: await diagnostics.publish(
          MANAGED_MODEL_STATISTICS_KINDS.snapshot,
        ),
      };
    }
    const revision =
      session.authority.extensionRecord(
        'history_maintenance',
        record.operationId,
      )?.revision ?? 0;
    await session.authority.commitHistoryMaintenance(
      {
        operation: 'contextCompression',
        commandId: `${record.operationId}:${revision + 1}`,
        sessionKey: session.authority.sessionHeader.sessionKey,
        contentDigest: digest(record),
      },
      { record, ...(compaction ? { compaction } : {}) },
      { class: 'harness', activation: session.activation },
    );
  }

  private async execute(initial: HistoryMaintenance): Promise<void> {
    const diagnostics =
      initial.schemaVersion !== 1
        ? getManagedSessionDiagnostics(this.options.session.authority)
        : undefined;
    const run = () => this.executeOwned(initial);
    return diagnostics ? diagnostics.run('compression', run) : run();
  }

  private async executeOwned(initial: HistoryMaintenance): Promise<void> {
    let current = initial;
    let config: Awaited<ReturnType<typeof loadCliConfig>> | undefined;
    const signal = new AbortController().signal;
    try {
      const request = await this.read<CompressionRequest>(current.requestRef);
      config = await this.createConfig(request, request.instructions);
      const policyMatches =
        request.version === 2
          ? request.policyPin === this.policyPin(config, true)
          : request.version === 1 &&
            (request.policyPin === this.policyPin(config, false) ||
              request.policyPin === this.policyPin(config, true));
      if (
        (request.version !== 1 && request.version !== 2) ||
        request.operationId !== current.operationId ||
        request.historyCutSequence !== current.historyCutSequence ||
        request.providerPin !==
          llmPreparedProviderPin(config.getContentGeneratorConfig()) ||
        !policyMatches
      )
        throw new Error('Saved compression configuration is unavailable.');
      const chat = config.getLlmClient().getChat();
      request.history.forEach((entry, index) =>
        markApiHistoryPrompt(entry, request.historyPromptIds[index]),
      );
      markCompressedHistory(request.history, request.contextPrefixLength);
      chat.setHistory(request.history, request.completedToolCallIds);
      let candidate: PersistedCandidate;
      if (current.candidateRef) {
        candidate = await this.read<PersistedCandidate>(current.candidateRef);
        await firePostCompact(config, candidate, signal);
      } else {
        current = {
          ...current,
          phase: 'generating',
          attempt: current.attempt + 1,
          run: { ...current.run, state: 'running', reason: null },
          failureCode: null,
        };
        await this.commit(current);
        const { authType, baseUrl } = config.getContentGeneratorConfig();
        const result = await new ChatCompressionService().compress(chat, {
          promptId: current.operationId,
          force: true,
          trigger: 'manual',
          config,
          consecutiveFailures: 0,
          originalTokenCount: estimateContentTokens(
            request.history,
            resolveSlimmingConfig(config.getChatCompression())
              .imageTokenEstimate,
            undefined,
            authType,
            baseUrl,
          ),
          signal,
          restoreRecentFiles: false,
          onPreparedCompaction: async (prepared) => {
            prepared.info.originalTokenCountIsEstimated = true;
            const candidateRef = await this.publish({
              ...prepared,
              promptIds: prepared.newHistory.map(
                (entry) => getApiHistoryPromptId(entry) ?? null,
              ),
              contextPrefixLength: getStartupContextLength(
                prepared.newHistory,
                { includeCompressed: true },
              ),
            } satisfies PersistedCandidate);
            current = { ...current, phase: 'candidate', candidateRef };
            await this.commit(current);
            current = this.record(current.operationId)!;
          },
        });
        if (
          result.info.compressionStatus !== CompressionStatus.COMPRESSED ||
          !result.newHistory
        ) {
          // Keep Core's growth guard intact, but settle a valid summary that
          // would grow the history as a manual no-op instead of a retryable
          // generic failure. A summary judged not smaller on the provider's
          // own numbers is the same no-op: the counts are then not on one
          // scale, so that verdict is read from the flag, not from them.
          const noop =
            result.info.compressionStatus === CompressionStatus.NOOP ||
            (result.info.compressionStatus ===
              CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT &&
              (result.info.newTokenCount > result.info.originalTokenCount ||
                result.info.summaryExceedsSummarizedHistory === true));
          await this.commit({
            ...current,
            phase: 'settled',
            outcome: noop ? 'noop' : 'failed',
            failureCode: noop ? null : 'context_compression_failed',
            ...(current.schemaVersion === 3
              ? {
                  apiErrorDetail: noop
                    ? null
                    : (result.info.apiErrorDetail ?? null),
                }
              : {}),
            compactionRevision: null,
            run: {
              ...current.run,
              state: noop ? 'settled' : 'failed',
              reason: null,
            },
          });
          return;
        }
        if (!current.candidateRef)
          throw new Error('Compression candidate was not committed.');
        candidate = await this.read<PersistedCandidate>(current.candidateRef);
      }
      const session = this.options.session;
      const uuid = randomUUID();
      const activeModel = config.getContentGeneratorConfig()?.model;
      const record = {
        ...session.authority.recordEnvelope,
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'chat_compression',
        ...(activeModel ? { model: activeModel } : {}),
        systemPayload: {
          info: candidate.info,
          compressedHistory: candidate.newHistory,
          summaryPrefixLength:
            candidate.info.summaryPrefixLength ?? candidate.newHistory.length,
          completedToolCallIds: request.completedToolCallIds,
          promptIds: candidate.promptIds,
          contextPrefixLength: candidate.contextPrefixLength,
        },
      };
      const summaryRef = await this.publish(record);
      await this.commit(
        {
          ...current,
          phase: 'settled',
          outcome: 'compressed',
          failureCode: null,
          compactionRevision: null,
          run: { ...current.run, state: 'settled', reason: null },
        },
        {
          summaryRef,
          compactionId: current.operationId,
          fromSequence: session.authority.compactedThroughSequence + 1,
          toSequence: current.historyCutSequence,
          replacedMessageIds: session.authority
            .eventsInSequenceRange(
              session.authority.compactedThroughSequence + 1,
              current.historyCutSequence,
            )
            .filter((event) => event.kind === 'message.committed')
            .map((event) => event.payload['messageId'] as string),
        },
      );
      this.options.onCompactionCommitted?.();
    } catch (cause) {
      if (this.options.session.authority.writesStopped) throw cause;
      const actual = this.record(current.operationId);
      if (actual?.phase === 'settled') return;
      current = actual ?? current;
      const blocked =
        this.options.hasPendingHooks() || current.candidateRef !== null;
      await this.commit({
        ...current,
        phase: blocked ? current.phase : 'settled',
        outcome: blocked ? null : 'failed',
        failureCode: blocked ? null : 'context_compression_failed',
        compactionRevision: null,
        run: {
          ...current.run,
          state: blocked ? 'recovery_blocked' : 'failed',
          reason: blocked ? 'handler_unavailable' : null,
        },
      });
    } finally {
      await forceFlushTraces(500).catch(() => undefined);
      await config?.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    }
  }
}
