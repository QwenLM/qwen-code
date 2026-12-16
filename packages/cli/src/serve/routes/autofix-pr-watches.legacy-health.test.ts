/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  autofixPrPaths,
  writeState,
  type AutofixPrState,
} from '../../commands/autofix-pr/state.js';
import { registerAutofixPrWatchesRoutes } from './autofix-pr-watches.js';

describe('legacy task-less watch health projection', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('omits health for a legacy watch without a task id', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-legacy-health-')));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const paths = autofixPrPaths(root, 7);
    mkdirSync(dirname(paths.statePath), { recursive: true });
    const state: AutofixPrState = {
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
      branch: paths.branch,
      worktreePath: paths.worktreePath,
      viewer: 'me',
      prAuthor: 'me',
      lastKnownHeadSha: 'a'.repeat(40),
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
      pushCount: 0,
      needsHuman: [],
      watch: { every: 2, reply: true, instructions: '' },
    };
    writeState(paths.statePath, state);
    const app = express();
    registerAutofixPrWatchesRoutes(app, { boundWorkspace: root });
    const res = await request(app).get('/autofix-pr/watches');
    expect(res.status).toBe(200);
    expect(res.body.watches).toHaveLength(1);
    expect(res.body.watches[0]).not.toHaveProperty('health');
  });
});
