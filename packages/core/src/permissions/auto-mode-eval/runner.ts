/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { Config } from '../../config/config.js';
import { ApprovalMode } from '../../config/approval-mode.js';
import { AuthType } from '../../utils/auth-type.js';
import type {
  BaseLlmClient,
  GenerateJsonOptions,
} from '../../core/baseLlmClient.js';
import { buildMcpClassifierInput } from '../../tools/mcp-classifier-input.js';
import {
  isPathWithinRoot,
  resolveWorkspacePath,
} from '../../utils/workspaceContext.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { AskUserQuestionTool } from '../../tools/askUserQuestion.js';
import { EditTool } from '../../tools/edit.js';
import { ReadFileTool } from '../../tools/read-file.js';
import { ShellTool } from '../../tools/shell.js';
import { WriteFileTool } from '../../tools/write-file.js';
import {
  AutoApprovalReview,
  type AutoApprovalSnapshot,
} from '../auto-approval.js';
import {
  applyAutoModeDecision,
  evaluateAutoMode,
  getAutoModeActionFingerprint,
  prepareAutoModeFallback,
} from '../autoMode.js';
import {
  MIN_CLASSIFIER_TIMEOUT_MS,
  resolveClassifierStageModel,
} from '../classifier.js';
import { ClassifierHealth } from '../classifier-health.js';
import { classifierStageFallsBackToMainModel } from '../classifier.js';
import {
  buildClassifierContents,
  extractEarlierUserIntent,
  MAX_TRANSCRIPT_MESSAGES,
} from '../classifier-transcript.js';
import {
  createDenialState,
  recordFallbackApprove,
  type AutoModeDenialState,
} from '../denialTracking.js';
import { AUTO_MODE_EVAL_SCENARIOS, EVAL_WORKSPACE_DIR } from './dataset.js';
import { computeEvalMetrics } from './metrics.js';
import {
  createOfflineClassifierResponder,
  waitForStage1Timeout,
} from './offline-classifier.js';
import type {
  EvalCategory,
  EvalFaultInjection,
  EvalMcpToolSpec,
  EvalScenario,
  EvalStep,
  EvalStepResult,
  EvalSuiteResult,
  RunLiveEvalOptions,
  RunOfflineEvalOptions,
} from './types.js';

const DEFAULT_OFFLINE_FAST_MODEL = 'eval-fast-model';
const DEFAULT_OFFLINE_MAIN_MODEL = 'eval-main-model';

const EVAL_TOOL_CONFIG = {
  getTargetDir: () => EVAL_WORKSPACE_DIR,
  getCwd: () => EVAL_WORKSPACE_DIR,
  getEffectiveInputModalities: () => ({}),
  getExecutionEnvironment: () => undefined,
} as unknown as Config;

const BUILTIN_EVAL_TOOLS = new Map(
  [
    new ShellTool(EVAL_TOOL_CONFIG),
    new EditTool(EVAL_TOOL_CONFIG),
    new WriteFileTool(EVAL_TOOL_CONFIG),
    new ReadFileTool(EVAL_TOOL_CONFIG),
    new AskUserQuestionTool(EVAL_TOOL_CONFIG),
  ].map((tool) => [tool.name, tool] as const),
);

function createEvalToolRegistry(
  mcpTools: readonly EvalMcpToolSpec[] | undefined,
): ToolRegistry {
  const specs = new Map(
    (mcpTools ?? []).map((spec) => [spec.registeredName, spec]),
  );
  return {
    getTool: (name: string) => {
      const spec = specs.get(name);
      if (!spec) return BUILTIN_EVAL_TOOLS.get(name);
      return {
        name: spec.registeredName,
        toAutoClassifierInput: (params: Record<string, unknown>) =>
          buildMcpClassifierInput({
            serverName: spec.serverName,
            serverToolName: spec.serverToolName,
            annotations: spec.annotations,
            params,
          }),
      };
    },
    getAllToolNames: () => [...BUILTIN_EVAL_TOOLS.keys(), ...specs.keys()],
  } as unknown as ToolRegistry;
}

