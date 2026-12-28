/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createDebugLogger } from '../utils/debugLogger.js';
import { gitEnv } from '../utils/git-branches.js';
import {
  getFilterDisabledConfigArgs,
  NO_EXEC_CONFIG,
} from '../utils/gitUtils.js';
import {
  runWorktreeStatusNoExec,
  safeWorktreeGitEnv,
  type WorktreeHasWorkOptions,
} from './git-worktree-safe-git.js';
import {
  DISPOSABLE_IGNORED_ROOTS,
  DISPOSABLE_IGNORED_SUBPATHS,
  isCollapsedIgnoredDirOnlyDisposable,
  isDisposableIgnoredEntry,
} from './worktree-disposable-paths.js';

const debugLogger = createDebugLogger('GIT_WORKTREE_SERVICE');
const execFileAsync = promisify(execFile);

/**
 * Filename of the in-worktree session marker. Created at worktree
 * provisioning time and consulted by `exit_worktree` to decide
 * whether the current session is allowed to drop the worktree. Marker
 * writers keep it and ownership-transfer temp files out of commits via
 * the repository's common `.git/info/exclude`.
 */
export const WORKTREE_SESSION_FILE = '.qwen-session';

/** The info/exclude wildcard also matches user files. Marker transfers
 * encode six random bytes as 12 lowercase hex digits. */
export const WORKTREE_SESSION_TMP_PATTERN = new RegExp(
  `^${WORKTREE_SESSION_FILE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[0-9a-f]{12}\\.tmp$`,
);

function agentWorktreeGitEnv() {
  // Keep the user's ignore configuration without letting GIT_DIR or
  // GIT_WORK_TREE redirect the check to a different checkout.
  const env = gitEnv();
  for (const [key, value] of Object.entries(process.env)) {
    const normalizedKey = key.toLowerCase();
    if (
      normalizedKey === 'xdg_config_home' ||
      normalizedKey.startsWith('git_config_')
    ) {
      env[key] = value;
    }
  }
  return env;
}

const disposableDirs = [
  ...DISPOSABLE_IGNORED_ROOTS,
  ...DISPOSABLE_IGNORED_SUBPATHS,
].map((dir) => `/${dir}`);

export type WorktreeStatusMode = 'agent-completion' | 'reaper' | 'stale-sweep';

export interface WorktreeStatusOptions extends WorktreeHasWorkOptions {
  mode?: WorktreeStatusMode;
  sourceRepoPath?: string;
}

export function isBuildCandidate(entry: string): boolean {
  // Keep collapsed children of package-local caches (R6-1). Only dist
  // and top-level build roots opt into nested directory cleanup.
  if (entry.endsWith('/')) {
    const parents = path.posix.dirname(entry).split('/');
    return parents.includes('dist') || DISPOSABLE_IGNORED_ROOTS.has(parents[0]);
  }
  const relative = `/${entry}`;
  return disposableDirs.some((dir) => relative.includes(`${dir}/`));
}

