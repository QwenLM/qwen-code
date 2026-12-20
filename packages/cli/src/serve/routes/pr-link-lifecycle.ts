/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readCronTasks,
  updateCronTasks,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  fetchRemoteWebUrl,
  type GitHubPullRequestView,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  autofixPrPaths,
  isRegularFile,
  readGateCursor,
  readRegularFile,
  readState,
  vouchedScanRootsAsync,
  type AutofixPrState,
  type AutofixPrWatchOptions,
} from '@qwen-code/serve/support/commands/autofix-pr/state.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { cloneWorktreesOf } from './autofix-pr-watches.js';
import { parseVerifyPrWatchGate, shellWords } from './session-pr-watches.js';

type Task = DurableCronTask;
type Link = NonNullable<Task['prLink']>;
type ResolveOwner = WorkspaceRegistry['resolveLiveSessionOwner'];

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Canonical host spelling for lifecycle origin comparisons: folds case, one
 * trailing dot (including before `:port`), default HTTPS port `:443`, and
 * `www.github.com` → `github.com`, while preserving non-default ports so a
 * different port (e.g. `:8443` vs `:443`) is still rejected as a distinct host.
 */
function normalizeLifecycleHost(host: string): string {
  return host
    .replace(/\.(?=:)/, '')
    .toLowerCase()
    .replace(/:0*443$/, '')
    .replace(/\.$/, '')
    .replace(/^www\.github\.com$/, 'github.com');
}

function lifecycleHostsEqual(a: string, b: string): boolean {
  return normalizeLifecycleHost(a) === normalizeLifecycleHost(b);
}

/**
 * The PR key lifecycle authority accepts: `host/owner/repo#number` with the
 * host folded exactly as `normalizeLifecycleHost` folds it. The store's
 * `prWatchFileKey` drops the port, so it cannot key this comparison — two
 * enterprise ports are different PRs here.
 */
export function lifecyclePrKey(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol))
    return undefined;
  const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?=[/.]|$)/i.exec(
    parsed.pathname,
  );
  if (!match) return undefined;
  return `${normalizeLifecycleHost(parsed.host)}/${match[1].toLowerCase()}#${Number(match[2])}`;
}

/**
 * Platform-aware path comparison key so git's POSIX-spelled worktree paths
 * match `realpathSync.native` / `join` paths on Windows too (R1-31).
 */
