/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// A bridge can stop for a single workspace while the daemon keeps running.
// These errors interrupt work and leave it eligible for recovery.
const RUNTIME_INTERRUPTION_CODES = [
  'daemon_shutdown',
  'workspace_removed',
  'trust_reconfigured',
  'channel_closed',
];

// Session close/kill allows continuation but is not a restart candidate.
export const CONTINUATION_TEARDOWN_CODES: ReadonlySet<string> = new Set([
  ...RUNTIME_INTERRUPTION_CODES,
  'session_closed',
  'session_killed',
]);

export const LIFECYCLE_INTERRUPTION_CODES: ReadonlySet<string> = new Set([
  ...RUNTIME_INTERRUPTION_CODES,
  'daemon_lost',
]);
