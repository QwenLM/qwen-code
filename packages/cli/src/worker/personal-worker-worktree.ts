/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, realpath, rmdir } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  execGit,
  isUnsafeIndexPath,
} from '@qwen-code/serve/workspace-git-read.js';
import { z } from 'zod';
import type { RelayedWorkerRequest } from './personal-worker-agent.js';
import {
  PersonalWorkerGitConfigError,
  lstatOptional,
  resolvePersonalWorkerGitLayout,
  sanitizedGitEnv,
  scanPersonalWorkerGitConfig,
  type PersonalWorkerGitLayout,
} from './personal-worker-git-layout.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';
import {
  evaluateDirectoryAccess,
  hasControlChars,
  isPathWithinRoots,
  isPrivateQwenStatePath,
} from './personal-worker-policy.js';

type Obj = Record<string, unknown>;
type Roots = readonly string[];
type Layout = PersonalWorkerGitLayout;
type Blk = { code: string; overridable: boolean; message: string };
type Reply = { status: number; body: Obj; errorCode?: string };

const CONT = '.qwen-worker-worktrees';
const D1 = 'worktree_parent_outside_allowed_roots';
const HOOK = `core.hooksPath=${devNull}`;
const HEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const BAD_REF =
  /^[-/.]|\/$|[\s~^:?*[\]\\]|@{|\.\.|\/\/|\/\.|\.(?:\/|$)|\.lock(?:\/|$)/;
const BUSY_STR =
  'index.lock HEAD.lock MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG rebase-merge rebase-apply sequencer locked';
const BUSY = BUSY_STR.split(' ');
const noCtrl = (s: string) => !hasControlChars(s);
const safe = (n: number) => z.string().min(1).max(n).refine(noCtrl);
const oB = z.boolean().optional();
const oS = z.string().optional();
const oP = safe(1024).optional();
const op = z.enum([
  'inspect',
  'create',
  'preflightRemove',
  'remove',
  'removeWithBranch',
]);
const rA = { operation: op, path: safe(1024), markerId: safe(128) };
const rB = { branchName: oS, baseRef: oS, parentPath: oP };
const rC = { sourceMainRepoRoot: oP, existingBranch: oB, force: oB };
const rD = {
  deleteBranch: oB,
  forceDeleteBranch: oB,
  expectedBranch: safe(256).optional(),
};
const ReqSchema = z.object({ ...rA, ...rB, ...rC, ...rD });
type Req = z.infer<typeof ReqSchema>;

let activeOps = 0;
const locks = new Set<string>();
const ok = (body: Obj): Reply => ({ status: 200, body });
function fail(status: number, code: string, ex?: Obj, err?: string): Reply {
  const error = err ?? code.replaceAll('_', ' ');
  return { status, errorCode: code, body: { error, code, ...ex } };
}
const scopeErr = () => fail(409, 'worktree_scope_invalid');
const refErr = () => fail(400, 'worktree_invalid_ref');
const isReply = (v: unknown): v is Reply =>
  typeof v === 'object' && v !== null && 'status' in v;
const stat = (...ps: string[]) => lstatOptional(path.join(...ps));
const trim = (p: Promise<string>) => p.catch(() => '').then((s) => s.trim());
const okGit = (p: Promise<unknown>) => p.then(() => true).catch(() => false);
const isRef = (v: string) =>
  v.length > 0 && v.length <= 256 && !hasControlChars(v) && !BAD_REF.test(v);
const isBranch = (v: unknown): v is string =>
  typeof v === 'string' && v !== 'HEAD' && isRef(v);
function blk(code: string, overridable = false, m?: string): Blk {
  return { code, overridable, message: m ?? code.replaceAll('_', ' ') };
}
async function withLock(dir: string, fn: () => Promise<Reply>) {
  if (locks.has(dir)) return fail(429, 'worktree_busy');
  locks.add(dir);
  try {
    return await fn();
  } finally {
    locks.delete(dir);
  }
}
function slug(raw: string, fb: string, max: number) {
  let s = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-');
  s = s.replace(/^[^A-Za-z0-9]+|[-.]+$/g, '').slice(0, max);
  s = s.replace(/[-.]+$/, '');
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s) ? s : fb;
}
function mkPre(
  root: string,
  blockers: Blk[],
  branch: string | null = null,
  [dirtyCount, untrackedCount, unpushedCount, ignoredCount] = [0, 0, 0, 0],
  linked = false,
  {
    alreadyRemoved,
    scanComplete = false,
  }: {
    alreadyRemoved?: true;
    scanComplete?: boolean;
  } = {},
) {
  const ov = blockers.length > 0 && blockers.every((b) => b.overridable);
  const a = {
    isLinkedWorktree: linked,
    canonicalRoot: root,
    branch,
    ...(branch === null || isBranch(branch)
      ? { supportsExpectedBranch: true }
      : {}),
  };
  const b = { canRemove: linked && !blockers.length, forceOverridable: ov };
  const c = {
    blockers,
    dirtyCount,
    untrackedCount,
    unpushedCount,
    ignoredCount,
    scanComplete,
  };
  return { ...a, ...b, ...c, ...(alreadyRemoved ? { alreadyRemoved } : {}) };
}
function rGit(l: Layout, dl: number) {
  const env = sanitizedGitEnv();
  const base = ['--no-pager', ...NO_EXEC_CONFIG, '-c', HOOK];
  const run = (cwd: string, a: string[], ro = true, maxBytes = 4_194_304) => {
    const args = [...base, ...(ro ? ['--no-optional-locks'] : []), ...a];
    const opts = { cwd, env, timeout: Math.max(1, dl - Date.now()), maxBytes };
    return execGit(args, opts).then((b) => b.toString('utf8'));
  };
  const wt = [`--git-dir=${l.gitDir}`, `--work-tree=${l.repoRoot}`];
  return {
    m: (ro: boolean, ...a: string[]) =>
      run(l.mainRepoRoot, [`--git-dir=${l.commonDir}`, ...a], ro, 524_288),
    w: (...a: string[]) => run(l.repoRoot, [...wt, ...a]),
  };
}
async function realRoots(rs: Roots) {
  const ps = await Promise.all(rs.map((r) => realpath(r).catch(() => '')));
  return [...new Set(ps.filter(Boolean))];
}
// A worktree checkout is a normal directory, so without this a second create
// could nest itself inside one and pollute that workspace's `git status`.
const WORKTREE_NS = `${path.sep}.qwen-worker-worktrees${path.sep}`;
const insideWorktreeNs = (d: string) => `${d}${path.sep}`.includes(WORKTREE_NS);
const badParent = (d: string, l: Layout) =>
  isPrivateQwenStatePath(d) ||
  isPathWithinRoots(d, [l.mainRepoRoot, l.commonDir]);
