/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Binds the CLI's watch-state writer to the core reader that now gates every
// watch command. Both sides are exercised through their real exports, so a
// field renamed on either side fails here instead of silently turning every
// watch `unconfirmed` while each package's own suite stays green.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectConfirmedWatch } from '@qwen-code/qwen-code-core/tools/autofix-pr-watch-check.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  autofixPrPaths,
  writeAnchor,
  writeState,
  type AutofixPrState,
} from './state.js';

const PREPARED_AT = '2026-12-13T10:00:00.000Z';

describe('CLI watch state -> core in-process gate round trip', () => {
  let root: string;
  let clone: string;
  let worktree: string;
  let anchorDir: string;
  let savedAnchorDir: string | undefined;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    }).trim();

  const state = (): AutofixPrState => ({
    version: 1,
    sessionId: 'session-a',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: 7,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat',
    baseRefName: 'main',
    branch: 'qwen-autofix/pr-7',
    worktreePath: worktree,
    viewer: 'me',
    prAuthor: 'me',
    authorCanPush: true,
    lastKnownHeadSha: 'a'.repeat(40),
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    preparedAt: PREPARED_AT,
  });

  const config = () =>
    ({
      getTargetDir: () => clone,
      getSessionId: () => 'session-a',
    }) as unknown as Config;

  const prepared = () => ({
    pr: 7,
    repo: 'o/r',
    host: 'github.com',
    targetDir: clone,
    preparedAt: PREPARED_AT,
    worktree,
    inPlace: false,
    authorCanPush: true,
  });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-roundtrip-')));
    clone = join(root, 'clone');
    anchorDir = join(root, 'anchors');
    mkdirSync(clone, { recursive: true });
    mkdirSync(anchorDir, { recursive: true });
    savedAnchorDir = process.env['QWEN_AUTOFIX_ANCHOR_DIR'];
    process.env['QWEN_AUTOFIX_ANCHOR_DIR'] = anchorDir;
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    git(clone, 'init', '-q', '-b', 'main');
    git(clone, 'config', 'user.email', 't@example.com');
    git(clone, 'config', 'user.name', 't');
    git(clone, 'commit', '-q', '--allow-empty', '-m', 'base');
    worktree = autofixPrPaths(clone, 7).worktreePath;
    mkdirSync(dirname(worktree), { recursive: true });
    git(clone, 'worktree', 'add', '-q', '-b', 'qwen-autofix/pr-7', worktree);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedAnchorDir === undefined) {
      delete process.env['QWEN_AUTOFIX_ANCHOR_DIR'];
    } else {
      process.env['QWEN_AUTOFIX_ANCHOR_DIR'] = savedAnchorDir;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('confirms a watch written by the real CLI writer and anchor writer', async () => {
    const paths = autofixPrPaths(clone, 7);
    writeState(paths.statePath, state());
    writeAnchor({ host: 'github.com', owner: 'o', repo: 'r' }, 7, clone);
    expect(
      await inspectConfirmedWatch(
        config(),
        prepared(),
        new AbortController().signal,
      ),
    ).toEqual({ ok: true });
  });

  it('refuses when the writer and reader disagree about a field name', async () => {
    const paths = autofixPrPaths(clone, 7);
    const written = state();
    // What a one-sided rename looks like on disk: the reader's key is gone.
    const renamed = { ...written } as Record<string, unknown>;
    renamed['pr'] = renamed['prNumber'];
    delete renamed['prNumber'];
    writeState(paths.statePath, renamed as unknown as AutofixPrState);
    writeAnchor({ host: 'github.com', owner: 'o', repo: 'r' }, 7, clone);
    expect(
      (
        await inspectConfirmedWatch(
          config(),
          prepared(),
          new AbortController().signal,
        )
      ).ok,
    ).toBe(false);
  });
});
