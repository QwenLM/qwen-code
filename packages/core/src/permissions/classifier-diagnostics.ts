/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { tryResolveModelProtocol } from '../models/modelRegistry.js';
import { ToolNames } from '../tools/tool-names.js';
import { AuthType } from '../utils/auth-type.js';
import { buildModelIdContext, resolveModelId } from '../utils/modelId.js';
import {
  classifierStageFallsBackToMainModel,
  isClassifierModelSameAsMain,
  MIN_CLASSIFIER_TIMEOUT_MS,
  resolveClassifierStageModel,
  splitModelEndpointPin,
  STAGE1_TIMEOUT_MS,
  STAGE2_TIMEOUT_MS,
  type ClassifierModelSource,
  type ResolvedClassifierStageModel,
} from './classifier.js';
import {
  MAX_USER_HINT_LENGTH,
  MAX_USER_HINTS_PER_SECTION,
} from './classifier-prompts/system-prompt.js';
import {
  lookupConfiguredModel,
  type MatchedRegistryModel,
} from './classifier-registry.js';
import { parseRule } from './rule-parser.js';

export type { ClassifierModelSource };

/** Upper recommended bound for Stage 1 timeout before emitting a warning. */
export const STAGE1_TIMEOUT_HIGH_WARN_MS = 60_000;
/** Upper recommended bound for Stage 2 timeout before emitting a warning. */
export const STAGE2_TIMEOUT_HIGH_WARN_MS = 120_000;
/** Minimum recommended Stage 2 timeout when API-level thinking is enabled. */
export const STAGE2_THINKING_MIN_RECOMMENDED_TIMEOUT_MS = 15_000;

export type ClassifierStageName = 'stage1' | 'stage2' | 'mainFallback';

export type DiagnosticSeverity = 'info' | 'warning' | 'error';

export type AutoModeDiagnosticCode =
  | 'blank_model_override'
  | 'invalid_model_override'
  | 'incompatible_model_override'
  | 'unregistered_model_override'
  | 'timeout_below_floor'
  | 'timeout_too_high'
  | 'stage2_timeout_shorter_than_stage1'
  | 'stage2_thinking_enabled_tight_timeout'
  | 'stage1_same_as_main_no_fallback'
  | 'classify_all_shell_allow_conflict'
  | 'conflicting_hints'
  | 'deprecated_deny_hints'
  | 'hint_length_exceeded'
  | 'hint_count_exceeded'
  | 'mcp_arguments_not_forwarded'
  | 'cross_provider_data_flow';

export interface ClassifierModelRouteSummary {
  configuredModel?: string;
  effectiveModel: string;
  modelId?: string;
  source: ClassifierModelSource;
  authType?: AuthType;
  provider?: string;
  baseUrl?: string;
  usesMainRoute: boolean;
  registered?: boolean;
}

export interface ClassifierMainFallbackSummary {
  enabled: boolean;
  disabledReason?: 'same_as_stage1' | 'falls_back_to_main' | 'no_main_model';
  route: ClassifierModelRouteSummary;
  timeoutMs: number;
}

export interface ClassifierTimeoutSummary {
  stage1Ms: number;
  stage1Source: 'configured' | 'default';
  stage2Ms: number;
  stage2Source: 'configured' | 'default';
}

export interface ClassifierEndpointSummary {
  stages: readonly ClassifierStageName[];
  authType?: AuthType;
  provider?: string;
  baseUrl?: string;
  models: readonly string[];
}

export interface ClassifierDataFlowSummary {
  endpoints: readonly ClassifierEndpointSummary[];
  usesDistinctClassifierEndpoint: boolean;
  forwardsMcpArguments: boolean;
  classifyAllShell: boolean;
}

export interface AutoModeDiagnosticFinding {
  code: AutoModeDiagnosticCode;
  severity: DiagnosticSeverity;
  path: string;
  message: string;
  suggestion: string;
}

export interface AutoModeConfigDiagnostics {
  stages: {
    stage1: ClassifierModelRouteSummary;
    stage2: ClassifierModelRouteSummary;
    mainFallback: ClassifierMainFallbackSummary;
  };
  timeouts: ClassifierTimeoutSummary;
  stage2ThinkingEnabled: boolean;
  dataFlow: ClassifierDataFlowSummary;
  findings: readonly AutoModeDiagnosticFinding[];
}

const BROAD_SHELL_ALLOW_HINT_PATTERN =
  /\b(?:(?:all|any|every)\s+(?:the\s+)?(?:(?:shell|bash|terminal|sh)\s+)?commands?\b|read[- ]?only\s+(?:shell\s+)?commands?\b)/i;

const SHELL_LIKE_CANONICAL_TOOLS: ReadonlySet<string> = new Set<string>([
  ToolNames.SHELL,
  ToolNames.MONITOR,
]);

/**
 * Pure, side-effect-free diagnostic summary of the active AUTO approval mode
 * configuration: effective per-stage model routing, sanitized provider/baseUrl/
 * authType data-flow summary, and actionable configuration findings.
 */
