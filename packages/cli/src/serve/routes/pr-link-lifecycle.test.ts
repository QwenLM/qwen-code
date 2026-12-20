/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readCronTasks,
  writeCronTasks,
  withTaskGate,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  autofixPrPaths,
  writeState,
  writeGateCursor,
} from '@qwen-code/serve/support/commands/autofix-pr/state.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  changeLink,
  lifecycleView,
  linkedTasks,
  pathKey,
  type LinkRequest,
} from './pr-link-lifecycle.js';

let root: string;
let runtime: WorkspaceRuntime;
const url = 'https://github.com/o/r/pull/7';
const sessionId = 'session-a';
const base = {
  version: 1 as const,
  host: 'github.com',
  owner: 'o',
  repo: 'r',
  prNumber: 7,
  viewer: 'me',
  prAuthor: 'me',
};
const owner = () => ({ kind: 'found' as const, runtime });
const current = async () => (await readCronTasks(root))[0]!;
const request = async (action: LinkRequest['action']) => ({
  id: 'watch',
  sessionId,
  action,
  revision: lifecycleView(await current())!.revision,
});
const act = async (action: LinkRequest['action']) =>
  changeLink(runtime, owner, await request(action));
const observe = async (
  state: 'open' | 'closed' | 'merged',
  covered = false,
  startedAt = Date.now(),
  commentsStable = true,
  commentsChangedAt?: number,
) =>
  changeLink(runtime, owner, {
    view: {
      url,
      state,
      headSha: 'a'.repeat(40),
      checks: 'none',
      failingChecks: [],
      title: 'test',
    },
    startedAt,
    commentsStable,
    commentsChangedAt,
    bound: () => true,
    covered: () => covered,
  });
function fix(token: string, cwd = root) {
  const paths = autofixPrPaths(cwd, 7);
  writeState(paths.statePath, {
    ...base,
    sessionId,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat',
    baseRefName: 'main',
    branch: paths.branch,
    worktreePath: paths.worktreePath,
    lastKnownHeadSha: 'a'.repeat(40),
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    authorCanPush: true,
    watch: {
      task: token,
      every: 5,
      reply: false,
      resolve: false,
      instructions: '',
    },
  });
}
function fixEnded(token: string, cwd = root) {
  fix(token, cwd);
  const paths = autofixPrPaths(cwd, 7);
  writeState(paths.statePath, {
    ...JSON.parse(readFileSync(paths.statePath, 'utf8')),
    ended: { at: '2026-12-14T00:00:00.000Z', reason: 'merged' },
  });
}

async function setup(role: 'fix' | 'verify') {
  runtime = {
    workspaceCwd: root,
    trusted: true,
    env: { effectiveEnv: {} },
    bridge: {
      getSessionSummary: () => ({
        workspaceCwd: root,
        sessionId,
        prs: [{ url, number: 7, role }],
      }),
    },
  } as unknown as WorkspaceRuntime;
  const task = {
    id: 'watch',
    sessionId,
    cron: '*/5 * * * *',
    recurring: true,
    createdAt: Date.now(),
    lastFiredAt: null,
    prompt: 'Verify',
  };
  let gate: string;
  if (role === 'fix') {
    fix('abcdef012345');
    gate =
      '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 7 --gate --repo o/r --host github.com --session session-a --task abcdef012345';
    task.prompt =
      'Run /autofix-pr tick o/r#7 --task abcdef012345 --no-reply --no-resolve';
  } else {
    const script = join(root, 'scripts', 'verify-pr-watch-gate.mjs');
    mkdirSync(join(root, 'scripts'));
    writeFileSync(script, '');
    gate = `node '${script}' 7 --repo o/r`;
    writeGateCursor(autofixPrPaths(root, 7).gatePath, {
      ...base,
      headSha: null,
      reportedChecks: [],
      reportedCommentIds: [],
      reportedTruncated: [],
      conflictSha: null,
      stopped: null,
    });
    writeFileSync(
      join(root, '.qwen/tmp/verify-pr-watch-7.owner.json'),
      JSON.stringify({
        version: 1,
        pr: 7,
        claimedAt: new Date(0).toISOString(),
      }),
    );
  }
  await writeCronTasks(root, [
    withTaskGate(task, gate),
    { ...task, id: 'unrelated' },
  ]);
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pr-lifecycle-')));
  Storage.setRuntimeBaseDir(root);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-q',
    '-m',
    'init',
  ]);
  execFileSync('git', [
    '-C',
    root,
    'remote',
    'add',
    'origin',
    'https://github.com/o/r.git',
  ]);
  mkdirSync(join(root, '.qwen/tmp'), { recursive: true });
});
afterEach(() => {
  Storage.setRuntimeBaseDir(null);
  rmSync(root, { recursive: true, force: true });
});

