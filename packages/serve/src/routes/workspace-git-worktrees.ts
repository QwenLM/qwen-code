/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type { Application, RequestHandler, Response } from 'express';
import {
  GitWorktreeService,
  isStandbyWorktreeName,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import {
  commitIsReachable,
  dryRunGitWorktreePrune,
  listGitWorktrees,
  lockGitWorktree,
  pruneGitWorktrees,
  realpathOnDiskOrSelfAsync,
  realpathOrSelfAsync,
  removeGitWorktree,
  unlockGitWorktree,
  worktreeAdminHoldsModules,
  worktreeHoldsSubmodules,
  type NestedRepositoryAnswer,
  type GitWorktreeEntry,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  readWorktreeSessionStrict,
  type StrictWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { isValidSessionId } from '../support/config/session-id.js';
import type { SendBridgeError } from '../server/error-response.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { safeBody } from '../server/request-helpers.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  resolveContainedWorktreeRoot,
  tryReadRuntimeWorktreeRoot,
} from '../server/worktree-root.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { registerWorktreePreview } from './workspace-worktree-preview.js';
import {
  gitErrorText,
  redactGitMessage,
  sendGitError,
} from './workspace-git-branches.js';
import {
  resolveWorktreesOwnership,
  type WorktreeOwnershipInfo,
} from './workspace-git-worktrees-ownership.js';
import {
  registerWorkspaceGitWorktreeStatusesRoute,
  worktreeStatusWireFields,
} from './workspace-git-worktrees-status-batch.js';
import {
  detectWorktreeArtifactMarkers,
  type WorktreeArtifactMarkers,
} from './workspace-git-worktrees-artifacts.js';
import { registerWorkspaceGitWorktreeArtifactReleaseRoutes } from './workspace-git-worktrees-artifact-release.js';

/**
 * The reason written on the locks that shield other stale registrations for
 * the duration of a prune. Recognisable, because a crash between the lock and
 * the unlock leaves it on screen.
 */
export const PRUNE_GUARD_REASON =
  'qwen-code: held while pruning another worktree';

/**
 * A shield lock this route left behind, which is not a user's lock.
 *
 * It only exists when a removal died between taking the lock and releasing
 * it, and git will neither prune nor force past it, so the entry it sits on
 * would be stuck. Recognising it is what makes that recoverable.
 */
function isOwnGuardLock(entry: GitWorktreeEntry): boolean {
  return entry.locked === PRUNE_GUARD_REASON;
}

/**
 * One prune fallback at a time per repository.
 *
 * The shield is a lock with a fixed reason, so a second overlapping removal
 * would read a live shield as litter left by a dead one and release it — and
 * the dry run that proves the shield is a separate process from the prune it
 * authorises. Serialising within the daemon removes both windows for the case
 * that can actually happen here; two daemons on one repository still race.
 */
const pruneTurns = new Map<string, Promise<unknown>>();

/** How many repositories have a prune turn outstanding. For tests. */
export function pruneTurnsHeld(): number {
  return pruneTurns.size;
}

function takePruneTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
  // Chained onto `settled`, never onto `queued`: a turn that threw — a prune
  // the dry run refused to authorise is the ordinary way one does — must not
  // take the removals waiting behind it with it.
  const queued = (pruneTurns.get(repo) ?? Promise.resolve()).then(work);
  const settled = queued.catch(() => {});
  pruneTurns.set(repo, settled);
  // Dropped once nothing is waiting behind it: a daemon that outlives many
  // repositories should not keep a row per repository it ever touched.
  void settled.then(() => {
    if (pruneTurns.get(repo) === settled) pruneTurns.delete(repo);
  });
  return queued;
}

/**
 * Whether two paths agree as git recorded them.
 *
 * For comparing one git-recorded path against another, where git's own
 * spelling is what has to match on both sides. Deciding whether a path the
 * daemon holds is the same place as one git listed uses
 * `realpathOnDiskOrSelfAsync` (see `workspace-git-worktrees-ownership.ts`):
 * those two can be different spellings of one directory, and every gate
 * that exists to stop a removal has to see through that.
 */
async function samePath(a: string, b: string): Promise<boolean> {
  const [ra, rb] = await Promise.all([
    realpathOrSelfAsync(a),
    realpathOrSelfAsync(b),
  ]);
  return ra === rb;
}

/**
 * Whether git would find anything at this path to validate.
 *
 * `lstat` rather than `existsSync`, which follows symlinks and so calls a
 * dangling one gone while git, finding the link itself, fails validating
 * `<path>/.git` against it. Any other `lstat` failure counts as nothing
 * found, because this answers what git's removal will do and the daemon not
 * being able to look does not stop git.
 */
async function pathIsAbsent(target: string): Promise<boolean> {
  try {
    await fsPromises.lstat(target);
    return false;
  } catch {
    return true;
  }
}

/**
 * Whether anything is still at this path — the question the user is answered
 * with, so it errs the other way from {@link pathIsAbsent}.
 *
 * Only `ENOENT` and `ENOTDIR` say the path is really gone. Every other
 * failure means the daemon could not look, and reporting "the directory went"
 * on the strength of not being able to see it is how a whole checkout
 * survives a removal in silence.
 */