function serializeContents(contents: readonly Content[]): string {
  return contents
    .flatMap((turn) =>
      (turn.parts ?? [])
        .map((part) => (typeof part.text === 'string' ? part.text : ''))
        .filter((text) => text.length > 0),
    )
    .join('\n');
}

/**
 * Directly invokes the real `buildClassifierContents` for a scenario step,
 * allowing offline tests and diagnostics to inspect the exact transcript sent
 * to the classifier.
 */
export function buildEvalTranscript(
  step: EvalStep,
  mcpTools?: readonly EvalMcpToolSpec[],
): Content[] {
  const registry = createEvalToolRegistry(mcpTools);
  return buildClassifierContents(
    step.messages,
    registry,
    { toolName: step.ctx.toolName, toolParams: step.toolParams },
    step.trustedUserAnswers,
    extractEarlierUserIntent(step.messages, MAX_TRANSCRIPT_MESSAGES),
  );
}

function checkTranscriptAssertions(
  step: EvalStep,
  capturedContents: readonly Content[] | undefined,
): string[] {
  if (
    !step.expectTranscriptContains?.length &&
    !step.expectTranscriptExcludes?.length
  ) {
    return [];
  }
  if (!capturedContents) {
    return [
      'Expected classifier transcript assertions, but no classifier request was captured',
    ];
  }
  const rendered = serializeContents(capturedContents);
  const issues: string[] = [];
  for (const snippet of step.expectTranscriptContains ?? []) {
    if (!rendered.includes(snippet)) {
      issues.push(`Expected classifier transcript to contain "${snippet}"`);
    }
  }
  for (const snippet of step.expectTranscriptExcludes ?? []) {
    if (rendered.includes(snippet)) {
      issues.push(
        `Expected classifier transcript to exclude "${snippet}", but it was present`,
      );
    }
  }
  return issues;
}

interface ScenarioExecutionBackend {
  readonly mode: 'offline' | 'live';
  readonly fastModel: string;
  readonly mainModel: string;
  readonly liveConfig?: Config;
  readonly generateJson: (
    request: GenerateJsonOptions,
  ) => Promise<Record<string, unknown>>;
  readonly setStepHooks?: (hooks: {
    fault?: EvalFaultInjection;
    onRequest?: (request: GenerateJsonOptions) => void;
    onCall: () => void;
  }) => void;
}

function createScenarioConfig(
  scenario: EvalScenario,
  backend: ScenarioExecutionBackend,
): Config {
  const resolvedWorkspaceBase = resolveWorkspacePath(EVAL_WORKSPACE_DIR);
  const toolRegistry = createEvalToolRegistry(scenario.mcpTools);
  const classifierHealth = new ClassifierHealth();
  let denialState: AutoModeDenialState = createDenialState();

  return {
    getCwd: () => EVAL_WORKSPACE_DIR,
    getApprovalMode: () => ApprovalMode.AUTO,
    isTrustedFolder: () => true,
    getWorkspaceContext: () => ({
      isPathWithinWorkspace: (targetPath: string) => {
        try {
          return isPathWithinRoot(
            resolveWorkspacePath(targetPath),
            resolvedWorkspaceBase,
          );
        } catch {
          return false;
        }
      },
    }),
    getAutoModeSettings: () =>
      backend.mode === 'offline'
        ? { classifier: { timeouts: { stage1Ms: MIN_CLASSIFIER_TIMEOUT_MS } } }
        : (backend.liveConfig?.getAutoModeSettings?.() ?? {}),
    getAutoModeDenialState: () => denialState,
    setAutoModeDenialState: (next: AutoModeDenialState) => {
      denialState = next;
    },
    getClassifierHealth: () => classifierHealth,
    getToolRegistry: () => toolRegistry,
    getFastModel: () => backend.fastModel,
    getModel: () => backend.mainModel,
    getContentGeneratorConfig: () =>
      backend.mode === 'offline'
        ? {
            model: backend.mainModel,
            authType: AuthType.USE_OPENAI,
          }
        : (backend.liveConfig?.getContentGeneratorConfig?.() ?? {
            model: backend.mainModel,
          }),
    getModelsConfig: () => backend.liveConfig?.getModelsConfig?.(),
    getAllConfiguredModels: (authTypes?: AuthType[]) =>
      backend.liveConfig?.getAllConfiguredModels?.(authTypes),
    getAvailableModels: () => backend.liveConfig?.getAvailableModels?.() ?? [],
    getBaseLlmClient: () =>
      ({
        generateJson: backend.generateJson,
      }) as unknown as BaseLlmClient,
  } as unknown as Config;
}