async function isRealDir(d: string, rs: Roots) {
  const i = await lstatOptional(d);
  if (!i || i.isSymbolicLink() || !i.isDirectory()) return false;
  const r = await realpath(d).catch(() => '');
  return r === d && isPathWithinRoots(d, rs) && !isPrivateQwenStatePath(d);
}
async function checkId(d: string, mid: string, rs: Roots) {
  const a = await evaluateDirectoryAccess(d, rs);
  if (!a.allowed) return a.reason;
  const okP = a.canonicalPath === d;
  const id = okP ? await workspaceIdentity(d).catch(() => null) : null;
  return id?.markerId === mid ? 'ok' : 'denied';
}
async function loadLayout(d: string, rs: Roots, dl: number, id?: string) {
  try {
    const l = await resolvePersonalWorkerGitLayout(d, rs, dl);
    if (id && l.identity !== id) return scopeErr();
    await scanPersonalWorkerGitConfig(l, dl);
    return l;
  } catch (e) {
    const cfg = e instanceof PersonalWorkerGitConfigError;
    return cfg ? fail(409, 'workspace_git_unavailable') : scopeErr();
  }
}
async function resolveParent(l: Layout, rs: Roots, p: string, eq: boolean) {
  const cRoots = await realRoots(rs);
  async function eligible(dir: string) {
    if (badParent(dir, l) || insideWorktreeNs(dir)) return false;
    for (let current = dir; isPathWithinRoots(current, cRoots); ) {
      if (await stat(current, '.git').catch(() => true)) return false;
      const next = path.dirname(current);
      if (next === current) break;
      current = next;
    }
    return true;
  }
  const suggestedParents: string[] = [];
  for (const root of cRoots)
    if (await eligible(root)) suggestedParents.push(root);
  const pa = await evaluateDirectoryAccess(p, rs);
  const cp = pa.allowed ? pa.canonicalPath : undefined;
  const parent = cp && (!eq || cp === p) ? cp : undefined;
  const valid = parent ? await eligible(parent) : false;
  const parentDir = parent ?? p;
  const cmd = `qwen worker roots add ${JSON.stringify(parentDir)}`;
  const hint = !valid && !parent ? cmd : undefined;
  return { cRoots, suggestedParents, parent, valid, parentDir, hint };
}

