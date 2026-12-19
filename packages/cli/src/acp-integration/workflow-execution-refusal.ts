/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { WorkflowResumeSourceError } from '@qwen-code/qwen-code-core/agents/runtime/workflow-resume-source-error.js';
import {
  WorkflowCheckpointUnwritableError,
  WorkflowJournalUnavailableError,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-runner.js';

export interface WorkflowExecutionRefusal {
  errorKind: string;
  message: string;
  logDebug?: string;
}

/** Map a known runner state refusal during session workflow execution. */
export function classifyWorkflowExecutionRefusal(
  error: unknown,
): WorkflowExecutionRefusal | undefined {
  if (error instanceof WorkflowResumeSourceError) {
    return {
      errorKind: 'workflow_resume_source_conflict',
      message: error.message,
      logDebug: error.message,
    };
  }
  if (error instanceof WorkflowJournalUnavailableError) {
    return {
      errorKind: 'workflow_journal_unavailable',
      message:
        error.reason === 'missing'
          ? `Workflow run ${error.runId} has no journal on disk, so a retry has nothing to resume; rerun it to start it from the beginning.`
          : `The journal of workflow run ${error.runId} could not be read, so a retry cannot resume it; rerun it to start it from the beginning.`,
      logDebug: error.message,
    };
  }
  if (error instanceof WorkflowCheckpointUnwritableError) {
    return {
      errorKind: 'workflow_not_recorded',
      message: error.message,
      logDebug: error.message,
    };
  }
  return undefined;
}
