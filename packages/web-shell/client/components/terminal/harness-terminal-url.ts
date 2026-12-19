/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Build the daemon terminal WebSocket URL for the terminal-surface harness.
 * Resolved (not concatenated) so a trailing slash on the copied serve origin
 * cannot produce `//terminal`, which matches no route. `cwd` is sent verbatim
 * as the workspace selector the daemon route requires.
 */
export function buildHarnessTerminalUrl(
  daemon: string,
  terminalId: string,
  cwd: string,
): string {
  const url = new URL('terminal', daemon.endsWith('/') ? daemon : `${daemon}/`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('terminalId', terminalId);
  url.searchParams.set('replay', '1');
  url.searchParams.set('cwd', cwd);
  return url.toString();
}

/** Missing launch inputs the harness cannot guess; surfaced instead of retrying. */
export function harnessMissingInputs(
  daemon: string,
  ticket: string,
  cwd: string,
): string[] {
  const missing: string[] = [];
  if (!daemon) missing.push('daemon');
  if (!ticket) missing.push('ticket');
  if (!cwd) missing.push('cwd');
  return missing;
}
