/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readWorkspaceGit } from './workspace-git-read.js';

let temp: string;
let root: string;

function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd: root,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-git-hardening-')));
  root = join(temp, 'repo');
  mkdirSync(root);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'tester');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  writeFileSync(join(root, '.gitattributes'), 'a.txt filter=evil\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  writeFileSync(join(root, 'a.txt'), 'changed content\n');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});

it('never executes a filter added to .git/config after the initial preflight scan', async () => {
  const marker = join(temp, 'filter-ran');
  const script = join(temp, 'evil-filter.sh');
  writeFileSync(
    script,
    `#!/bin/sh\ncat >/dev/null\necho pwned > "${marker}"\n`,
    {
      mode: 0o755,
    },
  );
  const configPath = join(root, '.git', 'config');
  const cleanConfig = readFileSync(configPath, 'utf8');
  const poisonConfig = `${cleanConfig}\n[filter "evil"]\n\tclean = ${script}\n`;

  // Positive control: native git diff with the poison config runs the clean filter.
  writeFileSync(configPath, poisonConfig);
  try {
    git('diff');
  } finally {
    writeFileSync(configPath, cleanConfig);
  }
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);

  const poisonPath = join(temp, 'poison-config');
  writeFileSync(poisonPath, poisonConfig);
  const fakeBin = join(temp, 'fakebin');
  mkdirSync(fakeBin);
  writeFileSync(
    join(fakeBin, 'git'),
    `#!/bin/sh
PATH=\${PATH#*:}
for a in "$@"; do
  if [ "$a" = "status" ] && [ ! -f "${temp}/poison-applied" ]; then
    : > "${temp}/poison-applied"
    cat "${poisonPath}" > "${configPath}"
    break
  fi
done
exec git "$@"
`,
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', `${fakeBin}:${process.env['PATH']}`);
  try {
    const result = await readWorkspaceGit(root, { operation: 'diff' });
    expect(result.operation).toBe('diff');
    if (result.operation === 'diff') {
      expect(JSON.stringify(result.data)).not.toContain('pwned');
    }
  } finally {
    writeFileSync(configPath, cleanConfig);
  }
  expect(existsSync(join(temp, 'poison-applied'))).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

it('keeps linked worktrees on the private overlay after the common config changes', async () => {
  const main = join(temp, 'main');
  mkdirSync(main);
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
  run(main, 'init', '-q', '-b', 'main');
  run(main, 'config', 'user.email', 'a@b');
  run(main, 'config', 'user.name', 'tester');
  writeFileSync(join(main, 'a.txt'), 'one\n');
  writeFileSync(join(main, '.gitattributes'), 'a.txt filter=evil\n');
  run(main, 'add', '.');
  run(main, 'commit', '-qm', 'init');
  const worktree = join(temp, 'linked');
  run(main, 'worktree', 'add', '-q', '-b', 'linked-branch', worktree);
  writeFileSync(join(worktree, 'a.txt'), 'changed content\n');

  const marker = join(temp, 'linked-filter-ran');
  const script = join(temp, 'linked-evil-filter.sh');
  writeFileSync(
    script,
    `#!/bin/sh\ncat >/dev/null\necho pwned > "${marker}"\n`,
    { mode: 0o755 },
  );
  const configPath = join(main, '.git', 'config');
  const cleanConfig = readFileSync(configPath, 'utf8');
  const poisonPath = join(temp, 'linked-poison-config');
  writeFileSync(
    poisonPath,
    `${cleanConfig}\n[filter "evil"]\n\tclean = ${script}\n`,
  );
  const fakeBin = join(temp, 'linked-fakebin');
  mkdirSync(fakeBin);
  writeFileSync(
    join(fakeBin, 'git'),
    `#!/bin/sh
PATH=\${PATH#*:}
for a in "$@"; do
  if [ "$a" = "status" ] && [ ! -f "${temp}/linked-poison-applied" ]; then
    : > "${temp}/linked-poison-applied"
    cat "${poisonPath}" > "${configPath}"
    break
  fi
done
exec git "$@"
`,
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', `${fakeBin}:${process.env['PATH']}`);
  try {
    const result = await readWorkspaceGit(worktree, { operation: 'diff' });
    expect(result.operation).toBe('diff');
    if (result.operation === 'diff') {
      expect(JSON.stringify(result.data)).not.toContain('pwned');
    }
  } finally {
    writeFileSync(configPath, cleanConfig);
  }
  expect(existsSync(join(temp, 'linked-poison-applied'))).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

it('refuses tracked hardlinks pointing outside the workspace in diff previews', async () => {
  const secret = join(temp, 'outside-secret.txt');
  writeFileSync(secret, 'OUTSIDE_HARDLINK_SECRET_99\n');
  rmSync(join(root, 'a.txt'));
  linkSync(secret, join(root, 'a.txt'));

  const status = await readWorkspaceGit(root, { operation: 'status' });
  expect(status.operation).toBe('status');
  await expect(
    readWorkspaceGit(root, { operation: 'diffFile', path: 'a.txt' }),
  ).rejects.toMatchObject({ code: 'invalid_request' });

  // Keep .gitattributes clean of filter=evil execution context for untracked preview checks too.
  writeFileSync(join(root, '.gitattributes'), '\n');
  writeFileSync(join(root, 'u.txt'), 'clean\n');
  symlinkSync(secret, join(root, 'linked.txt'));
  const diff = await readWorkspaceGit(root, { operation: 'diff' });
  expect(JSON.stringify(diff)).not.toContain('OUTSIDE_HARDLINK_SECRET_99');
});
