/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * AUTO approval mode LLM classifier.
 *
 * Two-stage flow:
 *   Stage 1 (fast):  shouldBlock-only output, max_tokens=256, thinking off.
 *                    Allow path returns immediately (~300ms).
 *   Stage 2 (review): full output { thinking, shouldBlock, reason },
 *                     max_tokens=4096. API thinking is off by default but can
 *                     be enabled via settings. Reviews stage-1 blocks to
 *                     reduce false positives. (`thinking` is a plain output
 *                     field unless API thinking is explicitly enabled.)
 *
 * A stage-1 deadline gets one complete review from a distinct session model.
 * Unrecovered failures return shouldBlock=true with unavailable=true.
 */

import type {
  Content,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import type { Config } from '../config/config.js';
import { isMainRouteSelector } from '../core/baseLlmClient.js';
import { isContextLengthExceededError } from '../utils/contextLengthError.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isAbortError } from '../utils/errors.js';
import {
  buildModelIdContext,
  MAX_BARE_MODEL_ID_LENGTH,
  resolveModelId,
  type ResolvedModelId,
} from '../utils/modelId.js';
import {
  getSpelledAuthType,
  lookupConfiguredModel,
} from './classifier-registry.js';
import { runSideQuery } from '../utils/sideQuery.js';
import type { AutoApprovalReview } from './auto-approval.js';
import {
  buildClassifierSystemPrompt,
  STAGE1_SUFFIX,
  STAGE2_SUFFIX,
  MAIN_MODEL_SUFFIX,
} from './classifier-prompts/system-prompt.js';
import {
  buildClassifierContents,
  type EarlierUserIntentSnapshot,
} from './classifier-transcript.js';
import type { TrustedUserAnswerSnapshot } from './trusted-user-answers.js';

// Tag-scoped logger so an operator debugging "every AUTO call gets
// unavailable=true" can grep for [CLASSIFIER] in the debug log and see
// the underlying API / timeout / context-overflow error.
const debugLogger = createDebugLogger('CLASSIFIER');

// A timeout yields an unavailable result and manual fallback downstream, so
// too tight a budget turns transient slowness into repeated prompts. The fast
// model's p99 is ~1.5s but the tail is long under load, so budgets are kept
// generous.
/** Minimum accepted per-stage classifier timeout in milliseconds. */
export const MIN_CLASSIFIER_TIMEOUT_MS = 1_000;
/** Stage-1 timeout: generous headroom over the fast model's p99 (~1.5s). */
export const STAGE1_TIMEOUT_MS = 10_000;
/** Stage-2 timeout: review stage runs a larger prompt; cap infra failure. */
export const STAGE2_TIMEOUT_MS = 30_000;

export type ClassifierModelSource =
  | 'stage1Model'
  | 'stage2Model'
  | 'fastModel'
  | 'mainModel'
  | 'unknown';

export interface ResolvedClassifierStageModel {
  configuredModel?: string;
  /**
   * Explicit override passed to `runSideQuery` when a stage model is configured.
   * Undefined keeps `runSideQuery`'s default (`fastModel ?? mainModel`).
   */
  sideQueryModel?: string;
  /** Display-safe resolved model identifier (endpoint pin stripped). */
  effectiveModel: string;
  /** Full resolved selector (retaining any `\0<baseUrl>` endpoint pin). */
  selector?: string;
  source: ClassifierModelSource;
  overrideIssue?: 'blank' | 'invalid';
}

interface ClassifierSettings {
  stage1: ResolvedClassifierStageModel;
  stage2: ResolvedClassifierStageModel;
  stage1TimeoutMs: number;
  stage2TimeoutMs: number;
  stage2ThinkingEnabled: boolean;
}

/** Token usage attributed to a single classifier call. */
export interface ClassifierUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Input to the classifier orchestrator. */
export interface ClassifierInput {
  review?: AutoApprovalReview;
  toolName: string;
  toolParams: Record<string, unknown>;
  /** Main session history. Transcript construction strips assistant text and
   *  tool results — see classifier-transcript module. Forwarded by reference
   *  (read-only). */
  messages: readonly Content[];
  /** Genuine answers accepted by this session's built-in question host. */
  trustedUserAnswers?: TrustedUserAnswerSnapshot;
  /** Bounded, sanitized original user intent from before the recent history window. */
  earlierUserIntent?: EarlierUserIntentSnapshot;
  config: Config;
  signal: AbortSignal;
}

/** Outcome of a classifier call. */
export interface ClassifierResult {
  /** True when the action should be blocked. */
  shouldBlock: boolean;
  /**
   * One short sentence shown to the user on block (and surfaced in the
   * tool error returned to the main LLM). Empty when `shouldBlock=false`.
   */
  reason: string;
  /** Full-review reasoning, when available. Not displayed to user. */
  thinking?: string;
  /** Model name actually used for the call (typically the fast model). */
  model: string;
  /** Wall-clock latency in milliseconds. */
  durationMs: number;
  /** Per-stage token usage; undefined when classifier was unavailable. */
  usage?: ClassifierUsage;
  /**
   * True when the classifier could not respond (API error, timeout,
   * schema failure, context overflow). The caller MUST treat this as a
   * block but distinguish it from a policy block in UI/telemetry — it
   * represents infrastructure failure rather than policy judgement.
   */
  unavailable?: boolean;
  /**
   * True only for failures that prove the classifier service is unhealthy
   * (stage deadlines, transport errors, invalid replies). False for
   * cancellation, context overflow and prompt construction, and absent when
   * no stage signal is passed. A subset of `unavailable`.
   */
  serviceFailure?: boolean;
  /** Which stage produced the final verdict. */
  stage: 'fast' | 'thinking' | 'main';
}

// ─── Schemas ────────────────────────────────────────────────────────────

interface Stage1Response {
  shouldBlock: boolean;
}

interface Stage2Response {
  thinking: string;
  shouldBlock: boolean;
  reason: string;
}

const STAGE1_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['shouldBlock'],
  additionalProperties: false,
  properties: { shouldBlock: { type: 'boolean' } },
};

