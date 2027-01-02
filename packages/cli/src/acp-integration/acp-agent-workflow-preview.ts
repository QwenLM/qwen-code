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
import { scanWorkflowScriptShape } from '@qwen-code/qwen-code-core/agents/runtime/workflow-script-shape.js';
import {
  resolveWorkflowSizeCaps,
  resolveWorkflowSizeGuidelineSetting,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-size.js';

// Cap synchronous detail-read work on the full script (both shape scanning of
// the stripped body and compilation of the full source including metadata).
// Scripts above 8 KB omit `preview` — including preflight error codes and
// preview-bundled `defaultModels` — while keeping `meta`/`inputs` intact;
// launch-time compilation and validation remain authoritative.
const MAX_WORKFLOW_PREVIEW_BYTES = 8 * 1024;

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

export function buildSavedWorkflowPreview(
  body: string,
  config: Config,
  script: string,
): ServeSessionSavedWorkflowDetail['preview'] {
  if (Buffer.byteLength(script) > MAX_WORKFLOW_PREVIEW_BYTES) return undefined;
  try {
    const caps = resolveWorkflowSizeCaps(
      config.getWorkflowSizeGuideline?.() ??
        resolveWorkflowSizeGuidelineSetting(undefined),
    );
    const shape = scanWorkflowScriptShape(body);
    const error =
      workflowPreflightError(script) ??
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
    return undefined;
  }
}
