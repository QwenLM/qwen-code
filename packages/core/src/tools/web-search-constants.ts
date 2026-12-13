/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Wall-clock budget for one search, covering both attempts. Live side
 * requests take 13-107s (n=12) once the agent opens result pages, so the
 * original 60s budget routinely cut searches off mid-read and handed the
 * model a partial result.
 */
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 120_000;
/** Guard against a misconfigured budget pinning a turn for many minutes. */
export const MAX_WEB_SEARCH_TIMEOUT_MS = 600_000;

/**
 * Per-session cap on web_search calls. Each call is a full side request plus
 * server-side search and page-read charges on the user's own key, and the
 * default Auto approval mode approves searches without prompting, so a
 * looping turn or a subagent fan-out needs a ceiling. Matches Claude Code's
 * default for CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION.
 */
export const DEFAULT_WEB_SEARCH_MAX_PER_SESSION = 200;
/** Upper bound for a configured cap; larger values fall back to the default. */
export const MAX_WEB_SEARCH_MAX_PER_SESSION = 10_000;