it('refuses a .qwen/tmp that is a symlink out of the worktree', async () => {
  const foreign = mkdtempSync(join(tmpdir(), 'pr-foreign-tmp-'));
  try {
    const tmp = join(root, '.qwen/tmp');
    rmSync(tmp, { recursive: true });
    symlinkSync(foreign, tmp, 'junction');
    await setup('verify');
    // The owner record is reachable through the link, so the symlink itself
    // is the only reason left to refuse.
    expect(await act('link')).toBe(false);
    expect(await observe('merged')).toBe(false);
  } finally {
    rmSync(foreign, { recursive: true, force: true });
  }
});

it('rejects Verify mutations after a sibling worktree takes the cursor', async () => {
  await setup('verify');
  expect(await act('link')).toBe(true);
  const sibling = mkdtempSync(join(tmpdir(), 'pr-sibling-'));
  try {
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      '-b',
      'sibling',
      sibling,
    ]);
    mkdirSync(join(sibling, '.qwen/tmp'), { recursive: true });
    expect(await act('pause')).toBe(true);
    expect(await act('resume')).toBe(true);
    const before = await current();
    fix('abcdef012345', sibling);
    expect(await act('pause')).toBe(false);
    expect(await observe('open', true)).toBe(false);
    expect(await observe('merged')).toBe(false);
    expect(await current()).toEqual(before);
  } finally {
    rmSync(sibling, { recursive: true, force: true });
  }
});

it('lets a Verify watch link and be disabled while a finished sibling Autofix state remains', async () => {
  await setup('verify');
  const sibling = mkdtempSync(join(tmpdir(), 'pr-sibling-ended-'));
  try {
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      '-b',
      'sibling-ended',
      sibling,
    ]);
    mkdirSync(join(sibling, '.qwen/tmp'), { recursive: true });

    // A finished watch in a sibling worktree no longer claims the cursor.
    fixEnded('abcdef012345', sibling);
    expect(await act('link')).toBe(true);
    expect(await act('pause')).toBe(true);
    expect(await act('resume')).toBe(true);
    // The merged transition that disables the schedule is reachable too.
    expect(await observe('merged')).toBe(true);
  } finally {
    rmSync(sibling, { recursive: true, force: true });
  }
});

it('lets a Verify watch link while a finished Autofix state remains in its own root', async () => {
  await setup('verify');
  fixEnded('abcdef012345', root);
  expect(await act('link')).toBe(true);
});

it('still refuses a Verify link while a live Autofix state remains in its own root', async () => {
  await setup('verify');
  fix('abcdef012345', root);
  expect(await act('link')).toBe(false);
});

it('refuses a Verify link while a malformed sibling Autofix state still claims the cursor', async () => {
  await setup('verify');
  const sibling = mkdtempSync(join(tmpdir(), 'pr-sibling-corrupt-'));
  try {
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      '-b',
      'sibling-corrupt',
      sibling,
    ]);
    mkdirSync(join(sibling, '.qwen/tmp'), { recursive: true });
    writeFileSync(autofixPrPaths(sibling, 7).statePath, '{oops');
    expect(await act('link')).toBe(false);
  } finally {
    rmSync(sibling, { recursive: true, force: true });
  }
});

it('ignores a directory at a same-root Autofix state path for Verify', async () => {
  await setup('verify');
  const statePath = autofixPrPaths(root, 7).statePath;
  // Directory at state path -> Verify can link and pause/resume (matches gate & sibling scan).
  mkdirSync(statePath);
  expect(await act('link')).toBe(true);
  expect(await act('pause')).toBe(true);
});

