/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsControl = vi.hoisted(() => ({
  afterOpen: undefined as
    | ((
        filePath: string,
        fh: import('node:fs/promises').FileHandle,
      ) => Promise<void> | void)
    | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const promises = {
    ...actual.promises,
    open: async (...args: Parameters<typeof actual.promises.open>) => {
      const fh = await actual.promises.open(...args);
      if (fsControl.afterOpen) {
        await fsControl.afterOpen(String(args[0]), fh);
      }
      return fh;
    },
  };
  const modified = { ...actual, promises };
  return { ...modified, default: modified };
});

import {
  GITHUB_PR_TEMPLATE_MAX_BYTES,
  readGitHubPullRequestTemplate,
} from './github-pr-template.js';

describe('readGitHubPullRequestTemplate', () => {
  const tmpDirs: string[] = [];

  function mkTmp(prefix = 'github-pr-template-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  function mkRepo(parent: string, name = 'repo'): string {
    const repo = path.join(parent, name);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    return repo;
  }

  afterEach(() => {
    fsControl.afterOpen = undefined;
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null outside a git repository', async () => {
    const dir = mkTmp();
    expect(await readGitHubPullRequestTemplate(dir)).toBeNull();
  });

  it('probes GitHub template candidates in documented priority order from nested cwd', async () => {
    const base = mkTmp();
    const dir = mkRepo(base);
    const nested = path.join(dir, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.github'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'docs', 'PULL_REQUEST_TEMPLATE.md'),
      '## Docs Upper\n',
    );
    expect(await readGitHubPullRequestTemplate(nested)).toBe('## Docs Upper');

    fs.writeFileSync(
      path.join(dir, 'docs', 'pull_request_template.md'),
      '## Docs Lower\n',
    );
    expect(await readGitHubPullRequestTemplate(nested)).toBe('## Docs Lower');

    fs.writeFileSync(
      path.join(dir, 'PULL_REQUEST_TEMPLATE.md'),
      '## Root Upper\n',
    );
    expect(await readGitHubPullRequestTemplate(nested)).toBe('## Root Upper');

    fs.writeFileSync(
      path.join(dir, 'pull_request_template.md'),
      '## Root Lower\n',
    );
    expect(await readGitHubPullRequestTemplate(nested)).toBe('## Root Lower');

    fs.writeFileSync(
      path.join(dir, '.github', 'PULL_REQUEST_TEMPLATE.md'),
      '## GitHub Upper\n',
    );
    expect(await readGitHubPullRequestTemplate(nested)).toBe('## GitHub Upper');

    fs.writeFileSync(
      path.join(dir, '.github', 'pull_request_template.md'),
      '## GitHub Lower\n',
    );
    expect(await readGitHubPullRequestTemplate(nested)).toBe('## GitHub Lower');
  });

  it('skips whitespace-only templates and falls back to the next candidate', async () => {
    const base = mkTmp();
    const dir = mkRepo(base);
    fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.github', 'pull_request_template.md'),
      '   \n\t\n',
    );
    fs.writeFileSync(path.join(dir, 'pull_request_template.md'), '## Fallback');

    expect(await readGitHubPullRequestTemplate(dir)).toBe('## Fallback');
  });

  it('bounds reads at GITHUB_PR_TEMPLATE_MAX_BYTES without splitting UTF-8 characters', async () => {
    const base = mkTmp();
    const dir = mkRepo(base);
    fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
    const prefix = 'a'.repeat(GITHUB_PR_TEMPLATE_MAX_BYTES - 1);
    fs.writeFileSync(
      path.join(dir, '.github', 'pull_request_template.md'),
      `${prefix}中tail`,
      'utf8',
    );

    const template = await readGitHubPullRequestTemplate(dir);
    expect(template).not.toBeNull();
    expect(Buffer.byteLength(template!, 'utf8')).toBeLessThanOrEqual(
      GITHUB_PR_TEMPLATE_MAX_BYTES,
    );
    expect(template).not.toContain('\uFFFD');
    expect(template).toBe(prefix);
  });

  it('refuses symlinked template files and symlinked .github directories escaping gitRoot', async () => {
    const base = mkTmp();
    const dir = mkRepo(base);
    const secretFile = path.join(base, 'outside-secret.md');
    fs.writeFileSync(secretFile, 'TOP_SECRET_DATA');
    const outsideDir = path.join(base, 'outside-github');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, 'pull_request_template.md'),
      'OUTSIDE_DIR_SECRET',
    );

    fs.symlinkSync(outsideDir, path.join(dir, '.github'));
    fs.writeFileSync(
      path.join(dir, 'pull_request_template.md'),
      '## Safe Root',
    );
    expect(await readGitHubPullRequestTemplate(dir)).toBe('## Safe Root');

    fs.unlinkSync(path.join(dir, '.github'));
    fs.mkdirSync(path.join(dir, '.github'));
    fs.symlinkSync(
      secretFile,
      path.join(dir, '.github', 'pull_request_template.md'),
    );
    expect(await readGitHubPullRequestTemplate(dir)).toBe('## Safe Root');

    fs.unlinkSync(path.join(dir, 'pull_request_template.md'));
    expect(await readGitHubPullRequestTemplate(dir)).toBeNull();
  });

  it('refuses a directory or a writer-fed FIFO at the template path', async () => {
    const base = mkTmp();
    const dir = mkRepo(base);
    fs.mkdirSync(path.join(dir, '.github', 'pull_request_template.md'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(dir, 'pull_request_template.md'), '## Regular');
    expect(await readGitHubPullRequestTemplate(dir)).toBe('## Regular');

    if (process.platform === 'win32') return;

    const fifoDir = mkRepo(base, 'fifo-repo');
    const fifoPath = path.join(fifoDir, 'pull_request_template.md');
    const mkfifo = childProcess.spawnSync('mkfifo', [fifoPath]);
    if (mkfifo.status !== 0) return;

    const writer = childProcess.spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs'); const fd = fs.openSync(${JSON.stringify(fifoPath)}, 'w+'); fs.writeSync(fd, 'FIFO_PAYLOAD\\n'); setTimeout(() => fs.closeSync(fd), 2000);`,
      ],
      { stdio: 'ignore' },
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await readGitHubPullRequestTemplate(fifoDir)).toBeNull();
    } finally {
      writer.kill('SIGKILL');
    }
  });

  it('reads from the opened file descriptor even if the path is swapped to a symlink post-open', async () => {
    const base = mkTmp();
    const dir = mkRepo(base);
    const target = path.join(dir, 'pull_request_template.md');
    const outsideSecret = path.join(base, 'post-open-secret.md');
    fs.writeFileSync(target, '## Original Descriptor Content');
    fs.writeFileSync(outsideSecret, 'POST_OPEN_SECRET');

    fsControl.afterOpen = (openedPath) => {
      if (openedPath === target) {
        fs.unlinkSync(target);
        fs.symlinkSync(outsideSecret, target);
      }
    };
    expect(await readGitHubPullRequestTemplate(dir)).toBe(
      '## Original Descriptor Content',
    );
  });

  it('returns the read template even when fh.close rejects', async () => {
    const base = mkTmp();
    const dir = mkRepo(base);
    const target = path.join(dir, 'pull_request_template.md');
    fs.writeFileSync(target, '## Resilient Close');

    fsControl.afterOpen = (openedPath, fh) => {
      if (openedPath === target) {
        const origClose = fh.close.bind(fh);
        fh.close = async () => {
          await origClose();
          throw new Error('simulated EIO on close');
        };
      }
    };
    expect(await readGitHubPullRequestTemplate(dir)).toBe('## Resilient Close');
  });
});