export function diagnoseAutoModeConfig(
  config: Config,
): AutoModeConfigDiagnostics {
  const settings = config.getAutoModeSettings?.() ?? {};
  const classifier = settings.classifier;
  const findings: AutoModeDiagnosticFinding[] = [];

  const stage1Selection = resolveClassifierStageModel('stage1Model', config, {
    logWarnings: false,
  });
  const stage2Selection = resolveClassifierStageModel('stage2Model', config, {
    logWarnings: false,
  });

  const mainModel = config.getModel?.()?.trim() || undefined;
  const mainSelection: ResolvedClassifierStageModel = {
    effectiveModel: mainModel
      ? splitModelEndpointPin(mainModel).model || mainModel
      : 'unknown',
    ...(mainModel && { selector: mainModel }),
    source: mainModel ? 'mainModel' : 'unknown',
  };

  const stage1Route = resolveRouteSummary(stage1Selection, config);
  const stage2Route = resolveRouteSummary(stage2Selection, config);
  const mainRoute = resolveRouteSummary(mainSelection, config);

  // Stage model findings
  collectStageModelFindings(
    'stage1Model',
    stage1Selection,
    stage1Route,
    config,
    findings,
  );
  collectStageModelFindings(
    'stage2Model',
    stage2Selection,
    stage2Route,
    config,
    findings,
  );

  // Timeouts & thinking findings
  const timeouts = resolveTimeoutSummary(classifier?.timeouts, findings);
  const stage2ThinkingEnabled = classifier?.thinking?.stage2Enabled === true;

  if (timeouts.stage2Ms < timeouts.stage1Ms) {
    findings.push({
      code: 'stage2_timeout_shorter_than_stage1',
      severity: 'warning',
      path: 'permissions.autoMode.classifier.timeouts.stage2Ms',
      message:
        `Stage 2 review timeout (${timeouts.stage2Ms}ms) is shorter than Stage 1 ` +
        `fast timeout (${timeouts.stage1Ms}ms), which can cause frequent Stage 2 timeouts.`,
      suggestion:
        'Set permissions.autoMode.classifier.timeouts.stage2Ms greater than or equal to stage1Ms.',
    });
  }

  if (
    stage2ThinkingEnabled &&
    timeouts.stage2Ms < STAGE2_THINKING_MIN_RECOMMENDED_TIMEOUT_MS
  ) {
    findings.push({
      code: 'stage2_thinking_enabled_tight_timeout',
      severity: 'warning',
      path: 'permissions.autoMode.classifier.thinking.stage2Enabled',
      message:
        `Stage 2 API-level thinking is enabled with a tight timeout (${timeouts.stage2Ms}ms), ` +
        'which increases the risk of unavailable-result timeouts.',
      suggestion:
        `Increase permissions.autoMode.classifier.timeouts.stage2Ms to at least ` +
        `${STAGE2_THINKING_MIN_RECOMMENDED_TIMEOUT_MS}ms or disable thinking.stage2Enabled.`,
    });
  }

  // Main fallback summary and finding
  const mainFallback: ClassifierMainFallbackSummary = !mainModel
    ? {
        enabled: false,
        disabledReason: 'no_main_model',
        route: mainRoute.summary,
        timeoutMs: timeouts.stage2Ms,
      }
    : stage1Route.summary.usesMainRoute
      ? {
          enabled: false,
          disabledReason: stage1Route.fallsBackToMainGenerator
            ? 'falls_back_to_main'
            : 'same_as_stage1',
          route: mainRoute.summary,
          timeoutMs: timeouts.stage2Ms,
        }
      : {
          enabled: true,
          route: mainRoute.summary,
          timeoutMs: timeouts.stage2Ms,
        };

  if (
    !mainFallback.enabled &&
    mainFallback.disabledReason === 'same_as_stage1'
  ) {
    const path =
      stage1Selection.source === 'stage1Model' ||
      (stage1Selection.configuredModel !== undefined &&
        !stage1Selection.overrideIssue)
        ? 'permissions.autoMode.classifier.stage1Model'
        : stage1Selection.source === 'fastModel'
          ? 'fastModel'
          : 'permissions.autoMode.classifier';
    findings.push({
      code: 'stage1_same_as_main_no_fallback',
      severity: 'warning',
      path,
      message:
        `Stage 1 resolves to the same model route as the main session (${safeModelLabel(stage1Route.summary.effectiveModel)}), ` +
        'so Stage 1 timeouts will fall back directly to manual approval without a distinct main-model review.',
      suggestion:
        'Configure a distinct fast model via /model --fast or permissions.autoMode.classifier.stage1Model ' +
        'for lower latency and automatic main-model timeout fallback.',
    });
  }

  // Shell / hints / MCP findings
  const classifyAllShell = settings.classifyAllShell === true;
  const forwardsMcpArguments = settings.mcp?.forwardArguments !== false;

  collectShellAndHintFindings(config, classifyAllShell, findings);

  if (!forwardsMcpArguments) {
    findings.push({
      code: 'mcp_arguments_not_forwarded',
      severity: 'info',
      path: 'permissions.autoMode.mcp.forwardArguments',
      message:
        'MCP tool arguments are not forwarded to the classifier; reviewed third-party MCP calls ' +
        'expose only the tool name and are usually blocked conservatively.',
      suggestion:
        'Set permissions.autoMode.mcp.forwardArguments to true if you want the classifier to evaluate ' +
        'bounded MCP arguments, or add explicit permissions.allow/deny rules for trusted tools.',
    });
  }

  // Data-flow summary & cross-provider transparency notice
  const dataFlow = buildDataFlowSummary(
    stage1Route,
    stage2Route,
    mainFallback,
    mainRoute,
    forwardsMcpArguments,
    classifyAllShell,
  );

  if (dataFlow.usesDistinctClassifierEndpoint) {
    const distinctEndpointEntries = new Map<
      string,
      { summary: ClassifierModelRouteSummary; stages: string[] }
    >();
    for (const [stage, route] of [
      ['stage1', stage1Route],
      ['stage2', stage2Route],
    ] as const) {
      if (
        route.summary.usesMainRoute ||
        endpointMatchesMain(
          route.summary,
          route.endpointIdentity,
          mainRoute.summary,
          mainRoute.endpointIdentity,
        )
      ) {
        continue;
      }
      const key = JSON.stringify([
        route.endpointIdentity ?? `unknown:${stage}`,
        route.summary.authType ?? null,
        route.summary.provider ?? null,
      ]);
      const existing = distinctEndpointEntries.get(key);
      if (existing) {
        existing.stages.push(stage);
      } else {
        distinctEndpointEntries.set(key, {
          summary: route.summary,
          stages: [stage],
        });
      }
    }
    const distinctEndpoints = Array.from(distinctEndpointEntries.values()).map(
      ({ summary, stages }) =>
        formatEndpointIdentityLabel(summary, stages.join(', ')),
    );
    findings.push({
      code: 'cross_provider_data_flow',
      severity: 'info',
      path: 'permissions.autoMode.classifier',
      message:
        'AUTO classifier stages send filtered user intent and projected tool calls to an endpoint ' +
        `different from the main session (${distinctEndpoints.join(', ')}).`,
      suggestion:
        'Verify that all configured classifier model endpoints meet your data-residency and privacy requirements.',
    });
  }

  return {
    stages: {
      stage1: stage1Route.summary,
      stage2: stage2Route.summary,
      mainFallback,
    },
    timeouts,
    stage2ThinkingEnabled,
    dataFlow,
    findings,
  };
}

