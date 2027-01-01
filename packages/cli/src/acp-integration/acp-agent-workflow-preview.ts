/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeSessionSavedWorkflowDetail } from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { ARGS_MAX_DEPTH } from '@qwen-code/qwen-code-core/agents/runtime/workflow-sandbox.js';
import { scanWorkflowScriptShape } from '@qwen-code/qwen-code-core/agents/runtime/workflow-script-shape.js';
import {
  resolveWorkflowSizeCaps,
  resolveWorkflowSizeGuidelineSetting,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-size.js';

// The synchronous shape scan can revisit nested calls on a detail read.
const MAX_WORKFLOW_PREVIEW_BYTES = 8 * 1024;

export function buildSavedWorkflowPreview(
  body: string,
  config: Config,
): ServeSessionSavedWorkflowDetail['preview'] {
  if (Buffer.byteLength(body) > MAX_WORKFLOW_PREVIEW_BYTES) return undefined;
  try {
    const caps = resolveWorkflowSizeCaps(
      config.getWorkflowSizeGuideline?.() ??
        resolveWorkflowSizeGuidelineSetting(undefined),
    );
    return {
      agentCallSites: scanWorkflowScriptShape(body).agentCalls,
      argsMaxDepth: ARGS_MAX_DEPTH,
      warningAgents: caps.agentCap,
      warningTokens: caps.tokenCap,
    };
  } catch {
    // Optional statistics must never invalidate a usable input declaration.
    return undefined;
  }
}
