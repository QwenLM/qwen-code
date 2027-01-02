/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Turn, LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  runModelRound,
  type ModelRoundSource,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { parseAndFormatApiError } from '@qwen-code/qwen-code-core/utils/errorParsing.js';
import { getErrorStatus } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  LlmRequestPreparationError,
  llmPreparedProviderPin,
  type LlmPreparedRequest,
  type LlmPreparedRequestCallback,
} from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type { HostedModelRequest } from './hosted-model-recovery.js';
import {
  applyHostedReasoningEffort,
  applyNearestHostedReasoningEffort,
  HostedReasoningEffortUnsupportedError,
  isHostedReasoningEffortSupported,
  type HostedModelSelection,
  type HostedReasoningSelection,
} from './hosted-model-selection.js';
export {
  applyHostedReasoningEffort,
  HostedReasoningEffortUnsupportedError,
  isHostedReasoningEffortSupported,
};
import type { PublicChildModelRoute } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { captureManagedContext } from '@qwen-code/qwen-code-core/managed-runtime/managed-context-snapshot.js';

import type {
  Content,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import { classifyAction } from '@qwen-code/qwen-code-core/permissions/classifier.js';
import type { ClassifierResult } from '@qwen-code/qwen-code-core/permissions/classifier.js';
import {
  extractEarlierUserIntent,
  formatTrustedUserAnswerContent,
  MAX_TRANSCRIPT_MESSAGES,
} from '@qwen-code/qwen-code-core/permissions/classifier-transcript.js';
import {
  MAX_TRUSTED_USER_ANSWER_CALLS,
  MAX_TRUSTED_USER_ANSWER_QUESTION_CHARS,
  MAX_TRUSTED_USER_ANSWERS_TOTAL_CHARS,
  type TrustedUserAnswer,
  type TrustedUserAnswerRecord,
} from '@qwen-code/qwen-code-core/permissions/trusted-user-answers.js';
import {
  LOOP_INPUT_SOURCE,
  type HostedLoopClassifier,
} from './hosted-loop-session.js';
import { withHostedStreamingFallback } from './hosted-streaming-fallback.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { TurnToolCallCap } from '@qwen-code/qwen-code-core/services/turn-tool-call-cap.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { getActiveInteractionSpan } from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import {
  addAgentInputMessageAttributes,
  addAgentOutputMessageAttributes,
} from '@qwen-code/qwen-code-core/telemetry/detailed-span-attributes.js';
import { DEFAULT_TOOL_OUTPUT_BATCH_BUDGET } from '@qwen-code/qwen-code-core/config/config.js';
import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type {
  ChatRecord,
  ChatCompressionRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  filterHostedTurnHistory,
  normalizeHostedTurnRecords,
} from './hosted-turn-history.js';
import {
  consumedHostedToolCalls,
  countPreparedHostedToolCall,
  HostedLoopDetectedError,
} from './hosted-turn-tool-call-cap.js';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { loadCliConfig, type CliArgs } from './support/config/config.js';
import type { HostedMemorySession } from './hosted-memory-session.js';
import type { HostedModelConfigReader } from './hosted-model-config.js';
import {
  finishHostedTurnTiming,
  markHostedTurn,
  timeHostedGuidanceClaim,
} from './hosted-turn-timing.js';
import { loadHostedSettings } from './hosted-settings-cache.js';
import {
  extractHostedFinalTokenCounts,
  resolveHostedResumeTokenCounts,
  type HostedSessionTokenCountsAnchor,
  type HostedTurnTokenCounts,
} from './hosted-turn-token-counts.js';
import { getSeparatedHookSettings } from './support/config/hook-approvals.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';

import {
  HostedModelUnavailableError,
  hostInstructionsSection,
  type HostedAgentDefinition,
} from './hosted-agent-definition.js';
import {
  isManagedLocalDisambiguatedModelId,
  matchesHostedConfiguredModel,
} from './managed-local-models.js';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { MODEL_GENERATION_CONFIG_FIELDS } from '@qwen-code/qwen-code-core/models/constants.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import {
  collectProviderModelsForProtocol,
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from './support/utils/modelConfigUtils.js';

import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import type { HostedSkillCatalog } from './hosted-skill-catalog.js';
import {
  HostedHookRecoveryRequiredError,
  hostedHookOccurrenceId,
  type HostedHookSession,
  type HostedPromptHookRunner,
} from './hosted-hook-session.js';
import type { ManagedHookDispatcher } from '@qwen-code/qwen-code-core/hooks/hookEventHandler.js';
import type {
  ManagedHookModelScope,
  ManagedMainModelAttempt,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { createHostedPromptHookRunner } from './hosted-hook-model.js';
import {
  HookEventName,
  createHookOutput,
  type HookInput,
  type StopHookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  formatStopHookBlockingCapWarning,
  resolveStopHookBlockingCap,
} from '@qwen-code/qwen-code-core/hooks/stopHookCap.js';

const HOSTED_EXPLICIT_HOOK_EVENTS = new Set<string>([
  HookEventName.SessionStart,
  HookEventName.SessionEnd,
  HookEventName.SessionDelete,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.Stop,
  HookEventName.StopFailure,
  HookEventName.MessageDisplay,
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PostToolBatch,
  HookEventName.PermissionRequest,
]);

export interface HostedHarnessModelResult {
  text: string;
  parts?: Part[];
  model: string;
  outputCommitted?: boolean;
}

export const HOSTED_MODEL_API_ERROR_MESSAGES = {
  model_payment_required:
    'Model API payment required (HTTP 402). Check the provider account balance and billing before retrying.',
  model_authentication_failed:
    'Model API authentication failed (HTTP 401). Check the configured provider credentials.',
  model_access_denied:
    'Model API access denied (HTTP 403). Check the provider account and model permissions.',
  model_request_timeout: 'The model API request timed out. Try again later.',
  model_rate_limited:
    'Model API rate limit exceeded (HTTP 429). Wait and try again later.',
  model_request_rejected:
    'The model API rejected the request. Check the model configuration and input.',
  model_service_unavailable:
    'The model API service is unavailable. Try again later.',
  model_request_failed:
    'Model API request failed. Check the server logs for this session before retrying.',
} as const;

export class HostedModelApiError extends Error {
  readonly code: keyof typeof HOSTED_MODEL_API_ERROR_MESSAGES;

  constructor(error: unknown) {
    super(parseAndFormatApiError(error));
    const status = getErrorStatus(error);
    this.code =
      status === 402
        ? 'model_payment_required'
        : status === 401
          ? 'model_authentication_failed'
          : status === 403
            ? 'model_access_denied'
            : status === 408 || status === 504
              ? 'model_request_timeout'
              : status === 429
                ? 'model_rate_limited'
                : status !== undefined && status >= 500
                  ? 'model_service_unavailable'
                  : status !== undefined && status >= 400
                    ? 'model_request_rejected'
                    : 'model_request_failed';
  }
}

export class HostedModelRoundLimitError extends Error {
  constructor() {
    super('The Hosted Harness Turn reached its configured model round limit.');
  }
}

export function resolveHostedMaxRounds(
  runtimeMaxRounds: number,
  maxRounds?: number,
): number {
  const bounded =
    maxRounds !== undefined && Number.isSafeInteger(maxRounds) && maxRounds > 0
      ? maxRounds
      : undefined;
  if (bounded === undefined) return runtimeMaxRounds;
  return runtimeMaxRounds > 0 ? Math.min(runtimeMaxRounds, bounded) : bounded;
}

export class HostedImageInputUnsupportedError extends Error {
  constructor() {
    super(
      'The selected model does not support image input. Choose a model with image support or remove the image.',
    );
  }
}

export interface HostedHarnessTextDeltas {
  delta(text: string): Promise<void>;
  /** Streams model reasoning text over ephemeral ingest when supported. */
  thought?(text: string): Promise<void>;
  /** Commits text that `delta` still buffers. */
  flush(): Promise<void>;
  /**
   * Retract the current message's published deltas so a restarted attempt
   * replaces them; a no-op when nothing is published (#13319).
   */
  retract(): Promise<void>;
}

const HOST_CATALOG_GATEWAY_AUTH_TYPES = new Set<AuthType>([
  AuthType.USE_OPENAI,
  AuthType.USE_OPENAI_RESPONSES,
  AuthType.USE_ANTHROPIC,
  AuthType.USE_GEMINI,
]);

const HOST_CATALOG_ACCOUNT_AUTH_TYPES = new Set<AuthType>([
  AuthType.QWEN_OAUTH,
  AuthType.QWEN_SUBSCRIPTION,
]);

const MAX_HOSTED_TRUSTED_ANSWER_RECORD_CHARS = 8_000;

function boundHostedQuestionText(text: string): string {
  return text.length > MAX_TRUSTED_USER_ANSWER_QUESTION_CHARS
    ? `${text.slice(0, MAX_TRUSTED_USER_ANSWER_QUESTION_CHARS)}…`
    : text;
}

function extractHostedQuestionTexts(
  args: Record<string, unknown> | undefined,
): string[] {
  const questions = args?.['questions'];
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const text =
      typeof record['question'] === 'string'
        ? record['question']
        : typeof record['prompt'] === 'string'
          ? record['prompt']
          : undefined;
    return text ? [boundHostedQuestionText(text)] : [];
  });
}

function extractHostedTrustedUserAnswers(
  rawResponse: Record<string, unknown> | undefined,
  questions: readonly string[],
): TrustedUserAnswer[] {
  if (!rawResponse) return [];
  const rawAnswers = rawResponse['answers'] ?? rawResponse['userAnswers'];
  if (typeof rawAnswers === 'string') {
    return rawAnswers.trim().length > 0
      ? [{ question: questions[0] ?? '', answer: rawAnswers }]
      : [];
  }
  if (rawAnswers && typeof rawAnswers === 'object') {
    const entries = Array.isArray(rawAnswers)
      ? rawAnswers.map((entry, index) => [String(index), entry] as const)
      : Object.entries(rawAnswers as Record<string, unknown>);
    const answers: TrustedUserAnswer[] = [];
    for (const [key, entry] of entries) {
      const numericIndex = /^\d+$/.test(key) ? Number(key) : undefined;
      let answer: string | undefined;
      let question =
        numericIndex !== undefined ? (questions[numericIndex] ?? '') : '';
      if (typeof entry === 'string') {
        answer = entry;
      } else if (entry && typeof entry === 'object') {
        const record = entry as Record<string, unknown>;
        if (typeof record['question'] === 'string') {
          question = boundHostedQuestionText(record['question']);
        }
        const questionIndex = record['questionIndex'];
        if (
          typeof questionIndex === 'number' &&
          Number.isInteger(questionIndex) &&
          questions[questionIndex] !== undefined
        ) {
          question = questions[questionIndex]!;
        }
        for (const field of ['answer', 'text', 'value']) {
          if (typeof record[field] === 'string') {
            answer = record[field];
            break;
          }
        }
      }
      if (typeof answer === 'string' && answer.trim().length > 0) {
        answers.push({ question, answer });
      }
    }
    return answers;
  }
  const output = rawResponse['output'];
  if (typeof output === 'string') {
    const body = output
      .replace(/^\s*User provided the following answers:\s*/i, '')
      .trim();
    if (!body) return [];
    const answers: string[] = [];
    for (const block of body.split(/\n{2,}/)) {
      const lines = block
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const blockAnswers: string[] = [];
      for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index]!;
        const custom = /^Custom answer:\s*(.*)$/i.exec(line);
        if (custom) {
          if (custom[1]?.trim()) blockAnswers.unshift(custom[1].trim());
          continue;
        }
        const selected = /^Selected\s+[^:]+:\s*(.*)$/i.exec(line);
        if (selected) {
          if (selected[1]?.trim()) blockAnswers.unshift(selected[1].trim());
          continue;
        }
        break;
      }
      answers.push(...blockAnswers);
    }
    return answers.map((answer, index) => ({
      question: questions[index] ?? '',
      answer,
    }));
  }
  return [];
}

