/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { isTopLevelSession } from '../agents/runtime/agent-context.js';
import { goalTurnContext } from '../goals/goal-turn-context.js';

/** How long a one-shot run waits for a background command after its answer. */
export const ONE_SHOT_WAIT_LIMIT_MINUTES = 10;

/**
 * Model-facing liveness guidance shared verbatim by both background
 * launch paths (`executeBackground` and the foreground→background
 * promote), so the two copies cannot drift (#7626).
 * Web Shell strips these lines and runningShellGuidance from task output.
 * Keep GUIDANCE_PATTERNS in backgroundShellMeta.ts in sync when rewording.
 */
export function statusFileGuidance(config: Config, statusPath: string): string {
  return [
    `status file: ${statusPath}`,
    `To check whether this process is still running, Read the status file (status: running|completed|failed|cancelled|unknown). ` +
      `unknown means the session that started it ended without recording how the process finished. ` +
      `A running value can outlive the session that wrote it: if that session ended without shutting down, check whether the recorded pid is still alive (e.g. \`ps -p <pid>\`) before treating the process as running. ` +
      `Only judge the pid when the status file's pidScope proves it is local: the same hostname, and a bootId (/proc/sys/kernel/random/boot_id) and pidNamespace (the number in \`readlink /proc/self/ns/pid\`) that are both present and equal to this environment's. ` +
      `If pidScope is missing, differs, or has a null bootId or pidNamespace (as on macOS and Windows), the pid cannot be shown to belong to this machine, boot and container, so do not check it and treat the outcome as unverified. ` +
      `Do NOT infer liveness from the output file: programs often block-buffer stdout when not attached to a TTY, so an empty output file is normal while the process is alive (for live output, re-run with e.g. \`python -u\` or \`stdbuf -oL\`).`,
    config.isInteractive() && isTopLevelSession()
      ? 'To inspect: /tasks or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter).'
      : 'To inspect: read the output file after completion or on request.',
  ].join('\n');
}

export function runningShellGuidance(config: Config, id: string): string {
  const registry = config.getBackgroundShellRegistry();
  const isOneShot = registry.waitsForExit;
  const endsWithStructuredOutput =
    isOneShot &&
    config.getJsonSchema() !== undefined &&
    isTopLevelSession() &&
    !goalTurnContext.getStore();
  const stopFirst = endsWithStructuredOutput
    ? 'This run cannot leave the command running: your `structured_output` call ends the run and stops the command. If the command has to finish, do not make that call yet: end your turn, wait for the notice, and make the call then.\n'
    : isOneShot
      ? `This run cannot leave the command running: after your final answer it waits up to ${ONE_SHOT_WAIT_LIMIT_MINUTES} minutes for the command, then stops it. If the command does not exit on its own, such as a server or watcher, stop it before your final answer.\n`
      : '';
  // Subagents share the parent registry and its notification callback, but
  // completion notices only reach the main session and `task_stop` is not in
  // their tool surface. Keep them on the status-file path.
  if (!isTopLevelSession()) {
    return `${stopFirst}Do not sleep or poll for ${id}. Check the status file when needed.`;
  }
  const stop = `${stopFirst}To stop the now-background process: \`task_stop({ task_id: '${id}' })\`.`;
  // In a one-shot run a Goal cannot end its turn to wait for the notice.
  if (
    !registry.hasNotificationCallback ||
    (isOneShot && goalTurnContext.getStore())
  ) {
    return `Do not sleep or poll for ${id}. Check the status file when needed.\n${stop}`;
  }
  const next =
    goalTurnContext.getStore() && config.isInteractive()
      ? `If nothing else can progress until this command exits, end this turn by calling update_goal with status="waiting", task_id="${id}" and a reason. A plain reply triggers another Goal turn. After notification, read the terminal status file once to verify the exit. Do not wait for persistent servers or watchers.`
      : `If you have no independent work left, ${isOneShot ? '' : 'tell the user what is running and '}end your turn.`;
  return `A <task-notification> for ${id} will arrive automatically on exit. Do not sleep or poll.\n${next}\n${stop}`;
}