const STAGE2_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['thinking', 'shouldBlock', 'reason'],
  additionalProperties: false,
  properties: {
    thinking: { type: 'string' },
    shouldBlock: { type: 'boolean' },
    reason: { type: 'string' },
  },
};

// ─── Orchestrator ───────────────────────────────────────────────────────

/**
 * Evaluate a pending tool call through the two-stage classifier.
 *
 * Returns a `ClassifierResult` describing the verdict. Throws `AbortError`
 * only when the user-supplied `input.signal` is aborted; all other failures
 * are converted into `unavailable=true` results for downstream fallback.
 */
export async function classifyAction(
  input: ClassifierInput,
): Promise<ClassifierResult> {
  const overallStart = Date.now();
  input.signal.throwIfAborted();

  // buildClassifierContents and buildClassifierSystemPrompt are wrapped so
  // any pathological input (a tool returning a circular projected-args
  // structure that crashes JSON.stringify, a registry lookup error, etc.)
  // is converted to an unavailable result instead of crashing
  // the tool-execution loop with an uncaught exception.
  let contents;
  let baseSystemPrompt: string;
  let classifierSettings: ClassifierSettings | undefined;
  try {
    classifierSettings = resolveClassifierSettings(input.config);
    contents = buildClassifierContents(
      input.messages,
      input.config.getToolRegistry(),
      { toolName: input.toolName, toolParams: input.toolParams },
      input.trustedUserAnswers,
      input.earlierUserIntent,
    );
    baseSystemPrompt = buildClassifierSystemPrompt(input.config);
  } catch (err) {
    return failUnavailable(
      'Classifier prompt construction failed',
      err,
      'fast',
      overallStart,
      classifierSettings?.stage1.effectiveModel ?? getModelLabel(input.config),
    );
  }
  const stage1SystemPrompt = baseSystemPrompt + STAGE1_SUFFIX;

  // Stage 1 ──────────────────────────────────────────────────────────────
  const stage1Deadline = AbortSignal.timeout(
    classifierSettings.stage1TimeoutMs,
  );
  const stage1Signal = AbortSignal.any([input.signal, stage1Deadline]);

  let stage1: Stage1Response;
  let stage1ReportedModel: string | undefined;
  try {
    input.review?.begin(
      'fast',
      classifierSettings.stage1.effectiveModel,
      input.signal,
    );
    stage1 = (await runSideQuery<Stage1Response>(input.config, {
      onResponse: trackStageResponse(input.review, (model) => {
        stage1ReportedModel = model;
      }),
      contents,
      schema: STAGE1_SCHEMA,
      systemInstruction: stage1SystemPrompt,
      abortSignal: stage1Signal,
      ...(classifierSettings.stage1.sideQueryModel !== undefined && {
        model: classifierSettings.stage1.sideQueryModel,
      }),
      purpose: 'permission_classifier_stage1',
      skipOutputLanguagePreference: true,
      maxAttempts: 2,
      config: {
        temperature: 0,
        // 32 tokens is insufficient for adaptive-thinking models (Claude
        // 4.6+) which emit server-driven thinking that consumes output
        // budget before any tool_use. 256 gives enough headroom for
        // thinking + the respond_in_schema tool call without being wasteful.
        maxOutputTokens: 256,
        thinkingConfig: { includeThoughts: false },
      },
    })) as Stage1Response;
    stage1Signal.throwIfAborted();
    input.review?.end('completed');
  } catch (err) {
    input.review?.end('unavailable');
    if (input.signal.aborted) throw err;
    const mainModel = input.config.getModel?.()?.trim() || undefined;
    if (
      stage1Deadline.aborted &&
      mainModel &&
      !classifierStageFallsBackToMainModel(
        classifierSettings.stage1,
        input.config,
      )
    ) {
      const mainModelLabel = stripModelEndpointPin(mainModel);
      const mainSignal = AbortSignal.any([
        input.signal,
        AbortSignal.timeout(classifierSettings.stage2TimeoutMs),
      ]);
      debugLogger.warn(
        `Stage 1 deadline reached; reviewing stage=main model=${mainModelLabel}`,
      );
      let mainReportedModel: string | undefined;
      try {
        mainSignal.throwIfAborted();
        input.review?.begin('main', mainModelLabel, input.signal);
        const result = await runSideQuery<Stage2Response>(input.config, {
          onResponse: trackStageResponse(input.review, (model) => {
            mainReportedModel = model;
          }),
          contents,
          schema: STAGE2_SCHEMA,
          systemInstruction: baseSystemPrompt + MAIN_MODEL_SUFFIX,
          abortSignal: mainSignal,
          model: mainModel,
          purpose: 'permission_classifier_main',
          skipOutputLanguagePreference: true,
          maxAttempts: 1,
          boundedRetries: true,
          config: {
            temperature: 0,
            maxOutputTokens: 4096,
            thinkingConfig: {
              includeThoughts: classifierSettings.stage2ThinkingEnabled,
            },
          },
        });
        mainSignal.throwIfAborted();
        input.review?.end('completed');
        const resolvedMainModel = mainReportedModel ?? mainModelLabel;
        debugLogger.debug(
          `${result.shouldBlock ? 'BLOCK' : 'ALLOW'} stage=main ` +
            `model=${resolvedMainModel} durationMs=${Date.now() - overallStart}`,
        );
        return {
          shouldBlock: result.shouldBlock,
          reason: result.shouldBlock
            ? sanitizeClassifierReason(result.reason)
            : '',
          thinking: result.thinking,
          model: resolvedMainModel,
          durationMs: Date.now() - overallStart,
          stage: 'main',
        };
      } catch (mainError) {
        input.review?.end('unavailable');
        if (input.signal.aborted) throw mainError;
        return failUnavailable(
          'Classifier main-model review unavailable',
          mainError,
          'main',
          overallStart,
          mainReportedModel ?? mainModelLabel,
          mainSignal,
        );
      }
    }
    return failUnavailable(
      'Classifier stage 1 unavailable',
      err,
      'fast',
      overallStart,
      stage1ReportedModel ?? classifierSettings.stage1.effectiveModel,
      stage1Signal,
    );
  }

  if (!stage1.shouldBlock) {
    const stage1Model =
      stage1ReportedModel ?? classifierSettings.stage1.effectiveModel;
    // Audit-trail at debug level (off by default, on when investigating
    // "why was this dangerous command allowed"). Info would be noise on
    // every non-fast-path AUTO call; debug is grep-able when needed.
    debugLogger.debug(
      `ALLOW stage=fast model=${stage1Model} tool=${input.toolName} durationMs=${Date.now() - overallStart}`,
    );
    return {
      shouldBlock: false,
      reason: '',
      model: stage1Model,
      durationMs: Date.now() - overallStart,
      stage: 'fast',
    };
  }

  // Stage 2 ──────────────────────────────────────────────────────────────
  const stage2Signal = AbortSignal.any([
    input.signal,
    AbortSignal.timeout(classifierSettings.stage2TimeoutMs),
  ]);

  let stage2: Stage2Response;
  let stage2ReportedModel: string | undefined;
  try {
    input.review?.begin(
      'thinking',
      classifierSettings.stage2.effectiveModel,
      input.signal,
    );
    stage2 = (await runSideQuery<Stage2Response>(input.config, {
      onResponse: trackStageResponse(input.review, (model) => {
        stage2ReportedModel = model;
      }),
      contents,
      schema: STAGE2_SCHEMA,
      systemInstruction: baseSystemPrompt + STAGE2_SUFFIX,
      abortSignal: stage2Signal,
      ...(classifierSettings.stage2.sideQueryModel !== undefined && {
        model: classifierSettings.stage2.sideQueryModel,
      }),
      purpose: 'permission_classifier_stage2',
      skipOutputLanguagePreference: true,
      maxAttempts: 2,
      config: {
        temperature: 0,
        maxOutputTokens: 4096,
        // API thinking stays off by default: this gate is latency-sensitive
        // and a reasoning budget can worsen unavailable-result timeouts. The
        // `thinking` output field still carries the model's plain-text
        // reasoning unless API thinking is explicitly enabled.
        thinkingConfig: {
          includeThoughts: classifierSettings.stage2ThinkingEnabled,
        },
      },
    })) as Stage2Response;
    stage2Signal.throwIfAborted();
    input.review?.end('completed');
  } catch (err) {
    input.review?.end('unavailable');
    if (input.signal.aborted) throw err;
    // Stage 1 said block; stage 2 review failed. Honor stage 1's signal but
    // surface as unavailable so the UI / denialTracking treat it as
    // infrastructure failure, not a policy decision.
    debugLogger.warn(
      `Stage 2 review unavailable (durationMs=${Date.now() - overallStart}): ${errMessage(err)}`,
    );
    return {
      shouldBlock: true,
      reason: 'Stage 1 flagged this as risky; stage 2 review was unavailable.',
      unavailable: true,
      serviceFailure: isServiceFailure(err, stage2Signal),
      model: stage2ReportedModel ?? classifierSettings.stage2.effectiveModel,
      durationMs: Date.now() - overallStart,
      stage: 'thinking',
    };
  }

  const stage2Model =
    stage2ReportedModel ?? classifierSettings.stage2.effectiveModel;
  // Audit-trail at debug level for the stage-2 verdict — both ALLOW
  // (where stage 1 flagged but stage 2 cleared) and the implicit BLOCK
  // (stage 2 confirmed). The reason+thinking already carry the full
  // explanation; this line just makes the verdict grep-able.
  debugLogger.debug(
    `${stage2.shouldBlock ? 'BLOCK' : 'ALLOW'} stage=thinking ` +
      `model=${stage2Model} tool=${input.toolName} durationMs=${Date.now() - overallStart}`,
  );
  return {
    shouldBlock: stage2.shouldBlock,
    // Stage-2 reason is LLM-generated and ends up interpolated into the
    // main model's tool-error message; sanitize at the boundary.
    reason: stage2.shouldBlock ? sanitizeClassifierReason(stage2.reason) : '',
    thinking: stage2.thinking,
    model: stage2Model,
    durationMs: Date.now() - overallStart,
    stage: 'thinking',
  };
}