it.skipIf(process.platform === 'win32')(
  'ignores a symlink at a same-root Autofix state path for Verify',
  async () => {
    await setup('verify');
    const statePath = autofixPrPaths(root, 7).statePath;
    const outside = mkdtempSync(join(tmpdir(), 'pr-same-root-nonreg-'));
    try {
      const outsideFile = join(outside, 'state.json');
      writeFileSync(outsideFile, '{"version":1}');
      symlinkSync(outsideFile, statePath);
      expect(await act('link')).toBe(true);
      expect(await act('pause')).toBe(true);
      expect(await act('resume')).toBe(true);
      expect(await observe('merged')).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  },
);

it('still refuses a Verify link on a malformed same-root regular state file', async () => {
  await setup('verify');
  writeFileSync(autofixPrPaths(root, 7).statePath, '{corrupt');
  expect(await act('link')).toBe(false);
});

it('still refuses a fix link when its same-root state path is replaced by a directory', async () => {
  await setup('fix');
  const fixState = autofixPrPaths(root, 7).statePath;
  rmSync(fixState, { force: true });
  mkdirSync(fixState);
  expect(await act('link')).toBe(false);
});

it.each(['fix', 'verify'] as const)(
  'controls only linked %s tasks',
  async (role) => {
    await setup(role);
    const before = await readCronTasks(root);
    expect(await observe('merged')).toBe(false);
    expect(await act('link')).toBe(true);
    const stale = await request('pause');
    expect(await act('pause')).toBe(true);
    expect((await current()).enabled).toBe(false);
    expect(await act('resume')).toBe(true);
    expect(await changeLink(runtime, owner, stale)).toBe(false);
    expect(await observe('merged', false, 0)).toBe(false);
    if (role === 'verify') {
      expect(await observe('open', true)).toBe(true);
      expect((await current()).prLink?.coveredUntil).toBeGreaterThan(
        Date.now(),
      );
      expect(await observe('open')).toBe(true);
    } else {
      expect(await observe('open', true)).toBe(false);
    }
    expect((await current()).prLink?.coveredUntil).toBeUndefined();
    expect(await observe('closed')).toBe(true);
    expect(await act('resume')).toBe(false);
    expect(await observe('open')).toBe(true);
    expect((await current()).enabled).toBe(false);
    expect(await act('resume')).toBe(true);
    expect(await observe('merged')).toBe(true);
    expect(await act('resume')).toBe(false);
    expect(await act('stop')).toBe(true);
    const after = await readCronTasks(root);
    expect(after[1]).toEqual(before[1]);
    expect(after[0]).toMatchObject({
      enabled: false,
      sessionId,
      gate: before[0]!.gate,
      prompt: before[0]!.prompt,
    });
    expect(after[0]?.prLink).toBeUndefined();
  },
);
it('keeps a stopped record without blocking a new verify schedule', async () => {
  await setup('verify');
  const task = await current();
  expect(await act('link')).toBe(true);
  expect(await act('stop')).toBe(true);
  const stopped = await current();
  const next = { ...task, id: 'next', createdAt: Date.now() };
  await writeCronTasks(root, [next, stopped]);
  expect(
    await changeLink(runtime, owner, {
      ...(await request('link')),
      id: 'next',
    }),
  ).toBe(true);
  expect((await readCronTasks(root))[1]).toEqual(stopped);
});

it('rejects a second autofix gate driving the same task token', async () => {
  await setup('fix');
  const task = await current();
  const copy = { ...task, id: 'copy', gate: `LANG=C ${task.gate}` };
  for (const gate of [
    task.gate!.replace(' snapshot', '  snapshot'),
    task.gate!.replace('--task ', '--task='),
    task.gate!.replace('--session ', '--session='),
    task.gate!.replace('--gate ', '--gate=true '),
    `${task.gate} 2>/dev/null`,
    copy.gate,
  ]) {
    const competing = { ...copy, gate };
    expect(lifecycleView(competing)).toBeUndefined();
    await writeCronTasks(root, [task, competing]);
    expect(await act('link')).toBe(false);
  }
  await writeCronTasks(root, [task]);
  expect(await act('link')).toBe(true);
  await writeCronTasks(root, [await current(), copy]);
  expect(await act('pause')).toBe(false);
  expect((await current()).enabled).toBe(true);
});

it('rejects cross-kind and sessionless gates sharing the same PR cursor', async () => {
  await setup('fix');
  const fixTask = await current();
  const verifyGate = `node '${join(root, 'scripts', 'verify-pr-watch-gate.mjs')}' 7 --repo o/r`;
  const otherPrVerifyGate = `node '${join(root, 'scripts', 'verify-pr-watch-gate.mjs')}' 8 --repo o/r`;
  for (const gate of [
    verifyGate,
    'qwen autofix-pr snapshot 7 --gate --repo o/r',
    'qwen autofix-pr snapshot 7 --gate --session="" --repo o/r',
    'qwen autofix-pr snapshot 7 --gate --session --repo o/r',
    'qwen autofix-pr --gate snapshot 7 --repo o/r',
    "bash -c 'qwen autofix-pr snapshot 7 --gate --repo o/r'",
    'qwen autofix-pr snapshot 7 --gate --repo o/r 2>/dev/null',
  ]) {
    await writeCronTasks(root, [fixTask, { ...fixTask, id: 'rival', gate }]);
    expect(await act('link')).toBe(false);
  }
  // A Verify watch on another PR does not share PR 7's cursor.
  await writeCronTasks(root, [
    fixTask,
    { ...fixTask, id: 'other-pr', gate: otherPrVerifyGate },
  ]);
  expect(await act('link')).toBe(true);
  const linkedFix = await current();
  // Once a competing Verify gate appears on PR 7, lease renewal and pause fail.
  await writeCronTasks(root, [
    linkedFix,
    { ...fixTask, id: 'rival', gate: verifyGate },
  ]);
  expect(await act('pause')).toBe(false);
  expect(await observe('open', true)).toBe(false);
  expect((await current()).prLink?.coveredUntil).toBeUndefined();

  // Clone-wide Verify claim on disk (in root or a sibling worktree) blocks Autofix even without a local Verify task.
  await writeCronTasks(root, [linkedFix]);
  const sibling = mkdtempSync(join(tmpdir(), 'pr-verify-claim-'));
  try {
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      '-b',
      'verify-claim',
      sibling,
    ]);
    mkdirSync(join(sibling, '.qwen/tmp'), { recursive: true });
    for (const holder of [root, sibling]) {
      const ownerFile = join(holder, '.qwen/tmp/verify-pr-watch-7.owner.json');
      writeFileSync(
        ownerFile,
        JSON.stringify({
          version: 1,
          pr: 7,
          claimedAt: new Date(0).toISOString(),
        }),
      );
      expect(await act('pause')).toBe(false);
      expect(await observe('open', true)).toBe(false);
      rmSync(ownerFile);
    }
  } finally {
    rmSync(sibling, { recursive: true, force: true });
    execFileSync('git', ['-C', root, 'worktree', 'prune']);
  }
  expect(await act('pause')).toBe(true);

  // Reverse direction: Verify rejects any Autofix snapshot gate on the same PR.
  rmSync(autofixPrPaths(root, 7).statePath, { force: true });
  await setup('verify');
  const verifyTask = await current();
  for (const gate of [
    fixTask.gate!,
    `LANG=C ${fixTask.gate!}`,
    'qwen autofix-pr snapshot 7 --gate --repo o/r',
    'qwen autofix-pr snapshot 7 --gate --repo o/r 2>/dev/null',
  ]) {
    await writeCronTasks(root, [
      verifyTask,
      { ...verifyTask, id: 'rival', gate },
    ]);
    expect(await act('link')).toBe(false);
  }
  await writeCronTasks(root, [
    verifyTask,
    {
      ...verifyTask,
      id: 'other-pr',
      gate: fixTask.gate!.replace('snapshot 7', 'snapshot 8'),
    },
  ]);
  expect(await act('link')).toBe(true);
});

