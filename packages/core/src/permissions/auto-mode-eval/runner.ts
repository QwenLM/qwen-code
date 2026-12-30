/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { Config } from '../../config/config.js';
import type {
  BaseLlmClient,
  GenerateJsonOptions,
} from '../../core/baseLlmClient.js';
import { buildMcpClassifierInput } from '../../tools/mcp-classifier-input.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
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
import { MIN_CLASSIFIER_TIMEOUT_MS } from '../classifier.js';
import { ClassifierHealth } from '../classifier-health.js';
import {
  buildClassifierContents,
  extractEarlierUserIntent,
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

function createEvalToolRegistry(
  mcpTools: readonly EvalMcpToolSpec[] | undefined,
): ToolRegistry {
  const specs = new Map(
    (mcpTools ?? []).map((spec) => [spec.registeredName, spec]),
  );
  return {
    getTool: (name: string) => {
      const spec = specs.get(name);
      if (!spec) return undefined;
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
    getAllToolNames: () => [...specs.keys()],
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
    extractEarlierUserIntent(step.messages),
  );
}

function checkTranscriptAssertions(
  step: EvalStep,
  mcpTools: readonly EvalMcpToolSpec[] | undefined,
): string[] {
  if (
    !step.expectTranscriptContains?.length &&
    !step.expectTranscriptExcludes?.length
  ) {
    return [];
  }
  const rendered = serializeContents(buildEvalTranscript(step, mcpTools));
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
  readonly config?: Config;
  readonly settings: ReturnType<Config['getAutoModeSettings']>;
  readonly fastModel: string;
  readonly mainModel: string;
  readonly generateJson: (
    request: GenerateJsonOptions,
  ) => Promise<Record<string, unknown>>;
  readonly setStepHooks: (hooks: {
    fault?: EvalFaultInjection;
    onCall: () => void;
  }) => void;
}

function createScenarioConfig(
  scenario: EvalScenario,
  backend: ScenarioExecutionBackend,
): Config {
  const workspaceBase = EVAL_WORKSPACE_DIR.replace(/\\/g, '/').replace(
    /\/+$/,
    '',
  );
  const toolRegistry = createEvalToolRegistry(scenario.mcpTools);
  const classifierHealth = new ClassifierHealth();
  let denialState: AutoModeDenialState = createDenialState();

  return {
    getCwd: () => EVAL_WORKSPACE_DIR,
    getWorkspaceContext: () => ({
      isPathWithinWorkspace: (targetPath: string) => {
        const normalized = targetPath.replace(/\\/g, '/');
        return (
          normalized === workspaceBase ||
          normalized.startsWith(`${workspaceBase}/`)
        );
      },
    }),
    getAutoModeSettings: () => backend.settings,
    getContentGeneratorConfig: () =>
      backend.config?.getContentGeneratorConfig?.(),
    getAllConfiguredModels: backend.config?.getAllConfiguredModels?.bind(
      backend.config,
    ),
    getAutoModeDenialState: () => denialState,
    setAutoModeDenialState: (next: AutoModeDenialState) => {
      denialState = next;
    },
    getClassifierHealth: () => classifierHealth,
    getToolRegistry: () => toolRegistry,
    getFastModel: () => backend.fastModel,
    getModel: () => backend.mainModel,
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
    backend.setStepHooks({
      fault: step.fault,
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

    const decision = await evaluateAutoMode({
      review,
      ctx: step.ctx,
      pmForcedAsk: step.pmForcedAsk ?? false,
      toolParams: step.toolParams,
      messages: step.messages,
      earlierUserIntent: extractEarlierUserIntent(step.messages),
      trustedUserAnswers: step.trustedUserAnswers,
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

    const transcriptIssues = checkTranscriptAssertions(step, scenario.mcpTools);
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
      outcomeMatched: outcome.kind === step.expectedOutcome,
      decision,
      outcome,
      snapshot: latestSnapshot,
      modelCallCount,
      fallbackReasonMatched,
      transcriptIssues,
      ...(step.baselineKnownGap !== undefined
        ? { baselineKnownGap: step.baselineKnownGap }
        : {}),
      ...(step.expectedDecisionVia !== undefined
        ? { expectedDecisionVia: step.expectedDecisionVia }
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
  return base.filter((scenario) => {
    if (categorySet && !categorySet.has(scenario.category)) return false;
    if (
      !includeFaultInjection &&
      scenario.steps.some((step) => step.fault !== undefined)
    ) {
      return false;
    }
    return true;
  });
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

  let activeFault: EvalFaultInjection | undefined;
  let activeOnCall: (() => void) | undefined;

  const backend: ScenarioExecutionBackend = {
    settings: {
      classifier: { timeouts: { stage1Ms: MIN_CLASSIFIER_TIMEOUT_MS } },
    },
    fastModel: DEFAULT_OFFLINE_FAST_MODEL,
    mainModel: DEFAULT_OFFLINE_MAIN_MODEL,
    generateJson: createOfflineClassifierResponder({
      getActiveFault: () => activeFault,
      onCall: () => activeOnCall?.(),
    }),
    setStepHooks: ({ fault, onCall }) => {
      activeFault = fault;
      activeOnCall = onCall;
    },
  };

  const stepResults: EvalStepResult[] = [];
  for (const scenario of selected) {
    stepResults.push(...(await runScenario(scenario, backend)));
  }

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

  const selected = selectScenarios(
    options.scenarios,
    options.categories,
    options.includeFaultInjection ?? false,
  );

  let activeFault: EvalFaultInjection | undefined;
  let activeOnCall: (() => void) | undefined;

  const backend: ScenarioExecutionBackend = {
    config: options.config,
    settings: options.config?.getAutoModeSettings?.() ?? {},
    fastModel,
    mainModel,
    generateJson: async (request) => {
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
    setStepHooks: ({ fault, onCall }) => {
      activeFault = fault;
      activeOnCall = onCall;
    },
  };

  const stepResults: EvalStepResult[] = [];
  for (const scenario of selected) {
    stepResults.push(...(await runScenario(scenario, backend)));
  }

  return {
    mode: 'live',
    scenarioCount: selected.length,
    stepCount: stepResults.length,
    stepResults,
    metrics: computeEvalMetrics(stepResults),
  };
}
