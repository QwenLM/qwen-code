/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolveWorkerRole } from './worker-roles.js';

describe('resolveWorkerRole', () => {
  it.each([
    [['managed-runtime-bootstrap']],
    [['managed-runtime-bootstrap', '--help']],
    [['managed-runtime-bootstrap', '--workspace-file-upload']],
    [['managed-runtime-bootstrap-worker', '/runtime']],
    [['--workspace-recovery-worker']],
  ])('runs %j before the startup of the entry point', (argv) => {
    expect(resolveWorkerRole(argv)?.skipsStartup).toBe(true);
  });

  // Their environment still holds credentials the entry point removes first.
  it.each([
    [['managed-runtime-worker']],
    [['managed-runtime-worker', '--container-boot', '/boot.json']],
    // The role itself rejects arguments it does not know.
    [['managed-runtime-worker', '--unknown']],
    [['agents', 'session-send-mcp']],
    [['agents', 'session-send-mcp', '--url', 'http://127.0.0.1/send']],
  ])('runs %j after the startup of the entry point', (argv) => {
    expect(resolveWorkerRole(argv)?.skipsStartup).toBe(false);
  });

  it.each([
    [[]],
    [['serve']],
    [['agents']],
    [['agents', 'join']],
    [['managed-runtime-bootstrap', '--other']],
    [['managed-runtime-bootstrap', '--help', 'extra']],
    [['managed-runtime-bootstrap-worker']],
    [['managed-runtime-bootstrap-worker', '/runtime', 'extra']],
    [['--workspace-recovery-worker', 'extra']],
    [['prompt', 'managed-runtime-worker']],
  ])('names no role for %j', (argv) => {
    expect(resolveWorkerRole(argv)).toBeUndefined();
  });
});