function createHostedTrustedAnswerRecord(
  callId: string,
  rawResponse: Record<string, unknown> | undefined,
  questions: readonly string[],
): TrustedUserAnswerRecord {
  const answers = extractHostedTrustedUserAnswers(rawResponse, questions);
  if (answers.length === 0) {
    return { callId, answers: [], omitted: true };
  }
  const record: TrustedUserAnswerRecord = { callId, answers, omitted: false };
  const chars =
    formatTrustedUserAnswerContent(record).parts?.[0]?.text?.length ?? 0;
  return chars > MAX_HOSTED_TRUSTED_ANSWER_RECORD_CHARS
    ? { callId, answers: [], omitted: true }
    : record;
}

function selectHostedTrustedAnswerCallIds(
  records: ReadonlyMap<string, TrustedUserAnswerRecord>,
): Set<string> {
  const selected = new Set<string>();
  let totalChars = 0;
  for (const [callId, record] of [...records.entries()].reverse()) {
    const chars =
      formatTrustedUserAnswerContent(record).parts?.[0]?.text?.length ?? 0;
    if (
      selected.size >= MAX_TRUSTED_USER_ANSWER_CALLS ||
      totalChars + chars > MAX_TRUSTED_USER_ANSWERS_TOTAL_CHARS
    ) {
      continue;
    }
    selected.add(callId);
    totalChars += chars;
  }
  return selected;
}

