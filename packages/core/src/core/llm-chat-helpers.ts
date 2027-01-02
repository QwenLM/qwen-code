/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Single source of the pointer text that replaces an approved plan's
 * `functionCall.args.plan` (#6237). Shared by the tool scheduler's
 * post-approval rewrite and the load-side pass in `llm-chat.ts` so the two
 * surfaces cannot drift.
 */
export function approvedPlanRedactionText(planPath: string): string {
  return (
    `[Plan approved and saved to ${planPath}. The plan text was ` +
    `removed from the conversation after approval; read that ` +
    `file if you need to consult it again.]`
  );
}

export class LlmRequestPreparationError extends Error {
  constructor(cause: unknown) {
    super('Model request durability preparation failed.', { cause });
  }
}
