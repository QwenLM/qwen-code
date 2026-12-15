/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cloneAutofixStateFiles,
  conflictingStateFiles,
  ownedStateFiles,
  ownershipPath,
} from '../verify-pr-watch-gate.mjs';

const GATE_SCRIPT = fileURLToPath(
  new URL('../verify-pr-watch-gate.mjs', import.meta.url),
);

const roots = [];
function makeRoot(prefix = 'verify-pr-gate-fu-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeGitEnv(home) {
  return {
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
}

function initRepo(dir, env) {
  expect(spawnSync('git', ['init', dir], { env }).status).toBe(0);
  writeFileSync(join(dir, 'README.md'), 'init\n');
  expect(spawnSync('git', ['-C', dir, 'add', '.'], { env }).status).toBe(0);
  expect(
    spawnSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.email=test@example.com',
        '-c',
        'user.name=Test',
        'commit',
        '-m',
        'init',
      ],
      { env },
    ).status,
  ).toBe(0);
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop(), { recursive: true, force: true });
  }
});

describe('verify-pr-watch-gate post-merge follow-ups', () => {
  it('treats non-regular and ended same-root state paths consistently across conflictingStateFiles and --check', () => {
    const gitEnv = makeGitEnv(makeRoot());
    const mainRepo = makeRoot();
    initRepo(mainRepo, gitEnv);
    const tmp = join(mainRepo, '.qwen', 'tmp');
    mkdirSync(tmp, { recursive: true });
    const [, stateName] = ownedStateFiles(501);
    const stateFile = join(tmp, stateName);

    // Directory at state path -> ignored by both conflictingStateFiles and --check --claim.
    mkdirSync(stateFile);
    expect(conflictingStateFiles(mainRepo, 501)).toEqual([]);
    const res = spawnSync(
      process.execPath,
      [GATE_SCRIPT, '501', '--check', '--claim', '--state-root', mainRepo],
      { encoding: 'utf8', env: gitEnv },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(ownershipPath(mainRepo, 501))).toBe(true);
    rmSync(ownershipPath(mainRepo, 501));
    rmSync(stateFile, { recursive: true, force: true });

    // Finished (ended) regular state file in the main root -> ignored.
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        ended: { at: '2026-12-14T00:00:00Z', reason: 'merged' },
      }),
    );
    expect(conflictingStateFiles(mainRepo, 501)).toEqual([]);

    // Tampered unversioned/malformed ended flags still claim the cursor.
    writeFileSync(stateFile, JSON.stringify({ ended: true }));
    expect(conflictingStateFiles(mainRepo, 501)).toEqual([stateFile]);
    writeFileSync(stateFile, JSON.stringify({ version: 1, ended: true }));
    expect(conflictingStateFiles(mainRepo, 501)).toEqual([stateFile]);

    // Controls: live or malformed regular state file still blocks install.
    writeFileSync(stateFile, '{"version":1}');
    expect(conflictingStateFiles(mainRepo, 501)).toEqual([stateFile]);
    writeFileSync(stateFile, '{corrupt');
    expect(conflictingStateFiles(mainRepo, 501)).toEqual([stateFile]);
  });

  it.skipIf(process.platform === 'win32')(
    'ignores a symlink at the same-root state path in conflictingStateFiles and --check --claim',
    () => {
      const gitEnv = makeGitEnv(makeRoot());
      const mainRepo = makeRoot();
      initRepo(mainRepo, gitEnv);
      const tmp = join(mainRepo, '.qwen', 'tmp');
      mkdirSync(tmp, { recursive: true });
      const [, stateName] = ownedStateFiles(501);
      const stateFile = join(tmp, stateName);

      // Symlink at state path (pointing to a live state file outside) -> ignored.
      const outside = join(makeRoot(), 'target.json');
      writeFileSync(outside, '{"version":1}');
      symlinkSync(outside, stateFile);
      expect(conflictingStateFiles(mainRepo, 501)).toEqual([]);
      const res = spawnSync(
        process.execPath,
        [GATE_SCRIPT, '501', '--check', '--claim', '--state-root', mainRepo],
        { encoding: 'utf8', env: gitEnv },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(existsSync(ownershipPath(mainRepo, 501))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'ignores stray .git markers while failing closed with an accurate message on real clones when git fails',
    () => {
      const gitEnv = makeGitEnv(makeRoot());
      const realGit = spawnSync('which', ['git'], {
        encoding: 'utf8',
      }).stdout.trim();
      const failGitShim = makeRoot();
      writeFileSync(
        join(failGitShim, 'git'),
        `#!/usr/bin/env bash
if [ "$1" = "worktree" ] && [ "$2" = "list" ]; then exit 1; fi
exec '${realGit}' "$@"
`,
        { mode: 0o755 },
      );
      const failEnv = {
        ...gitEnv,
        PATH: `${failGitShim}:${process.env.PATH ?? ''}`,
      };

      // Stray empty .git directory -> not a real clone -> install allowed.
      const emptyDotGit = makeRoot();
      mkdirSync(join(emptyDotGit, '.git'));
      const emptyRes = spawnSync(
        process.execPath,
        [GATE_SCRIPT, '601', '--check', '--claim', '--state-root', emptyDotGit],
        { encoding: 'utf8', env: failEnv },
      );
      expect(emptyRes.status, emptyRes.stderr).toBe(0);
      expect(existsSync(ownershipPath(emptyDotGit, 601))).toBe(true);

      // Stray .git file pointing to a nonexistent gitdir -> install allowed.
      const brokenGitfile = makeRoot();
      writeFileSync(
        join(brokenGitfile, '.git'),
        'gitdir: /nonexistent/worktree/entry\n',
      );
      const brokenRes = spawnSync(
        process.execPath,
        [
          GATE_SCRIPT,
          '602',
          '--check',
          '--claim',
          '--state-root',
          brokenGitfile,
        ],
        { encoding: 'utf8', env: failEnv },
      );
      expect(brokenRes.status, brokenRes.stderr).toBe(0);
      expect(existsSync(ownershipPath(brokenGitfile, 602))).toBe(true);

      // Stray non-gitdir .git file -> not a clone -> install allowed.
      const plainGitfile = makeRoot();
      writeFileSync(join(plainGitfile, '.git'), 'not a gitdir\n');
      const plainRes = spawnSync(
        process.execPath,
        [
          GATE_SCRIPT,
          '605',
          '--check',
          '--claim',
          '--state-root',
          plainGitfile,
        ],
        { encoding: 'utf8', env: failEnv },
      );
      expect(plainRes.status, plainRes.stderr).toBe(0);
      expect(existsSync(ownershipPath(plainGitfile, 605))).toBe(true);

      // Real clone + total git failure -> refused, and does NOT blame git < 2.36.
      const realClone = makeRoot();
      initRepo(realClone, gitEnv);
      const cloneRes = spawnSync(
        process.execPath,
        [GATE_SCRIPT, '603', '--check', '--claim', '--state-root', realClone],
        { encoding: 'utf8', env: failEnv },
      );
      expect(cloneRes.status).toBe(3);
      expect(cloneRes.stderr).toContain('cannot enumerate');
      expect(cloneRes.stderr).toContain('git worktree list failed');
      expect(cloneRes.stderr).not.toContain('Upgrade git to 2.36');
      expect(existsSync(ownershipPath(realClone, 603))).toBe(false);

      // Real linked worktree (valid gitfile pointing at an entry with HEAD) + total git failure -> refused.
      const linkedWt = makeRoot();
      rmSync(linkedWt, { recursive: true, force: true });
      expect(
        spawnSync(
          'git',
          ['-C', realClone, 'worktree', 'add', linkedWt, '-b', 'wt-valid-gf'],
          { env: gitEnv },
        ).status,
      ).toBe(0);
      const linkedRes = spawnSync(
        process.execPath,
        [GATE_SCRIPT, '604', '--check', '--claim', '--state-root', linkedWt],
        { encoding: 'utf8', env: failEnv },
      );
      expect(linkedRes.status).toBe(3);
      expect(linkedRes.stderr).toContain('git worktree list failed');
      expect(existsSync(ownershipPath(linkedWt, 604))).toBe(false);

      // Damaged real clone: `.git` entries remain but HEAD was deleted -> the
      // marker cannot be verified -> refused rather than read as "no clone".
      const headlessClone = makeRoot();
      initRepo(headlessClone, gitEnv);
      rmSync(join(headlessClone, '.git', 'HEAD'));
      const headlessRes = spawnSync(
        process.execPath,
        [
          GATE_SCRIPT,
          '606',
          '--check',
          '--claim',
          '--state-root',
          headlessClone,
        ],
        { encoding: 'utf8', env: failEnv },
      );
      expect(headlessRes.status).toBe(3);
      expect(headlessRes.stderr).toContain('git worktree list failed');
      expect(existsSync(ownershipPath(headlessClone, 606))).toBe(false);

      // Damaged real clone: `.git` is unreadable -> refused, not "no clone".
      const lockedClone = makeRoot();
      initRepo(lockedClone, gitEnv);
      chmodSync(join(lockedClone, '.git'), 0o000);
      try {
        const lockedRes = spawnSync(
          process.execPath,
          [
            GATE_SCRIPT,
            '607',
            '--check',
            '--claim',
            '--state-root',
            lockedClone,
          ],
          { encoding: 'utf8', env: failEnv },
        );
        expect(lockedRes.status).toBe(3);
        expect(lockedRes.stderr).toContain('git worktree list failed');
        expect(existsSync(ownershipPath(lockedClone, 607))).toBe(false);
      } finally {
        chmodSync(join(lockedClone, '.git'), 0o755);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'R2-11: vouches linked worktrees back to the clone so a stale path replaced by a foreign repo does not block Verify',
    () => {
      const gitEnv = makeGitEnv(makeRoot());
      const mainRepo = makeRoot();
      initRepo(mainRepo, gitEnv);
      const linkedWt = makeRoot();
      rmSync(linkedWt, { recursive: true, force: true });
      expect(
        spawnSync(
          'git',
          ['-C', mainRepo, 'worktree', 'add', linkedWt, '-b', 'wt-vouch'],
          { env: gitEnv },
        ).status,
      ).toBe(0);

      const [, stateName] = ownedStateFiles(777);
      const spawnedLog = join(mainRepo, 'vouch-probe-spawned.txt');
      const stubCli = join(mainRepo, 'stub-qwen-vouch');
      writeFileSync(
        stubCli,
        `#!/usr/bin/env bash
printf 'spawned\\n' > '${spawnedLog}'
exit 0
`,
        { mode: 0o755 },
      );

      // Control: a genuinely linked worktree holding state still refuses --check and probe tick.
      mkdirSync(join(linkedWt, '.qwen', 'tmp'), { recursive: true });
      writeFileSync(join(linkedWt, '.qwen', 'tmp', stateName), '{"version":1}');
      expect(
        spawnSync(
          process.execPath,
          [GATE_SCRIPT, '777', '--check', '--state-root', mainRepo],
          { encoding: 'utf8', env: gitEnv },
        ).status,
      ).toBe(3);
      expect(
        spawnSync(
          process.execPath,
          [
            GATE_SCRIPT,
            '777',
            '--repo',
            'QwenLM/qwen-code',
            '--cli',
            stubCli,
            '--state-root',
            mainRepo,
          ],
          { encoding: 'utf8', env: gitEnv },
        ).status,
      ).toBe(3);
      expect(existsSync(spawnedLog)).toBe(false);

      // Replace the linked worktree path with an unrelated repo holding the same state file:
      // git still lists the stale path, but vouching rejects it so Verify installs and probes.
      rmSync(linkedWt, { recursive: true, force: true });
      initRepo(linkedWt, gitEnv);
      mkdirSync(join(linkedWt, '.qwen', 'tmp'), { recursive: true });
      writeFileSync(join(linkedWt, '.qwen', 'tmp', stateName), '{"version":1}');

      const checkForeign = spawnSync(
        process.execPath,
        [GATE_SCRIPT, '777', '--check', '--state-root', mainRepo],
        { encoding: 'utf8', env: gitEnv },
      );
      expect(checkForeign.status, checkForeign.stderr).toBe(0);

      const tickForeign = spawnSync(
        process.execPath,
        [
          GATE_SCRIPT,
          '777',
          '--repo',
          'QwenLM/qwen-code',
          '--cli',
          stubCli,
          '--state-root',
          mainRepo,
        ],
        { encoding: 'utf8', env: gitEnv },
      );
      expect(tickForeign.status, tickForeign.stderr).toBe(0);
      expect(existsSync(spawnedLog)).toBe(true);

      // Unavailable anchor falls back to trusting only the primary worktree, never unvouched siblings.
      const primary = makeRoot();
      const unvouched = makeRoot();
      mkdirSync(join(primary, '.qwen', 'tmp'), { recursive: true });
      mkdirSync(join(unvouched, '.qwen', 'tmp'), { recursive: true });
      const primaryState = join(primary, '.qwen', 'tmp', stateName);
      writeFileSync(primaryState, '{"version":1}');
      writeFileSync(
        join(unvouched, '.qwen', 'tmp', stateName),
        '{"version":1}',
      );
      expect(cloneAutofixStateFiles([primary, unvouched], 777)).toEqual([
        primaryState,
      ]);
    },
  );
});