it('rejects another claim on the same cursor despite different gate spelling', async () => {
  await setup('verify');
  const task = await current();
  await writeCronTasks(root, [
    task,
    {
      ...task,
      sessionId: 'other',
      id: 'other',
      gate: task.gate!.replaceAll("'", '"'),
    },
  ]);
  expect(await act('link')).toBe(false);
});

it.each([
  'https://github.com:8443/o/r.git',
  'https://github.com/another/r.git',
  'https://git.example.org/o/r.git',
])('rejects origin change to %s', async (remote) => {
  await setup('verify');
  expect(await act('link')).toBe(true);
  execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', remote]);
  expect(await observe('closed')).toBe(false);
  expect((await current()).enabled).toBe(true);
});

it('rechecks git configuration under the cron lock', async () => {
  await setup('verify');
  expect(
    await changeLink(
      runtime,
      () => {
        execFileSync('git', [
          '-C',
          root,
          'remote',
          'set-url',
          'origin',
          'https://github.com/other/r.git',
        ]);
        return owner();
      },
      await request('link'),
    ),
  ).toBe(false);
  expect((await current()).prLink).toBeUndefined();
});

it.each(['fix', 'verify'] as const)(
  'applies a persisted change to stable %s samples',
  async (role) => {
    await setup(role);
    expect(await act('link')).toBe(true);
    expect(await observe('open', true)).toBe(true);
    const changed = Date.now();
    const sample = () => observe('open', true, Date.now(), true, changed);
    const deliver = async (at: number) => {
      const tasks = await readCronTasks(root);
      tasks[0]!.gateStatus = {
        lastAt: at,
        lastDeliveredAt: at,
        lastOutcome: 'delivered',
        quietSinceDelivery: 0,
        consecutiveFailures: 0,
      };
      await writeCronTasks(root, tasks);
    };
    await deliver(changed);
    await sample();
    if (role === 'fix') {
      expect((await current()).prLink?.coveredUntil).toBeUndefined();
      expect((await current()).prLink?.probeAfter).toBe(changed);
      await deliver(changed + 1);
      expect(await sample()).toBe(true);
    } else {
      expect((await current()).prLink?.probeAfter).toBeUndefined();
    }
    expect((await current()).prLink?.coveredUntil).toBeGreaterThan(Date.now());
  },
);

