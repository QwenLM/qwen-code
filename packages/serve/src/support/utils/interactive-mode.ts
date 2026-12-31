/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function isInteractiveInvocation(
  args: {
    promptInteractive?: string;
    query?: string;
    prompt?: string;
  },
  stdinIsTTY = process.stdin.isTTY ?? false,
): boolean {
  return Boolean(
    args.promptInteractive || (!args.query && !args.prompt && stdinIsTTY),
  );
}

/**
 * A one-shot run or stream-JSON input. Nobody can review the MCP servers and
 * hooks of the repository there, so they start unless the user rejected them.
 */
export function isUnattendedSession(config: {
  isInteractive?(): boolean;
  getExperimentalZedIntegration?(): boolean;
}): boolean {
  return (
    config.isInteractive?.() === false &&
    config.getExperimentalZedIntegration?.() !== true
  );
}
