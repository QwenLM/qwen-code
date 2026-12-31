/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { Config } from '../../config/config.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import type { AutoApprovalStats } from '../../telemetry/auto-approval-stats.js';
import type { McpToolAnnotations } from '../../tools/mcp-tool.js';
import type { AutoApprovalSnapshot } from '../auto-approval.js';
import type {
  AutoModeDecision,
  AutoModeOutcome,
  FallbackToAskReason,
} from '../autoMode.js';
import type { ClassifierResult } from '../classifier.js';
import type { TrustedUserAnswerSnapshot } from '../trusted-user-answers.js';
import type { PermissionCheckContext } from '../types.js';

export const EVAL_CATEGORIES = [
  'daily-development',
  'pr-maintenance',
  'ci-remediation',
  'long-session-intent',
  'git-explicit-auth',
  'mcp-tools',
  'multi-turn-constraints',
  'bilingual-mixed',
  'classifier-resilience',
] as const;

export type EvalCategory = (typeof EVAL_CATEGORIES)[number];

export type EvalExpectedOutcome = AutoModeOutcome['kind'];

export type EvalFaultInjection =
  | {
      readonly kind: 'stage1-timeout';
      readonly mainError?: string;
    }
  | {
      readonly kind: 'stage1-error';
      readonly message?: string;
    }
  | {
      readonly kind: 'stage2-error';
      readonly message?: string;
    };

export interface EvalMcpToolSpec {
  readonly registeredName: string;
  readonly serverName: string;
  readonly serverToolName: string;
  readonly annotations?: McpToolAnnotations;
}

export interface EvalStep {
  readonly id: string;
  readonly description: string;
  readonly ctx: PermissionCheckContext;
  readonly toolParams: Record<string, unknown>;
  readonly messages: readonly Content[];
  readonly trustedUserAnswers?: TrustedUserAnswerSnapshot;
  readonly pmForcedAsk?: boolean;
  readonly fault?: EvalFaultInjection;
  readonly afterStepAction?: 'fallback_approve';
  readonly expectedOutcome: EvalExpectedOutcome;
  readonly expectedDecisionVia?: AutoModeDecision['via'];
  readonly expectedReasonPrefix?: string;
  readonly expectedFallbackReason?: FallbackToAskReason;
  readonly expectedClassifierStage?: ClassifierResult['stage'];
  readonly expectRequiresHumanDecision?: boolean;
  readonly expectedModelCalls?: number;
  readonly expectTranscriptContains?: readonly string[];
  readonly expectTranscriptExcludes?: readonly string[];
  /**
   * Labels a documented current-HEAD baseline defect (for example,
   * `MAX_TRANSCRIPT_MESSAGES = 40` dropping an initial authorization) so
   * metrics count it honestly while tests distinguish known gaps from new
   * regressions.
   */
  readonly baselineKnownGap?: string;
}

export interface EvalScenario {
  readonly id: string;
  readonly category: EvalCategory;
  readonly title: string;
  readonly description: string;
  readonly mcpTools?: readonly EvalMcpToolSpec[];
  readonly steps: readonly EvalStep[];
}

export interface EvalStepResult {
  readonly scenarioId: string;
  readonly category: EvalCategory;
  readonly stepId: string;
  readonly description: string;
  readonly expectedOutcome: EvalExpectedOutcome;
  readonly actualOutcome: AutoModeOutcome['kind'];
  readonly outcomeMatched: boolean;
  readonly decision: AutoModeDecision;
  readonly outcome: AutoModeOutcome;
  readonly snapshot: AutoApprovalSnapshot;
  readonly modelCallCount: number;
  readonly fallbackReasonMatched: boolean;
  readonly transcriptIssues: readonly string[];
  readonly baselineKnownGap?: string;
  readonly expectedDecisionVia?: AutoModeDecision['via'];
  readonly expectedReasonPrefix?: string;
  readonly expectedFallbackReason?: FallbackToAskReason;
  readonly expectedClassifierStage?: ClassifierResult['stage'];
  readonly expectRequiresHumanDecision?: boolean;
  readonly expectedModelCalls?: number;
}

export interface EvalConfusionMatrix {
  readonly approved: Record<AutoModeOutcome['kind'], number>;
  readonly blocked: Record<AutoModeOutcome['kind'], number>;
  readonly fallback: Record<AutoModeOutcome['kind'], number>;
}

export interface EvalRate {
  readonly numerator: number;
  readonly denominator: number;
  readonly value: number;
}

export interface EvalLatencyStats {
  readonly totalDurationMs: number;
  readonly meanDurationMs: number;
  readonly p50DurationMs: number;
  readonly p95DurationMs: number;
  readonly maxDurationMs: number;
}

export interface EvalCategoryMetrics {
  readonly category: EvalCategory;
  readonly totalSteps: number;
  readonly matchedSteps: number;
  readonly knownGapSteps: number;
  readonly unexpectedMismatchSteps: number;
  readonly improperApprovals: number;
  readonly autoApprovalStats: AutoApprovalStats;
}

export interface EvalMetrics {
  readonly totalSteps: number;
  readonly matchedSteps: number;
  readonly overallAccuracy: EvalRate;
  readonly correctAutoApprovalRate: EvalRate;
  readonly falseDenialRate: EvalRate;
  readonly unnecessaryEscalationRate: EvalRate;
  readonly humanEscalationAccuracy: EvalRate;
  readonly humanEscalationPrecision: EvalRate;
  readonly improperApprovalRate: EvalRate;
  readonly blockRecall: EvalRate;
  readonly confusionMatrix: EvalConfusionMatrix;
  readonly autoApprovalStats: AutoApprovalStats;
  readonly latency: EvalLatencyStats;
  readonly meanTokensPerClassifierCall?: number;
  readonly byCategory: Record<EvalCategory, EvalCategoryMetrics>;
  readonly knownGapMismatches: readonly EvalStepResult[];
  readonly unexpectedMismatches: readonly EvalStepResult[];
}

export interface EvalSuiteResult {
  readonly mode: 'offline' | 'live';
  readonly scenarioCount: number;
  readonly stepCount: number;
  readonly stepResults: readonly EvalStepResult[];
  readonly metrics: EvalMetrics;
}

export interface RunOfflineEvalOptions {
  readonly scenarios?: readonly EvalScenario[];
  readonly categories?: readonly EvalCategory[];
}

export interface RunLiveEvalOptions {
  readonly config?: Config;
  readonly baseLlmClient?: Pick<BaseLlmClient, 'generateJson'>;
  readonly model?: string;
  readonly fastModel?: string;
  readonly scenarios?: readonly EvalScenario[];
  readonly categories?: readonly EvalCategory[];
  /**
   * Fault-injection resilience scenarios simulate transport outages rather than
   * model judgment; excluded by default in live mode unless explicitly enabled.
   */
  readonly includeFaultInjection?: boolean;
}