async function handleInspect(p: Req, rs: Roots, dl: number) {
  const hasG = await stat(p.path, '.git');
  const l = hasG ? await loadLayout(p.path, rs, dl) : null;
  if (isReply(l)) return l;
  const g = l ? rGit(l, dl) : null;
  const rf =
    'for-each-ref --sort=-committerdate --count=200 --format=%(refname:short) refs/heads';
  const [par, br, refs] = l
    ? await Promise.all([
        resolveParent(l, rs, path.dirname(l.mainRepoRoot), true),
        trim(g!.w('symbolic-ref', '--quiet', '--short', 'HEAD')),
        trim(g!.m(true, ...rf.split(' '))),
      ])
    : [null, '', ''];
  if (l && isReply(await loadLayout(p.path, rs, dl, l.identity)))
    return scopeErr();
  const out: Obj = {
    isGitRepo: Boolean(l),
    isLinkedWorktree: l?.kind === 'linked-worktree',
    mainRepoRoot: l?.mainRepoRoot ?? null,
    currentBranch: br || null,
    branches: refs ? refs.split(/\r?\n/) : [],
    defaultTargetParent: par?.valid ? par.parentDir : null,
    canCreate: Boolean(par?.valid),
    suggestedParents: par?.suggestedParents ?? [],
  };
  if (!l) out['createBlocker'] = 'worktree_not_git_repo';
  else if (!par!.valid) {
    out['createBlocker'] = D1;
    out['parentDir'] = par!.parentDir;
    if (par!.hint) out['hint'] = par!.hint;
  }
  return ok(out);
}