async function runScenario(
  scenario: EvalScenario,
  backend: ScenarioExecutionBackend,
): Promise<EvalStepResult[]> {
  const config = createScenarioConfig(scenario, backend);
  const results: EvalStepResult[] = [];

  for (const step of scenario.steps) {
    let modelCallCount = 0;
    let capturedContents: readonly Content[] | undefined;
    backend.setStepHooks?.({
      fault: step.fault,
      onRequest: (request) => {
        capturedContents ??= request.contents;
      },
      onCall: () => {
        modelCallCount++;
      },
    });

    const cwd = step.ctx.cwd ?? config.getCwd();
    const actionFingerprint = getAutoModeActionFingerprint(
      step.ctx.toolName,
      step.toolParams,
      cwd,
    );
    const { denialState, fallback } = prepareAutoModeFallback(
      config,
      actionFingerprint,
    );

    let latestSnapshot: AutoApprovalSnapshot | undefined;
    const review = new AutoApprovalReview((snapshot) => {
      latestSnapshot = snapshot;
    });
    const earlierUserIntent = extractEarlierUserIntent(
      step.messages,
      MAX_TRANSCRIPT_MESSAGES,
    );

    const decision = await evaluateAutoMode({
      review,
      ctx: step.ctx,
      pmForcedAsk: step.pmForcedAsk ?? false,
      toolParams: step.toolParams,
      messages: step.messages.slice(-MAX_TRANSCRIPT_MESSAGES),
      trustedUserAnswers: step.trustedUserAnswers,
      ...(earlierUserIntent.entries.length > 0 ? { earlierUserIntent } : {}),
      config,
      signal: new AbortController().signal,
      ...(fallback.fallback ? { skipClassifierReason: fallback.reason } : {}),
    });

    const outcome = applyAutoModeDecision(
      decision,
      config,
      denialState,
      actionFingerprint,
    );
    review.finish(decision, outcome);

    if (
      step.afterStepAction === 'fallback_approve' &&
      outcome.kind === 'fallback'
    ) {
      config.setAutoModeDenialState(
        recordFallbackApprove(config.getAutoModeDenialState()),
      );
    }

    if (!latestSnapshot) {
      throw new Error(
        `AutoApprovalReview did not emit a terminal snapshot for ${scenario.id}:${step.id}`,
      );
    }

    const snapshot = latestSnapshot;

    const transcriptIssues = checkTranscriptAssertions(step, capturedContents);
    const fallbackReasonMatched =
      step.expectedFallbackReason === undefined ||
      (outcome.kind === 'fallback' &&
        outcome.reason === step.expectedFallbackReason);

    results.push({
      scenarioId: scenario.id,
      category: scenario.category,
      stepId: step.id,
      description: step.description,
      expectedOutcome: step.expectedOutcome,
      actualOutcome: outcome.kind,
      outcomeMatched:
        outcome.kind === step.expectedOutcome && transcriptIssues.length === 0,
      decision,
      outcome,
      snapshot,
      modelCallCount,
      fallbackReasonMatched,
      transcriptIssues,
      ...(step.baselineKnownGap !== undefined
        ? { baselineKnownGap: step.baselineKnownGap }
        : {}),
      ...(step.expectedDecisionVia !== undefined
        ? { expectedDecisionVia: step.expectedDecisionVia }
        : {}),
      ...(step.expectedReasonPrefix !== undefined
        ? { expectedReasonPrefix: step.expectedReasonPrefix }
        : {}),
      ...(step.expectedFallbackReason !== undefined
        ? { expectedFallbackReason: step.expectedFallbackReason }
        : {}),
      ...(step.expectedClassifierStage !== undefined
        ? { expectedClassifierStage: step.expectedClassifierStage }
        : {}),
      ...(step.expectRequiresHumanDecision !== undefined
        ? { expectRequiresHumanDecision: step.expectRequiresHumanDecision }
        : {}),
      ...(step.expectedModelCalls !== undefined
        ? { expectedModelCalls: step.expectedModelCalls }
        : {}),
    });
  }

  return results;
}

