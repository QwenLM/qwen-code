import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { extractPendingPermission } from '../adapters/transcriptAdapter';
import type { Message } from '../adapters/types';
import { settledAgentRunKey } from '../components/workspace-agents/use-session-agent-runs';
import type {
  AppTranscriptSummaryResult,
  UseAppTranscriptSummaryOptions,
} from '../hooks/useAppTranscriptSummary';
import { filterModelSwitchMessages } from '../utils/modelSwitchMessages';
import { getRetryableTurnError } from '../utils/promptAdmission';
import { getLatestUserBlock } from '../utils/userBlocks';

export function buildMockAppTranscriptSummary(
  blocks: readonly DaemonTranscriptBlock[],
  messages: readonly Message[],
  opts: UseAppTranscriptSummaryOptions,
): AppTranscriptSummaryResult {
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
      latestUserBlockForFailedPrompt: getLatestUserBlock(blocks),
      settledAgentRunsKey: settledAgentRunKey(blocks),
      attachmentActivityKey: String(blocks.length),
      toolActivityMessages: messages,
      compressionReconcileBlocks: blocks,
    },
    getLatestMessages: () => messages as Message[],
  };
}