async function handleCreate(p: Req, rs: Roots, dl: number) {
  if (!isBranch(p.branchName)) return refErr();
  const branch = p.branchName;
  const ex = p.existingBranch === true;
  const baseRef = p.baseRef ?? 'HEAD';
  if (!ex && baseRef !== 'HEAD' && !isRef(baseRef)) return refErr();
  if (!(await stat(p.path, '.git'))) return fail(409, 'worktree_not_git_repo');
  const l = await loadLayout(p.path, rs, dl);
  if (isReply(l)) return l;
  return withLock(l.commonDir, async () => {
    const g = rGit(l, dl);
    const ref = `refs/heads/${branch}`;
    if (!(await okGit(g.m(true, 'check-ref-format', ref)))) return refErr();
    const { mainRepoRoot } = l;
    const reqP = p.parentPath ?? path.dirname(mainRepoRoot);
    const par = await resolveParent(l, rs, reqP, false);
    if (!par.valid || !par.parent) {
      const { parentDir, suggestedParents, hint } = par;
      const exD: Obj = { parentDir, suggestedParents };
      return fail(409, D1, hint ? { ...exD, hint } : exD, hint);
    }
    // Match the exact ref from the full list: a prefix match would confuse
    // `foo` with `foo/bar`, and a case-folded sibling is the same physical
    // ref on a case-insensitive store even when one side is packed.
    const headsOut = await g
      .m(true, 'for-each-ref', '--format=%(refname)', 'refs/heads')
      .catch(() => null);
    if (headsOut === null) return fail(500, 'worktree_git_failed');
    const names = headsOut.split('\n').filter(Boolean);
    const exists = names.includes(ref);
    if (names.some((n) => n !== ref && n.toLowerCase() === ref.toLowerCase()))
      return fail(409, 'worktree_branch_conflict');
    if (ex !== exists)
      return ex ? refErr() : fail(409, 'worktree_branch_conflict');
    if (ex) {
      const wtC = g.m(true, 'worktree', 'list', '--porcelain');
      const wt = await wtC.catch(() => null);
      if (wt === null || wt.split(/\r?\n/).includes(`branch ${ref}`))
        return fail(409, 'worktree_branch_conflict');
    }
    const rv = `${ex ? ref : baseRef}^{commit}`;
    const ra = ['rev-parse', '--verify', '--end-of-options', rv];
    const baseCommit = await trim(ex ? g.m(true, ...ra) : g.w(...ra));
    if (!HEX.test(baseCommit)) return refErr();
    const rSlug = slug(path.basename(mainRepoRoot), 'repo', 64);
    const dir = path.join(par.parent, CONT, rSlug);
    for (const d of [path.join(par.parent, CONT), dir])
      if ((await stat(d)) && !(await isRealDir(d, par.cRoots)))
        return scopeErr();
    const base = slug(branch, 'wt', 48);
    const h6 = createHash('sha256').update(branch).digest('hex').slice(0, 6);
    let dst = path.join(dir, base);
    if (await stat(dst)) dst = path.join(dir, `${base}-${h6}`);
    const inR = isPathWithinRoots(dst, par.cRoots);
    if (dst.length > 1024 || !inR || badParent(dst, l)) return scopeErr();
    await mkdir(dir, { recursive: true });
    const badD = !(await isRealDir(dir, par.cRoots));
    if (badD || isReply(await loadLayout(p.path, rs, dl, l.identity)))
      return scopeErr();
    // Different repositories can share a destination despite the commonDir lock.
    try {
      await mkdir(dst);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        return fail(409, 'worktree_path_conflict');
      throw error;
    }
    const { markerId } = await workspaceIdentity(dst);
    // Release only what this request reserved or created. A killed `worktree
    // add` can leave a registered entry behind, so drop that entry by path
    // before the empty reservation; never prune repository-wide.
    const release = async (dropRef: boolean, touched: boolean) => {
      if (touched) {
        const cg = rGit(l, Date.now() + 5_000);
        const list = await trim(
          cg.m(true, 'worktree', 'list', '--porcelain'),
        ).catch(() => '');
        if (list.split('\n').includes(`worktree ${dst}`)) {
          // A prunable entry cannot be removed while an empty directory
          // occupies its path; `-f -f` also clears a SIGKILLed
          // `locked initializing` entry.
          await rmdir(dst).catch(() => {});
          await okGit(
            cg.m(false, 'worktree', 'remove', '--force', '--force', '--', dst),
          );
        }
      }
      if ((await checkId(dst, markerId, rs)) === 'ok')
        await rmdir(dst).catch(() => {});
      // A failed CAS means the ref belongs to someone else: never touch it.
      if (dropRef && !ex) {
        const rg = rGit(l, Date.now() + 5_000);
        await okGit(rg.m(false, 'update-ref', '-d', ref, baseCommit));
      }
    };
    // Create a new branch with an explicit compare-and-swap so its ownership
    // is provable: `worktree add -b` can create the ref and then fail, and a
    // later rollback cannot tell that ref from one someone else created.
    if (!ex) {
      const zero = '0'.repeat(baseCommit.length);
      if (!(await okGit(g.m(false, 'update-ref', ref, baseCommit, zero)))) {
        await release(false, false);
        return fail(409, 'worktree_branch_conflict');
      }
    }
    const add = ['worktree', 'add', '--', dst, branch];
    if (!(await okGit(g.m(false, ...add)))) {
      await release(true, true);
      return fail(409, 'worktree_create_failed');
    }
    try {
      const wtL = await resolvePersonalWorkerGitLayout(dst, rs, dl);
      if (
        wtL.kind !== 'linked-worktree' ||
        wtL.commonDir !== l.commonDir ||
        (await checkId(dst, markerId, rs)) !== 'ok'
      )
        return scopeErr();
      return ok({
        canonicalPath: dst,
        markerId,
        branch,
        baseCommit,
        mainRepoRoot,
      });
    } catch {
      await release(true, true);
      return scopeErr();
    }
  });
}

