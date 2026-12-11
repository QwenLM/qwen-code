import {
  findDaemonRewindUserBlock,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';

/**
 * The prompt identity the rewind dialog can target for this transcript row,
 * or `undefined` when the row does not resolve back to itself.
 */
export function rewindPromptIdForMessage(
  blocks: readonly DaemonTranscriptBlock[],
  messageId: string,
): string | undefined {
  const promptId = blocks.find((block) => block.id === messageId)?.promptId;
  return promptId &&
    findDaemonRewindUserBlock(blocks, promptId)?.id === messageId
    ? promptId
    : undefined;
}
