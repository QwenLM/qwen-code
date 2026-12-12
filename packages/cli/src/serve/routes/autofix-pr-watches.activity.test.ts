/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  autofixPrPaths,
  writeState,
  type AutofixPrState,
} from '../../commands/autofix-pr/state.js';
import {
  clearAutofixPrWatchesCacheForTesting,
  listAutofixPrWatches,
  registerAutofixPrWatchesRoutes,
} from './autofix-pr-watches.js';

const HEAD = 'a'.repeat(40);

describe('autofix-pr watch routes activity projection', () => {
  let tempBase: string;
  let root: string;
  let paths: ReturnType<typeof autofixPrPaths>;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  const watchState = (patch: Partial<AutofixPrState> = {}): AutofixPrState => ({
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
    lastKnownHeadSha: HEAD,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    pushCount: 2,
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ...patch,
  });

  beforeEach(() => {
    // Include a `private` path segment to mirror macOS `/private/var/folders/...`
    // roots so a whole-body regex that forgets JSON quotes fails on Linux too.
    tempBase = realpathSync(
      mkdtempSync(join(tmpdir(), 'autofix-watches-act-')),
    );
    root = join(tempBase, 'private', 'repo');
    mkdirSync(root, { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@example.com');
    git(root, 'config', 'user.name', 't');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
    paths = autofixPrPaths(root, 7);
    mkdirSync(dirname(paths.statePath), { recursive: true });
    writeState(paths.statePath, watchState());
  });

  afterEach(() => {
    clearAutofixPrWatchesCacheForTesting();
    rmSync(tempBase, { recursive: true, force: true });
  });

  it('projects only bounded, sanitized activity and sanitizes aged-out stored lastFix over HTTP', async () => {
    expect((await listAutofixPrWatches(root)).watches[0]).not.toHaveProperty(
      'activity',
    );
    const at = '2026-12-12T01:02:03.000Z';
    const fix = { kind: 'failed', at };
    const event = { kind: 'review', at };

    writeFileSync(
      paths.statePath,
      JSON.stringify({
        ...watchState(),
        activity: {
          events: [
            ...Array(15).fill({ ...event, body: 'secret' }),
            null,
            { kind: 'secret', at },
            { kind: 'review', at: 'private' },
            { ...fix, report: 'secret' },
          ],
          lastFix: { ...fix, error: 'private' },
        },
      }),
    );
    clearAutofixPrWatchesCacheForTesting();
    const view = await listAutofixPrWatches(root);
    expect(view.watches[0].activity).toEqual({
      events: [...Array(8).fill(event), fix],
      lastFix: fix,
    });

    // Aged-out outcome: events hold no outcome so the stored lastFix fallback runs.
    writeFileSync(
      paths.statePath,
      JSON.stringify({
        ...watchState(),
        activity: {
          events: [{ ...event, body: 'secret' }],
          lastFix: { ...fix, error: 'private', report: 'secret' },
        },
      }),
    );
    clearAutofixPrWatchesCacheForTesting();
    const app = express();
    registerAutofixPrWatchesRoutes(app, {
      boundWorkspace: root,
      isWorkspaceTrusted: () => true,
    });
    const res = await request(app).get('/autofix-pr/watches').expect(200);
    expect(res.body.root).toMatch(/[/\\]private[/\\]/);
    expect(res.body.watches[0].activity).toEqual({
      events: [event],
      lastFix: fix,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/"private"|"secret"/);
  });
});