it('keeps normal patrol until a successful probe after comment changes', async () => {
  await setup('fix');
  expect(await act('link')).toBe(true);
  expect(await observe('open', true)).toBe(true);
  const sampled = Date.now() - 5;
  expect(await observe('open', true, sampled, false)).toBe(true);
  expect((await current()).prLink?.probeAfter).toBeGreaterThan(sampled);
  expect(await act('pause')).toBe(true);
  expect(await act('resume')).toBe(true);
  expect(await observe('open', true)).toBe(false);
  const tasks = await readCronTasks(root);
  expect(tasks[0]?.prLink?.coveredUntil).toBeUndefined();
  tasks[0]!.gateStatus = {
    lastAt: (tasks[0]!.prLink?.probeAfter ?? Date.now()) + 1,
    lastOutcome: 'quiet',
    quietSinceDelivery: 1,
    consecutiveFailures: 0,
  };
  await writeCronTasks(root, tasks);
  expect(await observe('open', true)).toBe(false);
  expect((await current()).prLink?.coveredUntil).toBeUndefined();
  const status = tasks[0]!.gateStatus;
  status.lastDeliveredAt = status.lastAt;
  status.lastOutcome = 'delivered';
  status.quietSinceDelivery = 0;
  await writeCronTasks(root, tasks);
  expect(await observe('open', true)).toBe(true);
  expect((await current()).prLink?.coveredUntil).toBeGreaterThan(Date.now());
});

it('allows untyped PR bindings for fix only and isolates corrupt sibling tasks', async () => {
  await setup('fix');
  let boundRole: 'review' | 'verify' | undefined = undefined;
  runtime = {
    ...runtime,
    bridge: {
      getSessionSummary: (id: string) => {
        if (id === 'gone') throw new Error('session gone');
        return {
          workspaceCwd: root,
          sessionId,
          prs: [{ url, number: 7, ...(boundRole ? { role: boundRole } : {}) }],
        };
      },
    },
  } as unknown as WorkspaceRuntime;
  boundRole = 'review';
  expect(await act('link')).toBe(false);
  boundRole = undefined;
  expect(await act('link')).toBe(true);
  const linked = await current();
  const broken = {
    ...linked,
    id: 'broken',
    sessionId: 'gone',
    gate: linked.gate!.replaceAll('--session session-a', '--session gone'),
  };
  await writeCronTasks(root, [broken, linked]);
  expect(await observe('closed')).toBe(true);
  const after = await readCronTasks(root);
  expect(after[1]?.enabled).toBe(false);
  expect(after[1]?.prLink?.state).toBe('closed');
});

it('rejects untyped PR bindings for verify', async () => {
  await setup('verify');
  runtime = {
    ...runtime,
    bridge: {
      getSessionSummary: () => ({
        workspaceCwd: root,
        sessionId,
        prs: [{ url, number: 7 }],
      }),
    },
  } as unknown as WorkspaceRuntime;
  expect(await act('link')).toBe(false);
});

