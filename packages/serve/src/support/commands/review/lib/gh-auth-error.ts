/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const GH_NOT_AUTHENTICATED_MESSAGE =
  'gh CLI is not authenticated. Run `gh auth login` and retry.';

const GH_AUTH_ERROR_RE =
  /\(HTTP 401\)|\bHTTP 401\b|Bad credentials|To get started with GitHub CLI, please run:\s*gh auth login|not logged into any GitHub hosts|no oauth token found/i;

export function isGhAuthError(err: unknown): boolean {
  const stderr =
    typeof (err as { stderr?: unknown } | null)?.stderr === 'string'
      ? (err as { stderr: string }).stderr
      : '';
  const msg = err instanceof Error ? err.message : '';
  return GH_AUTH_ERROR_RE.test(stderr) || GH_AUTH_ERROR_RE.test(msg);
}
