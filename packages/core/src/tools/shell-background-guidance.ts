/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  getCurrentAgentId,
  isTopLevelSession,
} from '../agents/runtime/agent-context.js';
import { goalTurnContext } from '../goals/goal-turn-context.js';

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
    'The status file reports running|completed|failed|cancelled. Do NOT infer liveness from the output file: programs often block-buffer stdout, so an empty file is normal (for live output, use `python -u` or `stdbuf -oL`).',
    config.isInteractive() && isTopLevelSession()
      ? 'To inspect: /tasks or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter).'
      : 'To inspect: read the output file after completion or on request.',
  ].join('\n');
}

export function runningShellGuidance(config: Config, id: string): string {
  const registry = config.getBackgroundShellRegistry();
  const automatic = `A <task-notification> for ${id} will arrive automatically on exit. Do not sleep or poll.`;
  const status = `Do not sleep or poll for ${id}. Check the status file when needed.`;
  const owner = getCurrentAgentId();
  // A live owner may receive a notice, but no shell keeps it alive.
  // Unrouted agents still use the status file. Neither gets session-only actions.
  if (owner !== null) {
    return registry.hasAgentNotificationCallback(owner) ? automatic : status;
  }
  const stop = `To stop the now-background process: \`task_stop({ task_id: '${id}' })\`.`;
  // The sleep guard can reference another agent's shell. The session
  // cannot count on a notice while an owner or ancestor can accept it.
  const task = registry.get(id);
  const routed =
    task?.ownerAgentId &&
    [task.ownerAgentId, ...(task.ownerAncestorAgentIds ?? [])].some((agent) =>
      registry.hasAgentNotificationCallback(agent),
    );
  if (!registry.hasNotificationCallback || routed) {
    return `${status}\n${stop}`;
  }
  const next =
    goalTurnContext.getStore() && config.isInteractive()
      ? `If nothing else can progress until this command exits, end this turn by calling update_goal with status="waiting", task_id="${id}" and a reason. A plain reply triggers another Goal turn. After notification, read the terminal status file once to verify the exit. Do not wait for persistent servers or watchers.`
      : 'If you have no independent work left, tell the user what is running and end your turn.';
  return `${automatic}\n${next}\n${stop}`;
}
