/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames } from './tool-names.js';
import type { ToolFactory } from './tool-registry.js';
import type { ToolName } from './tool-utils.js';

/**
 * The synthetic structured_output tool is the terminal contract for
 * --json-schema runs. It must be registered in BOTH the bare-mode branch and
 * the regular branch — without it the model can't finish a structured run, so
 * omitting either branch causes `qwen [--bare] --json-schema X -p "..."` to
 * loop until maxSessionTurns and exit via the "plain text" failure path. One
 * function keeps the dynamic-import factory shape in sync between them.
 *
 * Skipped when building a subagent-context registry. The schema propagates
 * through Config derivation, but only `runNonInteractive`'s main and drain
 * loops detect a successful structured_output call as terminal. A subagent
 * that called the tool would receive the "Session will end now" llmContent,
 * then keep running because its own loop has no termination handler — wasted
 * tokens with no structured payload surfacing on stdout.
 */
export async function registerStructuredOutputTool(
  schema: Record<string, unknown> | undefined,
  forSubAgent: boolean | undefined,
  registerLazy: (name: ToolName, factory: ToolFactory) => Promise<void>,
): Promise<void> {
  if (!schema || forSubAgent) return;
  await registerLazy(ToolNames.STRUCTURED_OUTPUT, async () => {
    const { SyntheticOutputTool } = await import('./syntheticOutput.js');
    return new SyntheticOutputTool(schema);
  });
}
