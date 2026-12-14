/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The shell routes a composite stands for: it runs its helpers in-process,
 * so a rule naming one of them names work the composite does too. Split out
 * of `autofix-pr.test.ts`, which is at the test-size ceiling.
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionManager } from '../permissions/permission-manager.js';
import { AutofixPrTool } from './autofix-pr.js';
import { resetHooksConfigCacheForTests } from './autofix-pr-watch-check.js';
import {
  createWatchFixture,
  watchConfigFor,
  type WatchFixture,
} from './autofix-pr.test-helpers.js';

let fx: WatchFixture;
const signal = () => new AbortController().signal;

const configFor = (rules: { deny?: string[]; ask?: string[] }) => {
  const pm = new PermissionManager({
    getPermissionsAllow: () => undefined,
    getPermissionsAsk: () => rules.ask,
    getPermissionsDeny: () => rules.deny,
    getProjectRoot: () => fx.dir,
    getCwd: () => fx.dir,
  });
  pm.initialize();
  return watchConfigFor(fx, { getPermissionManager: () => pm });
};

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  fx = createWatchFixture();
  vi.stubEnv('QWEN_AUTOFIX_ANCHOR_DIR', fx.anchorDir);
  resetHooksConfigCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetHooksConfigCacheForTests();
  fs.rmSync(fx.tmpRoot, { recursive: true, force: true });
});

describe('composite shell-rule equivalence', () => {
  it('refuses a composite whose in-process helper a shell rule denies, and asks where one asks', async () => {
    const plan = path.join(fx.dir, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
    const build = (
      params: Parameters<AutofixPrTool['build']>[0],
      rules: { deny?: string[]; ask?: string[] },
    ) => new AutofixPrTool(configFor(rules)).build(params);

    // `round-finish` runs `push` in-process, so a rule denying the shell
    // route of `push` denies the composite too — matching only the top-level
    // command would let a user who denies automated pushes get one anyway.
    const finish = build(
      { command: 'round-finish', pr: 12, plan },
      { deny: ['Bash(qwen autofix-pr push *)'] },
    );
    expect(await finish.getDefaultPermission(signal())).toBe('allow');
    expect((await finish.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr push 12` as a shell command/,
    );

    // With --skip-push it runs no push, so that rule is not its route: no
    // denial, and the ordinary ask for an unconfirmed watch.
    const skip = build(
      { command: 'round-finish', pr: 12, plan, skip_push: true },
      { deny: ['Bash(qwen autofix-pr push *)'] },
    );
    expect(await skip.getDefaultPermission(signal())).toBe('ask');

    // `round-begin` runs sync/snapshot/ci-log the same way.
    const begin = build(
      { command: 'round-begin', pr: 12 },
      { deny: ['Bash(qwen autofix-pr snapshot *)'] },
    );
    expect((await begin.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr snapshot 12` as a shell command/,
    );

    // An ask rule for an inner helper asks for the composite too.
    const asked = build(
      { command: 'round-finish', pr: 12, plan },
      { ask: ['Bash(qwen autofix-pr push *)'] },
    );
    await asked.getDefaultPermission(signal());
    expect(asked.requiresUserInteraction!()).toBe(true);

    // A rule naming the composite itself still applies, unchanged.
    const own = build(
      { command: 'round-finish', pr: 12, plan },
      { deny: ['Bash(qwen autofix-pr round-finish *)'] },
    );
    expect((await own.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr round-finish 12/,
    );
  });
});