export function sessionAutoDiagnostics(config: Config) {
  const { stages, findings } = diagnoseAutoModeConfig(config);
  const apiKey = config.getContentGeneratorConfig?.()?.apiKey;
  const stage = ({ modelId, source }: ClassifierModelRouteSummary) => ({
    source,
    model:
      modelId &&
      /^[a-z0-9][a-z0-9._-]{0,95}(?:\/[a-z0-9][a-z0-9._-]{0,95})?(?::[a-z0-9][a-z0-9._-]{0,95})?$/i.test(
        modelId,
      ) &&
      !/(?:^|[/:])(?:sk-|ak-|AIza|AKIA|gh[pousr]_|github_pat_|https?\b)|secret|token|api[-_]?key|password/i.test(
        modelId,
      ) &&
      !(apiKey && modelId.includes(apiKey))
        ? modelId
        : null,
  });
  return {
    stage1: stage(stages.stage1),
    stage2: stage(stages.stage2),
    mainFallback: stages.mainFallback.enabled
      ? stage(stages.mainFallback.route)
      : null,
    health: config.peekClassifierHealth() ?? { state: 'unavailable' },
    findings: findings.map(({ code, severity, path }) => ({
      code,
      severity,
      stage:
        code === 'stage1_same_as_main_no_fallback' ||
        /\.stage1(Model|Ms)$/.test(path)
          ? 'stage1'
          : /\.stage2(Model|Ms|Enabled)$/.test(path)
            ? 'stage2'
            : null,
    })),
  };
}

