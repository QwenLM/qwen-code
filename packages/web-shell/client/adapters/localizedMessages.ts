/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Leaf module for projecting transcript blocks into localized messages.
 *
 * This lives outside `hooks/useMessages.ts` on purpose. That module is a daemon
 * consumer — it value-imports `useConnection` / `useTranscriptBlocks` /
 * `useWorkspace` from the `daemon-react-sdk` barrel — so importing this one
 * function from it dragged the daemon provider stack into the read-only
 * transcript entry, which advertises the opposite. Same treatment as
 * `utils/composerTag.ts`: the pure projection lives in a module with no daemon
 * or editor imports, and `useMessages.ts` re-exports it for existing callers.
 *
 * Keep this module free of React hooks and of anything reaching
 * `@qwen-code/web-shell/daemon-react-sdk`. `client/build-artifact.test.ts`
 * asserts that `dist/transcript.js` carries no daemon provider code.
 */

import type {
  DaemonLoopStop,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages';
import type { Message } from './types';

export type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function transcriptBlocksToLocalizedMessages(
  blocks: readonly DaemonTranscriptBlock[],
  t: Translator,
  safeToolProjection = false,
  options?: { assumePriorConversation?: boolean },
): Message[] {
  return transcriptBlocksToDaemonMessages(blocks, {
    safeToolProjection,
    includeSourceIdentity: true,
    assumePriorConversation: options?.assumePriorConversation === true,
    labels: {
      promptCancelled: t('request.cancelled'),
      branchSuccess: (name) => t('branch.success', { name }),
      modelStreamInterrupted: t('error.modelStreamInterrupted'),
      loopDetected: t('error.loopDetected'),
      loopDetectedFor: (loop) => localizeLoopStop(loop, t),
    },
  });
}

// Causes the daemon can stop a turn for. Other or incomplete details, such as
// the causes an older session recorded, fall back to the generic loop text.
function localizeLoopStop(
  loop: DaemonLoopStop,
  t: Translator,
): string | undefined {
  const limit = loop.toolCallLimit;
  const summary =
    typeof loop.toolCallSummary === 'string' &&
    loop.toolCallSummary.trim().length > 0
      ? loop.toolCallSummary.trim()
      : undefined;
  let base: string | undefined;
  if (
    loop.loopType === 'turn_tool_call_cap' &&
    loop.loopReason === 'default_cap' &&
    limit !== undefined
  ) {
    base = t('error.loopDetected.defaultCap', { limit });
  } else if (
    loop.loopType === 'turn_tool_call_cap' &&
    loop.loopReason === 'explicit_cap' &&
    limit !== undefined
  ) {
    base = t('error.loopDetected.explicitCap', { limit });
  } else if (
    loop.loopType === 'global_tool_call_duplicate' &&
    loop.loopReason === 'provider_duplicate_id'
  ) {
    base = t('error.loopDetected.providerDuplicateId');
  }
  if (!base) {
    return summary
      ? `${t('error.loopDetected')}\n${t('error.loopDetected.toolCallSummary', { summary })}`
      : undefined;
  }
  return summary
    ? `${base}\n${t('error.loopDetected.toolCallSummary', { summary })}`
    : base;
}