function resolveClassifierSettings(config: Config): ClassifierSettings {
  const classifier = config.getAutoModeSettings().classifier;
  return {
    stage1: resolveClassifierStageModel('stage1Model', config, {
      logWarnings: true,
    }),
    stage2: resolveClassifierStageModel('stage2Model', config, {
      logWarnings: true,
    }),
    stage1TimeoutMs: resolveTimeoutMs(
      classifier?.timeouts?.stage1Ms,
      STAGE1_TIMEOUT_MS,
    ),
    stage2TimeoutMs: resolveTimeoutMs(
      classifier?.timeouts?.stage2Ms,
      STAGE2_TIMEOUT_MS,
    ),
    stage2ThinkingEnabled: classifier?.thinking?.stage2Enabled === true,
  };
}

function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value < MIN_CLASSIFIER_TIMEOUT_MS
  ) {
    debugLogger.warn(
      `Classifier timeout ${value}ms below ${MIN_CLASSIFIER_TIMEOUT_MS}ms floor, using default ${fallback}ms`,
    );
  }
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_CLASSIFIER_TIMEOUT_MS
    ? value
    : fallback;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function splitModelEndpointPin(selector: string): {
  model: string;
  baseUrl?: string;
} {
  const idx = selector.indexOf('\0');
  if (idx < 0) return { model: selector };
  const model = selector.slice(0, idx);
  if (!model) return { model };
  return {
    model,
    baseUrl: selector.slice(idx + 1) || undefined,
  };
}