export function pathKey(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let resolved: string;
  try {
    resolved = realpathSync.native(value);
  } catch {
    resolved = resolve(value);
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Expected `gate` and `prompt` for an `/autofix-pr` watch task. Mirrors
 * `scheduledTask()` on the CLI side without importing across the serve
 * boundary (#19476); parity is pinned in `commands/autofix-pr/schedule.test.ts`.
 */
export function expectedAutofixTask(
  state: AutofixPrState,
  watch: AutofixPrWatchOptions,
): { gate: string; prompt: string } | undefined {
  if (!SESSION_ID_RE.test(state.sessionId)) return undefined;
  const repo = `${state.owner}/${state.repo}`;
  return {
    gate:
      `"\${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot ${state.prNumber} --gate ` +
      `--repo ${repo} --host ${state.host} --session ${state.sessionId}` +
      (watch.task ? ` --task ${watch.task}` : ''),
    prompt:
      `Run /autofix-pr tick ${repo}#${state.prNumber}` +
      (watch.task ? ` --task ${watch.task}` : '') +
      (state.inPlace ? ' --in-place' : '') +
      (state.autonomous && state.authorCanPush === true
        ? ' --autonomous'
        : '') +
      (state.strict === true ? ' --strict' : '') +
      (watch.reply ? '' : ' --no-reply') +
      (watch.resolve === false ? ' --no-resolve' : '') +
      (watch.instructions ? ` -- ${watch.instructions}` : ''),
  };
}

function digest(...values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function prTaskIdentity(task: Task) {
  if (
    !task.sessionId ||
    !task.recurring ||
    task.sessionMode === 'per_run' ||
    !task.gate ||
    task.disabledByArchive ||
    task.delivery ||
    task.deliveries?.length
  )
    return;
  const fix =
    /^"\$\{QWEN_CODE_CLI:-qwen\}" autofix-pr snapshot ([1-9]\d*) --gate --repo ([\w.-]+\/[\w.-]+) --host ([\w.:-]+) --session (\S+) --task ([a-f0-9]{12})$/.exec(
      task.gate,
    );
  if (
    fix &&
    fix[4] === task.sessionId &&
    Number.isSafeInteger(Number(fix[1]))
  ) {
    return {
      role: 'fix' as const,
      pr: Number(fix[1]),
      repo: fix[2]!,
      host: fix[3]!,
      task: fix[5]!,
    };
  }
  const verify = parseVerifyPrWatchGate(task.gate);
  if (verify.kind !== 'watch' || !Number.isSafeInteger(verify.pr)) return;
  const words = shellWords(task.gate);
  if (
    !words ||
    words[0] !== 'node' ||
    !words[1]
      ?.replace(/\\/g, '/')
      .endsWith('/scripts/verify-pr-watch-gate.mjs') ||
    words[2] !== String(verify.pr) ||
    words[3] !== '--repo' ||
    words[4] !== verify.repo ||
    !(
      words.length === 5 ||
      (words.length === 7 &&
        words[5] === '--cli' &&
        (isAbsolute(words[6]!) || /^[A-Za-z]:[\\/]/.test(words[6]!)))
    )
  )
    return;
  return {
    role: 'verify' as const,
    pr: verify.pr,
    repo: verify.repo,
    script: words[1],
  };
}

export function lifecycleView(task: Task) {
  const target = prTaskIdentity(task);
  if (!target || (!task.prLink && task.enabled === false)) return;
  const { role, repo, pr } = target;
  return {
    role,
    repo,
    pr,
    state: task.prLink?.state,
    revision: digest(
      task.id,
      task.sessionId,
      task.createdAt,
      task.gate,
      task.prompt,
      task.cron,
      task.enabled,
      task.prLink?.changedAt,
    ),
  };
}

async function context(runtime: WorkspaceRuntime) {
  const cwd = runtime.workspaceCwd;
  const roots = await vouchedScanRootsAsync(await cloneWorktreesOf(cwd));
  if (!roots.length) return;
  const fingerprint = () => {
    try {
      return [join(roots[0]!, '.git', 'config'), join(cwd, '.git')]
        .map((file) => {
          const stat = statSync(file, { bigint: true });
          return `${stat.dev}:${stat.ino}:${stat.isDirectory() ? '' : `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`}`;
        })
        .join('/');
    } catch {
      return undefined;
    }
  };
  const initial = fingerprint();
  const remote = await fetchRemoteWebUrl(cwd, runtime.env.effectiveEnv);
  const rootKeys = roots.map((r) => pathKey(r));
  if (!initial || !rootKeys.includes(pathKey(cwd)) || !remote) return;
  const origin = new URL(remote);
  return {
    roots,
    rootKeys,
    unchanged: () => fingerprint() === initial,
    remoteHost: origin.host,
    remoteRepo: origin.pathname
      .replace(/^\/+/, '')
      .replace(/\.git$/i, '')
      .toLowerCase(),
  };
}

/**
 * Whether an Autofix state file owns this PR's shared cursor. Cleanup keeps
 * the file of a finished watch (with `ended` set), so only a live watch holds
 * the cursor; an unreadable or malformed state still claims it, mirroring the
 * gate's `cloneAutofixStateFiles`.
 */
function autofixOwnsCursor(statePath: string): boolean {
  if (!isRegularFile(statePath)) return false;
  try {
    return !readState(statePath)?.ended;
  } catch {
    return true;
  }
}

function authority(
  runtime: WorkspaceRuntime,
  resolve: ResolveOwner,
  ctx: NonNullable<Awaited<ReturnType<typeof context>>>,
  task: Task,
) {
  runtime.generationGuard?.assertOpen();
  const target = prTaskIdentity(task);
  if (!target || !runtime.trusted || runtime.provenance === 'live-conversation')
    return;
  const owner = resolve(task.sessionId!);
  if (owner.kind !== 'found' || owner.runtime !== runtime || !ctx.unchanged())
    return;
  try {
    const session = runtime.bridge.getSessionSummary(task.sessionId!);
    if (
      session.sessionId !== task.sessionId ||
      pathKey(session.workspaceCwd) !== pathKey(runtime.workspaceCwd) ||
      session.sourceType === 'channel'
    )
      return;
    const root = session.worktree?.path ?? runtime.workspaceCwd;
    const rootKey = pathKey(root);
    const { pr, repo, role } = target;
    const tmpDir = join(root, '.qwen', 'tmp');
    if (
      !ctx.rootKeys.includes(rootKey) ||
      realpathSync(tmpDir) !== join(realpathSync(root), '.qwen', 'tmp')
    )
      return;
    // The snapshot gate discovers an Autofix owner clone-wide by PR number.
    if (
      ctx.roots.some(
        (other, index) =>
          ctx.rootKeys[index] !== rootKey &&
          autofixOwnsCursor(autofixPrPaths(other, pr).statePath),
      )
    )
      return;
    const paths = autofixPrPaths(root, pr);
    // Mirror `autofixOwnsCursor` and the gate: only a regular file can be an
    // Autofix watch state. A directory or symlink at that path throws inside
    // `readState`, which would turn Verify into a permanent 409 here while the
    // sibling scan and gate ignore it. A malformed regular file still throws
    // and fails closed; a fix watch still requires a valid `state.watch.task`.
    const state = isRegularFile(paths.statePath)
      ? readState(paths.statePath)
      : null;
    let host: string;
    let token: string;
    if (role === 'fix') {
      if (
        ctx.roots.some(
          (candidate) =>
            lstatSync(
              join(
                candidate,
                '.qwen',
                'tmp',
                `verify-pr-watch-${pr}.owner.json`,
              ),
              { throwIfNoEntry: false },
            ) !== undefined,
        )
      )
        return;
      if (
        !state?.watch?.task ||
        state.ended ||
        state.authorCanPush !== true ||
        state.prNumber !== pr ||
        state.sessionId !== task.sessionId
      )
        return;
      const expected = expectedAutofixTask(state, state.watch);
      if (
        !expected ||
        expected.gate !== task.gate ||
        expected.prompt !== task.prompt
      )
        return;
      host = state.host;
      token = state.watch.task;
    } else {
      const expectedScript = join(root, 'scripts', 'verify-pr-watch-gate.mjs');
      if (
        (state !== null && !state.ended) ||
        rootKey !== ctx.rootKeys[0] ||
        pathKey(target.script) !== pathKey(expectedScript) ||
        pathKey(realpathSync(target.script)) !== pathKey(expectedScript)
      )
        return;
      const cursor = readGateCursor(paths.gatePath);
      if (
        !cursor ||
        cursor.prNumber !== pr ||
        `${cursor.owner}/${cursor.repo}` !== repo
      )
        return;
      host = cursor.host;
      const ghHost = runtime.env.effectiveEnv?.['GH_HOST'];
      if (ghHost && !lifecycleHostsEqual(ghHost, host)) return;
      const claim = JSON.parse(
        readRegularFile(
          join(root, '.qwen', 'tmp', `verify-pr-watch-${pr}.owner.json`),
        ) ?? 'null',
      );
      if (
        claim?.pr !== pr ||
        claim.version !== 1 ||
        !(Date.parse(claim.claimedAt) <= task.createdAt)
      )
        return;
      token = claim.claimedAt;
    }
    const url =
      `https://${normalizeLifecycleHost(host)}/${repo}/pull/${pr}`.toLowerCase();
    const expectedPath = `/${repo}/pull/${pr}`.toLowerCase();
    const sessionUrlMatches = (candidate: string): boolean => {
      const parsed = URL.parse(candidate);
      if (!parsed || parsed.protocol !== 'https:') return false;
      return (
        lifecycleHostsEqual(parsed.host, host) &&
        parsed.pathname.toLowerCase() === expectedPath
      );
    };
    if (
      !lifecycleHostsEqual(ctx.remoteHost, host) ||
      ctx.remoteRepo !== repo.toLowerCase() ||
      !session.prs?.some(
        (p) =>
          sessionUrlMatches(p.url) &&
          p.number === pr &&
          (role === 'fix'
            ? p.role === undefined || p.role === 'fix'
            : p.role === role),
      )
    )
      return;
    return {
      url,
      owner: digest(
        root,
        runtime.workspaceCwd,
        token,
        url,
        task.id,
        task.createdAt,
        task.sessionId,
        task.gate,
        task.prompt,
        task.cron,
      ),
    };
  } catch {
    return;
  }
}

type Action = 'link' | 'pause' | 'resume' | 'stop';
export interface LinkRequest {
  id: string;
  sessionId: string;
  revision: string;
  action: Action;
}

type AutofixGateParse =
  | { kind: 'none' }
  | { kind: 'unknown' }
  | {
      kind: 'snapshot';
      pr: number;
      session?: string;
      task?: string;
      repo?: string;
      host?: string;
    };

// Only for detecting competing gates. Authorization requires the exact schedule.
export function parseAutofixGate(gate: string): AutofixGateParse {
  const words = shellWords(gate.replace('"${QWEN_CODE_CLI:-qwen}"', 'qwen'));
  if (!words) {
    return gate.includes('autofix-pr') ? { kind: 'unknown' } : { kind: 'none' };
  }
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) {
    i += 1;
  }
  const cmd = words[i];
  let sub = -1;
  if (cmd !== undefined && words[i + 1] === 'autofix-pr') {
    sub = i + 1;
  } else if (
    cmd !== undefined &&
    (cmd === 'node' || cmd === 'node.exe' || cmd.endsWith('/node')) &&
    words[i + 1] !== undefined &&
    !words[i + 1]!.startsWith('-') &&
    words[i + 2] === 'autofix-pr'
  ) {
    sub = i + 2;
  }
  if (sub === -1) {
    return words.some((word) => word.includes('autofix-pr'))
      ? { kind: 'unknown' }
      : { kind: 'none' };
  }
  if (words[sub + 1] !== 'snapshot') {
    return words
      .slice(sub + 1)
      .some(
        (word) =>
          word.includes('snapshot') ||
          word === '--gate' ||
          word.startsWith('--gate='),
      )
      ? { kind: 'unknown' }
      : { kind: 'none' };
  }
  const options = new Map<string, string>();
  let pr: number | undefined;
  let gateFlag: boolean | undefined;
  for (let j = sub + 2; j < words.length; j++) {
    const word = words[j]!;
    if (word === '--') return { kind: 'unknown' };
    if (word === '--gate' || word === '--gate=true') {
      if (gateFlag !== undefined) return { kind: 'unknown' };
      gateFlag = true;
      continue;
    }
    if (word === '--no-gate' || word === '--gate=false') {
      if (gateFlag !== undefined) return { kind: 'unknown' };
      gateFlag = false;
      continue;
    }
    const option = /^--(session|task|repo|host)(?:=(.*))?$/.exec(word);
    if (option) {
      const name = option[1]!;
      const value = option[2] !== undefined ? option[2] : words[++j];
      if (
        value === undefined ||
        (option[2] === undefined && value.startsWith('-')) ||
        options.has(name)
      ) {
        return { kind: 'unknown' };
      }
      options.set(name, value);
      continue;
    }
    if (word.startsWith('-')) return { kind: 'unknown' };
    if (!/^[1-9]\d*$/.test(word) || pr !== undefined) {
      return { kind: 'unknown' };
    }
    pr = Number(word);
  }
  if (!gateFlag) return { kind: 'none' };
  if (pr === undefined) return { kind: 'unknown' };
  return {
    kind: 'snapshot',
    pr,
    session: options.get('session'),
    task: options.get('task'),
    repo: options.get('repo'),
    host: options.get('host'),
  };
}

class OwnershipChangedError extends Error {}

export async function changeLink(
  runtime: WorkspaceRuntime,
  resolve: ResolveOwner,
  request:
    | LinkRequest
    | {
        view: GitHubPullRequestView;
        startedAt: number;
        commentsStable: boolean;
        commentsChangedAt?: number;
        bound: (sessionId: string, role: 'fix' | 'verify') => boolean;
        covered: (sessionId: string, role: 'fix' | 'verify') => boolean;
      },
) {
  const ctx = await context(runtime);
  if (!ctx) return false;
  let changed = false;
  const checks: Array<() => void> = [];
  try {
    await updateCronTasks(
      runtime.workspaceCwd,
      (tasks) => {
        const next = tasks.map((task) => {
          const old = task.prLink;
          const current = lifecycleView(task);
          if (!current || !task.sessionId) return task;
          if ('action' in request) {
            if (
              request.id !== task.id ||
              request.sessionId !== task.sessionId ||
              request.revision !== current.revision
            )
              return task;
          } else if (
            !old ||
            old.url !== request.view.url.toLowerCase() ||
            !request.bound(task.sessionId, current.role) ||
            !Number.isFinite(request.startedAt) ||
            old.changedAt >= request.startedAt
          )
            return task;
          if ('action' in request && request.action === 'stop') {
            if (!old) return task;
            runtime.generationGuard?.assertOpen();
            const liveOwner = resolve(task.sessionId);
            if (
              !runtime.trusted ||
              runtime.provenance === 'live-conversation' ||
              liveOwner.kind !== 'found' ||
              liveOwner.runtime !== runtime ||
              !ctx.unchanged()
            )
              return task;
            const updated = { ...task, enabled: false };
            delete updated.prLink;
            checks.push(() => {
              runtime.generationGuard?.assertOpen();
              const recheck = resolve(task.sessionId!);
              if (
                recheck.kind !== 'found' ||
                recheck.runtime !== runtime ||
                !ctx.unchanged()
              )
                throw new OwnershipChangedError();
            });
            changed = true;
            return updated;
          }
          const parsed =
            current.role === 'fix' ? parseAutofixGate(task.gate!) : undefined;
          const claim =
            parsed?.kind === 'snapshot' && parsed.session && parsed.task
              ? { pr: parsed.pr, session: parsed.session, task: parsed.task }
              : undefined;
          if (
            tasks.some((other) => {
              if (other === task) return false;
              if (other.id === task.id) return true;
              if (other.enabled === false && !other.prLink) return false;
              if (other.gate === task.gate) return true;
              if (!other.gate) return false;
              const verify = parseVerifyPrWatchGate(other.gate);
              if (
                verify.kind === 'unknown' ||
                (verify.kind === 'watch' && verify.pr === current.pr)
              ) {
                return true;
              }
              const autofix = parseAutofixGate(other.gate);
              if (autofix.kind === 'unknown') return true;
              if (autofix.kind === 'snapshot' && autofix.pr === current.pr) {
                if (current.role === 'verify') return true;
                if (!claim || !autofix.session?.trim()) return true;
                return (
                  autofix.session === claim.session &&
                  autofix.task === claim.task
                );
              }
              return (
                autofix.kind === 'none' &&
                Boolean(claim && other.gate.includes(claim.task))
              );
            })
          )
            return task;
          const auth = authority(runtime, resolve, ctx, task);
          if (!auth || (old && auth.url !== old.url)) return task;
          const now = Date.now();
          const updated = { ...task };
          if ('action' in request) {
            const action = request.action;
            if (action === 'link' ? old || task.enabled === false : !old)
              return task;
            if (
              action === 'resume' &&
              (old?.state !== 'paused' || task.enabled !== false)
            )
              return task;
            if (action === 'pause' && old?.state !== 'active') return task;
            updated.enabled = action === 'link' || action === 'resume';
            if (action === 'resume') updated.lastFiredAt = now - (now % 60_000);
            updated.prLink = {
              ...auth,
              probeAfter:
                current.role === 'fix' && action === 'resume'
                  ? now
                  : old?.probeAfter,
              changedAt: Math.max(now, (old?.changedAt ?? 0) + 1),
              state: updated.enabled ? 'active' : 'paused',
            };
          } else {
            if (
              !old ||
              request.startedAt > now ||
              now - request.startedAt > 60_000
            )
              return task;
            const state = request.view.state;
            if (state !== 'open' || old.state === 'closed') {
              if (old.state === state || old.state === 'merged') return task;
              updated.enabled = false;
              updated.prLink = {
                ...auth,
                changedAt: now,
                state: state === 'open' ? 'paused' : state,
              };
            } else {
              if (old.state !== 'active' || task.enabled === false) return task;
              let probeAfter = old.probeAfter;
              if (current.role === 'fix') {
                const barrier = request.commentsStable
                  ? request.commentsChangedAt
                  : now;
                if (barrier !== undefined) {
                  probeAfter = Math.max(probeAfter ?? 0, barrier);
                }
              }
              const probed =
                probeAfter === undefined ||
                // A quiet gate can skip the PR query while a fix is in flight.
                (task.gateStatus?.lastDeliveredAt !== undefined &&
                  task.gateStatus.lastDeliveredAt > probeAfter &&
                  !task.gateStatus.consecutiveFailures);
              const coveredUntil =
                probed && request.covered(task.sessionId, current.role)
                  ? request.startedAt + 6 * 60_000
                  : undefined;
              if (
                old.owner === auth.owner &&
                old.coveredUntil === coveredUntil &&
                old.probeAfter === probeAfter
              )
                return task;
              updated.prLink = {
                ...old,
                owner: auth.owner,
                coveredUntil,
                probeAfter,
              };
            }
          }
          checks.push(() => {
            if (authority(runtime, resolve, ctx, task)?.owner !== auth.owner)
              throw new OwnershipChangedError();
          });
          changed = true;
          return updated;
        });
        return changed ? next : tasks;
      },
      { assertCanCommit: () => checks.forEach((check) => check()) },
    );
  } catch (error) {
    if (error instanceof OwnershipChangedError) return false;
    throw error;
  }
  return changed;
}

export async function linkedTasks(runtime: WorkspaceRuntime): Promise<Link[]> {
  if (!runtime.trusted || runtime.provenance === 'live-conversation') return [];
  return Storage.runWithResolvedRuntimeBaseDir(
    runtime.sessionRuntimeBaseDir,
    async () =>
      (await readCronTasks(runtime.workspaceCwd)).flatMap((t) =>
        t.prLink && t.prLink.state !== 'merged' ? [t.prLink] : [],
      ),
  );
}