// Three states, because "not found" and "could not finish looking" must never
// collapse into the same answer: the nested-repository blocker is not
// force-overridable, so a silently truncated scan would delete a real repository.
type NestedScan = 'none' | 'found' | 'incomplete';

// Source trees are walked before dependency trees so that a real repository in
// hand-written code is found even when `node_modules` alone would eat the budget.
async function scanNestedRepo(root: string, dl: number): Promise<NestedScan> {
  let seen = 0;
  let incomplete = false;
  const src: Array<[string, number]> = [[root, 0]];
  const dep: Array<[string, number]> = [];
  while (src.length || dep.length) {
    if (Date.now() > dl) return 'incomplete';
    const intoDep = src.length === 0;
    const [dir, d] = (intoDep ? dep : src).pop()!;
    const es = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!es) {
      incomplete = true;
      continue;
    }
    // A bare repository has no `.git` entry: HEAD + objects/ + refs/ is the
    // layout git itself recognises, and it is just as unrecoverable.
    const names = new Set(es.map((e) => e.name.toLowerCase()));
    if (d > 0 && names.has('head') && names.has('objects') && names.has('refs'))
      return 'found';
    for (const e of es) {
      // git discovers its directory through lstat, so a `.GIT` spelling is a
      // real repository on a case-insensitive volume and a symlinked `.git`
      // is a real repository everywhere. Both must count as found before the
      // generic symlink/directory filters below can skip them.
      if (e.name.toLowerCase() === '.git') {
        if (d > 0) return 'found';
        continue;
      }
      if (e.isSymbolicLink() || !e.isDirectory()) continue;
      if (++seen > 20_000) return 'incomplete';
      const next = [path.join(dir, e.name), d + 1] as [string, number];
      (intoDep || e.name === 'node_modules' ? dep : src).push(next);
    }
  }
  return incomplete ? 'incomplete' : 'none';
}
async function isAbsentInRoots(t: string, rs: Roots) {
  const norm = path.isAbsolute(t) && path.normalize(t) === t;
  if (!norm || isPrivateQwenStatePath(t) || (await stat(t))) return false;
  const cRoots = await realRoots(rs);
  if (!cRoots.length || !isPathWithinRoots(t, cRoots)) return false;
  for (let cur = path.dirname(t); ; cur = path.dirname(cur)) {
    if (await stat(cur)) return isRealDir(cur, cRoots);
    if (path.dirname(cur) === cur) return false;
  }
}

const L0: Layout | undefined = undefined;
// The last index entry can still be a gitlink or an unsafe path. Never
// authorize a removal from a prefix, even when dirty counts are optional.
async function checkIndex(l: Layout, deadline: number, blockers: Blk[]) {
  const child = spawn(
    'git',
    [
      '--no-pager',
      '--no-optional-locks',
      ...NO_EXEC_CONFIG,
      '-c',
      HOOK,
      `--git-dir=${l.gitDir}`,
      `--work-tree=${l.repoRoot}`,
      'ls-files',
      '--stage',
      '-z',
    ],
    {
      cwd: l.repoRoot,
      env: sanitizedGitEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: Math.max(1, deadline - Date.now()),
      killSignal: 'SIGKILL',
    },
  );
  const closed = once(child, 'close').then(
    ([code]) => code === 0,
    () => false,
  );
  let bytes = 0;
  let tail: Buffer = Buffer.alloc(0);
  let gitlink = false;
  let unsafe = false;
  try {
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024 || Date.now() >= deadline) return false;
      const data: Buffer = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let start = 0;
      for (;;) {
        const end = data.indexOf(0, start);
        if (end < 0) break;
        const entry = data.toString('utf8', start, end);
        start = end + 1;
        const tab = entry.indexOf('\t');
        if (tab < 0) return false;
        if (!unsafe && isUnsafeIndexPath(entry.slice(tab + 1))) {
          blockers.push(blk('worktree_scope_invalid'));
          unsafe = true;
        }
        if (!gitlink && entry.startsWith('160000 ')) {
          blockers.push(blk('worktree_submodule_unsupported'));
          gitlink = true;
        }
      }
      tail = data.subarray(start);
      if (tail.length > 65_536) return false;
    }
    return (await closed) && tail.length === 0;
  } catch {
    return false;
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await closed;
  }
}

