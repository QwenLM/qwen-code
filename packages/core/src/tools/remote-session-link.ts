/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface RemoteSessionBinding {
  daemon: string;
  sessionId: string;
  workspaceId: string;
  workspaceGeneration: string;
}

/**
 * A Markdown link to a sub-session on a linked daemon. Web Shell opens it on
 * the connection that lists the same workspace id and generation; the link
 * name only labels it. Clients that do not know the scheme show the text.
 */
export function remoteSessionMarkdownLink(
  binding: RemoteSessionBinding,
): string {
  const query = new URLSearchParams({
    workspace: binding.workspaceId,
    generation: binding.workspaceGeneration,
  });
  const url =
    `qwen-remote-session://${encodeURIComponent(binding.daemon)}/` +
    `${encodeURIComponent(binding.sessionId)}?${query}`;
  return `[${binding.sessionId.slice(0, 8)}](${url})`;
}