it('rejects takeover and foreign runtime', async () => {
  await setup('fix');
  expect(
    await changeLink(
      runtime,
      () => ({ kind: 'found', runtime: { ...runtime } }),
      await request('link'),
    ),
  ).toBe(false);
  expect(await act('link')).toBe(true);
  fix('012345abcdef');
  expect(await act('pause')).toBe(false);
  expect(await observe('merged')).toBe(false);
  expect((await current()).enabled).toBe(true);
});

it('repairs prLink.owner after /autofix-pr --again rotates the task token and allows stop unconditionally under revision check (R1-24)', async () => {
  await setup('fix');
  expect(await act('link')).toBe(true);
  const beforeOwner = (await current()).prLink?.owner;
  expect(beforeOwner).toBeDefined();

  // Simulate `/autofix-pr --again` rotating both state.watch.task and task gate/prompt.
  const rotatedToken = '012345abcdef';
  fix(rotatedToken);
  const linked = await current();
  const rotated = {
    ...linked,
    gate: linked.gate!.replace('abcdef012345', rotatedToken),
    prompt: linked.prompt.replace('abcdef012345', rotatedToken),
  };
  await writeCronTasks(root, [rotated]);

  // Observation tick repairs owner to follow the new token.
  expect(await observe('open', true)).toBe(true);
  const afterTick = await current();
  expect(afterTick.prLink?.owner).toBeDefined();
  expect(afterTick.prLink?.owner).not.toBe(beforeOwner);

  // Pause & resume succeed after rotation.
  expect(await act('pause')).toBe(true);
  expect((await current()).prLink?.state).toBe('paused');
  expect(await act('resume')).toBe(true);
  expect((await current()).prLink?.state).toBe('active');

  // Even if state on disk rotates again without updating gate (or ends),
  // stop under revision check still disables and unlinks so the user is never stuck.
  fix('999999abcdef');
  expect(await act('stop')).toBe(true);
  const stopped = await current();
  expect(stopped.enabled).toBe(false);
  expect(stopped.prLink).toBeUndefined();
});

