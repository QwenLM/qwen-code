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
import { fetchGitBranches } from './git-branches.js';

const tmpRoots: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpRoots.length > 0) {
    fs.rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
});

describe('fetchGitBranches parallel ref listing', () => {
  it.skipIf(process.platform === 'win32')(
    'starts the remotes+tags for-each-ref while the heads for-each-ref is still blocked',
    async () => {
      const dir = tmpDir('qwen-git-latch-repo-');
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
      git('init', '-q', '-b', 'master');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      git('config', 'commit.gpgsign', 'false');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
      git('add', 'a.txt');
      git('commit', '-q', '-m', 'init');

      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const shimDir = tmpDir('qwen-git-latch-');
      const logFile = path.join(shimDir, 'invocations.log');
      const releaseFile = path.join(shimDir, 'release');
      fs.writeFileSync(
        path.join(shimDir, 'git'),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\ncase "$*" in *"for-each-ref "*" refs/heads/"*) i=0; while [ ! -f "${releaseFile}" ] && [ "$i" -lt 40 ]; do sleep 0.05; i=$((i+1)); done;; esac\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${shimDir}:${process.env['PATH'] ?? ''}`,
      };
      const pending = fetchGitBranches(dir, env);
      let startedBothWhileBlocked = false;
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        if (fs.existsSync(logFile)) {
          const lines = fs
            .readFileSync(logFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean);
          const sawHeads = lines.some(
            (line) =>
              line.startsWith('for-each-ref ') && line.includes(' refs/heads/'),
          );
          const sawRemotes = lines.some(
            (line) =>
              line.startsWith('for-each-ref ') &&
              line.includes(' refs/remotes/') &&
              line.includes(' refs/tags/'),
          );
          if (sawHeads && sawRemotes) {
            startedBothWhileBlocked = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      fs.writeFileSync(releaseFile, 'go');
      const result = await pending;
      expect(result.head).toBe('master');
      expect(startedBothWhileBlocked).toBe(true);
    },
  );
});