async function evalPreflight(t: string, mid: string, rs: Roots, dl: number) {
  const stId = await checkId(t, mid, rs);
  if (stId === 'path_not_found') {
    if (!(await isAbsentInRoots(t, rs)))
      return fail(403, 'local_policy_denied');
    return {
      pre: mkPre(t, [], null, undefined, true, { alreadyRemoved: true }),
      layout: L0,
    };
  }
  if (stId !== 'ok') return fail(403, 'local_policy_denied');
  const blocked = (c: string) => ({ pre: mkPre(t, [blk(c)]), layout: L0 });
  const dotGit = await stat(t, '.git');
  if (!dotGit || dotGit.isDirectory()) return blocked('worktree_not_linked');
  const l = await loadLayout(t, rs, dl);
  if (isReply(l)) return blocked('worktree_scope_invalid');
  if (l.kind !== 'linked-worktree') return blocked('worktree_not_linked');
  const bs: Blk[] = [];
  if ((await Promise.all(BUSY.map((m) => stat(l.gitDir, m)))).some(Boolean))
    bs.push(blk('worktree_git_busy'));
  const g = rGit(l, dl);
  const qRev = (...a: string[]) =>
    trim(g.w('rev-parse', '--verify', '--quiet', ...a));
  const st =
    'status --porcelain=v1 --untracked-files=all --ignore-submodules=all -z';
  const listingDeadline = Math.min(dl, Date.now() + 10_000);
  const listing = rGit(l, listingDeadline);
  const [checked, flags, status, br, head] = await Promise.all([
    checkIndex(l, listingDeadline, bs),
    listing.w('ls-files', '-v', '-z').catch(() => null),
    listing.w(...st.split(' ')).catch(() => null),
    g
      .w('symbolic-ref', '--quiet', '--no-recurse', 'HEAD')
      .then((s) => s.match(/^refs\/heads\/(.+)\n$/)?.[1] ?? '')
      .catch(() => ''),
    qRev('HEAD^{commit}'),
  ]);
  let dirty = (flags ?? '')
    .split('\0')
    .filter((e) => /^[a-zS] /.test(e)).length;
  let untracked = 0;
  let nested = false;
  if (status !== null) {
    const toks = status.split('\0');
    for (let i = 0; i < toks.length; i++) {
      const e = toks[i];
      if (!e || e.length < 3) continue;
      if (e.startsWith('??')) {
        untracked++;
        if (e.endsWith('/') && (await stat(t, e.slice(3), '.git')))
          nested = true;
      } else {
        dirty++;
        if (/[RC]/.test(e.slice(0, 2))) i++;
      }
    }
  }
  // Leave time for the ignored-file count and final layout check.
  const scanDl = Math.min(dl, Date.now() + 10_000);
  const nestedScan = nested ? 'found' : await scanNestedRepo(t, scanDl);
  if (nestedScan === 'found') bs.push(blk('worktree_nested_repository'));
  if (nestedScan === 'incomplete')
    bs.push(
      blk(
        'workspace_git_unavailable',
        false,
        'Nested-repository scan incomplete',
      ),
    );
  const ig = await rGit(l, Math.min(dl, Date.now() + 10_000))
    .w(
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '-z',
    )
    .catch(() => null);
  const ignored = ig ? ig.split('\0').filter(Boolean).length : 0;
  if (!checked)
    bs.push(
      blk(
        'workspace_git_unavailable',
        false,
        'Index safety scan incomplete; cannot verify paths and gitlinks',
      ),
    );
  const gaps = [
    flags === null ? 'index flag scan incomplete' : '',
    status === null ? 'status scan incomplete' : '',
    ig === null ? 'ignored-file scan incomplete' : '',
  ].filter(Boolean);
  const partial = gaps.length > 0;
  const dMsg = `${dirty} modified, ${untracked} untracked, ${ignored} ignored${
    partial ? `, ${gaps.join(', ')}` : ''
  }`;
  if (dirty || untracked || ignored || partial)
    bs.push(blk('worktree_dirty', true, dMsg));
  const branch = br || null;
  let unpushed = 0;
  if (head) {
    const up = branch ? await qRev('--abbrev-ref', '@{upstream}') : '';
    const ex = branch
      ? [`--exclude=refs/heads/${branch}`, '--glob=refs/heads']
      : ['--branches'];
    const ra = up
      ? ['@{upstream}..HEAD']
      : ['HEAD', '--not', ...ex, '--remotes', '--tags'];
    const rawN = await trim(g.w('rev-list', '--count', ...ra));
    const n = Number.parseInt(rawN, 10);
    unpushed = Number.isFinite(n) && n >= 0 ? n : 1;
    const uc = branch
      ? 'worktree_unpushed_commits'
      : 'worktree_unretained_commit';
    if (unpushed > 0) bs.push(blk(uc, true));
  }
  if (isReply(await loadLayout(t, rs, dl, l.identity)))
    bs.push(blk('worktree_scope_invalid'));
  const pre = mkPre(
    t,
    bs,
    branch,
    [dirty, untracked, unpushed, ignored],
    true,
    {
      scanComplete: checked && nestedScan === 'none' && !partial,
    },
  );
  return { pre, layout: l };
}

