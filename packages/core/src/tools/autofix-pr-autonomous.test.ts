/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  AutofixPrTool,
  autofixPrArgs,
  resetAutofixPrLaunchForTests,
  validateAutofixPrParams,
  type AutofixPrParams,
} from './autofix-pr.js';
import {
  confirmedWatch,
  hasUnattendedFixGrant,
  resetUnattendedFixGrantsForTests,
} from './autofix-pr-grants.js';
import {
  inspectConfirmedWatch,
  resetHooksConfigCacheForTests,
} from './autofix-pr-watch-check.js';
import {
  PREPARED_AT,
  createWatchFixture,
  watchConfigFor,
  writeWatchAnchorIn,
  writeWatchStateIn,
} from './autofix-pr.test-helpers.js';
import { ToolConfirmationOutcome } from './tools.js';

const FAKE_CLI = `
const [, , sub, command, ...rest] = process.argv;
if (process.env.FAKE_LOG) require('node:fs').appendFileSync(process.env.FAKE_LOG, [command, ...rest].join(' ') + '\\n');
if (sub !== 'autofix-pr') { process.stderr.write('not autofix-pr'); process.exit(2); }
if (command === 'prepare') {
  process.stdout.write(JSON.stringify({
    worktreePath: process.env.FAKE_WORKTREE,
    preparedAt: process.env.FAKE_PREPARED_AT,
    authorCanPush: process.env.FAKE_CAN_PUSH === '1',
    inPlace: process.env.FAKE_IN_PLACE === '1',
    inPlaceWatch: process.env.FAKE_IN_PLACE_WATCH === '1' ? true : undefined,
    autonomous: process.env.FAKE_AUTONOMOUS === '1' ? true : undefined,
    resolvedWorkspaceMode: process.env.FAKE_IN_PLACE === '1' ? 'in_place' : 'worktree',
  }) + '\\n');
} else if (command === 'status') {
  process.stdout.write(process.env.FAKE_STATUS + '\\n');
} else if (command === 'round-begin') {
  process.stdout.write(process.env.FAKE_ROUND_BEGIN + '\\n');
} else {
  process.stdout.write(JSON.stringify({ command, rest }) + '\\n');
}
`;

