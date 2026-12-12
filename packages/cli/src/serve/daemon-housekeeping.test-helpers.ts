/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import {
  DEFAULT_CLEANUP_PERIOD_DAYS,
  DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
  DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS,
  DEFAULT_STALE_AGENT_WORKTREE_DAYS,
} from '@qwen-code/serve/support/config/serve-cleanup-defaults.js';
import type { ResolvedDaemonCleanupSettings } from './daemon-housekeeping.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function defaultSettings(
  overrides: Partial<ResolvedDaemonCleanupSettings> = {},
): ResolvedDaemonCleanupSettings {
  return {
    enabled: true,
    intervalMs: DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS * HOUR_MS,
    cleanupPeriodDays: DEFAULT_CLEANUP_PERIOD_DAYS,
    keepUpdateVersions: DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
    staleAgentWorktreeMs: DEFAULT_STALE_AGENT_WORKTREE_DAYS * DAY_MS,
    ...overrides,
  };
}

export function writeActiveSessionWriterLock(
  runtimeBaseDir: string,
  sessionId: string,
  pid: number,
  overrides: Record<string, unknown> = {},
): string {
  const namespaceId = readPidNamespaceId();
  const startToken = readProcStartToken(process.pid);
  const lockPath = path.join(
    runtimeBaseDir,
    'tmp',
    'session-writer-locks',
    `${encodeURIComponent(sessionId)}.lock`,
  );
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      schema_version: 2,
      state: 'active',
      session_id: sessionId,
      owner_id: `test-owner-${sessionId}`,
      pid,
      hostname: os.hostname(),
      process_kind: 'daemon',
      acquired_at: '2026-12-10T12:00:00.000Z',
      qwen_version: null,
      ...(namespaceId === null ? {} : { pid_namespace_id: namespaceId }),
      ...(startToken === null
        ? {}
        : { process_start_identity: `linux:${startToken}` }),
      ...overrides,
    }),
  );
  return lockPath;
}
