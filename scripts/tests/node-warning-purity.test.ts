/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * A runner behind an egress proxy exports NODE_USE_ENV_PROXY, so every node
 * child prints an experimental-agent warning before the code under test runs.
 * Suites that assert a child's stderr is empty then fail on the host's proxy
 * switch rather than on the tool. These cases force that switch on, so the
 * guard is covered on every host instead of only the ones that happen to set
 * it.
 */
function runChild(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
}

const PROXY_ENV = {
  NODE_USE_ENV_PROXY: '1',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
};

describe('spawned node children keep a clean stderr behind an egress proxy', () => {
  it('does not leak the experimental proxy-agent warning into stderr', () => {
    const result = runChild(['-e', '0'], PROXY_ENV);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('still delivers every other warning to the child', () => {
    // Narrow suppression, not a blanket one: a suite that asserts on a real
    // warning must keep seeing it.
    const result = runChild(
      ['-e', "process.emitWarning('quota exceeded', 'DISK-QUOTA')"],
      PROXY_ENV,
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('DISK-QUOTA');
    expect(result.stderr).toContain('quota exceeded');
    expect(result.stderr).not.toContain('UNDICI-EHPA');
  });
});