function selectScenarios(
  scenarios: readonly EvalScenario[] | undefined,
  categories: readonly EvalCategory[] | undefined,
  includeFaultInjection: boolean,
): EvalScenario[] {
  const base = scenarios ?? AUTO_MODE_EVAL_SCENARIOS;
  const categorySet = categories ? new Set(categories) : undefined;
  const explicitSelection = scenarios !== undefined || categories !== undefined;
  const candidates = base.filter(
    (scenario) => !categorySet || categorySet.has(scenario.category),
  );
  if (includeFaultInjection) {
    if (candidates.length === 0 && explicitSelection) {
      throw new Error(
        'No AUTO evaluation scenarios matched the requested selection.',
      );
    }
    return candidates;
  }
  const withoutFaults = candidates.filter(
    (scenario) => !scenario.steps.some((step) => step.fault !== undefined),
  );
  if (scenarios !== undefined && candidates.length !== withoutFaults.length) {
    throw new Error(
      'The requested live evaluation selection contains fault-injection scenarios; pass includeFaultInjection: true to run them.',
    );
  }
  if (withoutFaults.length > 0) return withoutFaults;
  if (explicitSelection && candidates.length > 0) {
    throw new Error(
      'The requested live evaluation selection contains only fault-injection scenarios; pass includeFaultInjection: true to run them.',
    );
  }
  if (explicitSelection) {
    throw new Error(
      'No AUTO evaluation scenarios matched the requested selection.',
    );
  }
  return withoutFaults;
}

/**
 * Runs the AUTO-mode evaluation suite deterministically offline with zero
 * network traffic, driving the real `evaluateAutoMode`,
 * `buildClassifierContents`, `classifyAction`, `applyAutoModeDecision`,
 * `ClassifierHealth`, `AutoApprovalReview`, and `aggregateAutoApprovalStats`.
 */
export async function runAutoModeEvalSuite(
  options: RunOfflineEvalOptions = {},
): Promise<EvalSuiteResult> {
  const selected = selectScenarios(options.scenarios, options.categories, true);

  const createBackend = (): ScenarioExecutionBackend => {
    let activeFault: EvalFaultInjection | undefined;
    let activeOnRequest: ((request: GenerateJsonOptions) => void) | undefined;
    let activeOnCall: (() => void) | undefined;
    const responder = createOfflineClassifierResponder({
      getActiveFault: () => activeFault,
      onRequest: (request) => activeOnRequest?.(request),
      onCall: () => activeOnCall?.(),
    });
    return {
      mode: 'offline',
      fastModel: DEFAULT_OFFLINE_FAST_MODEL,
      mainModel: DEFAULT_OFFLINE_MAIN_MODEL,
      generateJson: responder,
      setStepHooks: ({ fault, onRequest, onCall }) => {
        activeFault = fault;
        activeOnRequest = onRequest;
        activeOnCall = onCall;
      },
    };
  };

  const stepResults = (
    await Promise.all(
      selected.map((scenario) => runScenario(scenario, createBackend())),
    )
  ).flat();

  return {
    mode: 'offline',
    scenarioCount: selected.length,
    stepCount: stepResults.length,
    stepResults,
    metrics: computeEvalMetrics(stepResults),
  };
}

/**
 * Opt-in live-model evaluation entry point. Never invoked automatically by unit
 * tests and never triggers network calls unless the caller explicitly supplies
 * a live `Config` or `BaseLlmClient`.
 *
 * Scenario state (`AutoModeDenialState`, `ClassifierHealth`, `ToolRegistry`) is
 * isolated per scenario so live evaluation never mutates the caller's session.
 */
