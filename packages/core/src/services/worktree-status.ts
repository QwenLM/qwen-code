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
import { gitEnv, runGitCapture } from '../utils/git-branches.js';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';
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

/** Root-level staged marker siblings (`.qwen-session.<hex>.tmp`), matching
 * the anchored info/exclude rule. */
export const WORKTREE_SESSION_TMP_PATTERN = new RegExp(
  `^${WORKTREE_SESSION_FILE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[^/]*\\.tmp$`,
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

// Both **/dist/** and *.csv can produce a file-level ignored record. Ask Git
// for the winning rule in one batch before waiving nested build output.
async function matchesBuildIgnoreRules(
  worktreePath: string,
  entries: string[],
): Promise<boolean> {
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
      env: agentWorktreeGitEnv(),
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const [{ stdout, stderr }] = await Promise.all([
    check,
    pipeline([`${entries.join('\0')}\0`], check.child.stdin!),
  ]);
  // -v -z emits source, line, pattern and pathname for each match.
  const fields = stdout.split('\0');
  if (stderr.trim() || fields.length !== entries.length * 4 + 1) return false;
  return entries.every((entry, i) => {
    const pattern = fields[i * 4 + 2];
    if (fields[i * 4 + 3] !== entry || pattern.startsWith('!')) return false;
    const rule = pattern.startsWith('/') ? pattern : `/${pattern}`;
    // A package-local .gitignore can have the same pattern, and Git can
    // collapse a whole directory (dist/app.js/) under a file glob.
    if (
      rule === '/dist/*.js' ||
      rule === '/dist/*.ts' ||
      rule === '/coverage/*.json'
    ) {
      return (
        !entry.endsWith('/') &&
        path.posix.dirname(entry) === `.${path.posix.dirname(rule)}`
      );
    }
    // Strip only whole wildcard components. A rule like coverage/*.csv
    // selects reports, even when the directory also holds build output.
    const directoryRule = rule.replace(/(?:\/\*{1,2})+$/, '/');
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
        entry.includes(`${dir}/`) &&
        (directoryRule.endsWith(`${dir}/`) ||
          (rule.endsWith(dir) && !entry.endsWith(dir))),
    );
  });
}

export async function hasWorktreeStatusChanges(
  worktreePath: string,
  mode: 'agent-completion' | 'reaper',
  worktreeRoot?: string,
): Promise<boolean> {
  try {
    await fs.access(path.join(worktreePath, '.git'));
    const agentCompletion = mode === 'agent-completion';
    const args = [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignored=matching',
    ];
    const { stdout, stderr } = agentCompletion
      ? await execFileAsync('git', [...args, '-z'], {
          cwd: worktreePath,
          env: agentWorktreeGitEnv(),
          timeout: 30_000,
          maxBuffer: 10 * 1024 * 1024,
        })
      : await runGitCapture(worktreePath, args);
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
    if (agentCompletion && stdout.includes('\uFFFD')) return true;
    const buildCandidates: string[] = [];
    let agentWaivers = 0;
    for (const line of stdout.split(agentCompletion ? '\0' : '\n')) {
      if (line.length === 0) continue;
      const entry = line.slice(3);
      const status = line.slice(0, 2);
      const sessionMarker =
        (status === '!!' || status === '??') &&
        (entry === WORKTREE_SESSION_FILE ||
          WORKTREE_SESSION_TMP_PATTERN.test(entry));
      if (agentCompletion) {
        // A fresh agent's untracked output can itself be a symlink.
        if (status !== '!!' && !sessionMarker) return true;
        agentWaivers++;
        // Check contents in bulk, before any per-file filesystem probes.
        const relative = `/${entry.replace(/\/$/, '')}`;
        if (disposableDirs.some((dir) => relative.includes(`${dir}/`))) {
          // A leading colon would otherwise introduce pathspec magic.
          buildCandidates.push(`./${entry}`);
          continue;
        }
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
          )))
      ) {
        waived = 'disposable-output';
      } else if (
        (status === '!!' || status === '??') &&
        (await isSymlinkEntry(worktreePath, entry, agentCompletion))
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
    if (
      buildCandidates.length &&
      !(await matchesBuildIgnoreRules(worktreePath, buildCandidates))
    ) {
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
 * For ignored output at agent completion, follow intermediate directories
 * created for deeper links (`vendor/deps/shared`). The reaper checks only
 * immediate children. Empty directories and read errors always count as work.
 *
 * Quoted (special-character) paths are not resolved and count as work.
 */
export async function isSymlinkEntry(
  worktreePath: string,
  entry: string,
  recursive = false,
): Promise<boolean> {
  if (entry.startsWith('"')) return false;
  const absolute = path.join(worktreePath, entry.replace(/\/$/, ''));
  try {
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) return true;
    if (!stats.isDirectory()) return false;
    const children = await fs.readdir(absolute, { withFileTypes: true });
    for (const child of children) {
      if (child.name.includes('\uFFFD')) return false;
      if (child.isSymbolicLink()) continue;
      if (
        !recursive ||
        !child.isDirectory() ||
        !(await isSymlinkEntry(absolute, child.name, true))
      ) {
        return false;
      }
    }
    return children.length > 0;
  } catch {
    return false;
  }
}
