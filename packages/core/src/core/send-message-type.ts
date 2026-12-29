/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export enum SendMessageType {
  UserQuery = 'userQuery',
  ToolResult = 'toolResult',
  /** User input appended at a sampling boundary within the active turn. */
  Steer = 'steer',
  Retry = 'retry',
  Hook = 'hook',
  /** Cron-fired prompt. Behaves like UserQuery but skips UserPromptSubmit hook. */
  Cron = 'cron',
  /** Background agent notification. Display item is added by the drain loop. */
  Notification = 'notification',
  /**
   * A message delivered to the leader from a teammate. Behaves like a
   * fresh top-level interaction (loop-detector reset + interaction span)
   * but is not a user prompt — it does not bump commit attribution or get
   * recorded as a user message.
   */
  Teammate = 'teammate',
  /** Runtime-owned continuation for an active Goal. */
  Goal = 'goal',
}