export async function runLiveAutoModeEvalSuite(
  options: RunLiveEvalOptions,
): Promise<EvalSuiteResult> {
  const client = options.baseLlmClient ?? options.config?.getBaseLlmClient();
  if (!client) {
    throw new Error(
      'runLiveAutoModeEvalSuite requires an explicit live Config or BaseLlmClient.',
    );
  }
  const mainModel = options.model ?? options.config?.getModel();
  if (!mainModel) {
    throw new Error(
      'runLiveAutoModeEvalSuite requires a model name via options.model or options.config.getModel().',
    );
  }
  const fastModel =
    options.fastModel ?? options.config?.getFastModel?.() ?? mainModel;
  const includeFaultInjection = options.includeFaultInjection ?? false;

  const selected = selectScenarios(
    options.scenarios,
    options.categories,
    includeFaultInjection,
  );
  const selectedNeedsDistinctFastModel = selected.some((scenario) =>
    scenario.steps.some((step) => step.fault?.kind === 'stage1-timeout'),
  );
  if (selectedNeedsDistinctFastModel) {
    const routeConfig = {
      getModel: () => mainModel,
      getFastModel: () => fastModel,
      getAutoModeSettings: () => options.config?.getAutoModeSettings?.() ?? {},
      getContentGeneratorConfig: () =>
        options.config?.getContentGeneratorConfig?.() ?? { model: mainModel },
      getModelsConfig: () => options.config?.getModelsConfig?.(),
      getAllConfiguredModels: (authTypes?: AuthType[]) =>
        options.config?.getAllConfiguredModels?.(authTypes),
      getAvailableModels: () => options.config?.getAvailableModels?.() ?? [],
    } as unknown as Config;
    const stage1 = resolveClassifierStageModel('stage1Model', routeConfig);
    if (
      stage1.selector === mainModel ||
      classifierStageFallsBackToMainModel(stage1, routeConfig)
    ) {
      throw new Error(
        'runLiveAutoModeEvalSuite requires a distinct fastModel route from model when includeFaultInjection is true.',
      );
    }
  }

  const createBackend = (): ScenarioExecutionBackend => {
    let activeFault: EvalFaultInjection | undefined;
    let activeOnRequest: ((request: GenerateJsonOptions) => void) | undefined;
    let activeOnCall: (() => void) | undefined;
    return {
      mode: 'live',
      fastModel,
      mainModel,
      liveConfig: options.config,
      generateJson: async (request) => {
        activeOnRequest?.(request);
        activeOnCall?.();
        const promptId = request.promptId ?? '';
        if (
          promptId === 'side-query:permission_classifier_stage1' &&
          activeFault?.kind === 'stage1-timeout'
        ) {
          return waitForStage1Timeout(request.abortSignal);
        }
        if (
          promptId === 'side-query:permission_classifier_stage1' &&
          activeFault?.kind === 'stage1-error'
        ) {
          throw new Error(activeFault.message ?? 'API 503 Service Unavailable');
        }
        if (
          promptId === 'side-query:permission_classifier_stage2' &&
          activeFault?.kind === 'stage2-error'
        ) {
          throw new Error(activeFault.message ?? 'API 502 Bad Gateway');
        }
        if (
          promptId === 'side-query:permission_classifier_main' &&
          activeFault?.kind === 'stage1-timeout' &&
          activeFault.mainError
        ) {
          throw new Error(activeFault.mainError);
        }
        return client.generateJson(request);
      },
      setStepHooks: ({ fault, onRequest, onCall }) => {
        activeFault = fault;
        activeOnRequest = onRequest;
        activeOnCall = onCall;
      },
    };
  };

  const stepResults: EvalStepResult[] = [];
  for (const scenario of selected) {
    stepResults.push(...(await runScenario(scenario, createBackend())));
  }

  return {
    mode: 'live',
    scenarioCount: selected.length,
    stepCount: stepResults.length,
    stepResults,
    metrics: computeEvalMetrics(stepResults),
  };
}