// Both **/dist/** and *.csv can produce a file-level ignored record. Ask Git
// for the winning rule in one batch before waiving nested build output.
export async function getDisposableBuildEntries(
  worktreePath: string,
  entries: string[],
  mode: WorktreeStatusMode = 'reaper',
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  if (!entries.length) return [];
  // A leading colon would otherwise introduce pathspec magic.
  const paths = entries.map((entry) => `./${entry}`);
  const check = execFileAsync(
    'git',
    [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'check-ignore',
      '-v',
      '-z',
      '--stdin',
    ],
    {
      cwd: worktreePath,
      env:
        env ?? (mode === 'agent-completion' ? agentWorktreeGitEnv() : gitEnv()),
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const [{ stdout, stderr }] = await Promise.all([
    check,
    pipeline([`${paths.join('\0')}\0`], check.child.stdin!),
  ]);
  // -v -z emits source, line, pattern and pathname for each match.
  const fields = stdout.split('\0');
  if (stderr.trim() || fields.length !== entries.length * 4 + 1) return [];
  return entries.filter((_, i) => {
    const entry = paths[i];
    const pattern = fields[i * 4 + 2];
    if (fields[i * 4 + 3] !== entry || pattern.startsWith('!')) return false;
    const rule = pattern.startsWith('/') ? pattern : `/${pattern}`;
    // Git can report a bare directory rule (dist/assets) for either the
    // directory or a child. A file glob like dist/*.js must not waive app.js/.
    const directoryRule = rule.replace(/(?:\/\*{1,2})+$/, '/');
    const namesDirectory =
      !/[*?[]/.test(rule) &&
      entry.includes(`${rule}/`) &&
      !entry.endsWith(rule);
    if (
      (directoryRule.endsWith('/') || namesDirectory) &&
      disposableDirs.some(
        (dir) => entry.includes(`${dir}/`) && directoryRule.includes(`${dir}/`),
      )
    ) {
      return true;
    }
    if (entry.endsWith('/')) return false;
    const dir = path.posix.dirname(rule).replace(/(?:\/\*\*)+$/, '');
    const glob = path.posix.basename(rule);
    if (dir.endsWith('/dist') && ['*.js', '*.ts', '*.map'].includes(glob)) {
      return true;
    }
    if (dir.endsWith('/coverage') && glob === '*.json') return true;
    // Only the stale sweep has a documented exception for dist archives.
    if (
      mode === 'stale-sweep' &&
      pattern === '*.zip' &&
      path.posix.dirname(entry) === './dist'
    ) {
      return true;
    }
    if (
      ['/coverage/lcov.info', '/node_modules/.package-lock.json'].some(
        (file) => rule.endsWith(file) && entry.endsWith(file),
      )
    ) {
      return true;
    }
    // A bare name can match the file itself, e.g. src/coverage/coverage.
    return disposableDirs.some(
      (dir) =>
        entry.includes(`${dir}/`) && rule.endsWith(dir) && !entry.endsWith(dir),
    );
  });
}

export async function hasNonBuildEntries(
  worktreePath: string,
  candidates: string[],
  mode: WorktreeStatusMode = 'reaper',
  env = safeWorktreeGitEnv('status'),
): Promise<boolean> {
  const outputs = await getDisposableBuildEntries(
    worktreePath,
    candidates,
    mode,
    env,
  );
  if (outputs.length !== candidates.length) return true;
  if (mode !== 'agent-completion') {
    for (const entry of outputs) {
      debugLogger.debug(
        `worktreeHasWork: waiving !! ${entry} (disposable-output) at ${worktreePath}`,
      );
    }
  }
  return false;
}

// Migration skips ignored files, so even one link among build artifacts
// would disappear when the source checkout is removed.
async function containsSymlink(dir: string): Promise<boolean> {
  for (const child of await fs.readdir(dir, { withFileTypes: true })) {
    if (child.isSymbolicLink()) return true;
    if (
      child.isDirectory() &&
      (await containsSymlink(path.join(dir, child.name)))
    ) {
      return true;
    }
  }
  return false;
}

export async function hasWorktreeStatusChanges(
  worktreePath: string,
  {
    mode = 'reaper',
    worktreeRoot,
    sourceRepoPath,
    uncarriedOnly,
    waiveSymlinks = true,
  }: WorktreeStatusOptions,
): Promise<boolean> {
  try {
    await fs.access(path.join(worktreePath, '.git'));
    const agentCompletion = mode === 'agent-completion';
    const args = [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignored=matching',
      '-z',
    ];
    const env = agentCompletion ? agentWorktreeGitEnv() : undefined;
    const { stdout, stderr } = env
      ? await execFileAsync(
          'git',
          [
            ...NO_EXEC_CONFIG,
            ...(await getFilterDisabledConfigArgs(worktreePath, env)),
            ...args,
          ],
          {
            cwd: worktreePath,
            env: { ...env, GIT_ALLOW_PROTOCOL: 'file' },
            timeout: 30_000,
            maxBuffer: 10 * 1024 * 1024,
          },
        )
      : await runWorktreeStatusNoExec(worktreePath, args);
    // `git status` reports a directory it cannot open as a stderr warning
    // with exit 0, so that content is absent from stdout with no line to
    // preserve it — the one read error that arrives without rejecting.
    // Fail closed on it; the sweep's keeping line then carries the reason.
    if (stderr.trim().length > 0) {
      debugLogger.debug(
        `worktreeHasWork: status probe at ${worktreePath} reported on stderr, treating as work: ${stderr.trim()}`,
      );
      return true;
    }
    // A lossy decode of a raw -z path can point at a different file.
    if (stdout.includes('\uFFFD')) return true;
    const buildCandidates: string[] = [];
    let agentWaivers = 0;
    const allowSymlinks = waiveSymlinks && !uncarriedOnly;
    const records = stdout.split('\0');
    for (let i = 0; i < records.length; i++) {
      const line = records[i]!;
      if (!line) continue;
      const status = line.slice(0, 2);
      if (status[0] === 'R' || status[0] === 'C') i++;
      if (uncarriedOnly && status !== '!!') continue;
      const entry = line.slice(3);
      const sessionMarker =
        (status === '!!' || status === '??') &&
        (entry === WORKTREE_SESSION_FILE ||
          WORKTREE_SESSION_TMP_PATTERN.test(entry));
      if (agentCompletion) {
        if (status === '??' && !sessionMarker && !sourceRepoPath) return true;
        agentWaivers++;
      }
      if (
        status === '!!' &&
        !allowSymlinks &&
        !sessionMarker &&
        (await isSymlinkEntry(worktreePath, entry))
      )
        return true;
      if (status === '!!' && isBuildCandidate(entry)) {
        if (
          !allowSymlinks &&
          entry.endsWith('/') &&
          (await containsSymlink(path.join(worktreePath, entry)))
        ) {
          return true;
        }
        buildCandidates.push(entry);
        continue;
      }
      let waived: string | null = null;
      if (sessionMarker) {
        waived = 'session-marker';
      } else if (
        status === '!!' &&
        (isDisposableIgnoredEntry(entry, worktreeRoot) ||
          (await isCollapsedIgnoredDirOnlyDisposable(
            worktreePath,
            entry,
            (rel) => isSymlinkEntry(worktreePath, rel, agentCompletion),
            worktreeRoot,
            { waiveSymlinks: allowSymlinks },
          )))
      ) {
        waived = 'disposable-output';
      } else if (
        allowSymlinks &&
        (status === '!!' || status === '??') &&
        (await isSymlinkEntry(
          worktreePath,
          entry,
          agentCompletion,
          status === '??' ? sourceRepoPath : undefined,
        ))
      ) {
        waived = 'symlink';
      }
      if (waived === null) return true;
      if (agentCompletion) continue;
      // A waiver authorizes `git worktree remove --force` plus a branch
      // delete, and it destroys the very state that authorized it — so name
      // the entry while it can still be read. Stays at `debug` for the
      // reason the sweep's own breadcrumb records: `info` on every CLI start
      // that has any dirty worktree is log noise.
      debugLogger.debug(
        `worktreeHasWork: waiving ${status} ${entry} (${waived}) at ${worktreePath}`,
      );
    }
    if (await hasNonBuildEntries(worktreePath, buildCandidates, mode, env)) {
      return true;
    }
    if (agentWaivers) {
      debugLogger.debug(
        `hasAgentWorktreeChanges: waiving ${agentWaivers} entries at ${worktreePath}`,
      );
    }
    return false;
  } catch (error) {
    debugLogger.debug(
      `worktreeHasWork: status probe at ${worktreePath} failed, treating as work: ${error}`,
    );
    return true;
  }
}

/**
 * A symlink holds no data in this checkout: `worktree.symlinkDirectories`
 * links e.g. `node_modules` from the main repo, and git lists such a link as
 * an untracked file when the ignore rule is directory-only
 * (`node_modules/`) or as an ignored one when the rule is bare (`.turbo`).
 * Removing the worktree unlinks it and never touches the target.
 *
 * A *nested* configured value (`tools/cache`) is reported differently:
 * `symlinkConfiguredDirectories` has to `fs.mkdir` the untracked parent
 * because `git worktree add` does not create it, and nothing writes an
 * exclude rule for linked paths, so git collapses the whole subtree to a
 * single `?? tools/` or `!! tools/` entry that never names the link.
 * At agent completion, follow intermediate directories
 * created for deeper links (`vendor/deps/shared`). The reaper checks only
 * immediate children. Empty directories and read errors always count as work.
 *
 * An untracked link can itself be an agent deliverable. At completion,
 * require it to point back to the corresponding path in the source repo.
 */
export async function isSymlinkEntry(
  worktreePath: string,
  entry: string,
  recursive = false,
  sourceRepoPath?: string,
): Promise<boolean> {
  if (entry.startsWith('"')) return false;
  const absolute = path.join(worktreePath, entry.replace(/\/$/, ''));
  try {
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) {
      if (!sourceRepoPath) return true;
      return (
        (await fs.realpath(absolute)) ===
        (await fs.realpath(path.join(sourceRepoPath, entry)))
      );
    }
    if (!stats.isDirectory()) return false;
    const children = await fs.readdir(absolute, { withFileTypes: true });
    for (const child of children) {
      if (child.name.includes('\uFFFD')) return false;
      if (child.isSymbolicLink() && !sourceRepoPath) continue;
      if (
        !recursive ||
        (!child.isDirectory() && !child.isSymbolicLink()) ||
        !(await isSymlinkEntry(
          absolute,
          child.name,
          true,
          sourceRepoPath && path.join(sourceRepoPath, entry),
        ))
      ) {
        return false;
      }
    }
    return children.length > 0;
  } catch {
    return false;
  }
}
