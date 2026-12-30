/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GITHUB_PR_ERROR_MESSAGE_MAX } from '@qwen-code/qwen-code-core/utils/github-prs.js';

export function sanitizeMessage(message: string, workspaceCwd: string): string {
  return message.split(workspaceCwd).join('<workspace>');
}

// The resolved fallback binary can contain spaces (`/Users/John Smith/...`),
// which a whitespace-bounded token sweep cannot own; redacting the exact value
// the producer reported removes it whole.
export function redactKnownValue(
  message: string,
  value: string | undefined,
): string {
  return value === undefined || value === ''
    ? message
    : message.split(value).join('<path>');
}

// The negative lookbehind is what keeps the sweep honest about token starts:
// a path glued after `=`, `,`, `[` or a backtick is still a path (`open=/Users/…`
// from gh's own stderr, `` `/Users/…` `` from Node), while `:` and `/` stay
// excluded so `https://…` and a mid-path slash are never re-matched, and `>`
// stays excluded so the `<workspace>/sub` label survives.
export function sweepAbsolutePaths(message: string): string {
  return message.replace(
    /(?<![\w~.:/\\<>-])(?:\/|[A-Za-z]:[\\/]|\\\\)[^\s'"<>]*/g,
    '<path>',
  );
}

/**
 * Redact resolved fallback binary, workspace, optional git root, and any
 * remaining absolute-path tokens from a GitHub CLI failure message before
 * truncating to the wire cap. Known paths are replaced before the sweep so they
 * keep their labels, and the sweep runs before truncation.
 */
export function sanitizeGitHubPrErrorMessage(
  rawMessage: string,
  workspaceCwd: string,
  binary?: string,
  gitRoot?: string,
): string {
  let sanitized = sanitizeMessage(
    redactKnownValue(rawMessage, binary),
    workspaceCwd,
  );
  if (gitRoot) {
    sanitized = sanitizeMessage(sanitized, gitRoot);
  }
  return sweepAbsolutePaths(sanitized).slice(0, GITHUB_PR_ERROR_MESSAGE_MAX);
}