function resolveRouteSummary(
  selection: ResolvedClassifierStageModel,
  config: Config,
): {
  summary: ClassifierModelRouteSummary;
  matchedModel?: MatchedRegistryModel;
  requestedAuthType?: AuthType;
  fallsBackToMainGenerator: boolean;
  endpointIdentity?: string;
} {
  const mainConfig = config.getContentGeneratorConfig?.();
  const mainAuthType = mainConfig?.authType;
  const mainBaseUrl = sanitizeBaseUrl(mainConfig?.baseUrl);

  if (!selection.selector) {
    return {
      summary: {
        ...(selection.configuredModel !== undefined && {
          configuredModel: sanitizeConfiguredModel(selection.configuredModel),
        }),
        effectiveModel: sanitizeModelPart(selection.effectiveModel),
        source: selection.source,
        usesMainRoute: false,
      },
      fallsBackToMainGenerator: false,
    };
  }

  const { model: modelPart, baseUrl: pin } = splitModelEndpointPin(
    selection.selector,
  );
  let resolved;
  try {
    resolved = resolveModelId(modelPart, buildModelIdContext(config));
  } catch {
    resolved = undefined;
  }

  const requestedId = resolved?.modelId ?? modelPart;
  const direct = isClassifierModelSameAsMain(selection, config);
  const matchedModel = lookupConfiguredModel(
    config,
    requestedId,
    resolved?.authType,
    pin,
  );

  const allConfigured = config.getAllConfiguredModels?.();
  const hasRegistry = Array.isArray(allConfigured) && allConfigured.length > 0;
  const registered = matchedModel ? true : hasRegistry ? false : undefined;

  const fallsBackToMainGenerator =
    !direct &&
    !matchedModel &&
    classifierStageFallsBackToMainModel(selection, config);
  const usesMainRoute = direct || fallsBackToMainGenerator;
  const effectiveModel = fallsBackToMainGenerator
    ? splitModelEndpointPin(config.getModel()).model
    : selection.effectiveModel;
  const modelId = fallsBackToMainGenerator ? effectiveModel : requestedId;

  let authType: AuthType | undefined;
  let baseUrl: string | undefined;
  let provider: string | undefined;
  let rawEndpointUrl: string | undefined;

  if (usesMainRoute) {
    authType = mainAuthType ?? matchedModel?.authType ?? resolved?.authType;
    baseUrl = mainBaseUrl ?? sanitizeBaseUrl(matchedModel?.baseUrl);
    rawEndpointUrl = mainConfig?.baseUrl ?? matchedModel?.baseUrl;
    provider =
      resolveProviderId(
        config,
        authType,
        modelId,
        mainConfig?.baseUrl ?? matchedModel?.registryBaseUrl,
      ) ?? authType;
  } else if (matchedModel) {
    authType = matchedModel.authType;
    baseUrl = sanitizeBaseUrl(matchedModel.baseUrl ?? pin);
    rawEndpointUrl = matchedModel.baseUrl ?? pin;
    provider =
      resolveProviderId(
        config,
        authType,
        matchedModel.id,
        matchedModel.registryBaseUrl ?? pin ?? matchedModel.baseUrl,
      ) ?? authType;
  } else {
    authType = resolved?.authType ?? mainAuthType;
    baseUrl = sanitizeBaseUrl(pin) ?? mainBaseUrl;
    rawEndpointUrl = pin !== undefined ? pin : mainConfig?.baseUrl;
    provider = authType;
  }

  return {
    summary: {
      ...(selection.configuredModel !== undefined && {
        configuredModel: sanitizeConfiguredModel(selection.configuredModel),
      }),
      effectiveModel: sanitizeModelPart(effectiveModel),
      modelId: sanitizeModelPart(modelId),
      source: selection.source,
      ...(authType !== undefined && { authType }),
      ...(provider !== undefined && { provider }),
      ...(baseUrl !== undefined && { baseUrl }),
      usesMainRoute,
      ...(registered !== undefined && { registered }),
    },
    matchedModel,
    requestedAuthType: resolved?.authType,
    fallsBackToMainGenerator,
    endpointIdentity: endpointIdentityForBaseUrl(rawEndpointUrl),
  };
}

function collectStageModelFindings(
  stageKey: 'stage1Model' | 'stage2Model',
  selection: ResolvedClassifierStageModel,
  resolved: ReturnType<typeof resolveRouteSummary>,
  config: Config,
  findings: AutoModeDiagnosticFinding[],
): void {
  const path = `permissions.autoMode.classifier.${stageKey}`;
  const stageLabel = stageKey === 'stage1Model' ? 'Stage 1' : 'Stage 2';

  if (selection.overrideIssue === 'blank') {
    findings.push({
      code: 'blank_model_override',
      severity: 'warning',
      path,
      message:
        `${stageLabel} model override is blank or non-string; runtime ignores it and falls back to ` +
        `${safeModelLabel(selection.effectiveModel)} (${selection.source}).`,
      suggestion: `Remove ${path} to inherit fastModel/mainModel cleanly, or set a valid model ID or authType:modelId.`,
    });
    return;
  }

  if (selection.overrideIssue === 'invalid') {
    findings.push({
      code: 'invalid_model_override',
      severity: 'error',
      path,
      message:
        `${stageLabel} model override has an invalid selector format; runtime ignores it and falls back to ` +
        `${safeModelLabel(selection.effectiveModel)} (${selection.source}).`,
      suggestion: `Update ${path} to a valid model ID (e.g. "qwen-turbo") or "authType:modelId" selector.`,
    });
    return;
  }

  if (selection.source !== stageKey) return;

  const matched = resolved.matchedModel;
  if (
    matched &&
    (matched.voiceOnly ||
      matched.imageOnly ||
      matched.visionOnly ||
      matched.realtimeOnly ||
      matched.videoOnly)
  ) {
    const capabilityFlag = matched.videoOnly
      ? 'videoOnly'
      : matched.voiceOnly
        ? 'voiceOnly'
        : matched.imageOnly
          ? 'imageOnly'
          : matched.visionOnly
            ? 'visionOnly'
            : 'realtimeOnly';
    findings.push({
      code: 'incompatible_model_override',
      severity: 'error',
      path,
      message:
        `${stageLabel} model "${safeModelLabel(resolved.summary.effectiveModel)}" is marked ${capabilityFlag} ` +
        'and cannot run structured text classification.',
      suggestion: `Select a text/chat-capable model for ${path} (or remove the override to inherit fastModel/mainModel).`,
    });
    return;
  }

  const trimmedConfigured = selection.configuredModel?.trim();
  if (trimmedConfigured === 'inherit' || trimmedConfigured === 'fast') return;
  if (resolved.summary.usesMainRoute && !resolved.fallsBackToMainGenerator)
    return;

  if (resolved.summary.registered === false) {
    const requestedModel = safeModelLabel(selection.effectiveModel);
    const mainAuthType = config.getContentGeneratorConfig?.()?.authType;
    const isCrossAuth =
      resolved.requestedAuthType !== undefined &&
      mainAuthType !== undefined &&
      resolved.requestedAuthType !== mainAuthType;
    findings.push({
      code: 'unregistered_model_override',
      severity: 'warning',
      path,
      message: isCrossAuth
        ? `${stageLabel} model "${requestedModel}" is not registered under ` +
          `authType "${resolved.requestedAuthType}"; runtime cannot build a separate client and will fall back to the main session route.`
        : resolved.fallsBackToMainGenerator
          ? `${stageLabel} model "${requestedModel}" is not registered at the pinned endpoint; runtime will fall back to the main session route.`
          : `${stageLabel} model "${requestedModel}" was not found in configured modelProviders; ` +
            'runtime will reuse the active session endpoint, which may fail if the endpoint does not serve this model ID.',
      suggestion: `Verify the model ID spelling or register it under modelProviders before setting ${path}.`,
    });
  }
}

