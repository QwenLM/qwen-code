/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  realpathSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const debugLines: string[] = [];
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: (msg: string) => debugLines.push(msg),
    warn: () => {},
    error: () => {},
  }),
}));

const loadSettings = vi.fn();
const loadSettingsCached = vi.fn();
const reloadEnvironment = vi.fn();
vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: (...args: unknown[]) => loadSettings(...args),
  reloadEnvironment: (...args: unknown[]) => reloadEnvironment(...args),
}));
vi.mock('../config/settings-cache.js', () => ({
  loadSettingsCached: (...args: unknown[]) => loadSettingsCached(...args),
}));

const {
  canonicalWorkspacePath,
  isContainedRelative,
  isDaemonOwnWorkspace,
  isSameWorkspaceRoot,
  loadSessionSettings,
  loadFreshSettingsForWorkspace,
  reloadWorkspaceEnvironment,
  workspaceCwd,
  sessionWorkspaceRoot,
  safeWorkspaceCwd,
} = await import('./workspace-settings.js');

describe('workspace-settings boundary', () => {
  let root: string;
  let sub: string;
  let worktree: string;
  let worktreeSub: string;
  let outside: string;

  beforeEach(() => {
    debugLines.length = 0;
    loadSettings.mockReset().mockReturnValue({ merged: {} });
    loadSettingsCached.mockReset().mockReturnValue({ merged: {} });
    reloadEnvironment
      .mockReset()
      .mockReturnValue({ updatedKeys: [], removedKeys: [] });
    // Canonicalise the temp root: on macOS `os.tmpdir()` is itself a symlink,
    // and a lexical root would let the pre-fix fallback compare as inside and
    // mask the outward-symlink witness.
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ws-boundary-')));
    sub = path.join(root, 'packages', 'api');
    worktree = path.join(root, '.qwen', 'worktrees', 'wt');
    worktreeSub = path.join(worktree, 'packages', 'api');
    // Unique per run: a fixed sibling name in the shared temp dir would let
    // concurrent runs delete a directory they do not own (afterEach rmSync).
    outside = `${root}-foreign`;
    mkdirSync(sub, { recursive: true });
    mkdirSync(worktreeSub, { recursive: true });
    mkdirSync(outside, { recursive: true });
    // A linked git worktree carries a `.git` FILE; that is what makes it a
    // separate workspace even though it sits under the daemon root.
    writeFileSync(
      path.join(worktree, '.git'),
      'gitdir: /elsewhere/.git/worktrees/wt\n',
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('classifies the root, a plain subdirectory, a nested worktree and an outside dir', () => {
    expect(isDaemonOwnWorkspace(root, root)).toBe(true);
    // F3: a monorepo subpackage is the SAME workspace, whether admitted there
    // or reached by `session/cd`.
    expect(isDaemonOwnWorkspace(root, sub)).toBe(true);
    // F1: the one-step Web Shell flow targets a worktree under the root.
    expect(isDaemonOwnWorkspace(root, worktree)).toBe(false);
    expect(isDaemonOwnWorkspace(root, worktreeSub)).toBe(false);
    // F2: a request may name any directory it likes.
    expect(isDaemonOwnWorkspace(root, outside)).toBe(false);
  });

  it('loads env for the root and a plain subdirectory, and skips it for a worktree', () => {
    // A sentinel return: a helper that dropped the loader's result would
    // otherwise ship green. `toHaveBeenCalledTimes(1)` also catches an extra
    // unsuppressed probe load before the boundary decision, which
    // `toHaveBeenLastCalledWith` alone cannot see.
    const sentinel = { merged: { SENTINEL: 'cached' } } as never;
    loadSettingsCached.mockReturnValue(sentinel);

    loadSettingsCached.mockClear();
    expect(loadSessionSettings(root, root)).toBe(sentinel);
    expect(loadSettingsCached).toHaveBeenCalledTimes(1);
    expect(loadSettingsCached).toHaveBeenCalledWith(root);

    loadSettingsCached.mockClear();
    expect(loadSessionSettings(root, sub)).toBe(sentinel);
    expect(loadSettingsCached).toHaveBeenCalledTimes(1);
    expect(loadSettingsCached).toHaveBeenCalledWith(sub);

    loadSettingsCached.mockClear();
    expect(loadSessionSettings(root, worktree)).toBe(sentinel);
    expect(loadSettingsCached).toHaveBeenCalledTimes(1);
    expect(loadSettingsCached).toHaveBeenCalledWith(worktree, {
      skipLoadEnvironment: true,
    });
  });

  it('applies the same boundary to the uncached read', () => {
    const sentinel = { merged: { SENTINEL: 'fresh' } } as never;
    loadSettings.mockReturnValue(sentinel);

    loadSettings.mockClear();
    expect(loadFreshSettingsForWorkspace(root, sub)).toBe(sentinel);
    expect(loadSettings).toHaveBeenCalledTimes(1);
    expect(loadSettings).toHaveBeenCalledWith(sub, {
      preserveInvalidWorkspaceSettings: true,
    });

    loadSettings.mockClear();
    expect(loadFreshSettingsForWorkspace(root, worktree)).toBe(sentinel);
    expect(loadSettings).toHaveBeenCalledTimes(1);
    expect(loadSettings).toHaveBeenCalledWith(worktree, {
      consumeCorruptionEnvVars: true,
      skipLoadEnvironment: true,
      preserveInvalidWorkspaceSettings: true,
    });
  });

  it('reloads env for a subdirectory but not for a nested worktree', () => {
    // A sentinel payload and a sentinel result: passing `{}` and asserting
    // `{}` would witness neither forwarding the caller's merged settings nor
    // returning the loader's real result.
    const merged = { env: { SENTINEL: '1' } } as never;
    const result = { updatedKeys: ['SENTINEL'], removedKeys: [] };
    reloadEnvironment.mockReturnValueOnce(result);
    expect(reloadWorkspaceEnvironment(root, sub, merged)).toBe(result);
    expect(reloadEnvironment).toHaveBeenCalledWith(merged, sub, undefined, {
      workspaceSettingsEnv: undefined,
    });
    const scope = { SENTINEL: '2' };
    reloadEnvironment.mockReturnValueOnce(result);
    expect(reloadWorkspaceEnvironment(root, sub, merged, scope)).toBe(result);
    expect(reloadEnvironment).toHaveBeenLastCalledWith(merged, sub, undefined, {
      workspaceSettingsEnv: scope,
    });

    reloadEnvironment.mockClear();
    expect(reloadWorkspaceEnvironment(root, worktree, {})).toEqual({
      updatedKeys: [],
      removedKeys: [],
    });
    expect(reloadEnvironment).not.toHaveBeenCalled();
  });

  it.each([
    ['cached load', 'load', (dir: string) => loadSessionSettings(root, dir)],
    [
      'uncached load',
      'load',
      (dir: string) => loadFreshSettingsForWorkspace(root, dir),
    ],
    [
      'reload',
      'reload',
      (dir: string) => reloadWorkspaceEnvironment(root, dir, {}),
    ],
  ])(
    'says so when a %s is suppressed for a foreign workspace',
    (_name, verb, run) => {
      debugLines.length = 0;
      run(worktree);
      // Pin the action verb and the daemon-root tail too: a substring-only
      // check would pass with the wrong action or the wrong root.
      expect(
        debugLines.some(
          (l) =>
            l.includes(`env ${verb} skipped for foreign workspace`) &&
            l.includes(worktree) &&
            l.includes(`(daemon workspace ${root})`),
        ),
      ).toBe(true);
    },
  );

  it('classifies every escape shape of a relative path', () => {
    // Inside: the root itself, a plain child, and a child whose NAME starts
    // with `..` (the shape a bare startsWith('..') misreads).
    expect(isContainedRelative('')).toBe(true);
    expect(isContainedRelative('packages')).toBe(true);
    expect(isContainedRelative(path.join('packages', 'api'))).toBe(true);
    expect(isContainedRelative('..config')).toBe(true);
    expect(isContainedRelative('..')).toBe(false);
    expect(isContainedRelative(path.join('..', 'sibling'))).toBe(false);
    expect(isContainedRelative(path.join('..', '..config'))).toBe(false);
    // Windows other-drive: path.relative yields an absolute path.
    expect(isContainedRelative(path.resolve('elsewhere'))).toBe(false);
  });

  it('keeps a child whose name starts with ".." inside the workspace', () => {
    // `path.relative` spells such a child `..config`, so a bare
    // startsWith('..') escape test would drop its own `.env`.
    const dotdotChild = path.join(root, '..config');
    mkdirSync(dotdotChild, { recursive: true });
    expect(isDaemonOwnWorkspace(root, dotdotChild)).toBe(true);
    loadSessionSettings(root, dotdotChild);
    expect(loadSettingsCached).toHaveBeenLastCalledWith(dotdotChild);

    // The real escape shapes still leave the workspace.
    expect(isDaemonOwnWorkspace(root, path.join(root, '..'))).toBe(false);
    expect(isDaemonOwnWorkspace(root, `${root}-suffix`)).toBe(false);
  });

  it('does not treat a missing leaf below an outward symlink as own', () => {
    // <root>/shared points OUTSIDE the workspace, and the request names a leaf
    // that does not exist yet. A lexical fallback on ENOENT would stop
    // following the symlink at the missing component and compare as inside.
    const foreign = path.join(outside, 'foreign');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(path.join(foreign, '.env'), 'PROBE_FOREIGN=secret\n');
    symlinkSync(foreign, path.join(root, 'shared'), 'dir');
    const missing = path.join(root, 'shared', 'missing');
    expect(isDaemonOwnWorkspace(root, missing)).toBe(false);
    loadSessionSettings(root, missing);
    expect(loadSettingsCached).toHaveBeenLastCalledWith(missing, {
      skipLoadEnvironment: true,
    });
    // The existing outward symlink is foreign too.
    expect(isDaemonOwnWorkspace(root, path.join(root, 'shared'))).toBe(false);
  });

  it('keeps a missing leaf inside the workspace own and preserves tail order', () => {
    // Positive branch of the ancestor peel: the leaf does not exist, but every
    // existing ancestor is inside the root, so it stays own.
    const notYet = path.join(root, 'packages', 'not-created-yet');
    expect(isDaemonOwnWorkspace(root, notYet)).toBe(true);
    loadSessionSettings(root, notYet);
    expect(loadSettingsCached).toHaveBeenLastCalledWith(notYet);

    // Multi-segment unresolved remainder must keep path order, not reverse it.
    const real = path.join(outside, 'real');
    mkdirSync(real, { recursive: true });
    const link = path.join(root, 'link-out');
    symlinkSync(real, link, 'dir');
    expect(canonicalWorkspacePath(path.join(link, 'a', 'b'))).toBe(
      path.join(real, 'a', 'b'),
    );
  });

  it('treats the daemon root as own even when it is itself a checkout', () => {
    // The root-checkout contract: `target === root` short-circuits before the
    // per-segment `.git` walk, so the daemon's own `.git` cannot exclude it.
    writeFileSync(path.join(root, '.git'), 'gitdir: /elsewhere/.git\n');
    expect(isDaemonOwnWorkspace(root, root)).toBe(true);
    loadSessionSettings(root, root);
    expect(loadSettingsCached).toHaveBeenLastCalledWith(root);
    // A child below that root is still own; a nested checkout below it is not.
    expect(isDaemonOwnWorkspace(root, sub)).toBe(true);
    expect(isDaemonOwnWorkspace(root, worktree)).toBe(false);
  });

  it('separates the admission root from the live cwd and tolerates a throwing getter', () => {
    type Cfg = Parameters<typeof workspaceCwd>[0];
    const config = {
      getTargetDir: () => sub,
      storage: { getProjectRoot: () => root },
    } as unknown as Cfg;
    // The two coordinates must stay distinct: a session admitted at the root
    // can move into a subdirectory, and the boundary decides on the directory
    // it is about to load, not on the admission root.
    expect(workspaceCwd(config)).toBe(sub);
    expect(sessionWorkspaceRoot(config)).toBe(root);
    expect(safeWorkspaceCwd(config)).toBe(sub);

    const throwing = {
      getTargetDir: () => {
        throw new Error('config gone');
      },
      storage: { getProjectRoot: () => root },
    } as unknown as Cfg;
    expect(safeWorkspaceCwd(throwing)).toBe('');
  });

  it('canonicalises both coordinates of the cache-adoption gate', () => {
    const link = path.join(root, 'link-to-root');
    symlinkSync(root, link, 'dir');
    expect(isSameWorkspaceRoot(root, link)).toBe(true);
    expect(isSameWorkspaceRoot(link, root)).toBe(true);
    // Identity, not membership: a plain subdirectory must not adopt.
    expect(isSameWorkspaceRoot(root, sub)).toBe(false);
  });

  it('canonicalises a symlinked root and a nested clone', () => {
    // Symlink spelling: the doc comment's /tmp vs /private/tmp case. Without
    // realpath canonicalisation these two spellings compare unequal.
    const link = path.join(root, 'link-to-root');
    symlinkSync(root, link, 'dir');
    expect(isDaemonOwnWorkspace(root, link)).toBe(true);
    expect(isDaemonOwnWorkspace(link, root)).toBe(true);

    // A nested CLONE carries a `.git` DIRECTORY, not the worktree's `.git`
    // file; both start a separate workspace.
    const clone = path.join(root, 'vendor', 'clone');
    mkdirSync(path.join(clone, '.git'), { recursive: true });
    expect(isDaemonOwnWorkspace(root, clone)).toBe(false);
    loadSessionSettings(root, clone);
    expect(loadSettingsCached).toHaveBeenLastCalledWith(clone, {
      skipLoadEnvironment: true,
    });
  });

  it('stays silent when the load is allowed', () => {
    loadSessionSettings(root, sub);
    loadFreshSettingsForWorkspace(root, sub);
    reloadWorkspaceEnvironment(root, sub, {});
    expect(debugLines.filter((l) => l.includes('skipped'))).toEqual([]);
  });
});
