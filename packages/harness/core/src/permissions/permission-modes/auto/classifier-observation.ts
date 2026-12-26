/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AutoModeClassifierTelemetry,
  ClassifierRequestMetadata,
  ClassifierUsage,
} from './classifier.js';
import type { JevContextMetrics } from './jev-context-budget.js';

export type ClassifierOutcome =
  | 'allow'
  | 'block'
  | 'invalid'
  | 'unavailable'
  | 'aborted'
  | 'timeout'
  | 'http_error'
  | 'network_error'
  | 'auth_error'
  | 'input_too_long'
  | 'init_error'
  | 'budget_overflow'
  | 'unsupported_context'
  | 'config_unavailable';

export type HybridSelectionReason =
  | 'gate_on'
  | 'gate_off'
  | 'gate_missing'
  | 'gate_invalid'
  | 'gate_error'
  | 'user_config'
  | 'explicit_llm';

export interface ClassifierModelUsage {
  selected_model: string;
  reported_model?: string;
  usage: ClassifierUsage;
}

export interface ClassifierStageObservation {
  stage: 'jev' | 'fast' | 'thinking';
  outcome: ClassifierOutcome;
  request_count: number;
  request_ids: string[];
  duration_ms: number;
  usage_by_model: ClassifierModelUsage[];
  usage_state: 'reported' | 'partial' | 'missing' | 'not_called';
}

export interface ClassifierObservation {
  v: 1;
  arm: 'llm' | 'jev_hybrid' | 'jev_legacy';
  selection_reason: HybridSelectionReason;
  outcome: ClassifierOutcome;
  duration_ms: number;
  context?: JevContextMetrics;
  stages: ClassifierStageObservation[];
}

export class ClassifierAbortedError extends Error {
  readonly route?: AutoModeClassifierTelemetry['route'];
  readonly fallbackReason?: AutoModeClassifierTelemetry['fallbackReason'];

  constructor(
    readonly observation: ClassifierObservation,
    options: {
      route?: AutoModeClassifierTelemetry['route'];
      fallbackReason?: AutoModeClassifierTelemetry['fallbackReason'];
      cause?: unknown;
    } = {},
  ) {
    super('Classifier request aborted', { cause: options.cause });
    this.name = 'AbortError';
    this.route = options.route;
    this.fallbackReason = options.fallbackReason;
  }
}

const usageKeys = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'reasoningTokens',
] as const;

export function createClassifierStageObservation(
  stage: ClassifierStageObservation['stage'],
) {
  const started = performance.now();
  const requests = new Map<string | undefined, ClassifierRequestMetadata>();
  return {
    onMetadata(next: ClassifierRequestMetadata): void {
      // A JEV stage has one logical call, even if its judge returned no ID.
      // Keep its local usage without inventing a request ID for telemetry.
      const key = stage === 'jev' ? undefined : next.requestId;
      if (!key && stage !== 'jev') return;
      const previous = requests.get(key);
      requests.set(key, {
        ...previous,
        ...next,
        ...(next.usage || previous?.usage
          ? { usage: { ...previous?.usage, ...next.usage } }
          : {}),
      });
    },
    complete(outcome: ClassifierOutcome): ClassifierStageObservation {
      const groups = new Map<string, ClassifierModelUsage>();
      let reported = 0;
      let hasUsage = false;
      const requestIds = new Set<string>();
      for (const request of requests.values()) {
        const requestId =
          request.serverRequestId ??
          (request.requestIdIsLocal ? undefined : request.requestId);
        if (requestId) requestIds.add(requestId);
        const usage: ClassifierUsage = {};
        for (const key of usageKeys) {
          const value = request.usage?.[key];
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
            usage[key] = value;
        }
        if (usage.inputTokens !== undefined && usage.outputTokens !== undefined)
          reported++;
        hasUsage ||= Object.keys(usage).length > 0;
        const selected = request.model.slice(0, 128);
        const actual = request.reportedModel?.slice(0, 128);
        const key = JSON.stringify([selected, actual]);
        let group = groups.get(key);
        if (!group) {
          group = {
            selected_model: selected,
            ...(actual ? { reported_model: actual } : {}),
            usage: {},
          };
          groups.set(key, group);
        }
        for (const field of usageKeys) {
          const value = usage[field];
          if (value !== undefined)
            group.usage[field] = (group.usage[field] ?? 0) + value;
        }
      }
      return {
        stage,
        outcome,
        request_count: requests.size,
        request_ids: [...requestIds],
        duration_ms: Math.max(0, performance.now() - started),
        usage_by_model: [...groups.values()],
        usage_state:
          requests.size === 0
            ? 'not_called'
            : reported === requests.size
              ? 'reported'
              : hasUsage
                ? 'partial'
                : 'missing',
      };
    },
  };
}
