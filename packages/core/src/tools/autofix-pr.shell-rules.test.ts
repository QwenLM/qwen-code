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

  it('matches both sync variants for round-begin and skips sync on reply-only round-finish', async () => {
    const plan = path.join(fx.dir, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
    const build = (
      params: Parameters<AutofixPrTool['build']>[0],
      rules: { deny?: string[]; ask?: string[] },
    ) => new AutofixPrTool(configFor(rules)).build(params);

    // `round-begin` without `discard` escalates leftovers to `sync --discard`
    // outside in-place, so a discard-specific deny must refuse it too.
    const deniesDiscard = {
      deny: ['Bash(qwen autofix-pr sync 12 --discard)'],
    };
    const beginPlain = build({ command: 'round-begin', pr: 12 }, deniesDiscard);
    expect(await beginPlain.getDefaultPermission(signal())).toBe('allow');
    expect((await beginPlain.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr sync 12 --discard` as a shell command/,
    );

    const asksDiscard = {
      ask: ['Bash(qwen autofix-pr sync 12 --discard)'],
    };
    const beginAsked = build({ command: 'round-begin', pr: 12 }, asksDiscard);
    await beginAsked.getDefaultPermission(signal());
    expect(beginAsked.requiresUserInteraction!()).toBe(true);

    // Conversely, `round-begin --discard` still runs a plain `sync` on its
    // automatic resync retry, so a plain-sync deny must refuse it too.
    const beginDiscard = build(
      { command: 'round-begin', pr: 12, discard: true },
      { deny: ['Bash(qwen autofix-pr sync 12)'] },
    );
    expect((await beginDiscard.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr sync 12` as a shell command/,
    );

    // Reply-only `round-finish` (`--skip-push` without `--discard`) runs no
    // `sync` at all, so a `sync` deny must not over-refuse it.
    const deniesSync = { deny: ['Bash(qwen autofix-pr sync *)'] };
    const replyOnly = build(
      { command: 'round-finish', pr: 12, plan, skip_push: true },
      deniesSync,
    );
    expect(await replyOnly.getDefaultPermission(signal())).toBe('ask');

    // Adding `--discard` DOES run `sync --discard`, so it is refused.
    const discardFinish = build(
      { command: 'round-finish', pr: 12, plan, skip_push: true, discard: true },
      deniesSync,
    );
    expect((await discardFinish.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr sync 12 --discard` as a shell command/,
    );

    // And the push path (`skip_push` unset) runs plain `sync`, not `sync --discard`.
    const pushFinish = build(
      { command: 'round-finish', pr: 12, plan },
      { deny: ['Bash(qwen autofix-pr sync 12)'] },
    );
    expect((await pushFinish.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr sync 12` as a shell command/,
    );
    const pushNotDiscard = build(
      { command: 'round-finish', pr: 12, plan },
      deniesDiscard,
    );
    expect(await pushNotDiscard.getDefaultPermission(signal())).toBe('ask');

    // `round-finish` with `snapshot_round` auto-escalates to `push --adopt`
    // when `sync` sees `alreadyOnRemote`, so a deny/ask rule targeting
    // `push --adopt` must match it too.
    const deniesAdopt = {
      deny: ['Bash(qwen autofix-pr push 12 --snapshot-round=r1 --adopt)'],
    };
    const finishAutoAdopt = build(
      { command: 'round-finish', pr: 12, plan, snapshot_round: 'r1' },
      deniesAdopt,
    );
    expect(await finishAutoAdopt.getDefaultPermission(signal())).toBe('allow');
    expect((await finishAutoAdopt.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr push 12 --snapshot-round=r1 --adopt` as a shell command/,
    );
    const asksAdopt = {
      ask: ['Bash(qwen autofix-pr push 12 --snapshot-round=r1 --adopt)'],
    };
    const finishAskedAdopt = build(
      { command: 'round-finish', pr: 12, plan, snapshot_round: 'r1' },
      asksAdopt,
    );
    await finishAskedAdopt.getDefaultPermission(signal());
    expect(finishAskedAdopt.requiresUserInteraction!()).toBe(true);
  });
});