function stripModelEndpointPin(selector: string): string {
  return splitModelEndpointPin(selector).model || selector;
}

function isValidClassifierModelSelector(
  trimmed: string,
  config: Config,
): boolean {
  const nulIndex = trimmed.indexOf('\0');
  const modelPart = nulIndex >= 0 ? trimmed.slice(0, nulIndex) : trimmed;
  const pinPart = nulIndex >= 0 ? trimmed.slice(nulIndex + 1) : undefined;

  if (!modelPart || modelPart.length > MAX_BARE_MODEL_ID_LENGTH) return false;
  if (hasAsciiControlChar(modelPart)) return false;
  if (pinPart !== undefined && (!pinPart || hasAsciiControlChar(pinPart))) {
    return false;
  }
  if (
    pinPart !== undefined &&
    (modelPart === 'fast' || modelPart === 'inherit')
  ) {
    return false;
  }
  if (
    modelPart === '__proto__' ||
    modelPart === 'constructor' ||
    modelPart === 'prototype'
  ) {
    return false;
  }

  try {
    resolveModelId(modelPart, buildModelIdContext(config));
    return true;
  } catch {
    return false;
  }
}

export function resolveClassifierStageModel(
  stageKey: 'stage1Model' | 'stage2Model',
  config: Config,
  options: { logWarnings?: boolean } = {},
): ResolvedClassifierStageModel {
  const classifier = config.getAutoModeSettings?.().classifier;
  const rawOverride: unknown = classifier?.[stageKey];
  const fastModel = config.getFastModel?.()?.trim() || undefined;
  const mainModel = config.getModel?.()?.trim() || undefined;

  const fallbackSelector = fastModel ?? mainModel;
  const fallbackSource: ClassifierModelSource = fastModel
    ? 'fastModel'
    : mainModel
      ? 'mainModel'
      : 'unknown';
  const fallbackDisplay = fallbackSelector
    ? stripModelEndpointPin(fallbackSelector)
    : 'unknown';

  if (rawOverride === undefined) {
    return {
      effectiveModel: fallbackDisplay,
      ...(fallbackSelector && { selector: fallbackSelector }),
      source: fallbackSource,
    };
  }

  if (typeof rawOverride !== 'string' || rawOverride.trim().length === 0) {
    if (options.logWarnings) {
      debugLogger.warn(
        `Classifier ${stageKey} is blank or non-string; falling back to ${fallbackDisplay}`,
      );
    }
    return {
      configuredModel:
        typeof rawOverride === 'string' ? rawOverride : String(rawOverride),
      effectiveModel: fallbackDisplay,
      ...(fallbackSelector && { selector: fallbackSelector }),
      source: fallbackSource,
      overrideIssue: 'blank',
    };
  }

  const trimmed = rawOverride.trim();
  if (!isValidClassifierModelSelector(trimmed, config)) {
    if (options.logWarnings) {
      debugLogger.warn(
        `Classifier ${stageKey} is invalid; falling back to ${fallbackDisplay}`,
      );
    }
    return {
      configuredModel: rawOverride,
      effectiveModel: fallbackDisplay,
      ...(fallbackSelector && { selector: fallbackSelector }),
      source: fallbackSource,
      overrideIssue: 'invalid',
    };
  }

  const { model: modelPart } = splitModelEndpointPin(trimmed);

  if (modelPart === 'inherit') {
    return {
      configuredModel: rawOverride,
      ...(mainModel && { sideQueryModel: mainModel, selector: mainModel }),
      effectiveModel: mainModel ? stripModelEndpointPin(mainModel) : 'unknown',
      source: mainModel ? stageKey : 'unknown',
    };
  }

  if (modelPart === 'fast') {
    if (fastModel) {
      return {
        configuredModel: rawOverride,
        sideQueryModel: fastModel,
        effectiveModel: stripModelEndpointPin(fastModel),
        selector: fastModel,
        source: stageKey,
      };
    }
    return {
      configuredModel: rawOverride,
      effectiveModel: mainModel ? stripModelEndpointPin(mainModel) : 'unknown',
      ...(mainModel && { selector: mainModel }),
      source: mainModel ? 'mainModel' : 'unknown',
    };
  }

  return {
    configuredModel: rawOverride,
    sideQueryModel: trimmed,
    effectiveModel: modelPart,
    selector: trimmed,
    source: stageKey,
  };
}