function inferUnambiguousEnvAuthType(
  env: Record<string, string | undefined>,
): AuthType | undefined {
  const candidates: AuthType[] = [];
  if (env['OPENAI_API_KEY']?.trim()) {
    const wantsResponses =
      env['OPENAI_WIRE_API']?.trim().toLowerCase() === 'responses';
    if (env['OPENAI_BASE_URL']?.trim() || wantsResponses) {
      candidates.push(
        wantsResponses ? AuthType.USE_OPENAI_RESPONSES : AuthType.USE_OPENAI,
      );
    }
  }
  if (env['ANTHROPIC_API_KEY']?.trim() && env['ANTHROPIC_BASE_URL']?.trim()) {
    candidates.push(AuthType.USE_ANTHROPIC);
  }
  if (env['GEMINI_API_KEY']?.trim()) {
    candidates.push(AuthType.USE_GEMINI);
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

function tryResolveHostedDeploymentGateway(
  settings: Settings,
):
  | (Omit<ContentGeneratorConfig, 'model'> & { authType: AuthType })
  | undefined {
  const env = process.env as Record<string, string | undefined>;
  const selectedAuthType =
    settings.security?.auth?.selectedType ??
    getAuthTypeFromEnv(env) ??
    inferUnambiguousEnvAuthType(env);
  if (
    !selectedAuthType ||
    !HOST_CATALOG_GATEWAY_AUTH_TYPES.has(selectedAuthType)
  )
    return undefined;
  let resolved = resolveCliGenerationConfig({
    argv: {},
    settings,
    selectedAuthType,
    deferReasoningEffort: true,
    env,
  });
  if (!resolved.apiKey.trim() || !resolved.baseUrl?.trim()) {
    const candidateProtocols: AuthType[] =
      selectedAuthType === AuthType.USE_OPENAI ||
      selectedAuthType === AuthType.USE_OPENAI_RESPONSES
        ? [AuthType.USE_OPENAI, AuthType.USE_OPENAI_RESPONSES]
        : [selectedAuthType];
    const providers = candidateProtocols.flatMap((protocol) =>
      collectProviderModelsForProtocol(
        settings.modelProviders,
        settings.providerProtocol,
        protocol,
      ).map((provider) => ({ protocol, provider })),
    );
    const distinctGateways = new Set(
      providers.map(
        ({ protocol, provider }) =>
          `${protocol}\0${provider.baseUrl ?? ''}\0${provider.envKey ?? ''}`,
      ),
    );
    if (providers.length > 0 && distinctGateways.size === 1) {
      resolved = resolveCliGenerationConfig({
        argv: { model: providers[0]!.provider.id },
        settings,
        selectedAuthType: providers[0]!.protocol,
        deferReasoningEffort: true,
        env,
      });
    }
  }
  const authType = resolved.authType;
  if (
    !authType ||
    !HOST_CATALOG_GATEWAY_AUTH_TYPES.has(authType) ||
    !resolved.apiKey.trim()
  ) {
    return undefined;
  }
  const topGen = settings.model?.generationConfig as
    | Partial<ContentGeneratorConfig>
    | undefined;
  const topWindow = readExplicitSettingsContextWindow(settings);
  const gateway: Omit<ContentGeneratorConfig, 'model'> & {
    authType: AuthType;
  } = {
    authType,
    apiKey: resolved.apiKey,
    ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
    ...(resolved.generationConfig.proxy
      ? { proxy: resolved.generationConfig.proxy }
      : {}),
    ...(topWindow !== undefined ? { contextWindowSize: topWindow } : {}),
    ...(resolved.generationConfig.enableOpenAILogging !== undefined
      ? { enableOpenAILogging: resolved.generationConfig.enableOpenAILogging }
      : {}),
    ...(resolved.generationConfig.openAILoggingDir !== undefined
      ? { openAILoggingDir: resolved.generationConfig.openAILoggingDir }
      : {}),
  };
  const target = gateway as Record<string, unknown>;
  const resolvedGen = resolved.generationConfig as Record<string, unknown>;
  const settingsGen = topGen as Record<string, unknown> | undefined;
  for (const field of MODEL_GENERATION_CONFIG_FIELDS) {
    if (field === 'contextWindowSize') continue;
    const value = resolvedGen[field] ?? settingsGen?.[field];
    if (value !== undefined) {
      target[field] = value;
    }
  }
  return gateway;
}

export function readExplicitSettingsContextWindow(
  settings: Settings,
): number | undefined {
  const topWindow = (
    settings.model?.generationConfig as
      | Partial<ContentGeneratorConfig>
      | undefined
  )?.contextWindowSize;
  return typeof topWindow === 'number' &&
    Number.isFinite(topWindow) &&
    topWindow > 0
    ? topWindow
    : undefined;
}

export function resolveHostedCatalogModelConfiguration(
  settings: Settings,
  modelSelection: HostedModelSelection | undefined,
  publicChildRoute?: {
    readonly modelId: string;
    readonly route: PublicChildModelRoute;
  },
): (ContentGeneratorConfig & { authType: AuthType }) | undefined {
  if (
    !modelSelection?.hostCatalog &&
    (!publicChildRoute || publicChildRoute.route.origin)
  ) {
    return undefined;
  }
  const configured = new ModelsConfig({
    modelProvidersConfig: settings.modelProviders,
    providerProtocolConfig: settings.providerProtocol,
  })
    .getAllConfiguredModels()
    .filter((entry) => !HOST_CATALOG_ACCOUNT_AUTH_TYPES.has(entry.authType));
  if (modelSelection?.hostCatalog) {
    if (isManagedLocalDisambiguatedModelId(modelSelection.modelId)) {
      throw new HostedModelUnavailableError();
    }
    const matches = configured.filter((entry) =>
      matchesHostedConfiguredModel(entry, modelSelection.modelId),
    );
    if (matches.length > 1) throw new HostedModelUnavailableError();
    if (matches.length === 1) return undefined;
    const gateway = tryResolveHostedDeploymentGateway(settings);
    if (!gateway) throw new HostedModelUnavailableError();
    const effectiveWindow =
      modelSelection.contextWindowSize !== undefined &&
      gateway.contextWindowSize !== undefined
        ? Math.min(modelSelection.contextWindowSize, gateway.contextWindowSize)
        : (modelSelection.contextWindowSize ?? gateway.contextWindowSize);
    return {
      ...gateway,
      model: modelSelection.modelId,
      ...(effectiveWindow !== undefined
        ? { contextWindowSize: effectiveWindow }
        : {}),
    };
  }
  if (publicChildRoute && !publicChildRoute.route.origin) {
    if (isManagedLocalDisambiguatedModelId(publicChildRoute.modelId)) {
      return undefined;
    }
    const matches = configured.filter(
      (entry) =>
        matchesHostedConfiguredModel(entry, publicChildRoute.modelId) &&
        entry.authType === publicChildRoute.route.authType &&
        createHash('sha256')
          .update(entry.baseUrl ?? '')
          .digest('hex') === publicChildRoute.route.endpointDigest,
    );
    if (matches.length > 0) return undefined;
    const gateway = tryResolveHostedDeploymentGateway(settings);
    if (
      gateway &&
      gateway.authType === publicChildRoute.route.authType &&
      createHash('sha256')
        .update(gateway.baseUrl ?? '')
        .digest('hex') === publicChildRoute.route.endpointDigest
    ) {
      const effectiveWindow =
        modelSelection?.contextWindowSize !== undefined &&
        gateway.contextWindowSize !== undefined
          ? Math.min(
              modelSelection.contextWindowSize,
              gateway.contextWindowSize,
            )
          : (modelSelection?.contextWindowSize ?? gateway.contextWindowSize);
      return {
        ...gateway,
        model: publicChildRoute.modelId,
        ...(effectiveWindow !== undefined
          ? { contextWindowSize: effectiveWindow }
          : {}),
      };
    }
  }
  return undefined;
}

export function prepareHostedCatalogContextWindow(
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  catalogContextWindowSize: number | undefined,
  explicitSettingsWindow?: number,
): number | undefined {
  if (catalogContextWindowSize === undefined) return undefined;
  const sources = config.getContentGeneratorConfigSources?.();
  const source = sources?.['contextWindowSize'];
  const current =
    config.getContentGeneratorConfig?.()?.contextWindowSize ??
    config.getModelsConfig?.()?.getGenerationConfig?.()?.contextWindowSize;
  const configExplicitLimit =
    typeof current === 'number' &&
    current > 0 &&
    source !== undefined &&
    source.kind !== 'computed' &&
    source.kind !== 'default'
      ? current
      : undefined;
  const explicitLimit =
    configExplicitLimit !== undefined && explicitSettingsWindow !== undefined
      ? Math.min(configExplicitLimit, explicitSettingsWindow)
      : (configExplicitLimit ?? explicitSettingsWindow);
  const effective =
    explicitLimit !== undefined
      ? Math.min(catalogContextWindowSize, explicitLimit)
      : catalogContextWindowSize;
  applyHostedCatalogContextWindow(config, effective);
  return effective;
}

export function applyHostedCatalogContextWindow(
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  effectiveContextWindowSize: number | undefined,
): void {
  if (effectiveContextWindowSize === undefined) return;
  const active = config.getContentGeneratorConfig?.();
  if (active) {
    active.contextWindowSize = effectiveContextWindowSize;
  }
  const sources = config.getContentGeneratorConfigSources?.();
  if (sources) {
    sources['contextWindowSize'] = {
      kind: 'programmatic',
      detail: 'host model catalog',
    };
  }
}

/**
 * Applies a Session's AgentDefinition model pin to a fresh per-turn config:
 * exactly one configured, non-runtime model must match, and it is switched
 * to with cached credentials. A pin that does not resolve fails the Turn
 * (the config is shut down first) instead of falling back to the default.
 * Every Turn lane a pinned Session runs — text and workflow alike — goes
 * through here.
 */
export async function applyHostedModelPin(
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  model: HostedAgentDefinition['model'] | undefined,
  options?: { excludeAccountAuthTypes?: boolean },
): Promise<void> {
  if (!model) return;
  try {
    const matches = config
      .getAllConfiguredModels()
      .filter(
        (entry) =>
          (!options?.excludeAccountAuthTypes ||
            !HOST_CATALOG_ACCOUNT_AUTH_TYPES.has(entry.authType)) &&
          matchesHostedConfiguredModel(entry, model.id),
      );
    if (matches.length !== 1) throw new HostedModelUnavailableError();
    const selected = matches[0]!;
    await config.switchModel(selected.authType, selected.id, {
      requireCachedCredentials: true,
      ...(selected.registryBaseUrl
        ? { baseUrl: selected.registryBaseUrl }
        : {}),
    });
  } catch (cause) {
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cleanupCause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Harness model cleanup failed: ${String(cleanupCause)}`,
      );
    }
    throw new HostedModelUnavailableError(cause);
  }
}

export async function applyHostedPublicChildModelPin(
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  model: { id: string } | undefined,
  route: PublicChildModelRoute,
): Promise<void> {
  try {
    const initial = config.getModelsConfig().getGenerationConfig();
    const sameDefault =
      !isManagedLocalDisambiguatedModelId(model?.id) &&
      config.getModel() === model?.id &&
      config.getModelsConfig().getCurrentAuthType() === route.authType &&
      createHash('sha256')
        .update(initial.baseUrl ?? '')
        .digest('hex') === route.endpointDigest;
    if (!sameDefault) {
      const matches = config.getAllConfiguredModels().filter(
        (entry) =>
          matchesHostedConfiguredModel(entry, model?.id) &&
          entry.authType === route.authType &&
          createHash('sha256')
            .update(entry.baseUrl ?? '')
            .digest('hex') === route.endpointDigest,
      );
      if (matches.length !== 1) throw new HostedModelUnavailableError();
      const selected = matches[0]!;
      await config.switchModel(selected.authType, selected.id, {
        requireCachedCredentials: true,
        ...(selected.registryBaseUrl
          ? { baseUrl: selected.registryBaseUrl }
          : {}),
      });
    }
  } catch (cause) {
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cleanupCause) {
      writeStderrLineSafe(
        `qwen serve: Hosted child model cleanup failed: ${String(cleanupCause)}`,
      );
    }
    throw new HostedModelUnavailableError(cause);
  }
}

export function hostedToolOutputBudget(cwd: string): number {
  return (
    loadHostedSettings(cwd).merged.tools?.toolOutputBatchBudget ??
    DEFAULT_TOOL_OUTPUT_BATCH_BUDGET
  );
}

/**
 * A fire-time classifier for loop sentinel re-review (decision 5). The
 * arm-time classifier reviewed the sentinel constant, not the resolved file
 * text, so a full (first/changed) fire is re-reviewed before it runs. Unlike
 * the arm-time review there is no active turn at delivery time, so this
 * builds a short-lived Hosted config (the same trust-pinned construction the
 * model turn uses) per fire, classifies the resolved content as a
 * `loop_wakeup` continuation, and shuts the config down. Loop fires are
 * clamped to >= 60 s, so the per-fire config cost is bounded. Fail closed: an
 * unavailable classifier reports `unavailable`, and the fire delivers a no-op
 * re-arm tick (withholding the unreviewed guidance) rather than running it;
 * only an explicit denial settles the loop dead.
 */
export function createHostedLoopFireClassifier(deps: {
  cwd: string;
  sessionId: string;
  modelConfig?: HostedModelConfigReader;
  /** The Session's definition model pin, used when there is no
   * modelConfigDigest — the same fallback the model turn resolves (R9-1). */
  model?: HostedAgentDefinition['model'];
}): HostedLoopClassifier {
  return async ({ delaySeconds, prompt, reason }) => {
    let config: Awaited<ReturnType<typeof loadCliConfig>> | undefined;
    try {
      // Wire the Session's own model, exactly as the model turn does, so the
      // re-review classifies with the model the Session actually runs rather
      // than an ambient default that may have no credentials.
      const sessionModelConfig = await deps.modelConfig?.();
      const settings = loadHostedSettings(deps.cwd);
      const argv = {
        acp: true,
        safeMode: true,
        chatRecording: false,
        sessionId: deps.sessionId,
        sessionIdGenerated: true,
      } as CliArgs;
      config = await loadCliConfig(
        settings.merged,
        argv,
        deps.cwd,
        undefined,
        getSeparatedHookSettings(settings),
        undefined,
        undefined,
        undefined,
        true,
        {
          toolInvocationGuard: () => ({ allowed: false }),
          lspDisabled: true,
          ...(sessionModelConfig
            ? { modelConfiguration: sessionModelConfig }
            : {}),
        },
      );
      // With no digest the turn falls back to the definition model pin; the
      // fire must pin the same model, not leave the ambient default (R9-1).
      if (!sessionModelConfig) await applyHostedModelPin(config, deps.model);
      // loadCliConfig only constructs the Config; the classifier's side query
      // reads config.getBaseLlmClient(), whose content generator is created
      // only by initialize()+refreshAuth() (D1). Without them every fire
      // reported unavailable and the loop never delivered guidance. Mirror the
      // model turn's trust-pinned sequence so the re-review actually runs.
      const fireAbort = new AbortController();
      await config.initialize({
        signal: fireAbort.signal,
        skipHooks: true,
        skipMcpDiscovery: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        lenientToolWarmup: true,
        skipBuiltinTools: true,
      });
      const authType = config.getModelsConfig().getCurrentAuthType();
      if (!authType) {
        throw new Error(
          'Loop fire-time classifier authentication is unavailable.',
        );
      }
      await config.refreshAuth(authType, true);
      const result = await classifyAction({
        toolName: 'loop_wakeup',
        toolParams: { delaySeconds, prompt, reason },
        messages: [{ role: 'user', parts: [{ text: prompt }] }],
        config: withHostedStreamingFallback(config),
        signal: fireAbort.signal,
      });
      return {
        allowed: !result.shouldBlock && !result.unavailable,
        reason: result.reason || null,
        // A transient outage is not a denial: the fire delivers a no-op re-arm
        // tick and the loop survives to retry, instead of settling dead.
        unavailable: result.unavailable,
      };
    } catch (cause) {
      // Fail closed without throwing into the pump's pick, but treat a
      // classifier that cannot be built as a transient outage (no-op re-arm),
      // not a permanent denial that would end the loop. Surface the cause so a
      // persistent config/auth failure is diagnosable instead of silently
      // looping on no-op ticks (N-3).
      writeStderrLineSafe(
        'qwen serve: Loop fire-time classifier unavailable for Session ' +
          deps.sessionId +
          ': ' +
          String(cause),
      );
      return {
        allowed: false,
        unavailable: true,
        reason: 'Loop fire-time classifier unavailable.',
      };
    } finally {
      await config
        ?.shutdown({ shutdownTelemetry: false })
        .catch(() => undefined);
    }
  };
}

export async function runHostedHarnessTextTurn(input: {
  sessionId: string;
  cwd: string;
  history: readonly ChatRecord[];
  excludedPromptIds?: ReadonlySet<string>;
  classifierUserText?: () => Promise<ReadonlyMap<string, string>>;
  /** Publishes this turn's permission classifier, adapted for loop arming,
   * to the Session; cleared when the turn ends. */
  setLoopClassifier?: (classify: HostedLoopClassifier | undefined) => void;
  commitCompression?: (payload: ChatCompressionRecordPayload) => Promise<void>;
  prompt: string;
  attachmentParts?: readonly Part[];
  promptId: string;
  userMessages?: {
    claim(): Promise<
      ReadonlyArray<{
        id: string;
        parts: Part[];
        text: string;
        attachments?: Part[];
      }>
    >;
    commit(id: string, parts: Part[]): Promise<void>;
    commitAssistant(parts: Part[], model: string): Promise<void>;
  };
  registerSendNow?: (trigger: (() => boolean) | undefined) => void;
  signal: AbortSignal;
  resumeFromToolResults?: readonly Part[];
  initialRound?: number;
  maxRounds?: number;
  resumeModel?: HostedModelRequest;
  committedMessageSequence?: (uuid: string) => number | undefined;
  prepareModel?: (
    prepared: LlmPreparedRequest,
    round: number,
    pendingToolResults: boolean,
    context: string | undefined,
    captureUnsupported?: boolean,
  ) => Promise<
    | import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js').ManagedSessionDurableRef
    | undefined
  >;
  hooks?: HostedHookSession;
  modelScope?: ManagedHookModelScope;
  /**
   * Runs between saved tool results and the next model request, where nothing
   * is in flight. It never returns once another Harness owns the Turn.
   */
  stepBoundary?: () => Promise<void>;
  toolTurn?: Pick<
    HostedWorkspaceToolTurn,
    'execute' | 'consumeResults' | 'declarations'
  > &
    Partial<
      Pick<
        HostedWorkspaceToolTurn,
        | 'setPromptHookRunner'
        | 'setPermissionClassifier'
        | 'resumeHookResults'
        | 'hookStopReason'
        | 'setModelRound'
        | 'setToolOutputBudget'
        | 'toolResultReference'
        | 'setTelemetryConfig'
        | 'capturesChildModelRoute'
        | 'setChildModelRoute'
        | 'setChildModelResolver'
        | 'planModeInstructions'
        | 'todoInstructions'
        | 'workerInstructions'
        | 'diagnosticMcpToolNames'
      >
    >;
  workspaceContext?: { read(): string | undefined };
  agentDefinition?: HostedAgentDefinition;
  modelSelection?: HostedModelSelection;
  modelConfig?: HostedModelConfigReader;
  memory?: Pick<HostedMemorySession, 'recall'>;
  userPrompt?: boolean;
  publicChildModelRoute?: PublicChildModelRoute;
  agentInstructions?: string;
  /** The user instructions the Session pinned; they precede the Workspace's. */
  userInstructions?: string;
  /** The text the host set for this Turn; it is the last layer. */
  hostInstructions?: string;
  extensionInstructions?: string;
  skills?: HostedSkillCatalog;
  textDeltas?: HostedHarnessTextDeltas;
  completeFinalOutput?: (
    attempt: ManagedMainModelAttempt,
    usage: unknown[],
    parts: Part[],
    model: string,
  ) => Promise<void>;
  resumeTokenCounts?: HostedSessionTokenCountsAnchor;
  onFinalTokenCounts?: (counts: HostedTurnTokenCounts) => void;
}): Promise<HostedHarnessModelResult> {
  markHostedTurn('modelSetup');
  const sessionModelConfig = await input.modelConfig?.();
  if (
    sessionModelConfig &&
    input.modelSelection &&
    sessionModelConfig.model !== input.modelSelection.modelId
  ) {
    throw new HostedModelUnavailableError();
  }
  const settings = loadHostedSettings(input.cwd);
  const candidateModelId =
    input.modelSelection?.modelId ?? input.agentDefinition?.model?.id;
  const catalogModelConfig = !sessionModelConfig
    ? resolveHostedCatalogModelConfiguration(
        settings.merged,
        input.modelSelection,
        input.publicChildModelRoute &&
          !input.publicChildModelRoute.origin &&
          candidateModelId
          ? { modelId: candidateModelId, route: input.publicChildModelRoute }
          : undefined,
      )
    : undefined;
  const effectiveModelConfig = sessionModelConfig ?? catalogModelConfig;
  // Safe mode disables locally loaded hooks, so resolve the hosted cap here.
  const stopHookBlockingCap = resolveStopHookBlockingCap(
    settings.merged.stopHookBlockingCap,
  );
  const argv = {
    acp: true,
    safeMode: true,
    chatRecording: false,
    sessionId: input.sessionId,
    // The Hosted store owns this ID, independently of local transcripts.
    sessionIdGenerated: true,
  } as CliArgs;
  // The startup context lists this Harness's cwd, never the Session's
  // Workspace. The Session's history replaces it below, but compaction within
  // the Turn would build it again and send it.
  const config = await loadCliConfig(
    {
      ...settings.merged,
      model: { ...settings.merged.model, skipStartupContext: true },
    },
    argv,
    input.cwd,
    undefined,
    getSeparatedHookSettings(settings),
    undefined,
    undefined,
    undefined,
    true,
    {
      toolInvocationGuard: () => ({ allowed: false }),
      lspDisabled: true,
      // Workspace tools come from the Turn; local ones were built only to be dropped.
      localToolsDisabled: true,
      toolOutputReferenceResolver: (entry) =>
        input.toolTurn?.toolResultReference?.(entry) ??
        Promise.resolve(undefined),
      // Text is published in windows, so it need not be read chunk by chunk.
      streamReadBatching: true,
      // No suggestion, speculation or memory extraction reads the saved copy.
      cacheSafeParamsCaptureDisabled: true,
      ...(effectiveModelConfig
        ? { modelConfiguration: effectiveModelConfig }
        : {}),
    },
  );
  markHostedTurn('configLoaded');
  const outputBudget = config.getToolOutputBatchBudget?.();
  if (outputBudget !== undefined)
    input.toolTurn?.setToolOutputBudget?.(outputBudget);
  input.toolTurn?.setTelemetryConfig?.(config);
  const model = sessionModelConfig
    ? { id: sessionModelConfig.model }
    : input.modelSelection
      ? { id: input.modelSelection.modelId }
      : input.agentDefinition?.model;
  if (input.publicChildModelRoute)
    await applyHostedPublicChildModelPin(
      config,
      input.publicChildModelRoute.origin
        ? { id: input.publicChildModelRoute.origin.modelId }
        : model,
      input.publicChildModelRoute.origin ?? input.publicChildModelRoute,
    );
  else if (!effectiveModelConfig)
    await applyHostedModelPin(config, model, {
      excludeAccountAuthTypes: Boolean(input.modelSelection?.hostCatalog),
    });
  const effectiveCatalogWindow =
    !effectiveModelConfig && !input.publicChildModelRoute?.origin
      ? prepareHostedCatalogContextWindow(
          config,
          input.modelSelection?.contextWindowSize,
          readExplicitSettingsContextWindow(settings.merged),
        )
      : undefined;
  const requestedReasoningEffort = sessionModelConfig
    ? sessionModelConfig.reasoning
      ? sessionModelConfig.reasoning.effort
      : undefined
    : input.modelSelection?.reasoningEffort;
  if (input.publicChildModelRoute?.origin) {
    // Config falls back to its own generator until authentication fills this frame.
    const view = {} as RuntimeContentGeneratorView;
    return runWithRuntimeContentGenerator(view, () =>
      runPreparedHostedHarnessTextTurn(
        input,
        config,
        model,
        stopHookBlockingCap,
        requestedReasoningEffort,
        effectiveCatalogWindow,
        view,
      ),
    );
  }
  return runPreparedHostedHarnessTextTurn(
    input,
    config,
    model,
    stopHookBlockingCap,
    requestedReasoningEffort,
    effectiveCatalogWindow,
  );
}

async function runPreparedHostedHarnessTextTurn(
  input: Parameters<typeof runHostedHarnessTextTurn>[0],
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  model: HostedAgentDefinition['model'] | undefined,
  stopHookBlockingCap: number,
  requestedReasoningEffort?: HostedReasoningSelection,
  effectiveCatalogWindow?: number,
  runtimeView?: RuntimeContentGeneratorView,
): Promise<HostedHarnessModelResult> {
  const modelRecords = normalizeHostedTurnRecords(
    input.history,
    input.excludedPromptIds,
  );
  let workerContext: string | undefined;
  let todoContext = await input.toolTurn?.todoInstructions?.();
  const hostInstructions = hostInstructionsSection(input.hostInstructions);
  const contextWithInstructions = (context: string | undefined) =>
    [
      input.agentInstructions
        ? `# Agent instructions\n\n${input.agentInstructions}`
        : undefined,
      input.extensionInstructions,
      input.skills?.instructions(),
      input.toolTurn?.planModeInstructions?.(),
      workerContext,
      todoContext,
      input.userInstructions
        ? `# User instructions\n\n${input.userInstructions}`
        : undefined,
      context,
      hostInstructions,
    ]
      .filter(Boolean)
      .join('\n\n');
  let runPromptHook: HostedPromptHookRunner | undefined;
  let modelReady = false;
  let historyReady = false;
  let pendingToolResults =
    input.resumeFromToolResults !== undefined ||
    (input.resumeModel?.pendingToolResults ?? false);
  const excludeUnanswered = (history: Content[]) =>
    filterHostedTurnHistory(history, input.excludedPromptIds);
  const baseRestored = buildSessionHistoryFromConversation({
    messages: modelRecords,
  });
  const baseHistory = excludeUnanswered(baseRestored.apiHistory);
  const initialMessages: Content[] =
    !input.resumeFromToolResults && !input.resumeModel
      ? [
          ...baseHistory,
          {
            role: 'user',
            parts: [
              ...(input.prompt ? [{ text: input.prompt }] : []),
              ...(input.attachmentParts ?? []),
            ],
          },
        ]
      : baseHistory;
  const initializationHooks: Array<{
    fields: HookInput;
    signal?: AbortSignal;
  }> = [];
  const nativeOccurrences = new Map<string, number>();
  const fire = async (
    event: HookEventName,
    occurrence: string,
    fields: Record<string, unknown>,
    signal = input.signal,
    batchSettled = false,
  ) => {
    if (!input.hooks) return undefined;
    const includeMessages = input.hooks.hasHooks?.(event) !== false;
    const result = await input.hooks.fire(
      event,
      occurrence,
      {
        ...fields,
        prompt_id: input.promptId,
        ...(includeMessages
          ? {
              messages: structuredClone(
                fields['messages'] ??
                  (historyReady
                    ? config.getLlmClient().getHistory()
                    : initialMessages),
              ),
            }
          : {}),
      },
      signal,
      runPromptHook,
      undefined,
      undefined,
      batchSettled ? { batchSettled: true } : undefined,
    );
    return result ? createHookOutput(event, result) : undefined;
  };
  const dispatcher: ManagedHookDispatcher = {
    hasHooksForEvent: (event) =>
      !HOSTED_EXPLICIT_HOOK_EVENTS.has(event) &&
      (input.hooks?.hasHooks
        ? input.hooks.hasHooks(event)
        : (input.hooks
            ?.getCatalog()
            ?.hooks.some((hook) => hook.eventName === event) ?? false)),
    async execute(event, fields, signal) {
      const empty = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      };
      if (!modelReady) {
        if (event !== HookEventName.InstructionsLoaded)
          throw new HostedHookRecoveryRequiredError();
        initializationHooks.push({ fields, signal });
        return empty;
      }
      const stableFields = { ...fields, timestamp: undefined };
      const key = createHash('sha256')
        .update(
          JSON.stringify({
            event,
            fields: { ...stableFields, messages: undefined },
            resumedAfter:
              event !== HookEventName.InstructionsLoaded &&
              input.resumeFromToolResults
                ? modelRecords.at(-1)?.uuid
                : null,
          }),
        )
        .digest('hex');
      const ordinal = nativeOccurrences.get(key) ?? 0;
      nativeOccurrences.set(key, ordinal + 1);
      const occurrenceId = `${input.promptId}:native:${key}:${ordinal}`;
      if (
        event === HookEventName.InstructionsLoaded &&
        input.hooks?.hasCompletedOccurrence(event, occurrenceId)
      )
        return empty;
      try {
        const output = await fire(
          event,
          occurrenceId,
          stableFields,
          signal,
          event === HookEventName.InstructionsLoaded,
        );
        return {
          ...empty,
          allOutputs: output ? [output] : [],
          finalOutput: output,
        };
      } catch {
        throw new HostedHookRecoveryRequiredError();
      }
    },
  };
  try {
    await input.hooks?.ensureReady(input.signal);
    // Seed instructions when memory reload is skipped; restore them after
    // initialize() when its hierarchical memory refresh replaces user memory.
    if (input.agentInstructions || input.extensionInstructions || input.skills)
      config.setUserMemory(
        contextWithInstructions(input.workspaceContext?.read()),
      );
    await config.initialize({
      signal: input.signal,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipSkillManager: true,
      skipFileCheckpointing: true,
      lenientToolWarmup: true,
      skipBuiltinTools: true,
      ...(runtimeView ? { skipLlmInitialization: true } : {}),
      ...(input.hooks ? { managedHookDispatcher: dispatcher } : {}),
    });
    markHostedTurn('configInitialized');
    const authType = config.getModelsConfig().getCurrentAuthType();
    if (!authType)
      throw new Error('Hosted Harness model authentication is unavailable.');
    if (
      input.agentInstructions ||
      input.extensionInstructions ||
      input.skills
    ) {
      config.setUserMemory(
        contextWithInstructions(input.workspaceContext?.read()),
      );
    }
    try {
      await config.refreshAuth(authType, true);
    } catch (cause) {
      if (model) throw new HostedModelUnavailableError(cause);
      throw cause;
    }
    if (
      effectiveCatalogWindow !== undefined &&
      !input.publicChildModelRoute?.origin &&
      (!input.publicChildModelRoute ||
        llmPreparedProviderPin(config.getContentGeneratorConfig()) !==
          input.publicChildModelRoute.providerPin)
    ) {
      applyHostedCatalogContextWindow(config, effectiveCatalogWindow);
    }
    markHostedTurn('authReady');
    const catalogSelection = input.modelConfig
      ? undefined
      : input.modelSelection;
    const origin = input.publicChildModelRoute?.origin;
    applyHostedReasoningEffort(
      config,
      requestedReasoningEffort,
      // The effort belongs to the origin model, whose pin is checked below.
      origin
        ? { ...catalogSelection, reasoningEfforts: [...REASONING_EFFORT_TIERS] }
        : catalogSelection,
    );
    if (origin) {
      const base = config.getContentGeneratorConfig();
      if (
        llmPreparedProviderPin(base) !== origin.providerPin &&
        // The parent leaves out a window that came from the host catalog.
        llmPreparedProviderPin({ ...base, contextWindowSize: undefined }) !==
          origin.providerPin
      )
        throw new HostedModelUnavailableError();
      const route = input.publicChildModelRoute!;
      const matches = config.getAllConfiguredModels().filter(
        (entry) =>
          matchesHostedConfiguredModel(entry, model?.id) &&
          entry.authType === route.authType &&
          createHash('sha256')
            .update(entry.baseUrl ?? '')
            .digest('hex') === route.endpointDigest,
      );
      if (matches.length !== 1) throw new HostedModelUnavailableError();
      const selected = matches[0];
      const resolved = await config
        .getBaseLlmClient()
        .resolveForModel(
          `${selected.authType}:${selected.id}${selected.registryBaseUrl ? `\0${selected.registryBaseUrl}` : ''}`,
          { failClosed: true },
        );
      // A fallback route was pinned as the parent's request used it. An agent
      // that names a model was pinned with the effort applied.
      if (
        requestedReasoningEffort !== undefined &&
        llmPreparedProviderPin(resolved.contentGeneratorConfig) !==
          route.providerPin
      )
        applyNearestHostedReasoningEffort(
          config,
          resolved.contentGeneratorConfig,
          requestedReasoningEffort,
        );
      if (
        llmPreparedProviderPin(resolved.contentGeneratorConfig) !==
        route.providerPin
      )
        throw new HostedModelUnavailableError();
      Object.assign(runtimeView!, {
        contentGenerator: resolved.contentGenerator,
        contentGeneratorConfig: resolved.contentGeneratorConfig,
      });
      await config.getLlmClient().initialize(undefined, input.signal);
    }
    if (
      input.publicChildModelRoute &&
      llmPreparedProviderPin(config.getContentGeneratorConfig()) !==
        input.publicChildModelRoute.providerPin
    ) {
      throw new HostedModelUnavailableError();
    }
    const interactionSpan = getActiveInteractionSpan(input.promptId);
    if (interactionSpan) {
      const resolvedModel = config.getModel();
      if (resolvedModel) {
        interactionSpan.setAttribute?.('qwen-code.model', resolvedModel);
      }
      const userId = config.getTelemetryUserId?.();
      if (userId) {
        interactionSpan.setAttribute?.('gen_ai.user.id', userId);
      }
      if (!input.resumeFromToolResults && !input.resumeModel && input.prompt) {
        addAgentInputMessageAttributes(config, interactionSpan, input.prompt);
      }
    }
    const captureChildRoute = async (prepared: LlmPreparedRequest) => {
      if (
        input.publicChildModelRoute &&
        prepared.providerPin !== input.publicChildModelRoute.providerPin
      )
        throw new HostedModelUnavailableError();
      if (!input.toolTurn?.capturesChildModelRoute?.()) return;
      const active = config.getContentGeneratorConfig();
      let routed: typeof active | undefined = active;
      if (prepared.providerPin !== llmPreparedProviderPin(active)) {
        routed = undefined;
        for (const selector of new Set([
          ...config.getModelFallbacks(),
          prepared.routeSelector,
        ])) {
          try {
            const candidate = (
              await config
                .getBaseLlmClient()
                .resolveForModel(selector, { failClosed: true })
            ).contentGeneratorConfig;
            if (prepared.providerPin === llmPreparedProviderPin(candidate)) {
              routed = candidate;
              break;
            }
          } catch {
            continue;
          }
        }
      }
      if (
        !routed?.authType ||
        prepared.providerPin !== llmPreparedProviderPin(routed)
      )
        throw new HostedModelUnavailableError();
      const origin = {
        modelId: config.getModel(),
        authType: active.authType!,
        endpointDigest: createHash('sha256')
          .update(active.baseUrl ?? '')
          .digest('hex'),
        // A child on another model neither receives nor uses the window that
        // the host catalog set for this one.
        providerPin: llmPreparedProviderPin(
          effectiveCatalogWindow === undefined
            ? active
            : { ...active, contextWindowSize: undefined },
        ),
      };
      input.toolTurn.setChildModelRoute?.(prepared.request.model, {
        authType: routed.authType,
        endpointDigest: createHash('sha256')
          .update(routed.baseUrl ?? '')
          .digest('hex'),
        providerPin: prepared.providerPin,
        ...(prepared.providerPin !== llmPreparedProviderPin(active)
          ? { origin }
          : {}),
      });
      input.toolTurn.setChildModelResolver?.(async (selector) => {
        const resolved = await config
          .getBaseLlmClient()
          .resolveForModel(selector, { failClosed: true });
        // The resolved config is cached for this Turn's own requests.
        const selected = { ...resolved.contentGeneratorConfig };
        if (!selected.authType) throw new HostedModelUnavailableError();
        const inherits =
          llmPreparedProviderPin(selected) === llmPreparedProviderPin(active);
        if (!inherits && requestedReasoningEffort !== undefined)
          applyNearestHostedReasoningEffort(
            config,
            selected,
            requestedReasoningEffort,
          );
        return {
          modelId: resolved.model,
          route: {
            authType: selected.authType,
            endpointDigest: createHash('sha256')
              .update(selected.baseUrl ?? '')
              .digest('hex'),
            providerPin: llmPreparedProviderPin(selected),
            ...(inherits ? {} : { origin }),
          },
        };
      });
    };
    if (
      [...initialMessages, ...(input.resumeModel?.prepared.history ?? [])].some(
        (message) =>
          message.parts?.some((part) =>
            part.inlineData?.mimeType?.startsWith('image/'),
          ),
      ) &&
      config.getEffectiveInputModalities().image !== true
    )
      throw new HostedImageInputUnsupportedError();
    if (input.agentInstructions || input.extensionInstructions || input.skills)
      await config.getLlmClient().refreshSystemInstruction();
    await input.modelScope?.bindBudget(config.getTurnBudget(), input.prompt);
    runPromptHook = input.modelScope
      ? createHostedPromptHookRunner(config, input.modelScope)
      : undefined;
    if (runPromptHook) input.toolTurn?.setPromptHookRunner?.(runPromptHook);
    modelReady = true;
    let effectivePrompt = input.prompt;
    if (input.hooks && !input.resumeFromToolResults && !input.resumeModel) {
      const startupId = `session-start:${input.sessionId}`;
      const start = input.hooks.hasCompletedOccurrence(
        HookEventName.SessionStart,
        startupId,
      )
        ? undefined
        : await fire(
            HookEventName.SessionStart,
            startupId,
            {
              source: 'startup',
            },
            input.signal,
            true,
          );
      if (start?.shouldStopExecution() || start?.isBlockingDecision())
        throw new Error('Hook blocked the model request.');
      for (const queued of initializationHooks)
        await dispatcher.execute(
          HookEventName.InstructionsLoaded,
          queued.fields,
          queued.signal,
        );
      const submit =
        input.userPrompt === false
          ? undefined
          : await fire(
              HookEventName.UserPromptSubmit,
              input.promptId,
              {
                prompt: input.prompt,
                submitted_prompt: input.prompt,
              },
              input.signal,
              true,
            );
      if (submit?.shouldStopExecution() || submit?.isBlockingDecision())
        throw new Error('Hook blocked the model request.');
      const updated = submit?.hookSpecificOutput?.['updatedPrompt'];
      effectivePrompt = typeof updated === 'string' ? updated : input.prompt;
      const context = [
        start?.getAdditionalContext(),
        submit?.getAdditionalContext(),
      ]
        .filter(Boolean)
        .join('\n');
      if (context) effectivePrompt += `\n${context}`;
    } else {
      for (const queued of initializationHooks)
        await dispatcher.execute(
          HookEventName.InstructionsLoaded,
          queued.fields,
          queued.signal,
        );
    }
    if (
      input.memory &&
      input.userPrompt &&
      !input.resumeFromToolResults &&
      !input.resumeModel
    ) {
      const memoryContext = await input.memory.recall(
        input.promptId,
        input.prompt,
        input.signal,
      );
      if (memoryContext) effectivePrompt += `\n${memoryContext}`;
    }
    // Buffer model text only when an eligible MessageDisplay Hook can suppress
    // the reply before publication (FG13f). Stop Hooks stream optimistically
    // and retract a blocked draft before continuing.
    const hasMessageDisplayHook =
      input.hooks?.hasHooks?.(HookEventName.MessageDisplay) === false
        ? false
        : (input.hooks
            ?.getCatalog()
            ?.hooks.some(
              (hook) =>
                hook.eventName === HookEventName.MessageDisplay &&
                hook.enabled !== false &&
                hook.sourceTrusted !== false &&
                (!hook.owner || hook.owner.sessionId === input.sessionId) &&
                (!hook.agentScope ||
                  (hook.owner !== undefined && hook.owner.agentId === null)),
            ) ?? false);
    const textDeltas = hasMessageDisplayHook ? undefined : input.textDeltas;
    const client = config.getLlmClient();
    const registry = config.getToolRegistry();
    const localToolNames =
      typeof registry.getAllToolNames === 'function'
        ? registry.getAllToolNames()
        : registry.getAllTools().map((tool) => tool.name);
    if (
      localToolNames.length > 0 ||
      registry.getFunctionDeclarations().length !== 0
    ) {
      await registry.warmAll();
      for (const tool of registry.getAllTools())
        registry.unregisterTool(tool.name);
      await client.setTools();
    }
    if (registry.getFunctionDeclarations().length !== 0) {
      throw new Error('Hosted Harness cannot advertise local tools.');
    }
    let originalUserText: Promise<ReadonlyMap<string, string>> | undefined;
    const classifierActions: Content[] = [];
    const permissionClassifier = async (
      call: ToolCallRequestInfo,
      signal: AbortSignal,
    ): Promise<ClassifierResult> => {
      originalUserText ??=
        input.classifierUserText?.() ??
        Promise.resolve(new Map([[input.promptId, input.prompt]]));
      let userText: ReadonlyMap<string, string>;
      try {
        userText = await originalUserText;
      } catch (cause) {
        if (signal.aborted) throw cause;
        return {
          shouldBlock: true,
          reason: '',
          unavailable: true,
          model: config.getModel(),
          stage: 'fast',
          durationMs: 0,
        };
      }
      if (!userText.has(input.promptId))
        return {
          shouldBlock: true,
          reason: '',
          unavailable: true,
          model: config.getModel(),
          stage: 'fast',
          durationMs: 0,
        };
      const historyTruncated =
        (userText as { historyTruncated?: unknown }).historyTruncated === true;
      const historyStartsAtCompaction =
        modelRecords[0]?.type === 'system' &&
        modelRecords[0]?.subtype === 'chat_compression';
      const askQuestionTextsByCallId = new Map<string, string[]>();
      const trustedAnswerRecordsByCallId = new Map<
        string,
        TrustedUserAnswerRecord
      >();
      for (const record of modelRecords) {
        if (record.type === 'assistant') {
          for (const part of record.message?.parts ?? []) {
            const call = part.functionCall;
            if (
              call?.name === ToolNames.ASK_USER_QUESTION &&
              typeof call.id === 'string'
            ) {
              askQuestionTextsByCallId.set(
                call.id,
                extractHostedQuestionTexts(
                  call.args && typeof call.args === 'object'
                    ? (call.args as Record<string, unknown>)
                    : undefined,
                ),
              );
            }
          }
        } else if (record.type === 'tool_result') {
          for (const part of record.message?.parts ?? []) {
            const reply = part.functionResponse;
            if (
              !reply ||
              reply.name !== ToolNames.ASK_USER_QUESTION ||
              typeof reply.id !== 'string'
            ) {
              continue;
            }
            const rawResponse = reply.response as
              | Record<string, unknown>
              | undefined;
            if (typeof rawResponse?.['error'] === 'string') continue;
            trustedAnswerRecordsByCallId.set(
              reply.id,
              createHostedTrustedAnswerRecord(
                reply.id,
                rawResponse,
                askQuestionTextsByCallId.get(reply.id) ?? [],
              ),
            );
          }
        }
      }
      const selectedTrustedAnswerCallIds = selectHostedTrustedAnswerCallIds(
        trustedAnswerRecordsByCallId,
      );
      const messages: Content[] = modelRecords.flatMap((record): Content[] => {
        if (
          record.type !== 'user' &&
          record.type !== 'assistant' &&
          record.type !== 'tool_result'
        )
          return [];
        if (input.excludedPromptIds?.has(record.daemonPromptId ?? ''))
          return [];
        if (record.type === 'tool_result') {
          const parts: Part[] =
            record.message?.parts?.flatMap((part): Part[] => {
              const reply = part.functionResponse;
              if (!reply || reply.name !== ToolNames.ASK_USER_QUESTION)
                return [];
              const rawResponse = reply.response as
                | Record<string, unknown>
                | undefined;
              if (typeof rawResponse?.['error'] === 'string') {
                return [
                  {
                    functionResponse: {
                      id: reply.id,
                      name: reply.name,
                      response: { error: rawResponse['error'] },
                    },
                  },
                ];
              }
              const entryParts: Part[] = [
                {
                  functionResponse: {
                    id: reply.id,
                    name: reply.name,
                    response: {},
                  },
                },
              ];
              if (typeof reply.id === 'string') {
                const answerRecord = selectedTrustedAnswerCallIds.has(reply.id)
                  ? trustedAnswerRecordsByCallId.get(reply.id)
                  : { callId: reply.id, answers: [], omitted: true };
                if (answerRecord) {
                  entryParts.push(
                    ...(formatTrustedUserAnswerContent(answerRecord).parts ??
                      []),
                  );
                }
              }
              return entryParts;
            }) ?? [];
          return parts.length ? [{ role: 'user', parts }] : [];
        }
        if (record.type === 'user') {
          if (
            record.daemonPromptId?.startsWith(`${LOOP_INPUT_SOURCE}:`) ||
            (record.provenance !== undefined &&
              record.provenance !== 'real_user') ||
            record.subtype === 'agent_message' ||
            record.subtype === 'agent_mention'
          )
            return [];
          const text = userText.get(record.daemonPromptId ?? '');
          return text ? [{ role: 'user', parts: [{ text }] }] : [];
        }
        const parts =
          record.message?.parts?.filter((part) => !!part.functionCall) ?? [];
        return parts.length ? [{ role: 'model', parts }] : [];
      });
      const prompt = userText.get(input.promptId);
      const currentPromptIsLoop = input.promptId.startsWith(
        `${LOOP_INPUT_SOURCE}:`,
      );
      if (
        prompt &&
        ((!input.resumeFromToolResults && !input.resumeModel) ||
          currentPromptIsLoop)
      )
        messages.push({ role: 'user', parts: [{ text: prompt }] });
      const classifierMessages = [...messages, ...classifierActions];
      const earlierUserIntent = extractEarlierUserIntent(
        classifierMessages,
        MAX_TRANSCRIPT_MESSAGES,
        { historyTruncated, historyStartsAtCompaction },
      );
      const result = await classifyAction({
        toolName: call.name,
        toolParams: call.args,
        messages: classifierMessages,
        ...(earlierUserIntent.entries.length > 0 ? { earlierUserIntent } : {}),
        config: withHostedStreamingFallback(config),
        signal,
      });
      classifierActions.push({
        role: 'model',
        parts: [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
      });
      return result;
    };
    input.toolTurn?.setPermissionClassifier?.(permissionClassifier);
    // Loop arming rides the same classifier: a wakeup is future model input,
    // so it is vetted like the turn's other side-effectful tools. Fail closed
    // when the classifier blocks or is unavailable.
    input.setLoopClassifier?.(async ({ delaySeconds, prompt, reason }) => {
      const result = await permissionClassifier(
        {
          callId: randomUUID(),
          name: 'loop_wakeup',
          args: { delaySeconds, prompt, reason },
          isClientInitiated: false,
          prompt_id: input.promptId,
        },
        input.signal,
      );
      return {
        allowed: !result.shouldBlock && !result.unavailable,
        reason: result.reason || null,
      };
    });
    // Safe mode stays on; the Session's Workspace instructions arrive through
    // the context slot instead of the Harness host's filesystem. The loop below
    // injects them before the first request too.
    let injectedContext: string | undefined;
    let injectedTools: ReadonlySet<string> | undefined;
    const lastAssistant = input.resumeFromToolResults
      ? modelRecords.findLastIndex((record) => record.type === 'assistant')
      : -1;
    const needsResumeHistoryTrim =
      input.resumeFromToolResults !== undefined &&
      lastAssistant < modelRecords.length - 1;
    const historyRecords = needsResumeHistoryTrim
      ? (() => {
          const resumedIds = new Set(
            input.resumeFromToolResults!.flatMap((part) =>
              part.functionResponse?.id ? [part.functionResponse.id] : [],
            ),
          );
          return modelRecords.flatMap((record, index) => {
            if (index <= lastAssistant) return [record];
            if (
              record.type !== 'system' ||
              record.subtype !== 'chat_compression'
            )
              return [];
            const payload =
              record.systemPayload as ChatCompressionRecordPayload;
            const prefix = payload.summaryPrefixLength;
            const pending = payload.compressedHistory?.at(-1);
            const responses = pending?.parts?.flatMap((part) =>
              part.functionResponse ? [part.functionResponse] : [],
            );
            // A pre-send snapshot owns the pending response too. Restore its
            // compressed prefix, then send that response through the resume path.
            if (
              typeof prefix !== 'number' ||
              !Number.isSafeInteger(prefix) ||
              prefix < 0 ||
              payload.compressedHistory.length < prefix + 1 ||
              pending?.role !== 'user' ||
              !responses?.length ||
              responses.some((response) => !resumedIds.has(response.id ?? ''))
            )
              return [record];
            return [
              {
                ...record,
                systemPayload: {
                  ...payload,
                  compressedHistory: payload.compressedHistory.slice(0, -1),
                  ...(payload.promptIds
                    ? { promptIds: payload.promptIds.slice(0, -1) }
                    : {}),
                },
              },
            ];
          });
        })()
      : modelRecords;
    const restored = needsResumeHistoryTrim
      ? buildSessionHistoryFromConversation({
          messages: historyRecords,
        })
      : baseRestored;
    const history = needsResumeHistoryTrim
      ? excludeUnanswered(restored.apiHistory)
      : baseHistory;
    if (input.commitCompression)
      client.setCompressionObserver(input.commitCompression, {
        restoreRecentFiles: false,
      });
    // Text-only turns need a visible answer; curated history can drop an
    // empty assistant record while keeping its prompt. Tool-profile turns
    // can carry calls without text and use journal-based group exclusion.
    const answered = (entry: Content | undefined): boolean =>
      entry?.role === 'model' &&
      !!entry.parts?.some((part) => !part.thought && !!part.text);
    const effectiveHistory = input.toolTurn
      ? [...history]
      : history.filter((entry, index) =>
          entry.role === 'user'
            ? answered(history[index + 1])
            : answered(entry),
        );
    client.getChat().setHistory(effectiveHistory);
    client.getChat().setCompletedToolCallIds?.(restored.completedToolCallIds);
    historyReady = true;
    input.hooks?.setMessagesProvider(() =>
      client.getHistory().map((message) => ({ ...message })),
    );
    let request: Part[] = input.resumeFromToolResults
      ? ((await input.toolTurn?.resumeHookResults?.(
          input.resumeFromToolResults,
          config.getModel(),
          input.signal,
        )) ?? [...input.resumeFromToolResults])
      : [
          ...(effectivePrompt ? [{ text: effectivePrompt }] : []),
          ...(input.attachmentParts ?? []),
        ];
    const selectedSkills =
      !input.resumeFromToolResults && !input.resumeModel && input.toolTurn
        ? (input.skills?.invocations(effectivePrompt) ?? [])
        : [];
    let seededResumeTokens = false;
    if (selectedSkills.length && input.toolTurn) {
      const calls: ToolCallRequestInfo[] = selectedSkills.map((skill) => ({
        callId: randomUUID(),
        name: 'skill',
        args: { skill, ...input.skills?.userArguments(skill, effectivePrompt) },
        isClientInitiated: true,
        origin: { kind: 'client' },
        prompt_id: input.promptId,
      }));
      const parts: Part[] = calls.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      }));
      client
        .getChat()
        .setHistory([
          ...history,
          { role: 'user', parts: request },
          { role: 'model', parts },
        ]);
      input.toolTurn.setModelRound?.(input.initialRound ?? 0);
      request = await input.toolTurn.execute(
        calls,
        parts,
        config.getModel(),
        input.signal,
      );
      pendingToolResults = true;
    } else if (
      effectiveHistory.length > 0 &&
      effectiveHistory.length === restored.apiHistory.length &&
      !input.resumeFromToolResults &&
      !input.resumeModel
    ) {
      const seeded = resolveHostedResumeTokenCounts(
        historyRecords,
        config.getContentGeneratorConfig(),
        input.resumeTokenCounts,
      );
      if (seeded) {
        client
          .getChat()
          .seedResumeTokenCounts?.(
            seeded.promptTokenCount,
            seeded.outputTokenCount,
            seeded.isEstimated,
          );
        seededResumeTokens = true;
      }
    }
    let preparedRecovery = input.resumeModel?.prepared;
    const latestGuidance = input.history.findLast(
      (record) =>
        record.type === 'user' &&
        record.subtype === 'mid_turn_user_message' &&
        record.daemonPromptId === input.promptId,
    );
    const stopContinuations =
      (await input.hooks?.getStopContinuationOccurrences(
        input.promptId,
        latestGuidance?.uuid,
      )) ?? new Set<string>();
    const recoveryStopContinuations =
      input.committedMessageSequence && latestGuidance
        ? ((await input.hooks?.getStopContinuationOccurrences(
            input.promptId,
          )) ?? stopContinuations)
        : stopContinuations;
    const toolCallCap = new TurnToolCallCap(config);
    toolCallCap.reset(
      input.promptId,
      input.resumeModel || input.resumeFromToolResults
        ? consumedHostedToolCalls(input.history, input.promptId, {
            throughSequence: input.resumeModel?.throughSequence,
            messageSequence: input.committedMessageSequence,
            stopBoundary: input.committedMessageSequence
              ? (sequence) =>
                  input.hooks?.getStopContinuationBoundary(
                    recoveryStopContinuations,
                    sequence,
                  )
              : undefined,
          })
        : 0,
    );
    type ClaimedUserMessage = {
      id: string;
      parts: Part[];
      text: string;
      attachments?: Part[];
    };
    let guidanceRequest = false;
    let sendNowRequested = false;
    const earlyClaimed: ClaimedUserMessage[] = [];
    let earlyClaimInFlight: Promise<void> | undefined;
    let activeRound:
      | {
          abort: AbortController;
          hasToolCall: () => boolean;
          canContinue: boolean;
          open: boolean;
        }
      | undefined;
    const mergeClaimed = (
      first: readonly ClaimedUserMessage[],
      second: readonly ClaimedUserMessage[],
    ): ClaimedUserMessage[] => {
      if (!first.length) return [...second];
      if (!second.length) return [...first];
      const seen = new Set(first.map((message) => message.id));
      const merged = [...first];
      for (const message of second) {
        if (!seen.has(message.id)) {
          seen.add(message.id);
          merged.push(message);
        }
      }
      return merged;
    };
    const pullSendNow = (): void => {
      const roundState = activeRound;
      if (
        !input.userMessages ||
        preparedRecovery ||
        input.signal.aborted ||
        !roundState?.open ||
        !roundState.canContinue ||
        roundState.hasToolCall() ||
        earlyClaimInFlight ||
        (!sendNowRequested && earlyClaimed.length === 0)
      ) {
        return;
      }
      if (earlyClaimed.length > 0 && !sendNowRequested) {
        roundState.abort.abort('hosted:mid-turn-send-now');
        return;
      }
      sendNowRequested = false;
      const claimPromise = (async () => {
        try {
          const claimed = await input.userMessages!.claim();
          if (claimed.length > 0) {
            const seen = new Set(earlyClaimed.map((message) => message.id));
            for (const message of claimed) {
              if (!seen.has(message.id)) {
                seen.add(message.id);
                earlyClaimed.push(message);
              }
            }
          }
          if (
            earlyClaimed.length > 0 &&
            roundState.open &&
            roundState.canContinue &&
            !roundState.hasToolCall() &&
            !input.signal.aborted
          ) {
            roundState.abort.abort('hosted:mid-turn-send-now');
          }
        } catch {
          // A transient claim failure leaves the stream running; the next safe
          // boundary still claims the durable queue.
        }
      })();
      earlyClaimInFlight = claimPromise;
      void claimPromise.finally(() => {
        if (earlyClaimInFlight === claimPromise) {
          earlyClaimInFlight = undefined;
        }
        if (sendNowRequested) pullSendNow();
      });
    };
    input.registerSendNow?.(() => {
      if (!input.userMessages || input.signal.aborted) return false;
      sendNowRequested = true;
      pullSendNow();
      return true;
    });
    const drainUserMessages = async (
      includeRequest: boolean,
      preclaimed?: readonly ClaimedUserMessage[],
    ): Promise<boolean> => {
      if (!input.userMessages || preparedRecovery) return false;
      input.signal.throwIfAborted();
      sendNowRequested = false;
      const messages =
        preclaimed !== undefined
          ? [...preclaimed]
          : mergeClaimed(
              earlyClaimed.splice(0),
              await input.userMessages.claim(),
            );
      if (!messages.length) return false;
      const additions: Content[] = [];
      for (const message of messages) {
        input.signal.throwIfAborted();
        let parts = message.parts;
        const submit = await fire(
          HookEventName.UserPromptSubmit,
          message.id,
          {
            prompt: message.text,
            submitted_prompt: message.text,
          },
          input.signal,
          true,
        );
        if (submit?.shouldStopExecution() || submit?.isBlockingDecision())
          throw new Error('Hook blocked queued user input.');
        const updated = submit?.hookSpecificOutput?.['updatedPrompt'];
        const memoryContext = await input.memory?.recall(
          message.id,
          message.text,
          input.signal,
        );
        const context = [submit?.getAdditionalContext(), memoryContext]
          .filter(Boolean)
          .join('\n');
        if (typeof updated === 'string' || context) {
          parts = [
            {
              text: `${typeof updated === 'string' ? updated : message.text}${context ? `\n${context}` : ''}`,
            },
            ...(message.attachments ?? parts.filter((part) => !part.text)),
          ];
        }
        await input.userMessages.commit(message.id, parts);
        additions.push({ role: 'user', parts });
      }
      stopContinuations.clear();
      client
        .getChat()
        .setHistory([
          ...client.getHistory(),
          ...(includeRequest ? [{ role: 'user', parts: request }] : []),
          ...additions.slice(0, -1),
        ]);
      if (seededResumeTokens) {
        client.getChat().setLastPromptTokenCount?.(0);
        seededResumeTokens = false;
      }
      request = additions.at(-1)!.parts!;
      guidanceRequest = true;
      toolCallCap.reset(input.promptId);
      return true;
    };
    const maxRounds = resolveHostedMaxRounds(
      config.getMaxSessionTurns(),
      input.maxRounds,
    );
    for (
      let round = input.resumeModel?.round ?? input.initialRound ?? 0;
      ;
      round++
    ) {
      input.signal.throwIfAborted();
      input.toolTurn?.setModelRound?.(round);
      if (input.hooks?.hasPendingOperations)
        throw new HostedHookRecoveryRequiredError();
      if (input.toolTurn?.hookStopReason) {
        const text = input.toolTurn.hookStopReason;
        return { text, parts: [{ text }], model: config.getModel() };
      }
      if (maxRounds > 0 && round >= maxRounds)
        throw new HostedModelRoundLimitError();
      if (pendingToolResults && !guidanceRequest) {
        await input.stepBoundary?.();
        input.signal.throwIfAborted();
      }
      // The end-of-round claim just ran; the next one follows this request.
      if (!guidanceRequest) await drainUserMessages(true);
      seededResumeTokens = false;
      const declarations =
        (await input.toolTurn?.declarations(input.signal)) ?? [];
      client
        .getChat()
        .setTools(
          declarations.length ? [{ functionDeclarations: declarations }] : [],
        );
      if (!preparedRecovery) {
        todoContext = await input.toolTurn?.todoInstructions?.();
        const toolNames = new Set(
          declarations
            .map(({ name }) => name)
            .filter((name): name is string => Boolean(name)),
        );
        const facts = await input.toolTurn?.workerInstructions?.(input.signal);
        workerContext = facts
          ? `${facts}\nModel Shell tool: ${toolNames.has('run_shell_command') ? 'declared; subject to policy' : 'not declared this round'}.`
          : undefined;
        const previousTools = injectedTools;
        const toolsChanged =
          !previousTools ||
          toolNames.size !== previousTools.size ||
          [...toolNames].some((name) => !previousTools.has(name));
        const contextAvailable =
          contextWithInstructions(input.workspaceContext?.read()) || undefined;
        const contextChanged =
          (contextAvailable !== undefined || injectedContext !== undefined) &&
          contextAvailable !== injectedContext;
        if (toolsChanged) {
          config.setPromptToolSnapshot(toolNames);
          // Hosted does not expose the local deferred-tool bridge.
          config.setPromptAgentReachable(toolNames.has(ToolNames.AGENT));
          injectedTools = toolNames;
        }
        if (contextChanged) {
          config.setUserMemory(contextAvailable ?? '');
          injectedContext = contextAvailable;
        }
        // Config changes alone do not update the chat's cached instruction.
        if (toolsChanged || contextChanged)
          await client.refreshSystemInstruction();
        if (sendNowRequested || earlyClaimed.length > 0) {
          await drainUserMessages(true);
        }
      }
      let calls: ToolCallRequestInfo[] = [];
      let text = '';
      let finished = false;
      let interruptedForSendNow = false;
      let sawToolCall = false;
      const canInterruptForSendNow =
        Boolean(input.userMessages) && !preparedRecovery;
      // Only the length survives a second read: every history accessor rebuilds
      // its entries, so comparing entry identity always reports "changed".
      const historyLengthBeforeRound = canInterruptForSendNow
        ? client.getHistory().length
        : 0;
      const roundInterrupt = new AbortController();
      let finishReason: string | undefined;
      let modelFailure = true;
      let modelFallbackOccurred = false;
      let lastUsageMetadata: GenerateContentResponseUsageMetadata | undefined;
      let completeAttempt:
        | Awaited<ReturnType<ManagedHookModelScope['beginMainAttempt']>>
        | undefined =
        input.prepareModel || input.modelScope?.diagnosticsEnabled
          ? undefined
          : await input.modelScope?.beginMainAttempt(config.getModel());
      let modelOccurrence =
        completeAttempt?.attemptId ?? `${input.promptId}:${round}`;
      let contextWindowSize =
        config.getContentGeneratorConfig()?.contextWindowSize;
      const prepare: LlmPreparedRequestCallback = async (
        prepared,
        captureUnsupported,
      ) => {
        markHostedTurn('requestPrepared');
        const activeConfig = config.getContentGeneratorConfig();
        const sameProviderPin =
          prepared.providerPin === llmPreparedProviderPin(activeConfig);
        contextWindowSize = sameProviderPin
          ? activeConfig?.contextWindowSize
          : undefined;
        modelFallbackOccurred = !sameProviderPin;
        lastUsageMetadata = undefined;
        const contextSnapshot = input.modelScope?.diagnosticsEnabled
          ? captureManagedContext({
              prepared,
              turnId: input.promptId,
              contextWindowSize,
              autoCompactThreshold: config.getAutoCompactThreshold(),
              autoCompactTokenLimit: config.autoCompactTokenLimit,
              mcpToolNames:
                input.toolTurn?.diagnosticMcpToolNames?.() ?? new Set(),
              origins: [
                {
                  category: 'instructionFiles',
                  name: 'Agent instructions',
                  text: input.agentInstructions
                    ? `# Agent instructions\n\n${input.agentInstructions}`
                    : undefined,
                },
                {
                  category: 'instructionFiles',
                  name: 'User instructions',
                  text: input.userInstructions
                    ? `# User instructions\n\n${input.userInstructions}`
                    : undefined,
                },
                {
                  category: 'instructionFiles',
                  name: 'Extension instructions',
                  text: input.extensionInstructions,
                },
                {
                  category: 'instructionFiles',
                  name: 'Workspace instructions',
                  text: input.workspaceContext?.read(),
                },
                {
                  category: 'instructionFiles',
                  name: 'Additional instructions',
                  text: hostInstructions,
                },
                {
                  category: 'skills',
                  name: 'Skill catalog',
                  text: input.skills?.instructions(),
                },
                {
                  category: 'startupContext',
                  name: 'Plan instructions',
                  text: input.toolTurn?.planModeInstructions?.(),
                },
                {
                  category: 'startupContext',
                  name: 'Todo context',
                  text: todoContext,
                },
                {
                  category: 'memoryFiles',
                  name: 'Auto memory',
                  text: config.getAutoMemoryPrompt(),
                },
              ],
            })
          : undefined;
        await captureChildRoute(prepared);
        if (completeAttempt) {
          const previous = completeAttempt;
          completeAttempt = undefined;
          await previous(finished, usage);
        }
        const recoveryRef = await input.prepareModel?.(
          prepared,
          round,
          pendingToolResults,
          input.workspaceContext?.read(),
          captureUnsupported,
        );
        completeAttempt = await input.modelScope?.beginMainAttempt(
          prepared.request.model,
          recoveryRef,
          ...(contextSnapshot ? ([contextSnapshot] as const) : []),
        );
        markHostedTurn('modelStarted');
        modelOccurrence = completeAttempt?.attemptId ?? modelOccurrence;
        finished = false;
        finishReason = undefined;
        usage.length = 0;
      };
      const usage: unknown[] = [];
      let finalOutputHandled = false;
      try {
        const sendOptions = {
          type:
            guidanceRequest || (round === 0 && !pendingToolResults)
              ? SendMessageType.UserQuery
              : SendMessageType.ToolResult,
          toolCallCap,
          // Published deltas cannot be un-glued after the fact: a cut that
          // already delivered content replays the request, and the RETRY
          // handling below retracts the orphaned prefix (#13319).
          retractDeliveredOutputOnRetry: true,
          // The Turn route opened this span; without it core opens its own
          // root and ends the route's span as cancelled.
          interactionSpan: getActiveInteractionSpan(input.promptId),
          ...(input.prepareModel ||
          input.modelScope?.diagnosticsEnabled ||
          input.publicChildModelRoute ||
          input.toolTurn?.capturesChildModelRoute?.()
            ? { onPreparedRequest: prepare }
            : {}),
        };
        // Model-round-only migration (#17248): the shared round forwards the
        // events and collects the calls; the Hosted-specific side effects
        // (durable-feed retraction, usage, model-scope attempts) stay here in
        // onModelEvent. The outer loop keeps its cap, hooks and tool turn.
        const recovery = preparedRecovery;
        const preparedCallIds = new Set<string>();
        let loopFailure: HostedLoopDetectedError | undefined;
        const roundSignal = canInterruptForSendNow
          ? AbortSignal.any([input.signal, roundInterrupt.signal])
          : input.signal;
        if (canInterruptForSendNow) {
          activeRound = {
            abort: roundInterrupt,
            hasToolCall: () => sawToolCall,
            canContinue: maxRounds <= 0 || round + 1 < maxRounds,
            open: true,
          };
          pullSendNow();
        }
        const source: ModelRoundSource | typeof client = recovery
          ? {
              sendRound: (_round, signal) => {
                const turn = new Turn(
                  client.getChat(),
                  input.promptId,
                  undefined,
                  undefined,
                  true,
                  prepare,
                );
                return (async function* () {
                  yield* turn.run(recovery.request.model, [], signal, recovery);
                  return turn;
                })();
              },
            }
          : client;
        const result = await runModelRound(
          source,
          { parts: request, promptId: input.promptId, options: sendOptions },
          roundSignal,
          {
            onModelEvent: async (event) => {
              if (recovery) {
                loopFailure = countPreparedHostedToolCall(
                  toolCallCap,
                  preparedCallIds,
                  event,
                );
                if (loopFailure) return 'loop_detected';
              }
              if (event.type !== LlmEventType.ChatCompressed)
                finishHostedTurnTiming('firstEvent');
              if (event.type === LlmEventType.Content) {
                if (!text) finishHostedTurnTiming('firstText');
                text += event.value;
                await textDeltas?.delta(event.value);
              } else if (event.type === LlmEventType.Thought) {
                if (event.text) await textDeltas?.thought?.(event.text);
              } else if (event.type === LlmEventType.Finished) {
                finished = true;
                finishReason = event.value?.reason;
                const reported = event.value?.usageMetadata;
                lastUsageMetadata = reported;
                if (reported) {
                  const snapshot: Record<string, unknown> = { ...reported };
                  delete snapshot['contextWindowSize'];
                  if (
                    typeof contextWindowSize === 'number' &&
                    Number.isSafeInteger(contextWindowSize) &&
                    contextWindowSize > 0
                  )
                    snapshot['contextWindowSize'] = contextWindowSize;
                  usage.push(snapshot);
                } else usage.push(null);
              } else if (event.type === LlmEventType.Retry) {
                finishReason = undefined;
                lastUsageMetadata = undefined;
                if (!event.isContinuation) {
                  // A restarted attempt replaces what the failed one published:
                  // retract the orphaned prefix from the durable feed before the
                  // replay's own deltas arrive (#13319).
                  await textDeltas?.retract();
                  text = '';
                }
              } else if (event.type === LlmEventType.ModelFallback) {
                contextWindowSize = undefined;
                finishReason = undefined;
                modelFallbackOccurred = true;
                lastUsageMetadata = undefined;
                if (!input.prepareModel && input.modelScope) {
                  const previous = completeAttempt;
                  completeAttempt = undefined;
                  await previous?.(false, usage);
                  finished = false;
                  usage.length = 0;
                  completeAttempt = await input.modelScope.beginMainAttempt(
                    event.toModel,
                  );
                  modelOccurrence =
                    completeAttempt.attemptId ?? modelOccurrence;
                }
                await textDeltas?.retract();
                text = '';
              } else if (event.type === LlmEventType.ToolCallRequest) {
                sawToolCall = true;
                if (!input.toolTurn) {
                  modelFailure = false;
                  throw new Error(
                    'Hosted Harness no-tool turn refused a tool call.',
                  );
                }
              } else if (
                event.type === LlmEventType.ToolCallConfirmation ||
                event.type === LlmEventType.ToolCallResponse
              ) {
                sawToolCall = true;
                modelFailure = false;
                throw new Error(
                  'Hosted Harness no-tool turn refused a tool call.',
                );
              } else if (event.type === LlmEventType.Error) {
                // Format rather than flatten: the formatter keeps a resolved
                // provider request id on the message, so the daemon stderr line
                // and the StopFailure hook's error_details keep an id the
                // operator can quote to their provider.
                throw new HostedModelApiError(event.value.error);
              } else if (event.type === LlmEventType.UserCancelled) {
                if (roundInterrupt.signal.aborted && !input.signal.aborted) {
                  interruptedForSendNow = true;
                  return 'cancelled';
                }
                modelFailure = false;
                throw new Error('Hosted Harness turn was cancelled.');
              } else if (event.type === LlmEventType.MaxSessionTurns) {
                modelFailure = false;
                throw new HostedModelRoundLimitError();
              } else if (event.type === LlmEventType.LoopDetected) {
                loopFailure = new HostedLoopDetectedError(event.value);
              } else if (
                event.type !== LlmEventType.ChatCompressed &&
                event.type !== LlmEventType.Citation
              ) {
                modelFailure = false;
                throw new Error(
                  'Hosted Harness model returned an unsupported continuation.',
                );
              }
              return undefined;
            },
          },
        );
        if (activeRound) {
          activeRound.open = false;
          activeRound = undefined;
        }
        if (loopFailure) throw loopFailure;
        if (roundInterrupt.signal.aborted && !input.signal.aborted) {
          interruptedForSendNow = true;
        }
        calls = result.calls;
        preparedRecovery = undefined;
        guidanceRequest = false;
        if (!finished && !interruptedForSendNow)
          throw new Error('Hosted Harness model turn did not finish.');
        if (
          !interruptedForSendNow &&
          input.completeFinalOutput &&
          completeAttempt &&
          !pendingToolResults &&
          !input.hooks &&
          calls.length === 0
        ) {
          const output = client.getHistoryTail(1)[0];
          if (
            output?.role !== 'model' ||
            !output.parts ||
            output.parts.some((part) => part.functionCall)
          )
            throw new Error('Hosted final model output is unavailable.');
          finalOutputHandled = true;
          await input.completeFinalOutput(
            completeAttempt,
            usage,
            structuredClone(output.parts),
            config.getModel(),
          );
        }
      } catch (cause) {
        if (activeRound) {
          activeRound.open = false;
          activeRound = undefined;
        }
        // Only a failure raised by the round interrupt steers the turn: an
        // unrelated provider, loop or round-limit error that happens to land
        // after the abort must still report StopFailure and propagate.
        const causedBySendNowAbort =
          roundInterrupt.signal.aborted &&
          (cause === roundInterrupt.signal.reason ||
            (cause instanceof Error && cause.name === 'AbortError'));
        if (
          !input.signal.aborted &&
          !(cause instanceof HostedHookRecoveryRequiredError) &&
          !(cause instanceof LlmRequestPreparationError) &&
          causedBySendNowAbort
        ) {
          interruptedForSendNow = true;
        } else {
          if (
            cause instanceof HostedLoopDetectedError &&
            pendingToolResults &&
            input.toolTurn &&
            !input.signal.aborted
          ) {
            await input.toolTurn.consumeResults();
            pendingToolResults = false;
          }
          if (
            modelFailure &&
            !input.signal.aborted &&
            !(cause instanceof HostedHookRecoveryRequiredError) &&
            !(cause instanceof LlmRequestPreparationError)
          ) {
            await fire(
              HookEventName.StopFailure,
              `${modelOccurrence}:model-failure`,
              {
                error:
                  cause instanceof HostedLoopDetectedError
                    ? cause.code
                    : 'unknown',
                error_details:
                  cause instanceof Error ? cause.message : String(cause),
                last_assistant_message: text,
              },
            );
          }
          throw cause;
        }
      } finally {
        if (activeRound) {
          activeRound.open = false;
          activeRound = undefined;
        }
        // takeMessageId reports a failed commit; do not hide the stream's own
        // error here.
        await textDeltas?.flush().catch(() => undefined);
        if (!finalOutputHandled) await completeAttempt?.(finished, usage);
      }
      if (interruptedForSendNow) {
        input.signal.throwIfAborted();
        if (earlyClaimInFlight) await earlyClaimInFlight;
        const historyAfterRound = client.getHistory();
        const requestRecorded =
          historyAfterRound.length !== historyLengthBeforeRound;
        const tail = requestRecorded ? historyAfterRound.at(-1) : undefined;
        const tailHadFunctionCall =
          tail?.role === 'model' &&
          Boolean(tail.parts?.some((part) => part.functionCall));
        const safeTailParts =
          tail?.role === 'model' && tail.parts?.length
            ? structuredClone(tail.parts.filter((part) => !part.functionCall))
            : [];
        const partialParts: Part[] =
          safeTailParts.length > 0
            ? safeTailParts
            : text.length > 0
              ? [{ text }]
              : [];
        if (tailHadFunctionCall) {
          const withoutTail = historyAfterRound.slice(0, -1);
          client
            .getChat()
            .setHistory(
              partialParts.length > 0
                ? [...withoutTail, { role: 'model', parts: partialParts }]
                : withoutTail,
            );
        }
        if (partialParts.length > 0) {
          if (tail?.role !== 'model') {
            client
              .getChat()
              .setHistory([
                ...historyAfterRound,
                ...(requestRecorded ? [] : [{ role: 'user', parts: request }]),
                { role: 'model', parts: partialParts },
              ]);
          }
          const display = await fire(
            HookEventName.MessageDisplay,
            modelOccurrence,
            {
              message_id: modelOccurrence,
              displayed_text: partialParts
                .map((part) => part.text ?? '')
                .join(''),
              is_final: true,
            },
          );
          const suppressPartial = display?.suppressOutput ?? false;
          if (suppressPartial) await textDeltas?.retract();
          await input.userMessages!.commitAssistant(
            suppressPartial ? [] : partialParts,
            config.getModel(),
          );
          markHostedTurn('assistantCommitted');
        } else {
          await textDeltas?.retract();
        }
        const drained = await drainUserMessages(
          !requestRecorded && partialParts.length === 0,
        );
        if (drained) {
          markHostedTurn('guidanceCommitted');
          continue;
        }
        throw new Error('Hosted Harness model turn did not finish.');
      }
      if (earlyClaimInFlight) await earlyClaimInFlight;
      if (pendingToolResults && input.toolTurn) {
        await input.toolTurn.consumeResults();
        pendingToolResults = false;
      }
      let suppressDisplay = false;
      if (calls.length === 0) {
        const stopOccurrence = hostedHookOccurrenceId(
          HookEventName.Stop,
          modelOccurrence,
        );
        // The current occurrence can already be saved when replaying a round.
        stopContinuations.delete(stopOccurrence);
        const stopped = await fire(HookEventName.Stop, modelOccurrence, {
          stop_hook_active: stopContinuations.size > 0,
          last_assistant_message: text,
        });
        input.signal.throwIfAborted();
        const continuation = (
          stopped as StopHookOutput | undefined
        )?.getContinuationReason();
        if (continuation !== undefined) {
          stopContinuations.add(stopOccurrence);
          if (stopContinuations.size < stopHookBlockingCap) {
            await textDeltas?.retract();
            request = [{ text: continuation }];
            toolCallCap.reset(input.promptId);
            continue;
          }
          writeStderrLineSafe(
            formatStopHookBlockingCapWarning('Stop', stopHookBlockingCap),
          );
        }
        const display = await fire(
          HookEventName.MessageDisplay,
          modelOccurrence,
          {
            message_id: modelOccurrence,
            displayed_text: text,
            is_final: true,
          },
        );
        suppressDisplay = display?.suppressOutput ?? false;
        if (suppressDisplay) {
          await textDeltas?.retract();
          text = '';
        }
      }
      const output = client.getHistoryTail(1)[0];
      if (output?.role !== 'model' || !output.parts)
        throw new Error('Hosted model output is unavailable.');
      const parts = structuredClone(output.parts);
      if (calls.length === 0 && input.userMessages) {
        const claimed =
          maxRounds > 0 && round + 1 >= maxRounds
            ? []
            : await timeHostedGuidanceClaim(() => input.userMessages!.claim());
        const waiting = mergeClaimed(earlyClaimed.splice(0), claimed);
        if (waiting.length) {
          if (!finalOutputHandled)
            await input.userMessages.commitAssistant(
              suppressDisplay ? [] : parts,
              config.getModel(),
            );
          markHostedTurn('assistantCommitted');
          // Keep the final assistant record ahead of newly admitted guidance.
          await drainUserMessages(false, waiting);
          markHostedTurn('guidanceCommitted');
          continue;
        }
      }
      const recordInteractionOutput = () => {
        if (!suppressDisplay && !modelFallbackOccurred) {
          const finalCounts = extractHostedFinalTokenCounts(
            lastUsageMetadata,
            config.getContentGeneratorConfig(),
          );
          if (finalCounts) input.onFinalTokenCounts?.(finalCounts);
        }
        const span = getActiveInteractionSpan(input.promptId);
        if (!span) return;
        const finalModel = config.getModel();
        if (finalModel) {
          span.setAttribute?.('qwen-code.model', finalModel);
        }
        if (!suppressDisplay && finishReason) {
          addAgentOutputMessageAttributes(config, span, text, finishReason);
        }
      };
      if (!input.toolTurn) {
        recordInteractionOutput();
        return {
          text,
          parts: suppressDisplay ? [] : parts,
          model: config.getModel(),
          ...(finalOutputHandled ? { outputCommitted: true } : {}),
        };
      }
      const functions = parts.filter((part) => part.functionCall);
      if (functions.length !== calls.length)
        throw new Error('Hosted model call history is inconsistent.');
      for (const [index, part] of functions.entries()) {
        const call = calls[index];
        if (part.functionCall!.name !== call.name)
          throw new Error('Hosted model call identity changed.');
        part.functionCall!.id = call.callId;
      }
      if (calls.length === 0) {
        recordInteractionOutput();
        return {
          text,
          parts: suppressDisplay ? [] : parts,
          model: config.getModel(),
          ...(finalOutputHandled ? { outputCommitted: true } : {}),
        };
      }
      request = await input.toolTurn.execute(
        calls,
        parts,
        config.getModel(),
        input.signal,
      );
      markHostedTurn('toolsExecuted');
      pendingToolResults = true;
    }
  } finally {
    input.registerSendNow?.(undefined);
    input.hooks?.setMessagesProvider(undefined);
    // The loop classifier is only valid for this turn; clear it so a later
    // turn cannot arm against a finished turn's closure (and the funnel's
    // "no active classifier" refusal stays reachable).
    input.setLoopClassifier?.(undefined);
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Harness model cleanup failed: ${String(cause)}`,
      );
    }
  }
}
