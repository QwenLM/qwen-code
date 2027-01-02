/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';

/**
 * Returns the local-command identity attached to a transcript block, if any.
 * Either a declared `meta.localCommandId` or a `local-command:` prompt id
 * marks the block as a local command echo rather than a user turn.
 */
export function localCommandIdOf(
  block: DaemonTranscriptBlock,
): string | undefined {
  const meta = 'meta' in block ? block.meta : undefined;
  const declared = meta?.['localCommandId'];
  if (typeof declared === 'string' && declared) return declared;
  const promptId = block.promptId?.trim();
  return promptId?.startsWith('local-command:') ? promptId : undefined;
}
