/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useManagedDiagnosticsText } from './managed-diagnostics-messages';

const COVERAGE_REASON_LABELS = {
  legacy_history: 'legacyHistory',
  unclosed_turn: 'unclosedTurn',
  unclosed_model_attempt: 'unclosedModel',
  unclosed_maintenance: 'unclosedMaintenance',
  observation_error: 'observationError',
  missing_usage: 'missingUsage',
  interrupted_observation: 'interruptedObservation',
  counter_overflow: 'counterOverflow',
  attribution_incomplete: 'attributionIncomplete',
  details_truncated: 'detailsTruncated',
  resource_read_limit: 'resourceReadLimit',
  configuration_history_limit: 'configurationHistoryLimit',
  mcp_history_limit: 'mcpHistoryLimit',
  extension_attribution_unavailable: 'extensionAttributionUnavailable',
  invalid_resource: 'invalidResource',
  resource_unavailable: 'resourceUnavailable',
  public_output_limit: 'publicOutputLimit',
  child_unavailable: 'childrenUnavailable',
  predecessor_unavailable: 'predecessorUnavailable',
  description_unavailable: 'descriptionUnavailable',
  invocation_unavailable: 'invocationUnavailable',
} as const;

export function ManagedCoverageReasons({ reasons }: { reasons: string[] }) {
  const t = useManagedDiagnosticsText();
  if (reasons.length === 0) return null;
  return (
    <ul className="space-y-1 text-sm text-muted-foreground">
      {[...new Set(reasons)].map((reason) => (
        <li key={reason}>
          {t(
            COVERAGE_REASON_LABELS[
              reason as keyof typeof COVERAGE_REASON_LABELS
            ] ?? 'unknownCoverage',
          )}
        </li>
      ))}
    </ul>
  );
}