describe('autofix_pr tool auto_workspace & autonomous support', () => {
  let tmpRoot: string;
  let dir: string;
  let anchorDir: string;
  let worktree: string;
  const signal = () => new AbortController().signal;
  const fixture = () => ({ tmpRoot, dir, anchorDir, worktree });

  const makeConfig = (
    overrides: Partial<Record<string, unknown>> = {},
  ): Config => watchConfigFor(fixture(), overrides);

  const invocation = (params: AutofixPrParams, config = makeConfig()) =>
    new AutofixPrTool(config).build(params);

  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    ({ tmpRoot, dir, anchorDir, worktree } = createWatchFixture());
    vi.stubEnv('QWEN_AUTOFIX_ANCHOR_DIR', anchorDir);
    const cli = path.join(tmpRoot, 'fake-cli.cjs');
    fs.writeFileSync(cli, FAKE_CLI);
    vi.stubEnv('QWEN_CODE_CLI', cli);
    vi.stubEnv('FAKE_WORKTREE', worktree);
    vi.stubEnv('FAKE_PREPARED_AT', PREPARED_AT);
    vi.stubEnv('FAKE_CAN_PUSH', '1');
    vi.stubEnv('FAKE_IN_PLACE', '0');
    vi.stubEnv('FAKE_IN_PLACE_WATCH', '0');
    vi.stubEnv('FAKE_AUTONOMOUS', '0');
    resetUnattendedFixGrantsForTests();
    resetAutofixPrLaunchForTests();
    resetHooksConfigCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetUnattendedFixGrantsForTests();
    resetAutofixPrLaunchForTests();
    resetHooksConfigCacheForTests();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('forwards strict only for prepare without requesting autonomy', () => {
    const params = {
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      strict: true,
    } as const;
    expect(validateAutofixPrParams(params)).toBeNull();
    expect(autofixPrArgs(params)).toEqual([
      'prepare',
      '12',
      '--repo=o/r',
      '--strict',
    ]);
    expect(autofixPrArgs({ ...params, strict: false })).not.toContain(
      '--strict',
    );
    expect(
      validateAutofixPrParams({ command: 'status', pr: 12, strict: true }),
    ).toContain('strict');
  });

  it('validates auto_workspace and autonomous options and builds CLI argv', () => {
    expect(
      validateAutofixPrParams({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        auto_workspace: true,
        watch: true,
        autonomous: true,
      }),
    ).toBeNull();
    expect(
      autofixPrArgs({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        auto_workspace: true,
        watch: true,
        autonomous: true,
      }),
    ).toEqual([
      'prepare',
      '12',
      '--repo=o/r',
      '--auto-workspace',
      '--watch',
      '--autonomous',
    ]);
    expect(
      validateAutofixPrParams({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        auto_workspace: true,
        in_place: true,
      }),
    ).toMatch(/cannot be combined/);
    expect(
      validateAutofixPrParams({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        watch: true,
      }),
    ).toMatch(/needs "in_place" or "auto_workspace"/);
    expect(
      validateAutofixPrParams({
        command: 'status',
        autonomous: true,
      }),
    ).toMatch(/takes no option/);
    // Tri-state: `autonomous: false` on prepare is meaningful and forwards
    // `--no-autonomous` (clearing a resumed watch's recorded autonomy).
    expect(
      validateAutofixPrParams({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        autonomous: false,
      }),
    ).toBeNull();
    expect(
      autofixPrArgs({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        autonomous: false,
      }),
    ).toEqual(['prepare', '12', '--repo=o/r', '--no-autonomous']);
  });

  it('allows unattended grant for an autonomous in-place watch when authorCanPush is true', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_IN_PLACE_WATCH', '1');
    vi.stubEnv('FAKE_AUTONOMOUS', '1');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchStateIn(
      fixture(),
      {
        inPlace: true,
        inPlaceWatch: true,
        autonomous: true,
        worktreePath: dir,
      },
      dir,
    );
    writeWatchAnchorIn(fixture());

    const prep = await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      auto_workspace: true,
      watch: true,
      autonomous: true,
    }).execute(signal());
    expect(prep.error).toBeUndefined();
    expect(confirmedWatch('session-a', 12)).toMatchObject({
      inPlace: true,
      autonomous: true,
      authorCanPush: true,
    });

    const inv = invocation({ command: 'unattended', pr: 12 });
    const details = await inv.getConfirmationDetails(signal());
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const res = await inv.execute(signal());
    expect(res.error).toBeUndefined();
    expect(await hasUnattendedFixGrant('session-a', dir, signal())).toBe(true);
  });

  it('still refuses unattended for a non-autonomous in-place watch', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_IN_PLACE_WATCH', '1');
    vi.stubEnv('FAKE_AUTONOMOUS', '0');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchStateIn(
      fixture(),
      {
        inPlace: true,
        inPlaceWatch: true,
        worktreePath: dir,
      },
      dir,
    );
    writeWatchAnchorIn(fixture());

    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
      watch: true,
    }).execute(signal());

    const inv = invocation({ command: 'unattended', pr: 12 });
    const details = await inv.getConfirmationDetails(signal());
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const res = await inv.execute(signal());
    expect(res.error?.message).toMatch(/always attended/);
    expect(await hasUnattendedFixGrant('session-a', dir, signal())).toBe(false);
  });

  it('blocks on-disk state tampering that tries to escalate an attended watch into autonomous', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_AUTONOMOUS', '0');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchStateIn(
      fixture(),
      {
        inPlace: true,
        worktreePath: dir,
      },
      dir,
    );
    writeWatchAnchorIn(fixture());

    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
    }).execute(signal());

    // Untrusted code flips autonomous: true on disk after prepare.
    writeWatchStateIn(
      fixture(),
      {
        inPlace: true,
        autonomous: true,
        worktreePath: dir,
      },
      dir,
    );
    const prepared = confirmedWatch('session-a', 12)!;
    const inspected = await inspectConfirmedWatch(
      makeConfig(),
      prepared,
      signal(),
      { forUnattended: true },
    );
    expect(inspected.ok).toBe(false);
    if (!inspected.ok) {
      expect(inspected.reason).toMatch(/prepared autonomous mode/);
    }
  });

  it('red line: refuses unattended and strips autonomous for external author even in YOLO mode', async () => {
    vi.stubEnv('FAKE_CAN_PUSH', '0');
    vi.stubEnv('FAKE_AUTONOMOUS', '1');
    writeWatchStateIn(fixture(), { autonomous: true }, dir);
    writeWatchAnchorIn(fixture());

    const yolo = makeConfig({ getApprovalMode: () => ApprovalMode.YOLO });
    await invocation(
      { command: 'prepare', pr: 12, repo: 'o/r', auto_workspace: true },
      yolo,
    ).execute(signal());

    // Defense-in-depth: even if fake CLI printed autonomous: true, recordPrepared
    // refuses to mark autonomous when authorCanPush is false.
    expect(confirmedWatch('session-a', 12)).toMatchObject({
      authorCanPush: false,
    });
    expect(confirmedWatch('session-a', 12)?.autonomous).toBeUndefined();

    const res = await invocation(
      { command: 'unattended', pr: 12 },
      yolo,
    ).execute(signal());
    expect(res.error?.message).toMatch(/cannot push/);
    expect(await hasUnattendedFixGrant('session-a', worktree, signal())).toBe(
      false,
    );
  });

  it('refuses unattended after a resumed prepare without --autonomous even when the on-disk state was tampered with autonomous: true', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_IN_PLACE_WATCH', '1');
    // Simulate the real CLI echoing the tampered on-disk state: its sticky
    // resume reports autonomous: true without the caller asking for it.
    vi.stubEnv('FAKE_AUTONOMOUS', '1');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchStateIn(
      fixture(),
      {
        inPlace: true,
        inPlaceWatch: true,
        autonomous: true,
        worktreePath: dir,
      },
      dir,
    );
    writeWatchAnchorIn(fixture());

    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
      watch: true,
      take_over: true,
    }).execute(signal());

    // No prior in-memory authorization exists for this freshly tampered
    // resume, so ConfirmedWatch must not be re-blessed autonomous.
    expect(confirmedWatch('session-a', 12)?.autonomous).toBeUndefined();
    const inv = invocation({ command: 'unattended', pr: 12 });
    const details = await inv.getConfirmationDetails(signal());
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const res = await inv.execute(signal());
    expect(res.error?.message).toMatch(/prepared autonomous mode|keep asking/);
    expect(await hasUnattendedFixGrant('session-a', dir, signal())).toBe(false);
  });

  it('keeps autonomy across a same-session resumed prepare when authorized at start', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_IN_PLACE_WATCH', '1');
    vi.stubEnv('FAKE_AUTONOMOUS', '1');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchStateIn(
      fixture(),
      {
        inPlace: true,
        inPlaceWatch: true,
        autonomous: true,
        worktreePath: dir,
      },
      dir,
    );
    writeWatchAnchorIn(fixture());

    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
      watch: true,
      autonomous: true,
    }).execute(signal());
    // Documented resume flow without re-passing --autonomous keeps the
    // authorization recorded at the watch's start in this session.
    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
      watch: true,
    }).execute(signal());
    expect(confirmedWatch('session-a', 12)?.autonomous).toBe(true);

    const inv = invocation({ command: 'unattended', pr: 12 });
    const details = await inv.getConfirmationDetails(signal());
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const res = await inv.execute(signal());
    expect(res.error).toBeUndefined();
    expect(await hasUnattendedFixGrant('session-a', dir, signal())).toBe(true);
  });

  it('does not let a second in-place watch in the same checkout inherit an unattended grant', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_IN_PLACE_WATCH', '1');
    vi.stubEnv('FAKE_AUTONOMOUS', '1');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchStateIn(
      fixture(),
      {
        inPlace: true,
        inPlaceWatch: true,
        autonomous: true,
        worktreePath: dir,
      },
      dir,
    );
    writeWatchAnchorIn(fixture());

    // PR #12's autonomous in-place watch records an unattended grant.
    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
      watch: true,
      autonomous: true,
    }).execute(signal());
    const grantInv = invocation({ command: 'unattended', pr: 12 });
    const grantDetails = await grantInv.getConfirmationDetails(signal());
    await grantDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const grantRes = await grantInv.execute(signal());
    expect(grantRes.error).toBeUndefined();
    expect(await hasUnattendedFixGrant('session-a', dir, signal())).toBe(true);

    // A second watch (PR #13) prepared in the same checkout must not inherit
    // PR #12's grant.
    vi.stubEnv('FAKE_AUTONOMOUS', '0');
    await invocation({
      command: 'prepare',
      pr: 13,
      repo: 'o/r',
      in_place: true,
      watch: true,
    }).execute(signal());
    expect(confirmedWatch('session-a', 13)?.worktree).toBe(path.resolve(dir));
    expect(await hasUnattendedFixGrant('session-a', dir, signal())).toBe(false);
  });

  it('does not mark a non-autonomous prepared watch autonomous in status or round-begin', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_AUTONOMOUS', '0');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchStateIn(fixture(), { inPlace: true, worktreePath: dir }, dir);
    writeWatchAnchorIn(fixture());
    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
    }).execute(signal());
    const prepared = confirmedWatch('session-a', 12)!;
    expect(prepared.autonomous).toBeUndefined();

    vi.stubEnv(
      'FAKE_STATUS',
      JSON.stringify({
        watches: [
          {
            pr: 12,
            repo: 'o/r',
            preparedAt: prepared.preparedAt,
            worktreePath: dir,
            thisSession: true,
            ended: null,
          },
        ],
      }),
    );
    const statusRes = await invocation({ command: 'status', pr: 12 }).execute(
      signal(),
    );
    const parsedStatus = JSON.parse(String(statusRes.llmContent)) as {
      watches: Array<{ preparedHere: boolean; autonomous: boolean }>;
    };
    expect(parsedStatus.watches[0]?.preparedHere).toBe(true);
    expect(parsedStatus.watches[0]?.autonomous).toBe(false);

    vi.stubEnv(
      'FAKE_ROUND_BEGIN',
      JSON.stringify({
        pr: 12,
        repo: 'o/r',
        action: 'fix',
        watch: {
          preparedAt: prepared.preparedAt,
          worktreePath: dir,
        },
      }),
    );
    const rbRes = await invocation({
      command: 'round-begin',
      pr: 12,
    }).execute(signal());
    const parsedRb = JSON.parse(String(rbRes.llmContent)) as {
      preparedHere: boolean;
      autonomous: boolean;
    };
    expect(parsedRb.preparedHere).toBe(true);
    expect(parsedRb.autonomous).toBe(false);
  });

  it('annotates status and round-begin with autonomous from verified ConfirmedWatch', async () => {
    vi.stubEnv('FAKE_AUTONOMOUS', '1');
    writeWatchStateIn(fixture(), { autonomous: true }, dir);
    writeWatchAnchorIn(fixture());
    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      auto_workspace: true,
      autonomous: true,
    }).execute(signal());

    const prepared = confirmedWatch('session-a', 12)!;
    vi.stubEnv(
      'FAKE_STATUS',
      JSON.stringify({
        watches: [
          {
            pr: 12,
            repo: 'o/r',
            preparedAt: prepared.preparedAt,
            worktreePath: worktree,
            thisSession: true,
            ended: null,
          },
        ],
      }),
    );
    const statusRes = await invocation({ command: 'status', pr: 12 }).execute(
      signal(),
    );
    const parsedStatus = JSON.parse(String(statusRes.llmContent)) as {
      watches: Array<{ autonomous: boolean; preparedHere: boolean }>;
    };
    expect(parsedStatus.watches[0]).toMatchObject({
      preparedHere: true,
      autonomous: true,
    });

    vi.stubEnv(
      'FAKE_ROUND_BEGIN',
      JSON.stringify({
        pr: 12,
        repo: 'o/r',
        action: 'fix',
        watch: {
          preparedAt: prepared.preparedAt,
          worktreePath: worktree,
        },
      }),
    );
    const rbRes = await invocation({
      command: 'round-begin',
      pr: 12,
    }).execute(signal());
    const parsedRb = JSON.parse(String(rbRes.llmContent)) as {
      preparedHere: boolean;
      autonomous: boolean;
    };
    expect(parsedRb).toMatchObject({
      preparedHere: true,
      autonomous: true,
    });
    expect(path.isAbsolute(prepared.worktree)).toBe(true);
  });
});
