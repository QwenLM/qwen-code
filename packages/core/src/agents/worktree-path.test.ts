/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as paths from '../utils/paths.js';
import {
  agentWorkingDirForMatching,
  getExternalWorktreePathsForMatching,
  type ResolvePreToolUseWorktree,
} from './worktree-path.js';

const targetDir = path.resolve('workspace');

afterEach(() => vi.restoreAllMocks());

describe('getExternalWorktreePathsForMatching', () => {
  it('skips filesystem checks if the supplied path is already recognized as redirected', () => {
    vi.spyOn(paths, 'isRedirectorRoutedPath').mockReturnValue(true);
    const guard = vi
      .spyOn(paths, 'pathHasRedirectorHop')
      .mockReturnValue(false);
    const lookup = vi.spyOn(paths, 'tryRealpath').mockReturnValue(targetDir);

    expect(
      getExternalWorktreePathsForMatching('notes', targetDir),
    ).toBeUndefined();
    expect(guard).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    [{ working_dir: 'notes' }, path.join(targetDir, 'notes')],
    [{}, targetDir],
  ])('leaves a redirected Agent directory unknown for %j', (input, target) => {
    const guard = vi.spyOn(paths, 'pathHasRedirectorHop').mockReturnValue(true);
    const lookup = vi.spyOn(paths, 'tryRealpath').mockReturnValue(target);
    const projection = vi.fn<ResolvePreToolUseWorktree>((_, resolve) =>
      resolve(),
    );
    const workingDir = agentWorkingDirForMatching(input)!;

    expect(
      getExternalWorktreePathsForMatching(workingDir, targetDir, projection),
    ).toBeUndefined();
    expect(
      getExternalWorktreePathsForMatching(workingDir, targetDir),
    ).toBeUndefined();
    expect(projection).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledWith(target, true);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('keeps both the requested and canonical spellings of a local directory', () => {
    const requested = path.join(targetDir, 'notes');
    const canonical = path.join(targetDir, 'project-notes');
    vi.spyOn(paths, 'pathHasRedirectorHop').mockReturnValue(false);
    const lookup = vi.spyOn(paths, 'tryRealpath').mockReturnValue(canonical);

    expect(getExternalWorktreePathsForMatching('notes', targetDir)).toEqual(
      expect.arrayContaining(['notes', requested, canonical, 'project-notes']),
    );
    expect(lookup).toHaveBeenCalledExactlyOnceWith(requested);
  });
});
