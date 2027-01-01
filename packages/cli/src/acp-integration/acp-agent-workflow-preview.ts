/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionSavedWorkflowDetail,
} from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ResolvedSavedWorkflow } from '@qwen-code/qwen-code-core/agents/runtime/workflow-saved.js';
import {
  ARGS_MAX_DEPTH,
  extractAndStripMeta,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-sandbox.js';
import { workflowModels } from './workflow-run-budget.js';
import { workflowPreflightError } from '@qwen-code/qwen-code-core/agents/runtime/workflow-preflight.js';
import {
  scanWorkflowDeterminismViolations,
  scanWorkflowScriptShape,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-script-shape.js';
import {
  resolveWorkflowSizeCaps,
  resolveWorkflowSizeGuidelineSetting,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-size.js';

// The synchronous shape scan can revisit nested calls on a detail read.
const MAX_WORKFLOW_PREVIEW_BYTES = 8 * 1024;
// Bound the refusal-only checks so a large saved script cannot block a read.
const MAX_WORKFLOW_PREFLIGHT_BYTES = 64 * 1024;

export function buildSavedWorkflowDetail(
  sessionId: string,
  config: Config,
  resolved: ResolvedSavedWorkflow,
): ServeSessionSavedWorkflowDetail | null {
  if (!resolved.source) return null;
  const { script } = resolved;
  let definition: ReturnType<typeof extractAndStripMeta> | undefined;
  try {
    definition = extractAndStripMeta(script);
  } catch {
    definition = undefined;
  }
  const preview =
    definition &&
    buildSavedWorkflowPreview(definition.stripped, config, script);
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    name: resolved.name,
    source: resolved.source,
    scriptPath: resolved.scriptPath,
    script,
    meta: definition?.meta ?? null,
    ...(definition?.inputs !== undefined ? { inputs: definition.inputs } : {}),
    ...(preview ? { preview } : {}),
    ...(!definition ? { metaError: 'Invalid workflow metadata.' } : {}),
  };
}

function determinismRefusal(body: string): 'determinism' | undefined {
  try {
    return scanWorkflowDeterminismViolations(body).length > 0
      ? 'determinism'
      : undefined;
  } catch {
    return undefined;
  }
}

export function buildSavedWorkflowPreview(
  body: string,
  config: Config,
  script: string,
): ServeSessionSavedWorkflowDetail['preview'] {
  const bytes = Buffer.byteLength(body);
  if (
    bytes > MAX_WORKFLOW_PREFLIGHT_BYTES ||
    Buffer.byteLength(script) > MAX_WORKFLOW_PREFLIGHT_BYTES
  )
    return undefined;
  let preflight: 'syntax' | 'agent' | 'parallel' | 'pipeline' | undefined;
  try {
    preflight = workflowPreflightError(script);
  } catch {
    preflight = undefined;
  }
  if (bytes > MAX_WORKFLOW_PREVIEW_BYTES) {
    const error = preflight ?? determinismRefusal(body);
    return error ? { error } : undefined;
  }
  try {
    const caps = resolveWorkflowSizeCaps(
      config.getWorkflowSizeGuideline?.() ??
        resolveWorkflowSizeGuidelineSetting(undefined),
    );
    const shape = scanWorkflowScriptShape(body);
    const error =
      preflight ??
      (shape.determinismViolations.length > 0 ? 'determinism' : undefined);
    return {
      ...(error ? { error } : {}),
      ...(shape.rows.some((row) => row.kind !== 'step')
        ? { fanOut: true }
        : {}),
      defaultModels: workflowModels(config),
      agentCallSites: shape.agentCalls,
      argsMaxDepth: ARGS_MAX_DEPTH,
      warningAgents: caps.agentCap,
      warningTokens: caps.tokenCap,
    };
  } catch {
    // Optional statistics must never invalidate a usable input declaration.
    if (preflight) return { error: preflight };
    const error = determinismRefusal(body);
    return error ? { error } : undefined;
  }
}
