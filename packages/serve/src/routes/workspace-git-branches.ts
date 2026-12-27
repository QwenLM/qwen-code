/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import * as path from 'node:path';
import {
  gitCheckout,
  GitCheckoutFailure,
  gitCreateBranch,
  gitPush,
  gitPull,
  GitPullFailure,
  gitCommit,
  isValidCheckoutRef,
} from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { isValidRefName } from '@qwen-code/qwen-code-core/utils/gitDirect.js';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import {
  getCachedGitBranches,
  invalidateGitBranchesCache,
} from './git-branches-cache.js';
import { invalidateWorktreeGitCache } from './worktree-git-cache.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveSessionManagedGitCwdForRoute,
  resolveTrustedRuntime,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';

const GIT_ERROR_MESSAGE_MAX = 512;

async function findGitRootAsync(directory: string): Promise<string | null> {
  try {
    let currentDir = path.resolve(directory);
    while (true) {
      try {
        await fsPromises.access(path.join(currentDir, '.git'));
        return currentDir;
      } catch {
        // Not at this level; walk up.
      }
      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) break;
      currentDir = parentDir;
    }
    return null;
  } catch {
    return null;
  }
}

// Redact the workspace path and the git root (which may be an ancestor of
// cwd when the workspace is a sub-directory or a symlink), then cap the
// length once, on every response — including the unclassified 500
// fall-through. Raw git output embeds absolute paths (e.g. a wedged
// `.git/index.lock`) that must never reach the client.
async function redactGitPaths(detail: string, cwd: string): Promise<string> {
  const gitRoot = await findGitRootAsync(cwd);
  const roots = new Set([cwd, ...(gitRoot ? [gitRoot] : [])]);
  const managedWorktreeSegment = `${path.sep}.qwen${path.sep}worktrees${path.sep}`;
  const managedWorktreeOffset = path
    .resolve(cwd)
    .indexOf(managedWorktreeSegment);
  if (managedWorktreeOffset > 0) {
    roots.add(path.resolve(cwd).slice(0, managedWorktreeOffset));
  }
  // For custom worktree.root the default-marker heuristic above misses the
  // owning repository root. The externals probe already finds the shared
  // .git dir (via commondir); its parent IS the owning repo root regardless
  // of which worktree.root created the checkout.
  const externals = await gitExternalDirs(gitRoot ?? cwd);
  for (const dir of externals.dirs) {
    if (path.basename(dir) === '.git') {
      roots.add(path.dirname(dir));
    }
  }
  // The gitdir git echoes for config writes can live OUTSIDE the cwd's
  // tree: a linked worktree shares the MAIN repository's .git dir (`could
  // not lock config file /srv/main/.git/config`), a submodule's gitdir
  // lives under the superproject's .git/modules. Probe from the git root
  // (it holds the .git file; cwd may be a sub-directory).
  let message = redactKnownPaths(
    detail,
    [...roots, ...externals.dirs],
    externals.truncatedKeys,
  );
  // Inherited-scope config files git echoes by absolute path when one is
  // malformed or unreadable (`fatal: bad config line N in file <path>`,
  // `fatal: unable to access '<path>'`) — a config read sits on every
  // route's path. GIT_CONFIG_GLOBAL/SYSTEM are stripped from the child
  // env (gitEnv), so git always reads the default locations.
  const home = process.env['HOME'];
  if (home) {
    message = message.split(path.join(home, '.gitconfig')).join('<home>');
    // git concatenates verbatim (`%s/.gitconfig` % $HOME): a
    // trailing-slash HOME echoes a double-slash spelling path.join
    // normalizes away.
    message = message.split(`${home}/.gitconfig`).join('<home>');
  }
  // git's xdg_config_home: a set-but-EMPTY $XDG_CONFIG_HOME falls back
  // to ~/.config (not a relative 'git/config'), and $XDG_CONFIG_HOME is
  // honored with no $HOME at all — mirror both, or the key either
  // over-redacts every `.git/config` mention or never fires.
  // The fallback is built verbatim from $HOME too (git does
  // `%s/.config/git/config` % $HOME): path.join would normalize a
  // trailing-slash HOME away from the double-slash echo.
  const xdg =
    process.env['XDG_CONFIG_HOME'] || (home ? `${home}/.config` : undefined);
  if (xdg) {
    message = message.split(path.join(xdg, 'git', 'config')).join('<home>');
    // Same verbatim concatenation for the XDG spelling.
    message = message.split(`${xdg}/git/config`).join('<home>');
  }
  // The system gitconfig path is a build-time setting (ETC_GITCONFIG):
  // Homebrew git reads /opt/homebrew/etc/gitconfig, a source build may
  // read /usr/local/etc/gitconfig — so redact any path ENDING in
  // /etc/gitconfig, not just the literal. Decide per whitespace-
  // delimited TOKEN, not with an unbounded \S* prefix: one long
  // whitespace-free run in the payload (a rejected push's sideband data
  // bypasses git's vreportf cap) would otherwise cost O(L^2) of
  // synchronous CPU on the daemon's single event loop, before the
  // 512-char slice ever applies.
  message = message
    .split(/(\s+)/)
    .map((token) => (/\/etc\/gitconfig\b/.test(token) ? '<home>' : token))
    .join('');
  // include.path pulls config files from ARBITRARY absolute locations
  // (a team-shared file under the user's home, say), and git's
  // config-error family echoes the target after ` in file ` — an OPEN
  // set of shapes (`bad config line N in file %s`, `bad numeric/boolean/
  // date config value … in file %s: out of range`, per-version drift),
  // so the arm keys on the shared phrase, not one enumerated shape.
  // The `(?!<)` keeps the already-labeled `<home>` arms intact.
  // The path is the message tail in these shapes, unquoted — a
  // space-bearing path must redact to end of line, not to the first
  // space (the fail-closed sweep below redacts only the first
  // whitespace-delimited token, so it cannot own this class).
  message = message.replace(/( in file )(?!<)[^\n]+/g, '$1<config>');
  // `unable to access '<url>'` is also git's TRANSPORT error on every
  // fetch/pull/push network failure — only an absolute filesystem path
  // is a config target; a URL payload stays as-is. Absolute means a
  // leading slash, a Windows drive letter, or a UNC share.
  message = message.replace(
    /(unable to access ')(?!<)((?:\/|[A-Za-z]:[\\/]|\\\\)[^']*)(')/g,
    '$1<config>$3',
  );
  // An apostrophe INSIDE the quoted target stops the payload early:
  // drop the fragment between the label and the closing quote, or the
  // tail of a host path reaches the client.
  message = message.replace(/(<config>')[^'\n]*(')/g, '$1$2');
  // Git's quoted-path convention (`die(_("'%s' …"))`, e.g. `fatal:
  // '<path>' does not appear to be a git repository`) carries the
  // payload INSIDE quotes and it may contain whitespace — the sweep's
  // token boundary would keep everything past the first space. Redact
  // the quoted payload up to an inner apostrophe (git prints the path
  // RAW, so an apostrophe-bearing path stops the payload early); the
  // fragment arm below drops a path-like rest (one carrying a slash —
  // a slash-free tail carries no path structure and stays, preserving
  // quote-bearing diagnostics). A quoted URL is untouched (its
  // payload starts with a scheme, not a slash), and already-labeled
  // `<config>'…'` payloads are outside the boundary class.
  message = message.replace(
    /(^|[\s(<])'((?:\/|[A-Za-z]:[\\/]|\\\\)[^'\n]*)'/g,
    "$1'<path>'",
  );
  message = message.replace(/('<path>')[^'\n]*\/[^'\n]*(')/g, '$1$2');

  // Fail-closed sweep: the ` in file ` family above owns its tail, but
  // OTHER sentences can carry an absolute path (today's or tomorrow's
  // wording) — remove ANY surviving absolute-path token, whatever
  // sentence wrapped it. A transport URL survives: its slashes follow
  // `:` or a word character, never whitespace, a quote, a paren or the
  // start. The sweep's token boundary is the documented limit — a
  // space-bearing path belongs to a shape arm, never to this one.
  // It runs before the 512-char slice so the loose keyword branches
  // classify on the bounded, swept text.
  message = message.replace(
    /(^|[\s'"(<])(?:\/|[A-Za-z]:[\\/]|\\\\)[^\s'"<>]*/g,
    '$1<path>',
  );
  return message;
}

// git prints absolute paths with forward slashes on Windows too, so a native
// path has to be redacted in both spellings there. Tests pass `sep` to cover
// Windows on every platform.
export function redactKnownPaths(
  message: string,
  dirs: string[],
  truncatedKeys: string[],
  sep = path.sep,
): string {
  const spellings = (nativePath: string) => [
    ...new Set([nativePath, nativePath.split(sep).join('/')]),
  ];
  for (const key of truncatedKeys.flatMap(spellings)) {
    // A target longer than the read head: git echoes it whole, so the
    // head is redacted as a PREFIX up to the end of its whitespace-
    // delimited token — an exact split would leave the tail of the
    // absolute path on the wire. Per-token discipline, matching the
    // /etc/gitconfig arm above.
    message = replaceTruncatedKey(message, key);
  }
  for (const dir of dirs
    .flatMap(spellings)
    .sort((a, b) => b.length - a.length)) {
    message = message.split(dir).join('<workspace>');
  }
  return message;
}

// Same semantics as the old `new RegExp(escapeRegExp(key) + '\\S*', 'g')`
// replace — redact the key and the rest of its whitespace-delimited
// token, wherever the key occurs (a quoted echo glues it mid-token) —
// with the same per-token discipline the /etc/gitconfig arm below uses:
// indexOf locates the literal key and only matched tokens are scanned,
// so the arm never walks the payload per position the way a prefix
// regex would.
function replaceTruncatedKey(message: string, key: string): string {
  let out = '';
  let cursor = 0;
  for (
    let at = message.indexOf(key);
    at !== -1;
    at = message.indexOf(key, cursor)
  ) {
    const runLength = /^\S*/.exec(message.slice(at + key.length))![0].length;
    const end = at + key.length + runLength;
    out += message.slice(cursor, at) + '<workspace>';
    cursor = end;
  }
  return out + message.slice(cursor);
}

// The absolute dirs outside a `.git`-FILE repo's own tree whose paths git
// can echo: the gitdir the file points at (resolved — a submodule's
// conventionally relative `gitdir:` value included) and, for the
// worktrees layout, the shared common dir two levels up. Empty for a
// plain repository, where findGitRoot's substitution already covers the
// path.
async function gitExternalDirs(repoRoot: string): Promise<{
  dirs: string[];
  truncatedKeys: string[];
}> {
  const out = { dirs: [] as string[], truncatedKeys: [] as string[] };
  try {
    const dotgit = path.join(repoRoot, '.git');
    if (!(await fsPromises.stat(dotgit)).isFile()) return out;
    // HEAD-BOUNDED reads: the .git file is workspace-controlled content
    // on the daemon's shared error path (a symlinked multi-GB target
    // would otherwise be slurped whole on every git route failure). A
    // valid gitdir target is a path (PATH_MAX 4096), so 8 KiB is
    // lossless.
    const head = await readHead(dotgit, 8192);
    if (head === null) return out;
    // git accepts only a same-line target (probed 2.50.1: a newline
    // after the prefix is rejected); the parser deliberately
    // over-accepts — redaction must never under-accept a form git
    // might parse, and over-redaction cannot leak.
    const m = /^gitdir:\s*(\S[^\n]*?)(?:\r?\n|$)/m.exec(head.text);
    if (!m) return out;
    // git reads the target with C-string semantics — a NUL truncates it;
    // Node's fs layer rejects NUL outright, so the redaction key must be
    // the truncated form git will actually echo.
    const target = m[1].split('\0')[0] ?? '';
    if (head.truncated && !m[0].endsWith('\n')) {
      // The gitdir line is cut at the head boundary: git echoes the
      // WHOLE target, so an exact partial key would leave the tail on
      // the wire (a multibyte cut could even end it in U+FFFD) — the
      // prefix-token arm handles it. Key on the NUL-truncated target:
      // git's C-string read never echoes past a NUL, so a key built
      // from the raw capture would never match.
      const key = target.replace(/\uFFFD+$/, '');
      if (key) out.truncatedKeys.push(key);
      return out;
    }
    const gitdir = path.resolve(path.dirname(dotgit), target);
    const dirs: string[] = [];
    // git echoes the REALPATHED form of these paths (macOS /tmp ->
    // /private/tmp and any user-created symlink component), so redact
    // both the literal and the canonical spelling of every candidate.
    const push = async (dir: string): Promise<void> => {
      dirs.push(dir);
      try {
        dirs.push(await fsPromises.realpath(dir));
      } catch {
        // A dangling target leaves only the literal spelling to redact.
      }
    };
    await push(gitdir);
    let canonical = gitdir;
    try {
      canonical = await fsPromises.realpath(gitdir);
    } catch {
      // Dangling gitdir: only the literal can be redacted anyway.
    }
    // git's authoritative pointer to the shared config dir: the
    // `commondir` file inside the gitdir (relative to it). The
    // worktrees-layout heuristic is the fallback for gitdirs without one
    // (a relocated admin dir has no worktrees-named parent).
    const common = await readHead(path.join(canonical, 'commondir'), 4096);
    if (common !== null) {
      // Same C-string semantics as the gitdir target: git truncates the
      // pointer at a NUL, so the redaction key must be the truncated
      // form git will actually echo.
      const commonText = common.text.split('\0')[0] ?? '';
      if (common.truncated && !commonText.includes('\n')) {
        const key = commonText.trim().replace(/\uFFFD+$/, '');
        if (key) out.truncatedKeys.push(key);
      } else {
        const first = commonText.split('\n', 1)[0].trim();
        // git resolves the pointer against the gitdir it read; the echo
        // can carry either spelling (the literal the user configured, or
        // the canonical form git realpaths at setup).
        if (first) {
          await push(path.resolve(gitdir, first));
          if (canonical !== gitdir) await push(path.resolve(canonical, first));
        }
      }
    }
    for (const base of new Set([gitdir, canonical])) {
      if (path.basename(path.dirname(base)) === 'worktrees') {
        await push(path.dirname(path.dirname(base)));
      }
    }
    out.dirs = dirs;
    return out;
  } catch {
    return out;
  }
}

// The first `cap` bytes of a file as utf8 plus whether the file continues
// past them, or null when unreadable. The daemon is long-lived and these
// files are workspace-controlled, so the read must never be sized by the
// file itself.
async function readHead(
  file: string,
  cap: number,
): Promise<{ text: string; truncated: boolean } | null> {
  let handle: fsPromises.FileHandle | undefined;
  try {
    // O_NONBLOCK prevents a workspace-controlled FIFO from pinning a libuv
    // worker thread; verify the opened fd is a regular file before reading.
    handle = await fsPromises.open(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
    );
    if (!(await handle.stat()).isFile()) return null;
    const buf = Buffer.alloc(cap + 1);
    const { bytesRead } = await handle.read(buf, 0, cap + 1, 0);
    return {
      text: buf.toString('utf8', 0, Math.min(bytesRead, cap)),
      truncated: bytesRead > cap,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The client-visible bound, applied to every string this module hands out.
 *
 * It counts UTF-16 units, so it can land between the halves of an astral
 * character and leave a lone surrogate that JSON carries and a browser draws
 * as a replacement glyph. Drop the orphan.
 */
function sliceWellFormed(text: string, max: number): string {
  const sliced = text.slice(0, max);
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

function boundForClient(full: string): string {
  return sliceWellFormed(full, GIT_ERROR_MESSAGE_MAX);
}

function findLastDiagnosticLineStart(text: string): number {
  let lineStart = 0;
  let last = -1;
  while (lineStart < text.length) {
    const nl = text.indexOf('\n', lineStart);
    const prefix = text.slice(lineStart, lineStart + 7).toLowerCase();
    if (prefix === 'fatal: ' || prefix === 'error: ') {
      last = lineStart;
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return last;
}

// Keep the final `fatal:`/`error:` line visible when earlier fetch listings,
// gc.log warnings, or git advice push it past the 512-char client bound.
// Classification's loose keyword arms continue reading `boundForClient(full)`
// so trailing attacker-controlled values cannot pull keywords into scope.
function boundGitFailureForClient(full: string): string {
  if (full.length <= GIT_ERROR_MESSAGE_MAX) return full;
  const tailStart = findLastDiagnosticLineStart(full);
  if (tailStart === -1) return boundForClient(full);
  const nl = full.indexOf('\n', tailStart);
  const tailLineEnd = nl === -1 ? full.length : nl;
  if (tailLineEnd <= GIT_ERROR_MESSAGE_MAX) return boundForClient(full);
  const tail = full.slice(tailStart);
  const ellipsis = '\n...\n';
  const headBudget = GIT_ERROR_MESSAGE_MAX - ellipsis.length - tail.length;
  if (headBudget <= 0) {
    // An oversized final diagnostic line cannot fit whole beside the head.
    // Keep a bounded head prefix (where stash-pull recovery notices live)
    // plus the start of that diagnostic line inside the client cap.
    const bodyBudget = GIT_ERROR_MESSAGE_MAX - ellipsis.length;
    const headRegion = full.slice(0, tailStart).replace(/\r?\n$/, '');
    const head = sliceWellFormed(headRegion, Math.floor(bodyBudget / 2));
    if (!head) return boundForClient(tail);
    const tailPart = sliceWellFormed(tail, bodyBudget - head.length);
    return `${head}${ellipsis}${tailPart}`;
  }
  let head = full.slice(0, headBudget);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    head = head.slice(0, -1);
  }
  if (!head) return boundForClient(tail);
  return `${head}${ellipsis}${tail}`;
}

/**
 * Workspace paths out, and bounded to what a client may be shown. For text
 * that reaches a browser but did not come from a git *failure* — a lock
 * reason, say, which anyone who can run git in the repository writes.
 */
export async function redactGitMessage(
  detail: string,
  cwd: string,
): Promise<string> {
  return boundForClient(await redactGitPaths(detail, cwd));
}

/**
 * git's own words for a failure, with workspace paths redacted.
 *
 * `full` is what classification reads and `message` is what a client may
 * see: slicing before matching would cut a long lock line's second line off
 * before its `could not …` prefix (a deeply nested workspace path pushes the
 * two-line lock chain past the cap) and misread a config-write failure as an
 * unclassified 500. Only the client-visible half is bounded.
 */
export async function gitErrorText(
  err: unknown,
  cwd: string,
): Promise<{ full: string; message: string }> {
  // Read stdout + stderr rather than err.message, which embeds the full
  // command line and would false-positive on flags like --set-upstream
  // present in every push invocation. Redacting first also avoids false
  // positives when the workspace path itself contains a keyword ("dirty").
  let detail: string;
  if (err && typeof err === 'object' && ('stdout' in err || 'stderr' in err)) {
    const e = err as { stdout?: string; stderr?: string };
    // Empty parts are dropped so a genuine single-line message always sits
    // at line 1: the anchored shapes in `sendGitError` match line 1 (or the
    // documented two-line lock chain) ONLY, because a config-chosen value (a
    // URL or a fetch refspec) can carry a real newline and inject a
    // line-initial prefix of the attacker's choice deeper in the text.
    detail = [e.stdout, e.stderr]
      .filter((part) => typeof part === 'string' && part.length > 0)
      .join('\n');
  } else {
    detail = err instanceof Error ? err.message : String(err);
  }
  const full = await redactGitPaths(detail, cwd);
  return { full, message: boundForClient(full) };
}

export async function sendGitError(
  res: Response,
  err: unknown,
  route: string,
  sendBridgeError: SendBridgeError,
  cwd: string,
): Promise<void> {
  const { full: fullMessage, message } = await gitErrorText(err, cwd);
  const clientMessage = boundGitFailureForClient(fullMessage);

  // git's remote config-write failures echo the name as `remote.<name>`
  // (no space) and the URL verbatim. Every remote-shape branch below is
  // anchored to git's own message START (line 1 of the composed detail),
  // because a config-chosen name or URL can carry any keyword — `a remote
  // b already exists`, `no such remote`, even `could not remove config
  // section` — and a config-chosen VALUE can carry a real newline, so any
  // deeper line is attacker-controllable. A lock surfaces as git's own
  // two-line chain (`could not lock config file …` followed by the write
  // failure); everything else git reports in these shapes is single-line.
  if (
    /^(?:error|fatal): could not (?:remove config section |set 'remote\.|unset 'branch\.)/i.test(
      fullMessage,
    ) ||
    /^(?:error|fatal): could not lock config file [^\n]*\n(?:error|fatal): could not (?:remove config section |set 'remote\.|unset 'branch\.)/i.test(
      fullMessage,
    )
  ) {
    res
      .status(409)
      .json({ error: 'git_config_write_failed', message: clientMessage });
    return;
  }
  if (/^(?:error|fatal): remote .+ already exists\.?\s*$/i.test(fullMessage)) {
    res
      .status(409)
      .json({ error: 'remote_already_exists', message: clientMessage });
    return;
  }
  if (/^(?:error|fatal): No such remote: /i.test(fullMessage)) {
    res.status(404).json({ error: 'no_such_remote', message: clientMessage });
    return;
  }
  // Our own removal-verification throw (a plain Error, no git prefix):
  // a remote NAMED after this text must not be claimed by it. The
  // pushInsteadOf pre-flight reuses this message pre-destruction (the
  // row is still listed, so the panel's stale-list re-read is a
  // harmless no-op there).
  if (/^remote still configured after removal$/i.test(fullMessage)) {
    res
      .status(409)
      .json({ error: 'remote_still_configured', message: clientMessage });
    return;
  }
  // Our own remove pre-flight refusal (a plain Error, no git prefix):
  // the section lives in an include.path'd file git's rm cannot write,
  // and spawning rm would destroy the tracking refs and upstream keys
  // before failing — so nothing was mutated.
  if (/^remote section lives in an included config file$/i.test(fullMessage)) {
    res.status(409).json({
      error: 'remote_section_in_included_file',
      message: clientMessage,
    });
    return;
  }
  // git dies parsing a configured fetch refspec before mutating anything:
  // the row stays, nothing was destroyed, and the cause is nameable.
  if (/^(?:error|fatal): invalid refspec/i.test(fullMessage)) {
    res
      .status(409)
      .json({ error: 'remote_config_unparsable', message: clientMessage });
    return;
  }
  // Our own add AND remove pre-flight refusal (a plain Error, no git
  // prefix): the name exists in an inherited scope — add refuses because
  // git's duplicate check cannot see it; remove refuses because git rm
  // would destroy the local half first while the survivor keeps the name
  // resolving.
  if (/^remote already configured in an inherited scope$/i.test(fullMessage)) {
    res
      .status(409)
      .json({ error: 'remote_shadows_inherited', message: clientMessage });
    return;
  }
  // `git pull` appends these exact fatal lines at the end of stderr after
  // fetch updates, gc.log warnings, and advice lines that routinely push them
  // past the 512-char client slice; end-anchor so a newline-bearing URL echoed
  // mid-stderr cannot steer an unrelated error into `diverged`, and classify
  // before the loose keyword arms so a fetched branch name like `dirty`
  // cannot misclassify it.
  if (
    /(?:^|\n)fatal: (?:Need to specify how to reconcile divergent branches|Not possible to fast-forward, aborting)\.?[\r\n]*$/i.test(
      fullMessage,
    )
  ) {
    res.status(409).json({ error: 'diverged', message: clientMessage });
    return;
  }
  // The loose keyword branches match the BOUNDED slice, not the full
  // detail: an unbounded keyword scan reclassifies a long push/pull
  // output by any path or URL past the cap (a `dirty-cache.git` URL at
  // char 600 is not a dirty tree).
  if (
    /not a git repository/i.test(message) ||
    /invalid reference/i.test(message)
  ) {
    res
      .status(404)
      .json({ error: 'not_a_git_repository', message: clientMessage });
    return;
  }
  if (
    /dirty|uncommitted|would be overwritten|would lose untracked/i.test(message)
  ) {
    res
      .status(409)
      .json({ error: 'dirty_working_tree', message: clientMessage });
    return;
  }
  if (/already exists/i.test(message)) {
    res
      .status(409)
      .json({ error: 'branch_already_exists', message: clientMessage });
    return;
  }
  if (/nothing to commit/i.test(message)) {
    res
      .status(400)
      .json({ error: 'nothing_to_commit', message: clientMessage });
    return;
  }
  if (/detached HEAD/i.test(message)) {
    res.status(409).json({ error: 'detached_head', message: clientMessage });
    return;
  }
  if (/no upstream|no tracking information/i.test(message)) {
    res.status(400).json({ error: 'no_upstream', message: clientMessage });
    return;
  }
  // Unclassified failure: keep the operator log line but forward a redacted
  // message so the raw git output never reaches the client.
  sendBridgeError(res, new Error(clientMessage), { route });
}

async function handleBranches(
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  assertGenerationOpen?: () => void,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  try {
    assertGenerationOpen?.();
    const result = await getCachedGitBranches(cwd, env);
    assertGenerationOpen?.();
    res.status(200).json({
      v: 1,
      workspaceCwd: cwd,
      available: true,
      local: result.local,
      remote: result.remote,
      tags: result.tags,
      recent: result.recent,
      head: result.head,
      detached: result.detached,
    });
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    await sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

async function handleCheckout(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const ref = body['ref'];
  if (typeof ref !== 'string' || !ref.trim()) {
    res.status(400).json({ error: 'missing_ref', message: 'ref is required' });
    return;
  }
  if (!isValidCheckoutRef(ref)) {
    res
      .status(400)
      .json({ error: 'invalid_ref', message: 'Invalid checkout ref' });
    return;
  }
  if (body['stash'] !== undefined && typeof body['stash'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_stash', message: 'stash must be a boolean' });
    return;
  }
  if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_force', message: 'force must be a boolean' });
    return;
  }
  const stash = body['stash'] === true;
  const force = body['force'] === true;
  if (stash && force) {
    res.status(400).json({
      error: 'invalid_stash_force',
      message: 'stash and force are mutually exclusive',
    });
    return;
  }
  try {
    const result = await gitCheckout(cwd, ref.trim(), { stash, force }, env);
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    res.status(200).json(result);
  } catch (err) {
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    if (err instanceof GitCheckoutFailure) {
      // A typed refusal or a failure the core already recovered from: the
      // repository is in a known state and the code tells the client what
      // it can offer next. A kept stash entry rides along as data so the
      // client can render its whereabouts as a standing warning.
      // Checkout refusals lead with that kept-stash-entry notice, so they
      // keep head-only slicing instead of pull's tail-preserving bound.
      res.status(409).json({
        error: err.code,
        message: await redactGitMessage(err.message, cwd),
        ...(err.stashSha ? { stashSha: err.stashSha } : {}),
      });
      return;
    }
    await sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

async function handleCreateBranch(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const name = body['name'];
  if (
    typeof name !== 'string' ||
    !isValidRefName(name) ||
    name.startsWith('-')
  ) {
    res
      .status(400)
      .json({ error: 'invalid_branch_name', message: 'Invalid branch name' });
    return;
  }
  const rawStartPoint = body['startPoint'];
  if (rawStartPoint !== undefined && typeof rawStartPoint !== 'string') {
    res.status(400).json({
      error: 'invalid_start_point',
      message: 'startPoint must be a string',
    });
    return;
  }
  const startPoint =
    typeof rawStartPoint === 'string'
      ? rawStartPoint.trim() || undefined
      : undefined;
  if (startPoint !== undefined && !isValidCheckoutRef(startPoint)) {
    res
      .status(400)
      .json({ error: 'invalid_start_point', message: 'Invalid start point' });
    return;
  }
  try {
    const result = await gitCreateBranch(cwd, name, startPoint, env);
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    res.status(200).json(result);
  } catch (err) {
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    await sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

async function handlePush(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  if (
    body['setUpstream'] !== undefined &&
    typeof body['setUpstream'] !== 'boolean'
  ) {
    res.status(400).json({
      error: 'invalid_set_upstream',
      message: 'setUpstream must be a boolean',
    });
    return;
  }
  if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_force', message: 'force must be a boolean' });
    return;
  }
  const setUpstream = body['setUpstream'] === true;
  const force = body['force'] === true;
  try {
    const result = await gitPush(cwd, { setUpstream, force }, env);
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    res.status(200).json(result);
  } catch (err) {
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    await sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

async function handlePull(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  if (body['rebase'] !== undefined && typeof body['rebase'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_rebase', message: 'rebase must be a boolean' });
    return;
  }
  if (
    body['fetchOnly'] !== undefined &&
    typeof body['fetchOnly'] !== 'boolean'
  ) {
    res.status(400).json({
      error: 'invalid_fetch_only',
      message: 'fetchOnly must be a boolean',
    });
    return;
  }
  if (body['stash'] !== undefined && typeof body['stash'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_stash', message: 'stash must be a boolean' });
    return;
  }
  if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_force', message: 'force must be a boolean' });
    return;
  }
  const rebase = body['rebase'] === true;
  const fetchOnly = body['fetchOnly'] === true;
  const stash = body['stash'] === true;
  const force = body['force'] === true;
  if (stash && force) {
    res.status(400).json({
      error: 'invalid_stash_force',
      message: 'stash and force are mutually exclusive',
    });
    return;
  }
  if (fetchOnly && (stash || force)) {
    res.status(400).json({
      error: 'invalid_fetch_only_combination',
      message: 'fetchOnly cannot be combined with stash or force',
    });
    return;
  }
  try {
    const result = await gitPull(cwd, { rebase, fetchOnly, stash, force }, env);
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    // A successful stash pull can still carry git's notice about a failed
    // restore, which embeds absolute paths like any other git output.
    res
      .status(200)
      .json({ ...result, output: await redactGitPaths(result.output, cwd) });
  } catch (err) {
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    if (err instanceof GitPullFailure) {
      // A typed refusal or a failure the core already recovered from: the
      // repository is in a known state and the code tells the client what
      // it can offer next. Pull failures may append Git's trailing
      // `fatal:`/`error:` line after a leading recovery notice, so preserve
      // both head and tail instead of checkout's head-only slice.
      res.status(409).json({
        error: err.code,
        message: boundGitFailureForClient(
          await redactGitPaths(err.message, cwd),
        ),
      });
      return;
    }
    await sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

async function handleCommit(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const message = body['message'];
  if (typeof message !== 'string' || !message.trim()) {
    res
      .status(400)
      .json({ error: 'missing_message', message: 'message is required' });
    return;
  }
  if (body['all'] !== undefined && typeof body['all'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_all', message: 'all must be a boolean' });
    return;
  }
  const all = body['all'] === true;
  try {
    const result = await gitCommit(cwd, message.trim(), { all }, env);
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    res.status(200).json(result);
  } catch (err) {
    await Promise.all([
      invalidateGitBranchesCache(cwd),
      invalidateWorktreeGitCache(cwd),
    ]);
    await sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

export function registerWorkspaceGitBranchRoutes(
  app: Application,
  deps: {
    boundWorkspace: string;
    sendBridgeError: SendBridgeError;
    isWorkspaceTrusted?: () => boolean;
    captureGenerationAssertion?: () => (() => void) | undefined;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  app.get('/workspace/git/branches', (_req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    void handleBranches(
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/branches',
      deps.captureGenerationAssertion?.(),
    );
  });
  app.post(
    '/workspace/git/checkout',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (deps.isWorkspaceTrusted?.() === false) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      try {
        deps.captureGenerationAssertion?.()?.();
      } catch (err) {
        deps.sendBridgeError(res, err, {
          route: 'POST /workspace/git/checkout',
        });
        return;
      }
      void handleCheckout(
        req,
        res,
        deps.boundWorkspace,
        deps.sendBridgeError,
        'POST /workspace/git/checkout',
      );
    },
  );
  app.post(
    '/workspace/git/branch',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (deps.isWorkspaceTrusted?.() === false) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      try {
        deps.captureGenerationAssertion?.()?.();
      } catch (err) {
        deps.sendBridgeError(res, err, {
          route: 'POST /workspace/git/branch',
        });
        return;
      }
      void handleCreateBranch(
        req,
        res,
        deps.boundWorkspace,
        deps.sendBridgeError,
        'POST /workspace/git/branch',
      );
    },
  );
  app.post('/workspace/git/push', deps.mutate({ strict: true }), (req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    try {
      deps.captureGenerationAssertion?.()?.();
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'POST /workspace/git/push' });
      return;
    }
    void handlePush(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'POST /workspace/git/push',
    );
  });
  app.post('/workspace/git/pull', deps.mutate({ strict: true }), (req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    try {
      deps.captureGenerationAssertion?.()?.();
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'POST /workspace/git/pull' });
      return;
    }
    void handlePull(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'POST /workspace/git/pull',
    );
  });
  app.post(
    '/workspace/git/commit',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (deps.isWorkspaceTrusted?.() === false) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      try {
        deps.captureGenerationAssertion?.()?.();
      } catch (err) {
        deps.sendBridgeError(res, err, {
          route: 'POST /workspace/git/commit',
        });
        return;
      }
      void handleCommit(
        req,
        res,
        deps.boundWorkspace,
        deps.sendBridgeError,
        'POST /workspace/git/commit',
      );
    },
  );
}

export function registerWorkspaceQualifiedGitBranchRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  app.get('/workspaces/:workspace/git/branches', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/branches';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (!cwd) return;
    void handleBranches(
      res,
      cwd,
      deps.sendBridgeError,
      route,
      () => runtime.generationGuard?.assertOpen(),
      runtime.env.effectiveEnv,
    );
  });
  app.post(
    '/workspaces/:workspace/git/checkout',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/checkout';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handleCheckout(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/branch',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/branch';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handleCreateBranch(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/push',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/push';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handlePush(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/pull',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/pull';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handlePull(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/commit',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/commit';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handleCommit(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
}
