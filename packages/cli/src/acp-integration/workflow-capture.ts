/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sameSessionId } from '@qwen-code/qwen-code-core/utils/session-id.js';
import type { SessionWorkflowTaskActionResult } from '@qwen-code/acp-protocol/child/families/tasks.js';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  computeWorkflowScriptDigest,
  isWorkflowRunId,
  listSavedWorkflows,
  saveWorkflowScript,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-saved.js';
import {
  readWorkflowSnapshot,
  type WorkflowSnapshot,
} from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import {
  getWorkflowTaskMutationKey,
  tryWithWorkflowTaskMutation,
} from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';

export async function saveWorkflowCopy(
  config: Config,
  name: string,
  script: unknown,
  list: typeof listSavedWorkflows,
  canUseControls: () => boolean,
): Promise<SessionWorkflowTaskActionResult> {
  if (
    typeof script !== 'string' ||
    !config.isTrustedFolder() ||
    !canUseControls()
  )
    return { changed: false };
  if ((await list(config)).some((saved) => saved.name === name))
    return { changed: false, exists: true };
  const result = await saveWorkflowScript(config, {
    name,
    scope: 'project',
    script,
  });
  return result.status === 'exists'
    ? { changed: false, exists: true }
    : { changed: result.status === 'saved' };
}

export async function captureWorkflowWithLock(
  config: Config,
  runId: string,
  action: 'preview-run' | 'save-run',
  capture: unknown,
  unpersisted: () => readonly WorkflowSnapshot[],
): Promise<SessionWorkflowTaskActionResult> {
  const attempt = await tryWithWorkflowTaskMutation(
    getWorkflowTaskMutationKey(config, runId),
    () => captureWorkflow(config, runId, action, capture, unpersisted),
  );
  return attempt.acquired ? attempt.value : { changed: false };
}

export async function captureWorkflow(
  config: Config,
  runId: string,
  action: 'preview-run' | 'save-run',
  capture: unknown,
  unpersisted: () => readonly WorkflowSnapshot[],
): Promise<SessionWorkflowTaskActionResult> {
  const unavailable = { changed: false };
  if (!config.isTrustedFolder() || !isWorkflowRunId(runId)) return unavailable;
  const run =
    config.getWorkflowRunRegistry().get(runId) ??
    (await readWorkflowSnapshot(config, runId)) ??
    unpersisted().find((snapshot) => snapshot.runId === runId);
  if (
    !run ||
    run.runId !== runId ||
    !sameSessionId(run.parentSessionId, config.getSessionId()) ||
    run.status !== 'completed' ||
    run.workflowName ||
    !run.script?.trim()
  )
    return unavailable;

  const script = run.script;
  const digest = computeWorkflowScriptDigest(script);
  if (action === 'preview-run')
    return { changed: false, preview: { script, digest } };
  if (
    !capture ||
    typeof capture !== 'object' ||
    !('digest' in capture) ||
    capture.digest !== digest ||
    !('name' in capture) ||
    typeof capture.name !== 'string'
  )
    return unavailable;
  const saved = await listSavedWorkflows(config);
  if (saved.some(({ name }) => name === capture.name)) {
    return { changed: false, exists: true };
  }
  const result = await saveWorkflowScript(config, {
    name: capture.name,
    scope: 'project',
    script,
  });
  return result.status === 'exists'
    ? { changed: false, exists: true }
    : { changed: result.status === 'saved' };
}