function resolveTimeoutSummary(
  timeouts:
    | {
        stage1Ms?: number;
        stage2Ms?: number;
      }
    | undefined,
  findings: AutoModeDiagnosticFinding[],
): ClassifierTimeoutSummary {
  const stage1 = evaluateStageTimeout(
    'stage1Ms',
    timeouts?.stage1Ms,
    STAGE1_TIMEOUT_MS,
    STAGE1_TIMEOUT_HIGH_WARN_MS,
    findings,
  );
  const stage2 = evaluateStageTimeout(
    'stage2Ms',
    timeouts?.stage2Ms,
    STAGE2_TIMEOUT_MS,
    STAGE2_TIMEOUT_HIGH_WARN_MS,
    findings,
  );

  return {
    stage1Ms: stage1.effectiveMs,
    stage1Source: stage1.source,
    stage2Ms: stage2.effectiveMs,
    stage2Source: stage2.source,
  };
}

function evaluateStageTimeout(
  key: 'stage1Ms' | 'stage2Ms',
  raw: unknown,
  fallbackMs: number,
  highWarnMs: number,
  findings: AutoModeDiagnosticFinding[],
): { effectiveMs: number; source: 'configured' | 'default' } {
  const path = `permissions.autoMode.classifier.timeouts.${key}`;
  const label = key === 'stage1Ms' ? 'Stage 1' : 'Stage 2';

  if (raw === undefined) {
    return { effectiveMs: fallbackMs, source: 'default' };
  }

  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    raw < MIN_CLASSIFIER_TIMEOUT_MS
  ) {
    const rawDisplay =
      typeof raw === 'number' ? String(raw) : safeModelLabel(String(raw));
    findings.push({
      code: 'timeout_below_floor',
      severity: 'warning',
      path,
      message:
        `${label} timeout (${rawDisplay}) is invalid or below the ${MIN_CLASSIFIER_TIMEOUT_MS}ms floor; ` +
        `runtime ignores it and uses the default ${fallbackMs}ms.`,
      suggestion: `Set ${path} to a finite number >= ${MIN_CLASSIFIER_TIMEOUT_MS}ms, or remove it to use the default.`,
    });
    return { effectiveMs: fallbackMs, source: 'default' };
  }

  if (raw > highWarnMs) {
    findings.push({
      code: 'timeout_too_high',
      severity: 'warning',
      path,
      message:
        `${label} timeout (${raw}ms) exceeds the recommended ${highWarnMs}ms ceiling ` +
        'and can stall tool calls for a long period when the endpoint is unresponsive.',
      suggestion: `Lower ${path} to ${highWarnMs}ms or less.`,
    });
  }

  return { effectiveMs: raw, source: 'configured' };
}

