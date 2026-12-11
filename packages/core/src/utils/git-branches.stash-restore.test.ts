/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  addRemote,
  advanceRemote,
  commitFile,
  git,
  headSha,
  makeRepo,
  pullOk,
  read,
  stashList,
  upstreamAhead,
  write,
} from '../test-utils/git-branches-fixture.js';

describe('gitPull stash restoration', () => {
  it('stash pull restores staged and unstaged versions of the same file', async () => {
    const { dir } = upstreamAhead();
    write(dir, { 'a.txt': 'staged\n' });
    git(dir, 'add', 'a.txt');
    write(dir, { 'a.txt': 'working copy\n' });

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBeUndefined();
    expect(git(dir, 'show', ':a.txt')).toBe('staged\n');
    expect(read(dir, 'a.txt')).toBe('working copy\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull preserves the staged blob when apply.whitespace is fix', async () => {
    const { dir } = upstreamAhead();
    git(dir, 'config', 'apply.whitespace', 'fix');
    write(dir, { 'a.txt': 'staged   \n' });
    git(dir, 'add', 'a.txt');
    const stagedBlob = git(dir, 'rev-parse', ':a.txt');

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBeUndefined();
    expect(git(dir, 'rev-parse', ':a.txt')).toBe(stagedBlob);
    expect(git(dir, 'config', 'apply.whitespace').trim()).toBe('fix');
    expect(stashList(dir)).toEqual([]);
  });

  it('keeps the original index in the stash when upstream changes nearby context', async () => {
    const dir = makeRepo();
    const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
    commitFile(dir, 'a.txt', base);
    const remote = addRemote(dir, 'origin', '-u', 'origin', 'HEAD');
    const upstream = base.replace('two', 'upstream');
    const upstreamHead = advanceRemote(remote, 'a.txt', upstream);
    write(dir, { 'a.txt': base.replace('four', 'staged') });
    git(dir, 'add', 'a.txt');
    const stagedBlob = git(dir, 'rev-parse', ':a.txt');

    const result = await pullOk(dir, { stash: true });

    expect(headSha(dir)).toBe(upstreamHead);
    expect(result.stashRestoreConflict).toBe(true);
    expect(result.stashSha).toBe(git(dir, 'rev-parse', 'refs/stash').trim());
    expect(git(dir, 'rev-parse', `${result.stashSha}^2:a.txt`)).toBe(
      stagedBlob,
    );
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(read(dir, 'a.txt')).toBe(upstream);
  });

  it('keeps the staged blob and leaves a clean tree when upstream edits the same line', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'staged\n' });
    git(dir, 'add', 'a.txt');
    const stagedBlob = git(dir, 'rev-parse', ':a.txt');

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBe(true);
    expect(result.stashSha).toBe(
      git(dir, 'stash', 'list', '--format=%H').trim(),
    );
    expect(git(dir, 'rev-parse', `${result.stashSha}^2:a.txt`)).toBe(
      stagedBlob,
    );
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(read(dir, 'a.txt')).toBe('remote\n');
  });
});
