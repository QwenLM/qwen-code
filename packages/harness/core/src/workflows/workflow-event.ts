/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface WorkflowTelemetryContext {
  readonly workflowRunId: string;
  readonly workflowExecutionId: string;
  readonly workflowAgentIndex: number;
  readonly workflowPhaseIndex?: number;
  readonly workflowAttempt: number;
}

export function workflowTelemetryEventFields(
  context: WorkflowTelemetryContext | undefined,
): Record<string, string | number | undefined> {
  if (!context) return {};
  return {
    workflow_run_id: context.workflowRunId,
    workflow_execution_id: context.workflowExecutionId,
    workflow_agent_index: context.workflowAgentIndex,
    workflow_phase_index: context.workflowPhaseIndex,
    workflow_attempt: context.workflowAttempt,
  };
}

export interface WorkflowErrorTelemetry {
  readonly errorClass: string;
  readonly errorCode: string;
  readonly errorOrigin:
    | 'workflow_runtime'
    | 'workflow_agent'
    | 'workflow_storage'
    | 'unknown';
}