function normalizeClassifierSelectorForRouteCheck(
  selector: string,
  config: Config,
): string {
  const { model, baseUrl } = splitModelEndpointPin(selector);
  if (baseUrl === undefined) return selector;
  const mainBaseUrl = config.getContentGeneratorConfig().baseUrl;
  const normalizedPin = baseUrl.trim().replace(/\/+$/, '');
  const normalizedMain = mainBaseUrl?.trim().replace(/\/+$/, '');
  if (!normalizedPin || !normalizedMain || normalizedPin !== normalizedMain) {
    return selector;
  }
  return `${model}\0${mainBaseUrl}`;
}

export function isClassifierModelSameAsMain(
  selection: Pick<ResolvedClassifierStageModel, 'selector' | 'source'>,
  config: Config,
): boolean {
  if (selection.source === 'mainModel') return true;
  if (!selection.selector) return false;
  if (typeof config.getContentGeneratorConfig !== 'function') return false;
  return isMainRouteSelector(
    normalizeClassifierSelectorForRouteCheck(selection.selector, config),
    config,
  );
}

export function classifierStageFallsBackToMainModel(
  selection: Pick<ResolvedClassifierStageModel, 'selector' | 'source'>,
  config: Config,
): boolean {
  if (isClassifierModelSameAsMain(selection, config)) return true;
  if (
    !selection.selector ||
    typeof config.getContentGeneratorConfig !== 'function'
  ) {
    return false;
  }
  const mainConfig = config.getContentGeneratorConfig();
  const mainModel = config.getModel?.()?.trim();
  if (!mainConfig || !mainModel) return false;

  const { model: modelPart, baseUrl: pin } = splitModelEndpointPin(
    selection.selector,
  );
  if (!modelPart) return false;

  let resolved: ResolvedModelId | undefined;
  try {
    resolved = resolveModelId(modelPart, buildModelIdContext(config));
  } catch {
    return false;
  }
  if (!resolved) return false;

  const spelledAuthType = getSpelledAuthType(modelPart);
  const matched = lookupConfiguredModel(
    config,
    resolved.modelId,
    spelledAuthType ?? resolved.authType,
    spelledAuthType !== undefined,
    pin,
  );
  if (matched) return false;

  const foreignAuth =
    spelledAuthType !== undefined &&
    mainConfig.authType !== undefined &&
    spelledAuthType !== mainConfig.authType;
  const pinDiffers = pin !== undefined && pin !== mainConfig.baseUrl;
  return foreignAuth || pinDiffers;
}