async function handleRemove(p: Req, rs: Roots, dl: number) {
  const res = await evalPreflight(p.path, p.markerId, rs, dl);
  if (isReply(res)) return res;
  const { pre, layout: l } = res;
  if (pre.alreadyRemoved === true) {
    const sr = p.sourceMainRepoRoot;
    const acc = sr ? await evaluateDirectoryAccess(sr, rs) : null;
    const okS = acc?.allowed && acc.canonicalPath === sr;
    const src = okS ? await loadLayout(sr!, rs, dl) : null;
    if (src && !isReply(src))
      await okGit(rGit(src, dl).m(false, 'worktree', 'prune'));
    return ok({ ok: true, alreadyRemoved: true, branchDeleted: false });
  }
  const ov = p.force === true ? undefined : pre.blockers[0];
  const b = pre.blockers.find((x) => !x.overridable) ?? ov;
  if (b || !l) {
    const e = b ?? blk('worktree_not_linked');
    const {
      blockers,
      dirtyCount,
      untrackedCount,
      unpushedCount,
      ignoredCount,
      scanComplete,
    } = pre;
    const det = {
      blockers,
      dirtyCount,
      untrackedCount,
      unpushedCount,
      ignoredCount,
      scanComplete,
    };
    return fail(409, e.code, det, e.message);
  }
  return withLock(l.commonDir, async () => {
    const g = rGit(l, dl);
    const branch = p.expectedBranch;
    if (branch !== undefined) {
      const current = await g
        .w('symbolic-ref', '--quiet', '--no-recurse', 'HEAD')
        .catch(() => null);
      if (pre.branch !== branch || current !== `refs/heads/${branch}\n`)
        return fail(409, 'worktree_branch_changed');
    }
    const fl = p.force === true ? ['--force'] : [];
    const ra = ['worktree', 'remove', ...fl, '--', p.path];
    if (!(await okGit(g.m(false, ...ra))) || (await stat(p.path)))
      return fail(409, 'worktree_remove_failed');
    const c = path.dirname(p.path);
    if (path.basename(path.dirname(c)) === CONT) await rmdir(c).catch(() => {});
    let branchDeleted = false;
    let reason: string | undefined;
    if (p.deleteBranch === true && branch !== undefined) {
      const flg = p.forceDeleteBranch === true ? '-D' : '-d';
      // Removing the worktree first releases the only guard git has
      // ("branch is checked out"), so deleting the repository's own default
      // branch has to be refused here.
      const head = await trim(g.m(true, 'symbolic-ref', '--quiet', 'HEAD'));
      const remote = await g
        .m(true, 'for-each-ref', '--format=%(symref)', 'refs/remotes/*/HEAD')
        .catch(() => null);
      const locals = await trim(
        g.m(true, 'for-each-ref', '--format=%(refname)', 'refs/heads'),
      );
      const names = locals.split('\n').filter(Boolean);
      // Any remote's HEAD, not just `origin`'s: a repository cloned from a
      // non-origin remote (or renamed afterwards) still names its trunk this way.
      const trunks = (remote ?? '')
        .split('\n')
        .filter(Boolean)
        .map((r) => r.replace(/^refs\/remotes\/[^/]+\//, ''));
      const initial = await g
        .m(
          true,
          'config',
          '--local',
          '--no-includes',
          '--default',
          '',
          '--get',
          'init.defaultBranch',
        )
        .catch(() => null);
      const ref = `refs/heads/${branch}`;
      const isDefault =
        head === ref ||
        initial?.trim() === branch ||
        trunks.includes(branch) ||
        (names.length === 1 && names[0] === ref);
      // A case-folded sibling is the same physical ref on a case-insensitive
      // store (loose over packed). `branch -D` would delete both, so refuse.
      const folded = names.some(
        (n) => n !== ref && n.toLowerCase() === ref.toLowerCase(),
      );
      if (isDefault) reason = 'branch_is_default';
      else if (
        folded ||
        !names.includes(ref) ||
        remote === null ||
        initial === null ||
        (!head && !trunks.length)
      )
        reason = 'branch_retention_unknown';
      else {
        branchDeleted = await okGit(g.m(false, 'branch', flg, '--', branch));
        if (!branchDeleted)
          reason = flg === '-d' ? 'branch_not_merged' : 'branch_delete_failed';
      }
    }
    const extra = reason ? { branchDeleteReason: reason } : {};
    return ok({ ok: true, worktreeRemoved: true, branchDeleted, ...extra });
  });
}

export async function handleWorkspaceWorktree(
  req: RelayedWorkerRequest,
  roots: Roots,
): Promise<Reply> {
  if (activeOps >= 2) return fail(429, 'worktree_busy');
  const okM = req.method.toUpperCase() === 'POST';
  const okP = req.path === '/workspace-worktree';
  if (!okM || !okP || !req.body || Buffer.byteLength(req.body) > 16_384)
    return fail(400, 'invalid_request');
  let p: Req | undefined;
  try {
    p = ReqSchema.safeParse(JSON.parse(req.body)).data;
  } catch {
    p = undefined;
  }
  if (!p) return fail(400, 'invalid_request');
  const exp = Number.isFinite(req.expiresAt) ? req.expiresAt! : Infinity;
  const dl = Math.min(Date.now() + 45_000, exp);
  if (dl <= Date.now()) return fail(408, 'worktree_timeout');
  activeOps++;
  try {
    if (p.operation === 'inspect' || p.operation === 'create') {
      if ((await checkId(p.path, p.markerId, roots)) !== 'ok')
        return fail(403, 'local_policy_denied');
      const fn = p.operation === 'inspect' ? handleInspect : handleCreate;
      return await fn(p, roots, dl);
    }
    if (p.operation === 'remove' || p.operation === 'removeWithBranch') {
      if (
        p.deleteBranch === true
          ? !isBranch(p.expectedBranch)
          : p.operation === 'removeWithBranch' || p.expectedBranch !== undefined
      )
        return fail(400, 'invalid_request');
      return await handleRemove(p, roots, dl);
    }
    const res = await evalPreflight(p.path, p.markerId, roots, dl);
    return isReply(res) ? res : ok(res.pre);
  } finally {
    activeOps--;
  }
}