function collectShellAndHintFindings(
  config: Config,
  classifyAllShell: boolean,
  findings: AutoModeDiagnosticFinding[],
): void {
  const settings = config.getAutoModeSettings?.() ?? {};
  const hints = settings.hints ?? {};
  const allowHints = Array.isArray(hints.allow) ? hints.allow : [];
  const softDenyHints = Array.isArray(hints.softDeny) ? hints.softDeny : [];
  const legacyDenyHints = Array.isArray(hints.deny) ? hints.deny : [];
  const hardDenyHints = Array.isArray(hints.hardDeny) ? hints.hardDeny : [];
  const environmentHints = Array.isArray(settings.environment)
    ? settings.environment
    : [];

  if (classifyAllShell) {
    const allowRules = config.getPermissionsAllow?.() ?? [];
    const shellAllowRules = allowRules.filter((rule) =>
      SHELL_LIKE_CANONICAL_TOOLS.has(parseRule(rule).toolName),
    );
    const broadShellAllowHints = allowHints.filter(
      (entry): entry is string =>
        typeof entry === 'string' && BROAD_SHELL_ALLOW_HINT_PATTERN.test(entry),
    );
    if (shellAllowRules.length > 0 || broadShellAllowHints.length > 0) {
      const reasons: string[] = [];
      if (shellAllowRules.length > 0) {
        reasons.push(
          `${shellAllowRules.length} shell permissions.allow rule(s) still route through the classifier`,
        );
      }
      if (broadShellAllowHints.length > 0) {
        reasons.push(
          `${broadShellAllowHints.length} permissions.autoMode.hints.allow entry(ies) match broad shell/read-only phrasing (ignore if this hint is meant to narrow)`,
        );
      }
      findings.push({
        code: 'classify_all_shell_allow_conflict',
        severity: shellAllowRules.length > 0 ? 'warning' : 'info',
        path: 'permissions.autoMode.classifyAllShell',
        message:
          `classifyAllShell is enabled while ${reasons.join(' and ')}; ` +
          'this adds classifier latency to every shell call despite permissive rules/hints.',
        suggestion:
          'Disable classifyAllShell if read-only shell commands should skip review, or narrow broad allow hints/rules.',
      });
    }
  }

  // Conflicting hints: allow vs hardDeny / softDeny(+deny)
  const normalizedAllow = new Set(
    allowHints
      .filter((entry): entry is string => typeof entry === 'string')
      .map(normalizeHint)
      .filter(Boolean),
  );
  if (normalizedAllow.size > 0) {
    const mergedSoftDeny = [...softDenyHints, ...legacyDenyHints];
    const hardConflicts = countNormalizedOverlap(
      normalizedAllow,
      hardDenyHints,
    );
    const softConflicts = countNormalizedOverlap(
      normalizedAllow,
      mergedSoftDeny,
    );
    if (hardConflicts > 0 || softConflicts > 0) {
      const parts: string[] = [];
      if (hardConflicts > 0) {
        parts.push(
          `${hardConflicts} duplicate entry(ies) in allow and hardDeny (hardDeny always wins)`,
        );
      }
      if (softConflicts > 0) {
        parts.push(
          `${softConflicts} duplicate entry(ies) in allow and softDeny/deny`,
        );
      }
      findings.push({
        code: 'conflicting_hints',
        severity: 'warning',
        path: 'permissions.autoMode.hints',
        message: `Conflicting classifier hints detected: ${parts.join('; ')}.`,
        suggestion:
          'Remove the conflicting entries from one side; use permissions.allow or permissions.deny for deterministic hard rules.',
      });
    }
  }

  if (legacyDenyHints.length > 0) {
    findings.push({
      code: 'deprecated_deny_hints',
      severity: 'info',
      path: 'permissions.autoMode.hints.deny',
      message:
        `permissions.autoMode.hints.deny (${legacyDenyHints.length} entry(ies)) is deprecated ` +
        'and merged into softDeny at runtime.',
      suggestion:
        'Migrate entries from permissions.autoMode.hints.deny to softDeny or hardDeny.',
    });
  }

  // Length caps (system-prompt.ts truncates entries > MAX_USER_HINT_LENGTH)
  const lengthSections: Array<{ path: string; entries: readonly unknown[] }> = [
    { path: 'permissions.autoMode.hints.allow', entries: allowHints },
    { path: 'permissions.autoMode.hints.softDeny', entries: softDenyHints },
    { path: 'permissions.autoMode.hints.deny', entries: legacyDenyHints },
    { path: 'permissions.autoMode.hints.hardDeny', entries: hardDenyHints },
    { path: 'permissions.autoMode.environment', entries: environmentHints },
  ];
  for (const section of lengthSections) {
    const overLimit = section.entries.filter(
      (entry): entry is string =>
        typeof entry === 'string' && entry.length > MAX_USER_HINT_LENGTH,
    ).length;
    if (overLimit > 0) {
      findings.push({
        code: 'hint_length_exceeded',
        severity: 'warning',
        path: section.path,
        message:
          `${overLimit} entry(ies) in ${section.path} exceed the ${MAX_USER_HINT_LENGTH}-character limit ` +
          'and will be truncated in the classifier prompt.',
        suggestion: `Shorten each entry in ${section.path} to ${MAX_USER_HINT_LENGTH} characters or fewer.`,
      });
    }
  }

  // Section count caps (system-prompt.ts keeps at most MAX_USER_HINTS_PER_SECTION)
  const countSections: Array<{
    path: string;
    count: number;
    label: string;
  }> = [
    {
      path: 'permissions.autoMode.hints.allow',
      count: allowHints.length,
      label: 'hints.allow',
    },
    {
      path: 'permissions.autoMode.hints.softDeny',
      count: softDenyHints.length + legacyDenyHints.length,
      label:
        legacyDenyHints.length > 0
          ? 'merged hints.softDeny + hints.deny'
          : 'hints.softDeny',
    },
    {
      path: 'permissions.autoMode.hints.hardDeny',
      count: hardDenyHints.length,
      label: 'hints.hardDeny',
    },
    {
      path: 'permissions.autoMode.environment',
      count: environmentHints.length,
      label: 'environment',
    },
  ];
  for (const section of countSections) {
    if (section.count > MAX_USER_HINTS_PER_SECTION) {
      findings.push({
        code: 'hint_count_exceeded',
        severity: 'warning',
        path: section.path,
        message:
          `${section.label} has ${section.count} entries, exceeding the ${MAX_USER_HINTS_PER_SECTION}-entry cap; ` +
          `the extra ${section.count - MAX_USER_HINTS_PER_SECTION} entry(ies) are dropped at runtime.`,
        suggestion: `Consolidate ${section.label} to ${MAX_USER_HINTS_PER_SECTION} entries or fewer.`,
      });
    }
  }
}

