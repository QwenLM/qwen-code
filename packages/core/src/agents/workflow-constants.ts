/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WORKFLOW_NAME_MAX_LENGTH = 41;

/**
 * Saved-workflow name constraint. Lower-case, digits, hyphens; must start
 * with a letter. The name doubles as the `.js` filename stem AND the slash
 * command name (`deep-research.js` → `/deep-research`), so it must be safe
 * for both a path segment and a command token (no spaces, dots, slashes).
 */
export const WORKFLOW_NAME_PATTERN = new RegExp(
  `^[a-z][a-z0-9-]{0,${WORKFLOW_NAME_MAX_LENGTH - 1}}$`,
);

/** The error a claimed run's snapshot carries. */
export const INTERRUPTED_WORKFLOW_ERROR =
  'interrupted: the process running this workflow exited before it finished';
