/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCallConfirmationDetails } from '@qwen-code/qwen-code-core';
import { withPreToolUseAskReason } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

// Same tag as Session.ts: the moved log line keeps its debug prefix.
const debugLogger = createDebugLogger('SESSION');

/**
 * A `PreToolUse` hook `ask`: the call is not blocked, but the user still owns
 * the decision, so every auto-approval gate in the tool executor must decline
 * and the confirmation flow asks with the hook's replacement input when one is
 * given.
 */
export class PreToolUseAsk {
  private constructor(readonly reason: string) {}

  static from(result: {
    shouldProceed: boolean;
    blockType?: string;
    blockReason?: string;
  }): PreToolUseAsk | undefined {
    if (result.shouldProceed || result.blockType !== 'ask') return undefined;
    return new PreToolUseAsk(
      result.blockReason || 'User confirmation required',
    );
  }

  /**
   * Plan mode judges the tool's own confirmation shape: the ask rewrite must
   * not turn a blocked MCP call into an approvable `info` dialog.
   */
  decorate(details: ToolCallConfirmationDetails): ToolCallConfirmationDetails {
    return withPreToolUseAskReason(details, this.reason);
  }
}

/** Tell the UI that a `PreToolUse` hook blocked this call outright. */
export async function emitHookBlock(
  emitter: { emitAgentMessage(message: string): Promise<unknown> },
  toolName: string,
  blockReason: string,
): Promise<void> {
  try {
    await emitter.emitAgentMessage(
      `✗ **PreToolUse blocked**: ${toolName} - ${blockReason}`,
    );
  } catch (emitError) {
    debugLogger.debug(
      '[Session.runTool] Failed to emit PreToolUse block message',
      emitError,
    );
  }
}