function buildDataFlowSummary(
  stage1: ReturnType<typeof resolveRouteSummary>,
  stage2: ReturnType<typeof resolveRouteSummary>,
  mainFallback: ClassifierMainFallbackSummary,
  mainRoute: ReturnType<typeof resolveRouteSummary>,
  forwardsMcpArguments: boolean,
  classifyAllShell: boolean,
): ClassifierDataFlowSummary {
  const activeStages: Array<{
    stage: ClassifierStageName;
    flow: ClassifierModelRouteSummary;
    endpointIdentity?: string;
  }> = [
    {
      stage: 'stage1',
      flow: stage1.summary,
      endpointIdentity: stage1.endpointIdentity,
    },
    {
      stage: 'stage2',
      flow: stage2.summary,
      endpointIdentity: stage2.endpointIdentity,
    },
  ];
  if (mainFallback.enabled) {
    activeStages.push({
      stage: 'mainFallback',
      flow: mainFallback.route,
      endpointIdentity: mainRoute.endpointIdentity,
    });
  }

  const endpointMap = new Map<
    string,
    {
      stages: ClassifierStageName[];
      authType?: AuthType;
      provider?: string;
      baseUrl?: string;
      models: string[];
    }
  >();

  for (const { stage, flow, endpointIdentity } of activeStages) {
    const key = JSON.stringify([
      flow.authType ?? null,
      endpointIdentity ?? `unknown:${stage}`,
    ]);
    let entry = endpointMap.get(key);
    if (!entry) {
      entry = {
        stages: [],
        ...(flow.authType !== undefined && { authType: flow.authType }),
        ...(flow.provider !== undefined && { provider: flow.provider }),
        ...(flow.baseUrl !== undefined && { baseUrl: flow.baseUrl }),
        models: [],
      };
      endpointMap.set(key, entry);
    }
    entry.stages.push(stage);
    if (!entry.models.includes(flow.effectiveModel)) {
      entry.models.push(flow.effectiveModel);
    }
  }

  const endpoints: ClassifierEndpointSummary[] = Array.from(
    endpointMap.values(),
  );

  const usesDistinctClassifierEndpoint = [stage1, stage2].some(
    (route) =>
      !route.summary.usesMainRoute &&
      !endpointMatchesMain(
        route.summary,
        route.endpointIdentity,
        mainRoute.summary,
        mainRoute.endpointIdentity,
      ),
  );

  return {
    endpoints,
    usesDistinctClassifierEndpoint,
    forwardsMcpArguments,
    classifyAllShell,
  };
}

function endpointMatchesMain(
  candidate: {
    authType?: AuthType;
    provider?: string;
    baseUrl?: string;
  },
  candidateIdentity: string | undefined,
  mainRoute: ClassifierModelRouteSummary,
  mainIdentity: string | undefined,
): boolean {
  if (
    candidate.authType !== undefined &&
    candidate.authType !== mainRoute.authType
  ) {
    return false;
  }
  if (mainIdentity === undefined || candidateIdentity !== mainIdentity) {
    return false;
  }
  return true;
}

function formatEndpointIdentityLabel(
  endpoint: ClassifierModelRouteSummary,
  stage: string,
): string {
  const parts: string[] = [];
  if (endpoint.provider) {
    parts.push(
      endpoint.authType && endpoint.provider !== endpoint.authType
        ? `${endpoint.provider}/${endpoint.authType}`
        : endpoint.provider,
    );
  } else if (endpoint.authType) {
    parts.push(endpoint.authType);
  }
  if (endpoint.baseUrl) {
    parts.push(endpoint.baseUrl);
  }
  const rendered = parts.length > 0 ? parts.join(' @ ') : 'unknown endpoint';
  return `${rendered} (${stage})`;
}

function resolveProviderId(
  config: Config,
  authType: AuthType | undefined,
  modelId: string,
  targetBaseUrl: string | undefined,
): string | undefined {
  if (!authType) return undefined;
  const modelsConfig = config.getModelsConfig?.();
  const providers = modelsConfig?.getModelProvidersConfig?.();
  if (!providers) return undefined;
  const providerProtocol = modelsConfig?.getProviderProtocolConfig?.();

  let firstMatch: string | undefined;
  for (const [providerId, models] of Object.entries(providers)) {
    if (!Array.isArray(models)) continue;
    for (const entry of models) {
      if (entry.id !== modelId) continue;
      const protocol = tryResolveModelProtocol(
        providerId,
        entry,
        providerProtocol,
      );
      if (protocol !== authType) continue;
      if (targetBaseUrl !== undefined && entry.baseUrl === targetBaseUrl) {
        return providerId;
      }
      firstMatch ??= providerId;
    }
  }
  return firstMatch;
}

