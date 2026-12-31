import { useCallback, useMemo, useRef } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { extractPendingPermission } from '../adapters/transcriptAdapter';
import type { Message } from '../adapters/types';
import { settledAgentRunKey } from '../components/workspace-agents/use-session-agent-runs';
import {
  collectAttachmentAndToolDeps,
  createAttachmentActivityTracker,
} from '../hooks/transcript-attachment-activity.js';
import type {
  AppTranscriptSummaryResult,
  UseAppTranscriptSummaryOptions,
} from '../hooks/useAppTranscriptSummary';
import { filterModelSwitchMessages } from '../utils/modelSwitchMessages';
import { getRetryableTurnError } from '../utils/promptAdmission';
import { getLatestUserBlock } from '../utils/userBlocks';

export function useMockAppTranscriptSummary(
  blocks: readonly DaemonTranscriptBlock[],
  messages: readonly Message[],
  opts: UseAppTranscriptSummaryOptions,
): AppTranscriptSummaryResult {
  // Mirrors the real hook's stable getter identity: "Ask for details" re-checks
  // the transcript after an await, so the getter captured at click time must
  // still see the newest blocks.
  const latestBlocksRef = useRef(blocks);
  latestBlocksRef.current = blocks;
  const getLatestBlocks = useCallback(() => latestBlocksRef.current, []);
  const trackAttachmentActivity = useMemo(createAttachmentActivityTracker, []);
  const { attachmentDeps } = collectAttachmentAndToolDeps(blocks);
  return {
    summary: {
      // Keep the two flags distinct: the welcome placeholder gates on the raw
      // projection, the empty state on the filtered one. Collapsing them here
      // would hide a conflation in the real hook from every App-level test.
      hasVisibleMessages: filterModelSwitchMessages(messages).length > 0,
      hasProjectedMessages: messages.length > 0,
      rawPendingApproval: extractPendingPermission(blocks),
      retryableTurnError: getRetryableTurnError(blocks),
      failedPromptRetryIsCurrent: Boolean(
        opts.failedPromptRetryMatches?.(blocks),
      ),
      // Mirror the real hook's null gate: with no failed prompt, production
      // supplies undefined, so an App that dereferences this unguarded must
      // fail here too instead of only in production.
      latestUserBlockForFailedPrompt:
        opts.failedPromptMessageId !== null
          ? getLatestUserBlock(blocks)
          : undefined,
      settledAgentRunsKey: settledAgentRunKey(blocks),
      attachmentActivityKey: trackAttachmentActivity(attachmentDeps),
      toolActivityMessages: messages,
      compressionReconcileBlocks: blocks,
    },
    // Not stabilized like the real hook: a stable identity stops App's deferred
    // cancelled-retry drain from re-running on a transcript change, which fails
    // four AppRetryAndScheduling expectations.
    getLatestMessages: () => messages as Message[],
    getLatestBlocks,
  };
}