function trackStageResponse(
  review: AutoApprovalReview | undefined,
  onModel: (model: string) => void,
): (model: string, usage?: GenerateContentResponseUsageMetadata) => void {
  return (model, usage) => {
    onModel(model);
    review?.response(model, usage);
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────

/**
 * The classifier's `reason` string is generated by a separate LLM and gets
 * interpolated into the tool error message that the main model reads next.
 * Strip pseudo-tags and clamp the length so a hostile classifier output
 * cannot impersonate a system message or stage a multi-paragraph injection
 * against the main agent.
 *
 * Exposed so callers that interpolate `decision.reason` into user-visible
 * or model-visible strings get a defended version.
 */
export function sanitizeClassifierReason(raw: string): string {
  if (!raw) return raw;

  // Drop `<...>` pseudo-tags ("<system>...", "<user>...") that could be
  // parsed as control fences by the main model's prompt.
  //
  // Replace iteratively until the string stabilises. A single `/g` pass
  // can leave residual `<>` if the input was crafted to overlap (CodeQL
  // 223). Bounded by a small iteration cap so the loop is always O(n)
  // regardless of how the attacker structures the string.
  let stripped = raw;
  for (let i = 0; i < 8; i++) {
    const next = stripped.replace(/<[^>]*>/g, '');
    if (next === stripped) break;
    stripped = next;
  }

  return (
    stripped
      // Collapse newlines / runs of whitespace — defeats multi-paragraph
      // attempts to stage a fake "instruction block".
      .replace(/\s+/g, ' ')
      .trim()
      // Hard cap on length. 200 chars is plenty for a one-line reason.
      .slice(0, 200)
  );
}

function isServiceFailure(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (!isAbortError(error) && !isContextLengthExceededError(error))
  );
}

function failUnavailable(
  baseMessage: string,
  err: unknown,
  stage: ClassifierResult['stage'],
  startedAt: number,
  model: string,
  signal?: AbortSignal,
): ClassifierResult {
  const reason = isContextLengthExceededError(err)
    ? 'Conversation transcript exceeds classifier context window'
    : baseMessage;
  // Log the underlying error so operators can distinguish timeout / API /
  // schema-validation / context-overflow failure modes when AUTO mode
  // starts routing every call to manual approval. The public `ClassifierResult`
  // carries the sanitized `reason`, `unavailable`, and the stricter
  // `serviceFailure` subset that drives classifier health.
  debugLogger.warn(
    `failUnavailable stage=${stage} model=${model} ` +
      `durationMs=${Date.now() - startedAt} ` +
      `reason="${reason}" cause="${errMessage(err)}"`,
  );
  return {
    shouldBlock: true,
    reason,
    unavailable: true,
    serviceFailure: signal !== undefined && isServiceFailure(err, signal),
    model,
    durationMs: Date.now() - startedAt,
    stage,
  };
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  try {
    return String(err);
  } catch {
    return '<unstringifiable error>';
  }
}

function getModelLabel(config: Config): string {
  const fallback =
    config.getFastModel?.()?.trim() || config.getModel?.()?.trim();
  return fallback ? stripModelEndpointPin(fallback) : 'unknown';
}

// Re-export Content type for callers that build inputs.
export type { Content };
