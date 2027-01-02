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

/** An ordinary CLI session with nobody available to review approvals. */
export function isUnattendedSession(config: {
  isInteractive?(): boolean;
  getExperimentalZedIntegration?(): boolean;
}): boolean {
  return (
    config.isInteractive?.() === false &&
    config.getExperimentalZedIntegration?.() !== true
  );
}

export function shouldAutoStartProjectPrograms(unattended: boolean): boolean {
  // A container child uses its own system settings and workspace path.
  const sandbox = process.env['SANDBOX'];
  return unattended && (!sandbox || sandbox === 'sandbox-exec');
}