function sanitizeModelDisplayPart(model: string): string {
  let safe = '';
  for (const char of model) {
    const code = char.charCodeAt(0);
    if (code > 0x1f && code !== 0x7f) safe += char;
  }
  return safe.slice(0, 80);
}

function safeModelLabel(value: string | undefined): string {
  const safe = value ? sanitizeModelPart(value) : '';
  return safe || 'unknown';
}

function endpointIdentityForBaseUrl(
  raw: string | undefined,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${pathname}`;
    }
    if (parsed.host) {
      return `${parsed.protocol}//${parsed.host}${pathname}`;
    }
    if (pathname.includes('@')) {
      const atIndex = pathname.lastIndexOf('@');
      return `${parsed.protocol}${pathname.slice(atIndex + 1)}`;
    }
    return `${parsed.protocol}${pathname}`;
  } catch {
    return undefined;
  }
}

const SAFE_MODEL_PART_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._:/+-]*$/;
const SAFE_BASE_URL_PATH_PATTERN =
  /^\/(?:v\d+(?:alpha|beta)?\d*|api\/v\d+(?:alpha|beta)?\d*)$/i;
const KNOWN_AUTH_TYPES = new Set<string>(Object.values(AuthType));

function sanitizeModelPart(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return sanitizeModelDisplayPart(model);
  if (trimmed.includes('://') || trimmed.startsWith('//')) {
    const redacted = sanitizeBaseUrl(trimmed);
    return sanitizeModelDisplayPart(redacted ?? '');
  }
  const firstSlash = trimmed.indexOf('/');
  if (firstSlash > 0) {
    const firstSegment = trimmed.slice(0, firstSlash);
    const colonIndex = firstSegment.indexOf(':');
    const hostPart =
      colonIndex > 0 ? firstSegment.slice(0, colonIndex) : firstSegment;
    const hasKnownAuthPrefix =
      colonIndex > 0 && KNOWN_AUTH_TYPES.has(firstSegment.slice(0, colonIndex));
    const alphaTld = /\.[A-Za-z]{2,}/.test(hostPart);
    const numericHost = /^\d+(?:\.\d+)+$/.test(hostPart);
    const hostnameShaped =
      alphaTld ||
      numericHost ||
      firstSegment === 'localhost' ||
      (colonIndex > 0 && !hasKnownAuthPrefix);
    if (hostnameShaped) {
      const redacted = sanitizeBaseUrl(trimmed);
      return sanitizeModelDisplayPart(redacted ?? '');
    }
  }
  if (!SAFE_MODEL_PART_PATTERN.test(trimmed)) return '';
  return sanitizeModelDisplayPart(model);
}

function sanitizeConfiguredModel(raw: string): string {
  const { model, baseUrl } = splitModelEndpointPin(raw);
  const safeModel = sanitizeModelPart(model);
  if (baseUrl !== undefined) {
    const sanitizedBaseUrl = sanitizeBaseUrl(baseUrl);
    return sanitizedBaseUrl ? `${safeModel}\0${sanitizedBaseUrl}` : safeModel;
  }
  return raw.includes('\0') ? safeModel : sanitizeModelPart(raw);
}

function sanitizeSafeBaseUrlPath(pathname: string): string | undefined {
  const trimmed = pathname.replace(/\/+$/, '');
  if (!trimmed) return '';
  return SAFE_BASE_URL_PATH_PATTERN.test(trimmed) ? trimmed : undefined;
}

function sanitizeBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const hasQueryOrHash = parsed.search !== '' || parsed.hash !== '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (pathname.includes('@')) return undefined;
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const safePath = sanitizeSafeBaseUrlPath(pathname);
      return `${parsed.origin}${safePath ?? ''}`;
    }
    if (parsed.host) {
      const safePath = sanitizeSafeBaseUrlPath(pathname);
      return `${parsed.protocol}//${parsed.host}${safePath ?? ''}`;
    }
    // No trustworthy authority for opaque URLs; fail closed on query/hash,
    // userinfo lookalikes, or non-port hosts.
    if (hasQueryOrHash) return undefined;
    const firstSlash = pathname.indexOf('/');
    const firstSegment =
      firstSlash === -1 ? pathname : pathname.slice(0, firstSlash);
    if (!/^\d+$/.test(firstSegment)) return undefined;
    const remainder = firstSlash === -1 ? '' : pathname.slice(firstSlash);
    const safeRemainder = sanitizeSafeBaseUrlPath(remainder);
    return `${parsed.protocol}${firstSegment}${safeRemainder ?? ''}`;
  } catch {
    return undefined;
  }
}

function normalizeHint(entry: string): string {
  return entry.trim().replace(/\s+/g, ' ').toLowerCase();
}

function countNormalizedOverlap(
  allowSet: ReadonlySet<string>,
  denyList: readonly unknown[],
): number {
  const seen = new Set<string>();
  for (const entry of denyList) {
    if (typeof entry !== 'string') continue;
    const normalized = normalizeHint(entry);
    if (normalized && allowSet.has(normalized)) {
      seen.add(normalized);
    }
  }
  return seen.size;
}
