/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS = 6;
export const DEFAULT_MANAGED_NPM_KEEP_VERSIONS = 2;
export const DEFAULT_STALE_AGENT_WORKTREE_DAYS = 7;
// Node clamps setTimeout delays above 2^31-1 ms to 1 ms, which would turn a
// large configured interval into a busy loop. 596 is the largest whole hour
// whose millisecond delay stays below that ceiling.
export const MAX_SERVE_CLEANUP_INTERVAL_HOURS = 596;