it('matches trailing-dot and default-port remotes against bare --host while still rejecting non-default port mismatch (R1-18)', async () => {
  const cases: Array<[string, string, boolean]> = [
    ['https://ghe.corp./o/r.git', 'ghe.corp', true],
    ['https://ghe.corp:443/o/r.git', 'ghe.corp', true],
    ['https://ghe.corp.:8443/o/r.git', 'ghe.corp:8443', true],
    ['https://ghe.corp:8443/o/r.git', 'ghe.corp', false],
  ];
  for (const [remoteUrl, host, shouldMatch] of cases) {
    execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', remoteUrl]);
    const gheUrl = `https://${host}/o/r/pull/7`;
    runtime = {
      workspaceCwd: root,
      sessionRuntimeBaseDir: root,
      trusted: true,
      env: { mode: 'isolated' },
      bridge: {
        getSessionSummary: () => ({
          workspaceCwd: root,
          sessionId,
          prs: [{ url: gheUrl, number: 7, role: 'fix' }],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const token = 'feedc0ffee12';
    const paths = autofixPrPaths(root, 7);
    writeState(paths.statePath, {
      ...base,
      host,
      sessionId,
      remote: 'origin',
      pushTarget: 'origin',
      headRefName: 'feat',
      baseRefName: 'main',
      branch: paths.branch,
      worktreePath: paths.worktreePath,
      lastKnownHeadSha: 'a'.repeat(40),
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
      authorCanPush: true,
      watch: {
        task: token,
        every: 5,
        reply: false,
        resolve: false,
        instructions: '',
      },
    });
    await writeCronTasks(root, [
      withTaskGate(
        {
          id: 'watch',
          cron: '*/5 * * * *',
          prompt: `Run /autofix-pr tick o/r#7 --task ${token} --no-reply --no-resolve`,
          recurring: true,
          enabled: true,
          createdAt: 1,
          lastFiredAt: null,
          sessionId,
        },
        `"\${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 7 --gate --repo o/r --host ${host} --session ${sessionId} --task ${token}`,
      ),
    ]);
    expect(await act('link')).toBe(shouldMatch);
    if (shouldMatch) {
      expect(await act('pause')).toBe(true);
      expect(await act('stop')).toBe(true);
    }
  }
});

it('filters untrusted/live-conversation runtimes and merged links in linkedTasks (R1-17)', async () => {
  await setup('fix');
  const baseTask = await current();
  const rt = { ...runtime, sessionRuntimeBaseDir: root } as WorkspaceRuntime;
  await writeCronTasks(root, [
    {
      ...baseTask,
      id: 't-active',
      prLink: {
        url: 'https://github.com/o/r/pull/1',
        owner: 'a'.repeat(64),
        changedAt: 1,
        state: 'active',
      },
    },
    {
      ...baseTask,
      id: 't-paused',
      prLink: {
        url: 'https://github.com/o/r/pull/2',
        owner: 'b'.repeat(64),
        changedAt: 1,
        state: 'paused',
      },
    },
    {
      ...baseTask,
      id: 't-merged',
      prLink: {
        url: 'https://github.com/o/r/pull/3',
        owner: 'c'.repeat(64),
        changedAt: 1,
        state: 'merged',
      },
    },
    {
      ...baseTask,
      id: 't-closed',
      prLink: {
        url: 'https://github.com/o/r/pull/4',
        owner: 'd'.repeat(64),
        changedAt: 1,
        state: 'closed',
      },
    },
  ]);

  expect(
    await linkedTasks({ ...rt, trusted: false } as WorkspaceRuntime),
  ).toEqual([]);
  expect(
    await linkedTasks({
      ...rt,
      provenance: 'live-conversation',
    } as WorkspaceRuntime),
  ).toEqual([]);

  const live = await linkedTasks(rt);
  expect(live.map((l) => l.url)).toEqual([
    'https://github.com/o/r/pull/1',
    'https://github.com/o/r/pull/2',
    'https://github.com/o/r/pull/4',
  ]);
});

it('reads linkedTasks from runtime.sessionRuntimeBaseDir rather than the process-global base dir (R2-5)', async () => {
  await setup('fix');
  const baseTask = await current();
  const pinnedBase = realpathSync(
    mkdtempSync(join(tmpdir(), 'pr-lifecycle-pinned-')),
  );
  try {
    // Process-global Storage.setRuntimeBaseDir(root) holds a decoy link; the
    // secondary workspace's pinned runtime base dir holds the real one.
    await writeCronTasks(root, [
      {
        ...baseTask,
        id: 't-global-decoy',
        prLink: {
          url: 'https://github.com/o/r/pull/999',
          owner: '9'.repeat(64),
          changedAt: 1,
          state: 'active',
        },
      },
    ]);
    await Storage.runWithResolvedRuntimeBaseDir(pinnedBase, () =>
      writeCronTasks(root, [
        {
          ...baseTask,
          id: 't-pinned',
          prLink: {
            url: 'https://github.com/o/r/pull/42',
            owner: '4'.repeat(64),
            changedAt: 1,
            state: 'active',
          },
        },
      ]),
    );

    const scoped = await linkedTasks({
      ...runtime,
      sessionRuntimeBaseDir: pinnedBase,
    } as WorkspaceRuntime);
    expect(scoped.map((l) => l.url)).toEqual([
      'https://github.com/o/r/pull/42',
    ]);

    const global = await linkedTasks({
      ...runtime,
      sessionRuntimeBaseDir: root,
    } as WorkspaceRuntime);
    expect(global.map((l) => l.url)).toEqual([
      'https://github.com/o/r/pull/999',
    ]);
  } finally {
    rmSync(pinnedBase, { recursive: true, force: true });
  }
});

it('recognizes Windows-style verify gate paths and normalizes pathKey across separators/case (R1-31)', () => {
  const winTask = {
    id: 'win-verify',
    cron: '*/5 * * * *',
    prompt: 'verify',
    recurring: true,
    enabled: true,
    createdAt: 1,
    lastFiredAt: null,
    sessionId,
    gate: `node "C:\\Users\\Dev\\clone\\scripts\\verify-pr-watch-gate.mjs" 7 --repo o/r --cli "C:\\Program Files\\qwen\\qwen.exe"`,
  };
  expect(lifecycleView(winTask)).toMatchObject({
    role: 'verify',
    repo: 'o/r',
    pr: 7,
  });
  expect(pathKey('C:\\Users\\Dev\\clone\\', 'win32')).toBe(
    pathKey('c:/users/dev/clone', 'win32'),
  );
});
