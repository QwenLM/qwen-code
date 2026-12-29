/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizedGitEnv } from '../../review/lib/sanitized-git-env.js';
export const ADD = 'export const add = (a, b) => a + b;\n';
export const SUB = 'export const add = (a, b) => a - b;\n';
export const REPO = { repo: 'acme/demo', branch: 'main' } as const;
export const GITHUB_URL = 'https://github.com/acme/demo.git';
export const CALC_CHECK =
  "node -e \"process.exit(require('fs').readFileSync('calc.js','utf8').includes('a + b')?0:1)\"";
export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...sanitizedGitEnv(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  }).trim();
}
export function writeCalc(dir: string, src: string, msg: string): string {
  writeFileSync(join(dir, 'calc.js'), src);
  gitIn(dir, 'add', 'calc.js');
  gitIn(dir, 'commit', '-m', msg);
  return gitIn(dir, 'rev-parse', 'HEAD');
}
export function setupCiGuardRepo(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const bareDir = join(root, 'origin.git');
  const cloneDir = join(root, 'work');
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
  gitIn(cloneDir, 'config', 'core.hooksPath', '/dev/null');
  gitIn(cloneDir, 'config', 'commit.gpgsign', 'false');
  gitIn(cloneDir, 'config', 'user.email', 'dev@example.com');
  gitIn(cloneDir, 'config', 'user.name', 'Dev');
  gitIn(cloneDir, 'checkout', '-b', 'main');
  mkdirSync(join(cloneDir, '.qwen'), { recursive: true });
  writeFileSync(
    join(cloneDir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
  const greenSha = writeCalc(cloneDir, ADD, 'initial green');
  const brokenSha = writeCalc(cloneDir, SUB, 'break add');
  gitIn(cloneDir, 'push', '-u', 'origin', 'main');
  gitIn(cloneDir, 'remote', 'set-url', 'origin', GITHUB_URL);
  gitIn(cloneDir, 'config', `url.${bareDir}.insteadOf`, GITHUB_URL);
  return { root, cloneDir, bareDir, greenSha, brokenSha };
}
