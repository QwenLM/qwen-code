/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), 'github-pr-template-fallback-'),
  );
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.resetModules();
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const itSymlink = process.platform === 'win32' ? it.skip : it;

describe('readGitHubPullRequestTemplate without O_NOFOLLOW', () => {
  itSymlink(
    'refuses a template swapped to an out-of-root symlink between lstat and open and falls back to the next candidate',
    async () => {
      const base = mkTmp();
      const repo = path.join(base, 'repo');
      mkdirSync(path.join(repo, '.git'), { recursive: true });
      mkdirSync(path.join(repo, '.github'), { recursive: true });
      const target = path.join(repo, '.github', 'pull_request_template.md');
      const fallback = path.join(repo, 'pull_request_template.md');
      const secret = path.join(base, 'outside-secret.md');
      writeFileSync(target, '## TARGET_TEMPLATE\n');
      writeFileSync(fallback, '## FALLBACK_TEMPLATE\n');
      writeFileSync(secret, 'TOP_SECRET_OUTSIDE_WORKSPACE\n');

      let swapped = false;
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        const promises = {
          ...actual.promises,
          lstat: (async (...args: Parameters<typeof actual.promises.lstat>) => {
            const stats = await actual.promises.lstat(...args);
            if (!swapped && path.resolve(String(args[0])) === target) {
              swapped = true;
              unlinkSync(target);
              symlinkSync(secret, target);
            }
            return stats;
          }) as typeof actual.promises.lstat,
        };
        const modified = {
          ...actual,
          constants: { ...actual.constants, O_NOFOLLOW: undefined },
          promises,
        };
        return { ...modified, default: modified };
      });

      const { readGitHubPullRequestTemplate } = await import(
        './github-pr-template.js'
      );
      const template = await readGitHubPullRequestTemplate(repo);
      expect(swapped).toBe(true);
      expect(template).toBe('## FALLBACK_TEMPLATE');
      expect(template).not.toContain('TOP_SECRET_OUTSIDE_WORKSPACE');
    },
  );
});
