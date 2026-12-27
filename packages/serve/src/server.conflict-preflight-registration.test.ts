/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  request,
} from './__tests__/server-test-fixture.js';

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      SystemRoot: process.env['SystemRoot'],
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeConflictRepo(): string {
  const repo = fs.mkdtempSync(
    path.join(os.tmpdir(), 'preflight-serve-app-repo-'),
  );
  tempDirs.push(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test Author');
  git(repo, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'checkout', '-b', 'feat');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'feat\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat');
  git(repo, 'checkout', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'main\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'main');
  git(repo, 'checkout', 'feat');
  return fs.realpathSync(repo);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createServeApp conflict preflight registration', () => {
  it('serves GET /workspaces/:workspace/git/conflict-preflight through the real app', async () => {
    const canonicalRepo = makeConflictRepo();
    const app = createServeApp(
      { ...baseOpts, workspace: canonicalRepo },
      undefined,
      { bridge: fakeBridge(), primaryWorkspaceTrusted: true },
    );
    const res = await request(app)
      .get(
        `/workspaces/${encodeURIComponent(canonicalRepo)}/git/conflict-preflight`,
      )
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      v: 1,
      status: 'conflicting',
      conflictedFiles: ['a.txt'],
      isShallow: false,
    });
  });
});