async function somethingRemainsAt(target: string): Promise<boolean> {
  try {
    await fsPromises.lstat(target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Whether this worktree still has a checkout of its own to read.
 *
 * Asking about one that does not is worse than not asking:
 * `getGitWorkingTreeStatus` resolves the repository by walking *up* from the
 * path it is given, so a broken entry under `<repo>/.qwen/worktrees/` gets
 * answered with the **main** worktree's branch and counters, attributed to the
 * worktree the caller asked about.
 *
 * git reaches a linked worktree through a `<path>/.git` *gitfile*, so that is
 * the test: a missing one means the checkout is gone (which git's own
 * `prunable` mark does not always say — a *locked* worktree never gets it),
 * and a `.git` directory there is a repository someone created in its place,
 * whose branch would misattribute just as badly. Only the main worktree
 * legitimately has a directory.
 *
 * It screens the shape, not the pairing: a gitfile belonging to a *different*
 * repository passes, and that repository's branch and counters are then
 * reported under this entry — and reused for the dirty refusal, so the user
 * can be told this worktree has changes that in fact live in the other one.
 * Doing better means repeating git's own back-pointer validation, or another
 * git process per probe. git applies that validation itself and refuses every
 * removal of such an entry at every force level, so what is at stake is a
 * wrong answer and a wrong refusal, never a deletion.
 */
async function isReadableCheckout(entry: GitWorktreeEntry): Promise<boolean> {
  try {
    return (
      (await fsPromises.stat(path.join(entry.path, '.git'))).isFile() ||
      entry.isMain
    );
  } catch {
    return false;
  }
}

/**
 * Whether {@link isReadableCheckout} said no because the daemon could not
 * look, rather than because there is nothing of ours there.
 *
 * The two are worlds apart for a refusal: a worktree git has lost holds no
 * uncommitted work to warn about, while one behind an unreadable parent may
 * hold plenty — and saying nothing about it is the same as saying there is
 * none.
 */
async function checkoutIsUnseeable(entry: GitWorktreeEntry): Promise<boolean> {
  try {
    await fsPromises.stat(path.join(entry.path, '.git'));
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Whether a `path.relative` answer stays at or below where it started.
 *
 * Asked of the first segment, not the string: `..data` — a directory whose
 * own name begins with two dots — is inside, while a prefix test calls it
 * the parent and lets whatever lives there out of the gate that exists to
 * protect it. Segments are split on this platform's separator only: a
 * backslash is an ordinary character in a POSIX name, so `..\data` there is
 * one child directory, not the parent and then `data`.
 */
function staysInside(relative: string): boolean {
  if (path.isAbsolute(relative)) return false;
  return relative.split(path.sep)[0] !== '..';
}

async function managedSlug(
  entry: GitWorktreeEntry,
  managedDir: string | undefined,
): Promise<string | undefined> {
  if (!managedDir) return undefined;
  const [realManagedDir, realEntryPath] = await Promise.all([
    realpathOnDiskOrSelfAsync(managedDir),
    realpathOnDiskOrSelfAsync(entry.path),
  ]);
  const relative = path.relative(realManagedDir, realEntryPath);
  return relative && staysInside(relative)
    ? relative.split(path.sep)[0]
    : undefined;
}

async function toWire(
  entry: GitWorktreeEntry,
  runtime: WorkspaceRuntime,
  ownership: WorktreeOwnershipInfo,
  artifacts?: WorktreeArtifactMarkers,
): Promise<Record<string, unknown>> {
  const [locked, prunable] = await Promise.all([
    // `git worktree lock --reason` text: written by anyone who can run git in
    // this repository, unbounded, and free to quote absolute paths. It goes to
    // a browser, so it is redacted and bounded like any other git prose.
    entry.locked !== undefined
      ? redactGitMessage(entry.locked, runtime.workspaceCwd)
      : Promise.resolve(undefined),
    entry.prunable !== undefined
      ? // git's own sentence, so bounded and redacted like the lock reason
        // beside it rather than passed through because today's wordings
        // happen to be short and path-free.
        redactGitMessage(entry.prunable, runtime.workspaceCwd).then((msg) =>
          msg.slice(0, 512),
        )
      : Promise.resolve(undefined),
  ]);
  return {
    path: entry.path,
    head: entry.head,
    branch: entry.branch,
    detached: entry.detached,
    bare: entry.bare,
    ...(locked !== undefined ? { locked } : {}),
    ...(prunable !== undefined ? { prunable } : {}),
    isMain: entry.isMain,
    isWorkspace: ownership.isWorkspace,
    ...(ownership.ownerWorkspaceCwd !== undefined
      ? { ownerWorkspaceCwd: ownership.ownerWorkspaceCwd }
      : {}),
    sessionSummary: ownership.sessionSummary,
    ...(ownership.slug ? { slug: ownership.slug } : {}),
    ...(artifacts !== undefined
      ? {
          hasNodeModules: artifacts.hasNodeModules,
          hasDist: artifacts.hasDist,
        }
      : {}),
  };
}

function sendError(
  res: Response,
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
): void {
  res.status(status).json({ error, code, ...extra });
}

/** The session list's transcript file name, less the `.jsonl`. */
const SIDECAR_SESSION_ID = /^[0-9a-fA-F-]{32,36}$/;

/**
 * A sidecar read in full that parses, but not as a record.
 *
 * Only that: a file that does not parse is also what a read sees between an
 * in-place rewrite's truncate and its write — for as long as the writer
 * stalls there, however many times it is asked — and no prefix of a record
 * parses. That rests on every sidecar writer either going through
 * `writeWorktreeSession`, which renames a new file into place or, where it
 * cannot, truncates before it writes, or moving a whole file into place by
 * rename (archive, unarchive, a session's storage moving — the one of these
 * that falls back to a copy across devices, and the copy truncates first). A
 * tool that overwrote the bytes in place without truncating could splice two
 * records into something else.
 *
 * The reason is core's own words; one it rewords stops matching and falls
 * through to "could not tell", which only ever holds a removal.
 */
function isNoRecord(read: StrictWorktreeSession): boolean {
  return read.state === 'invalid' && read.reason === 'invalid sidecar contents';
}

/**
 * Live sessions whose checkout is this worktree, counted across every
 * registered runtime rather than only the selected one.
 *
 * This is the one place the route reads outside the runtime it resolved, and
 * it is deliberate: a worktree of this repository can host a session that
 * belongs to a *different* registered workspace, and deleting the directory
 * out from under it is exactly the harm the refusal exists to prevent. The
 * selected runtime still decides everything else, and still owns the git
 * invocation.
 *
 * `listManaged` rather than `listAll`, because a workspace that is draining,
 * blocked, or mid-replacement still holds a live bridge with live sessions,
 * and those are the sessions a removal would strand. Ids key the set so the
 * number the user is shown counts each session once.
 */
async function countLiveSessionsIn(
  registry: WorkspaceRegistry,
  worktreePath: string,
  consume?: () => boolean,
): Promise<{ sessions: number; unknown: number }> {
  const target = await realpathOnDiskOrSelfAsync(worktreePath);
  // Sessions usually carry the very path git listed, so compare the strings
  // before spending a `realpath` syscall on each one.
  const names = async (candidate: string): Promise<boolean> =>
    candidate === worktreePath ||
    (await realpathOnDiskOrSelfAsync(candidate)) === target;
  const sessionIds = new Set<string>();
  const unknownIds = new Set<string>();
  for (const runtime of registry.listManaged()) {
    if (consume && !consume()) return { sessions: sessionIds.size, unknown: 1 };
    let sessions: SessionService | undefined;
    for (const session of runtime.bridge.listWorkspaceSessions(
      runtime.workspaceCwd,
    )) {
      if (consume && !consume())
        return { sessions: sessionIds.size, unknown: 1 };
      if (
        session.worktree !== undefined &&
        (await names(session.worktree.path))
      ) {
        sessionIds.add(session.sessionId);
        continue;
      }
      // A session that moved into a worktree after it started —
      // `enter_worktree` — is recorded in that session's worktree sidecar,
      // not in the bridge's summary of it. The tab reads the sidecar to put
      // the session's chip on this row; a gate that did not would show the
      // session here and then delete its checkout on the first click. Only
      // sessions the bridge says are running get this far, so a sidecar can
      // only add a session that is live, never invent one. The id check
      // keeps a session id from naming a file outside the chats directory,
      // and admits every id the session list reads a transcript — and so a
      // chip — for.
      if (
        !isValidSessionId(session.sessionId) &&
        !SIDECAR_SESSION_ID.test(session.sessionId)
      ) {
        continue;
      }
      sessions ??= createWorkspaceRuntimeSessionService(runtime);
      // The strict reader: it never follows a link and never waits on a
      // FIFO, so a planted sidecar can neither point this elsewhere nor hold
      // the request (and the thread pool) open.
      const sidecar = sessions.getWorktreeSessionPathForArchiveState(
        session.sessionId,
        'active',
      );
      let recorded = await readWorktreeSessionStrict(sidecar);
      // Writers replace the file by rename (or, where they cannot, truncate
      // and rewrite it) and clear it by unlink or by renaming it away. A read
      // that overlaps a rename or an unlink finds the file gone or replaced
      // under it — or, from an lstat that caught the old inode with no links
      // left, an unsafe file type. Those answers are about the moment, not
      // the record, so any unreadable answer is asked again before it is
      // allowed to hold a removal anywhere.
      let heldNoRecord = isNoRecord(recorded);
      for (let retry = 0; retry < 2 && recorded.state === 'invalid'; retry++) {
        recorded = await readWorktreeSessionStrict(sidecar);
        heldNoRecord &&= isNoRecord(recorded);
      }
      // A file that parses and holds no record names no worktree, which is
      // also what the session list makes of it: it puts no chip anywhere.
      if (heldNoRecord) continue;
      // A record that is there but cannot be read might name this worktree:
      // could not look is not nothing there, so it holds the removal as its
      // own warning rather than as a session claimed to be running here.
      if (recorded.state === 'invalid') {
        unknownIds.add(session.sessionId);
        continue;
      }
      // Superseded or not: a worktree reset that could not stop the old
      // session leaves it live inside the checkout, and the tab still shows
      // its chip on this row.
      if (
        recorded.state === 'valid' &&
        (await names(recorded.session.worktreePath))
      ) {
        sessionIds.add(session.sessionId);
      }
    }
  }
  for (const id of sessionIds) unknownIds.delete(id);
  return { sessions: sessionIds.size, unknown: unknownIds.size };
}

async function findWorktree(
  runtime: WorkspaceRuntime,
  target: unknown,
): Promise<GitWorktreeEntry | null | undefined> {
  if (typeof target !== 'string' || !target) return undefined;
  const entries = await listGitWorktrees(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  return entries.find((entry) => entry.path === target) ?? null;
}

/**
 * What two removals have to agree on to be serialised against each other.
 *
 * Not the workspace: two registered workspaces can be two checkouts of one
 * repository, and a prune in either reaches the same registrations. git lists
 * the main worktree first and it is the same entry from anywhere inside, so
 * it names the repository without another git process.
 */
async function repositoryKey(runtime: WorkspaceRuntime): Promise<string> {
  const entries = await listGitWorktrees(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  return realpathOrSelfAsync(entries[0]?.path ?? runtime.workspaceCwd);
}

/**
 * Workspace-scoped: every route resolves inside the selected runtime and
 * lists, inspects, or removes worktrees of that workspace's repository only.
 * The single exception is the removal refusal, which counts live sessions
 * across every registered workspace's live bridge — see
 * {@link countLiveSessionsIn}.
 */
export function registerWorkspaceQualifiedGitWorktreeRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  registerWorktreePreview(app, deps.workspaceRegistry, countLiveSessionsIn);
  const strictMutation = deps.mutate({ strict: true });
  app.get('/workspaces/:workspace/git/worktrees', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/worktrees';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
      return;
    }
    try {
      applyReadHeaders(res);
      const entries = await listGitWorktrees(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
      ).catch(() => null);
      if (!entries) {
        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          available: false,
          worktrees: [],
        });
        return;
      }
      const ownershipByPath = await resolveWorktreesOwnership({
        entries,
        currentRuntime: runtime,
        workspaceRegistry: deps.workspaceRegistry,
      });
      const worktrees = (
        await Promise.all(
          entries.map(async (entry) => {
            if (
              !entry.isMain &&
              isStandbyWorktreeName(path.basename(entry.path))
            ) {
              return null;
            }
            const ownership = ownershipByPath.get(entry.path) ?? {
              isWorkspace: false,
              sessionSummary: {
                totalCount: 0,
                activeCount: 0,
                archivedCount: 0,
                runningCount: 0,
              },
            };
            const artifacts =
              !entry.isMain && !entry.bare && entry.prunable === undefined
                ? await detectWorktreeArtifactMarkers(entry.path)
                : undefined;
            const wire = await toWire(entry, runtime, ownership, artifacts);
            const slug = wire['slug'];
            return typeof slug === 'string' && isStandbyWorktreeName(slug)
              ? null
              : wire;
          }),
        )
      ).filter((entry): entry is Record<string, unknown> => entry !== null);
      // Listing a repository takes as long as git takes, and the workspace
      // can be replaced meanwhile. Answering then would describe a
      // repository this connection no longer owns.
      runtime.generationGuard?.assertOpen();
      res.status(200).json({
        v: 1,
        workspaceCwd: runtime.workspaceCwd,
        available: true,
        worktrees,
      });
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      await sendGitError(
        res,
        err,
        route,
        deps.sendBridgeError,
        runtime.workspaceCwd,
      );
    }
  });

  app.get('/workspaces/:workspace/git/worktrees/status', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/worktrees/status';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
      return;
    }
    try {
      applyReadHeaders(res);
      const entry = await findWorktree(runtime, req.query['path']);
      if (entry === undefined) {
        sendError(res, 400, 'invalid_path', 'path query parameter is required');
        return;
      }
      if (entry === null) {
        sendError(
          res,
          404,
          'worktree_not_found',
          'No worktree of this repository has that path',
        );
        return;
      }
      // A broken worktree has no state of its own to report, and probing for
      // it would answer about the main worktree instead — see
      // {@link isReadableCheckout}.
      const status = (await isReadableCheckout(entry))
        ? await getGitWorkingTreeStatus(entry.path, {
            env: runtime.env.effectiveEnv,
            lightweight: true,
          })
        : null;
      runtime.generationGuard?.assertOpen();
      res
        .status(200)
        .json(
          status
            ? { v: 1, ...worktreeStatusWireFields(entry.path, status) }
            : { v: 1, path: entry.path, available: false },
        );
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      // git's stderr names absolute host paths; the destructive route has
      // always redacted it and these two read routes reach the same git.
      await sendGitError(
        res,
        err,
        route,
        deps.sendBridgeError,
        runtime.workspaceCwd,
      );
    }
  });

  registerWorkspaceGitWorktreeStatusesRoute(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    isReadableCheckout,
  });

  registerWorkspaceGitWorktreeArtifactReleaseRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutationMiddleware: strictMutation,
    countLiveSessionsIn,
    withRepositoryTurn: <T>(
      runtime: WorkspaceRuntime,
      work: () => Promise<T>,
    ) => repositoryKey(runtime).then((key) => takePruneTurn(key, work)),
  });

  app.post(
    '/workspaces/:workspace/git/worktrees/remove',
    strictMutation,
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/worktrees/remove';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const failWithGitError = async (err: unknown): Promise<void> => {
        if (sendGenerationClosedError(res, err)) return;
        await sendGitError(
          res,
          err,
          route,
          deps.sendBridgeError,
          runtime.workspaceCwd,
        );
      };
      const body = safeBody(req);
      const force = body['force'] === true;
      let entry: GitWorktreeEntry;
      try {
        const foundEntry = await findWorktree(runtime, body['path']);
        if (foundEntry === undefined) {
          sendError(res, 400, 'invalid_path', 'path is required');
          return;
        }
        if (foundEntry === null) {
          sendError(
            res,
            404,
            'worktree_not_found',
            'No worktree of this repository has that path',
          );
          return;
        }
        entry = foundEntry;
      } catch (err) {
        await failWithGitError(err);
        return;
      }
      // A shield lock this route left behind is not a user's lock, and git
      // refuses a locked worktree at every force level while prune skips it.
      // Releasing it is the only way back, so it happens whether or not the
      // request forces — and the mark it suppressed is re-read, because the
      // fallback that clears such an entry is keyed on it.
      //
      // Inside the repository's turn: a release that ran outside one would
      // take a shield another removal is relying on right now, and widen its
      // prune to the bystander that shield is protecting.
      //
      // Keyed lazily: the key costs a listing of its own, and the two paths
      // that serialise are the rare ones. Its failure is a git failure like
      // any other on this route, so it goes out redacted rather than as
      // whatever the framework makes of an unhandled rejection.
      let repoTurnKeyOnce: Promise<string> | undefined;
      const repoTurnKey = (): Promise<string> =>
        (repoTurnKeyOnce ??= repositoryKey(runtime));
      const requestedIdentity = {
        path: entry.path,
        head: entry.head,
        branch: entry.branch,
        detached: entry.detached,
        bare: entry.bare,
        isMain: entry.isMain,
      };
      let prunable = entry.prunable;
      // `bare` is redundancy, not a second way in: git prints the bare
      // entry first, which is what makes it main. Cheap to keep on a
      // destructive path, so no test pins it on its own.
      if (entry.isMain || entry.bare) {
        sendError(
          res,
          409,
          'worktree_is_main',
          'The main worktree cannot be removed',
        );
        return;
      }
      // At or under: a workspace rooted in a subdirectory of this worktree
      // goes with it just as surely as one rooted at its top, and this is the
      // gate that exists to stop that.
      const realEntryPath = await realpathOnDiskOrSelfAsync(entry.path);
      let blockingWorkspace:
        | ReturnType<WorkspaceRegistry['listAllEntries']>[number]
        | undefined;
      for (const registered of deps.workspaceRegistry.listAllEntries()) {
        const relative = path.relative(
          realEntryPath,
          await realpathOnDiskOrSelfAsync(registered.workspaceCwd),
        );
        if (relative === '' || staysInside(relative)) {
          blockingWorkspace = registered;
          break;
        }
      }
      if (blockingWorkspace) {
        sendError(
          res,
          409,
          'worktree_is_workspace',
          'A registered workspace lives here and cannot be removed from this tab',
          // Named, because the blocking workspace may be rooted below the
          // worktree the request asked about, and then it is not something
          // the caller can work back to from what it sent.
          { workspaceCwd: blockingWorkspace.workspaceCwd },
        );
        return;
      }
      const stillRegistered = async (): Promise<boolean> =>
        (
          await listGitWorktrees(runtime.workspaceCwd, runtime.env.effectiveEnv)
        ).some((left) => left.path === entry.path);
      const revalidateQueuedTarget = async (): Promise<boolean> => {
        runtime.generationGuard?.assertOpen();
        let refreshed = await findWorktree(runtime, requestedIdentity.path);
        runtime.generationGuard?.assertOpen();
        if (refreshed === undefined) {
          sendError(res, 400, 'invalid_path', 'path is required');
          return false;
        }
        if (refreshed === null) {
          sendError(
            res,
            404,
            'worktree_not_found',
            'No worktree of this repository has that path',
          );
          return false;
        }
        if (isOwnGuardLock(refreshed)) {
          await unlockGitWorktree(
            runtime.workspaceCwd,
            refreshed.path,
            runtime.env.effectiveEnv,
          ).catch(() => {});
          runtime.generationGuard?.assertOpen();
          refreshed = await findWorktree(runtime, requestedIdentity.path);
          runtime.generationGuard?.assertOpen();
          if (refreshed === null || refreshed === undefined) {
            sendError(
              res,
              409,
              'worktree_changed',
              'The worktree registration changed while removal was queued',
            );
            return false;
          }
        }
        if (refreshed.isMain || refreshed.bare) {
          sendError(
            res,
            409,
            'worktree_is_main',
            'The main worktree cannot be removed',
          );
          return false;
        }
        if (
          refreshed.head !== requestedIdentity.head ||
          refreshed.branch !== requestedIdentity.branch ||
          refreshed.detached !== requestedIdentity.detached ||
          refreshed.bare !== requestedIdentity.bare ||
          refreshed.isMain !== requestedIdentity.isMain
        ) {
          sendError(
            res,
            409,
            'worktree_changed',
            'The worktree registration changed while removal was queued',
          );
          return false;
        }
        const realEntryPath = await realpathOnDiskOrSelfAsync(
          requestedIdentity.path,
        );
        runtime.generationGuard?.assertOpen();
        let blockingWorkspace:
          | ReturnType<WorkspaceRegistry['listAllEntries']>[number]
          | undefined;
        for (const registered of deps.workspaceRegistry.listAllEntries()) {
          const registeredPath = await realpathOnDiskOrSelfAsync(
            registered.workspaceCwd,
          );
          const relative = path.relative(realEntryPath, registeredPath);
          if (relative === '' || staysInside(relative)) {
            blockingWorkspace = registered;
            break;
          }
        }
        runtime.generationGuard?.assertOpen();
        if (blockingWorkspace) {
          sendError(
            res,
            409,
            'worktree_is_workspace',
            'A registered workspace lives here and cannot be removed from this tab',
            { workspaceCwd: blockingWorkspace.workspaceCwd },
          );
          return false;
        }
        const queuedSessions = await countLiveSessionsIn(
          deps.workspaceRegistry,
          requestedIdentity.path,
        );
        runtime.generationGuard?.assertOpen();
        const queuedInUse =
          queuedSessions.sessions > 0 || queuedSessions.unknown > 0;
        if (queuedInUse) {
          sendError(
            res,
            409,
            'worktree_in_use',
            queuedSessions.sessions > 0
              ? 'Sessions are still running in this worktree'
              : 'Could not tell whether a running session is in this worktree',
            {
              sessions: queuedSessions.sessions,
              ...(queuedSessions.unknown > 0
                ? { sessionsUnknown: queuedSessions.unknown }
                : {}),
            },
          );
          return false;
        }
        entry = refreshed;
        prunable = refreshed.prunable;
        return true;
      };
      try {
        // A live session is a hard protection, not a refusal the second click
        // overrides: taking the checkout out from under a running session
        // strands it, so this gate answers at every force level. It reads
        // every registered workspace's bridge because the session holding
        // this worktree may belong to a sibling workspace — the one case the
        // tab's own session list cannot see.
        const liveSessions = await countLiveSessionsIn(
          deps.workspaceRegistry,
          entry.path,
        );
        const inUse = liveSessions.sessions > 0 || liveSessions.unknown > 0;
        const inUseMessage =
          liveSessions.sessions > 0
            ? 'Sessions are still running in this worktree'
            : 'Could not tell whether a running session is in this worktree';
        const inUseExtra = {
          sessions: liveSessions.sessions,
          ...(liveSessions.unknown > 0
            ? { sessionsUnknown: liveSessions.unknown }
            : {}),
        };
        if (force && inUse) {
          sendError(res, 409, 'worktree_in_use', inUseMessage, inUseExtra);
          return;
        }
        // Everything the second click would discard is gathered before any of
        // it is reported. Whichever refusal wins, the user answers it once
        // and `force` then overrides the rest at once — so a lock reported on
        // its own would hide the uncommitted work behind a sentence that
        // never mentions it.
        if (!force) {
          // A worktree git can no longer reach has no uncommitted work of
          // its own to protect — usually the directory is gone entirely, and
          // where it survives without its gitfile git has stopped treating
          // its contents as a checkout. Asking anyway would answer about the
          // main worktree (see {@link isReadableCheckout}) and refuse this
          // removal over changes that live somewhere else.
          let changes = 0;
          let statusUnknown = false;
          let operation: string | undefined;
          const readableCheckout = await isReadableCheckout(entry);
          if (readableCheckout) {
            // `countHiddenUntracked`, because a repository that sets
            // `status.showUntrackedFiles = no` hides those files from git's
            // own safety check as well, and this gate is what is left.
            const status = await getGitWorkingTreeStatus(entry.path, {
              countHiddenUntracked: true,
              env: runtime.env.effectiveEnv,
            });
            if (!status) statusUnknown = true;
            else {
              changes =
                status.staged +
                status.unstaged +
                status.untracked +
                status.conflicted;
              // A halted rebase, merge, cherry-pick, revert or bisect can
              // leave every counter at zero and still be work: its state
              // lives in the admin directory the removal deletes.
              operation = status.operation;
            }
          } else if (await checkoutIsUnseeable(entry)) {
            statusUnknown = true;
          }
          // A detached worktree is the only thing pointing at its own HEAD.
          // Its commits are not "uncommitted work" and no counter sees them,
          // yet nothing keeps them once the entry goes — which is the one
          // loss here that no amount of looking on disk can undo.
          let unmergedHead: string | undefined;
          if (entry.detached && entry.head) {
            const reachable = await commitIsReachable(
              runtime.workspaceCwd,
              entry.head,
              runtime.env.effectiveEnv,
            ).catch(() => false);
            if (!reachable) unmergedHead = entry.head;
          }
          // What a refusal about something else still has to mention. Not
          // knowing counts too: "could not be checked" is a warning, and
          // returning it on its own here would hide a live session behind it.
          const alsoDiscards = {
            ...(statusUnknown
              ? { statusUnknown: true }
              : changes > 0
                ? { changes }
                : {}),
            ...(operation ? { operation } : {}),
            ...(unmergedHead ? { unmergedHead } : {}),
          };
          // A nested repository goes with the removal whether or not there
          // is a checkout left to ask, and the shape with none is the one
          // git leaves unguarded: it refuses a removal whose
          // `<admin>/<id>/modules` exists only while the checkout is still
          // there, and deletes that directory without a word once it is not.
          // So the admin side is asked first — it is the side the repository
          // is on, and the only one left to ask when the checkout is gone —
          // and `git submodule status` after it, for a submodule that keeps
          // its repository inside its own working directory instead.
          // A probe that fails has not found nothing: a timeout, a corrupt
          // index, a directory it may not read all leave the question open,
          // and a removal on the far side of an open question is exactly the
          // one that deletes a repository nobody named.
          const probe = (
            look: () => Promise<NestedRepositoryAnswer>,
          ): Promise<NestedRepositoryAnswer> =>
            look().catch(() => 'unknown' as const);
          const adminSide = await probe(() =>
            worktreeAdminHoldsModules(
              runtime.workspaceCwd,
              entry.path,
              runtime.env.effectiveEnv,
            ),
          );
          const checkoutSide =
            adminSide === 'present' || !readableCheckout
              ? 'absent'
              : await probe(() =>
                  worktreeHoldsSubmodules(entry.path, runtime.env.effectiveEnv),
                );
          const nestedRepository =
            adminSide === 'present' || checkoutSide === 'present';
          const nestedUnknown =
            !nestedRepository &&
            (adminSide === 'unknown' || checkoutSide === 'unknown');
          // One exit for every refusal, because the invariant is that
          // whichever one answers names everything the second click takes —
          // and a per-branch payload is how a branch comes to forget one.
          // The nested repository is gathered before any of them rather than
          // asked for by the one that wins: a worktree stopped by any gate
          // above never reaches git, and its nested repository goes just the
          // same.
          const refuse = async (
            code: string,
            message: string,
            extra: Record<string, unknown> = {},
          ): Promise<void> => {
            sendError(res, 409, code, message, {
              ...extra,
              ...alsoDiscards,
              ...(nestedRepository ? { submodules: true } : {}),
              ...(nestedUnknown ? { submodulesUnknown: true } : {}),
            });
          };
          if (inUse) {
            await refuse('worktree_in_use', inUseMessage, inUseExtra);
            return;
          }
          // git refuses a locked worktree and says so by naming the override
          // ("use 'remove -f -f' to override or unlock first"). Refusing here
          // instead turns that into the same second click a dirty worktree
          // gets: the listing already carries the lock, so this costs nothing
          // and the alternative is git's sentence with nothing to press.
          // `--force --force` clears a lock on a checkout git can still
          // reach, and on one whose path holds nothing at all — there is
          // nothing left to validate. A dangling symlink is not that: git
          // finds the link and fails on it, so it stays with the shapes
          // below. What it never clears is a directory
          // that outlived its gitfile, and prune skips it for the lock, so
          // reporting *that* as a lock would offer a second click with
          // nowhere to land. Leave it to git and report git's own refusal.
          if (
            !isOwnGuardLock(entry) &&
            entry.locked !== undefined &&
            ((await isReadableCheckout(entry)) ||
              (await pathIsAbsent(entry.path)))
          ) {
            await refuse('worktree_locked', 'The worktree is locked', {
              ...(entry.locked
                ? {
                    reason: await redactGitMessage(
                      entry.locked,
                      runtime.workspaceCwd,
                    ),
                  }
                : {}),
            });
            return;
          }
          if (unmergedHead) {
            await refuse(
              'worktree_unmerged_commits',
              'No branch keeps the commits this worktree points at',
            );
            return;
          }
          if (changes > 0) {
            await refuse(
              'worktree_dirty',
              'The worktree has uncommitted changes',
            );
            return;
          }
          if (operation) {
            await refuse(
              'worktree_operation_in_progress',
              'A git operation is unfinished in this worktree',
            );
            return;
          }
          if (statusUnknown) {
            await refuse(
              'worktree_status_unknown',
              'The working tree state could not be read',
            );
            return;
          }
          if (nestedRepository || nestedUnknown) {
            // Nothing above refused, so without this the only warning about
            // a repository that is about to be deleted would never render —
            // and the same holds when whether there is one could not be
            // told: the second click is the user's to make, knowing that.
            await refuse(
              'worktree_nested_repository',
              nestedRepository
                ? 'A nested repository would be deleted with this worktree'
                : 'Whether a nested repository would be deleted with this worktree could not be checked',
            );
            return;
          }
        }
        // Every probe above is a git process, and the workspace can be
        // replaced while they run. Asking again inside the repository turn,
        // right before git deletes anything, keeps a removal from happening
        // in a repository the request no longer owns.
        const removed = await takePruneTurn(await repoTurnKey(), async () => {
          if (!(await revalidateQueuedTarget())) return false;
          try {
            runtime.generationGuard?.assertOpen();
            await removeGitWorktree(
              runtime.workspaceCwd,
              entry.path,
              { force },
              runtime.env.effectiveEnv,
            );
            return true;
          } catch (removeError) {
            if (sendGenerationClosedError(res, removeError)) return false;
            // A rejection does not mean nothing happened: git deletes the
            // checkout and drops the registration as two steps, either can
            // fail, and a failed deletion does not stop the drop — so the
            // registration this route removes may already be gone. Ask the
            // listing rather than assume, or a retry of a request that
            // succeeded would answer 404.
            if (await stillRegistered()) {
              // git refuses, at every force level, to remove a registration
              // it has marked prunable — a directory that outlived its gitfile,
              // or a path that is no longer a directory at all; `git worktree
              // prune` is the only command that clears those. It is
              // repository-wide — it
              // drops every registration git has already marked stale — which
              // is why it is the fallback and never the first move. It deletes
              // no files.
              if (prunable === undefined) {
                // git refused and the registration still stands, so nothing
                // happened. Several of its refusals clear under
                // `--force --force` — a worktree holding initialised
                // submodules is git's own example, and `git status` calls such
                // a worktree clean, so nothing earlier could have caught it.
                // Reported as an unclassified failure the tab can only show,
                // this is a dead end for a removal the daemon can perform.
                //
                // Only for a checkout git can still reach: where
                // `isReadableCheckout` already says it cannot, no force level
                // clears it and a second click would spend itself on the same
                // refusal. That test is about the gitfile's shape, so the one
                // it does not screen out is a gitfile belonging to another
                // repository, which is offered a force that fails.
                if (!force && (await isReadableCheckout(entry))) {
                  // git's usual reason for refusing a checkout it can reach is
                  // a submodule — and the gathering above now asks git's own
                  // trigger for that, so reaching here means it answered no and
                  // re-asking would only spend another subprocess on a `false`.
                  // What is left is a refusal the daemon did not predict, which
                  // it can only quote.
                  sendError(
                    res,
                    409,
                    'worktree_remove_refused',
                    'git refused to remove this worktree',
                    {
                      detail: (
                        await gitErrorText(removeError, runtime.workspaceCwd)
                      ).message,
                    },
                  );
                  return false;
                }
                throw removeError;
              }
              // One removal at a time per repository: the shield and the
              // dry run that proves it only hold if nothing else is
              // locking, pruning or unlocking underneath them.
              // `git worktree prune` has no per-path form: it drops every
              // registration git has marked stale, and with each one the admin
              // directory holding that worktree's HEAD and reflog — the last
              // thing pointing at commits nothing else keeps. git skips locked
              // worktrees, so the others are locked for the duration and this
              // becomes the per-path removal the rest of the route is.
              const held: string[] = [];
              try {
                // Locking makes an entry stop being prunable, so a listing
                // that comes back with nothing new means everything it can see
                // is shielded. Anything that goes stale in between shows up in
                // the next pass.
                let covered = false;
                for (let pass = 0; pass < 3 && !covered; pass += 1) {
                  const listed = await listGitWorktrees(
                    runtime.workspaceCwd,
                    runtime.env.effectiveEnv,
                  );
                  const exposed: GitWorktreeEntry[] = [];
                  for (const other of listed) {
                    if (
                      other.prunable !== undefined &&
                      !(await samePath(other.path, entry.path))
                    ) {
                      exposed.push(other);
                    }
                  }
                  if (exposed.length === 0) {
                    covered = true;
                    break;
                  }
                  for (const other of exposed) {
                    try {
                      await lockGitWorktree(
                        runtime.workspaceCwd,
                        other.path,
                        PRUNE_GUARD_REASON,
                        runtime.env.effectiveEnv,
                      );
                    } catch {
                      // The user asked about this worktree, not that one.
                      throw removeError;
                    }
                    held.push(other.path);
                  }
                }
                if (!covered) throw removeError;
                // The listing is not the same set as what prune drops: a
                // registration whose gitdir file is missing or empty is invisible
                // to it and cannot be locked either, yet prune takes it — and
                // with it the last anchor for commits nothing else keeps. git's
                // own dry run is the complete answer, so the shield is proven
                // against that: exactly one entry left to drop, and it is the
                // one that was asked for.
                const wouldDrop = await dryRunGitWorktreePrune(
                  runtime.workspaceCwd,
                  runtime.env.effectiveEnv,
                );
                // One entry, and it is this one: a count alone would let a
                // prune that no longer names the requested worktree take some
                // bystander instead and report it as this removal.
                if (
                  wouldDrop.length !== 1 ||
                  wouldDrop[0].worktreePath === null ||
                  !(await samePath(wouldDrop[0].worktreePath, entry.path))
                ) {
                  throw removeError;
                }
                runtime.generationGuard?.assertOpen();
                await pruneGitWorktrees(
                  runtime.workspaceCwd,
                  runtime.env.effectiveEnv,
                );
              } finally {
                for (const shielded of held) {
                  await unlockGitWorktree(
                    runtime.workspaceCwd,
                    shielded,
                    runtime.env.effectiveEnv,
                  ).catch(() => {
                    // Left locked with a reason that names this route, which
                    // the next removal of that entry recognises and releases —
                    // git itself would refuse it at every force level.
                  });
                }
              }
              // git never marks a locked worktree prunable, so prune clears
              // what the listing showed — but the listing is a snapshot, and a
              // lock taken since then would make prune skip this one silently.
              // Confirm the registration actually went rather than inferring it
              // from prune having run: reporting a removal that did not happen
              // is the failure this route inherited and is not about to repeat.
              if (await stillRegistered()) throw removeError;
            }
            return true;
          }
        });
        if (!removed) return;
        // Removal is not all-or-nothing. git deletes the checkout first and
        // drops the registration second, and it drops it even when the
        // deletion failed — a read-only subtree, a file another process holds
        // open — while the prune fallback deletes no files at all. Both land
        // here, registration gone and something still at the path, and the
        // confirmation the user answered promised the directory would go. Say
        // which one happened instead of letting that promise stand — and say
        // it whenever the daemon cannot prove otherwise, since the case it
        // cannot see is exactly the one where a whole checkout survives.
        // Six git subprocesses have run since the guard was last asked, and
        // the workspace can be replaced in that time. Answering then would
        // report a deletion to a connection that no longer owns the
        // repository it happened in.
        const remains = await somethingRemainsAt(entry.path);
        if (!remains) {
          const parsedWorktreeRoot = tryReadRuntimeWorktreeRoot(runtime);
          if (parsedWorktreeRoot && !parsedWorktreeRoot.isDefault) {
            try {
              const managedDir = resolveContainedWorktreeRoot(
                runtime.workspaceCwd,
                parsedWorktreeRoot,
              );
              const removedSlug = await managedSlug(entry, managedDir);
              if (removedSlug) {
                await new GitWorktreeService(runtime.workspaceCwd, {
                  worktreeRoot: parsedWorktreeRoot.normalized,
                }).removeCustomWorktreeExcludeRule(removedSlug);
              }
            } catch {
              // Best-effort cleanup of the per-checkout exclude entry.
            }
          }
        }
        runtime.generationGuard?.assertOpen();
        res.status(200).json({
          removed: true,
          path: entry.path,
          ...(remains ? { directoryRemains: true } : {}),
        });
      } catch (err) {
        await failWithGitError(err);
      }
    },
  );
}
