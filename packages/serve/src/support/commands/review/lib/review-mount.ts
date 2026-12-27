/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { REVIEW_TMP_DIR } from './paths.js';
import { sanitizedGitEnv } from './sanitized-git-env.js';

/**
 * The directory to mount for a command running in `cwd`, or null when `cwd` is
 * not one of the pipeline's trees.
 *
 * Not the tree: the dependency farm links out of every tree into the review
 * worktree's `node_modules`, so a per-tree mount leaves every link dangling.
 * Every tree the pipeline builds is a sibling under the review temp dir, so
 * that directory covers both ends of every link while `<repo>/.git` stays
 * outside it.
 *
 * `lastIndexOf`, because a review run from inside another review's worktree —
 * this pipeline's own dogfood geometry — nests one `.qwen/tmp` inside another,
 * and the FIRST occurrence would widen the mount to the outer temp dir,
 * pulling `<repo>/.git` and every sibling checkout in with it. Tree names
 * cannot contain a separator (scratch labels flatten to `[A-Za-z0-9._-]`), so
 * the deepest occurrence is always the tree's own parent.
 *
 * The MOUNT is the deepest one; the DISTRUST judgement is not. Which directory
 * may be handed to a container read-write and which directories reviewed code
 * may already have written are two different questions, and in the nested
 * geometry above they have two different answers — see
 * `adminEntryInsideReviewTmp`, which widens only the second.
 *
 * Null for a cwd outside any temp dir — a `/review` of a local checkout, where
 * the tree under test IS the user's working copy and there is no sibling
 * layout to mount. Null for two more reasons besides, and they are NOT the
 * same answer: an unmountable spelling (containment cannot exist there, so
 * the mount is no trust boundary) and a REFUSAL (a redirect, a root that
 * vanished mid-check). The mount side needs only the null; the gates need the
 * split, and `mountNullKind` answers it from the same single implementation —
 * a second arithmetic to keep in lockstep is how the two drifts this function
 * already shipped happened.
 */
export function mountRootFor(cwd: string): string | null {
  return mountRootVerdict(cwd).root;
}

/**
 * Which kind of nothing a null mount root is, for the gates that consume one.
 *
 * - `outside`: the spelling carries no review-temp marker at all. Nothing to
 *   police; silent.
 * - `unmountable`: the root's spelling is one the container's mount grammar
 *   cannot write (`unmountableRootSpelling` — every absolute Windows path, a
 *   colon-bearing POSIX checkout, a UNC share). Containment cannot exist
 *   there, so the mount was never a trust boundary: the review's phases ran
 *   as the host user all along, and a planted pointer buys its writer nothing
 *   it could not already do. Silent — exactly what the gates' docstrings
 *   promise ("nothing at all where containment cannot exist"). Reading this
 *   null as a refusal made every location gate refuse unconditionally on
 *   Windows — measured as 43 red tests in the scratch-tree and revert-hunk
 *   suites under the declared Windows model.
 * - `refused`: inside the spelling, mountable, and STILL no root — the walk
 *   caught a symlink redirect, or the root vanished between the spelling and
 *   the realpath (the rename attack). Those are exactly the shapes a
 *   host-side command must not resolve through. Fail closed.
 */
export type MountNullKind = 'outside' | 'unmountable' | 'refused';

/**
 * The kind of a null `mountRootFor` just answered — the gates' half of the
 * split `mountRootFor`'s docstring describes.
 *
 * Recomputed, never derived from the null alone: the gates' mount provider is
 * injectable (the suites drive the judgement with fixture roots), so the null
 * carries no reason with it, and re-asking the real question keeps an
 * injected null over a real fixture honest. Asked only after a null; a root
 * that mounts fine by the time this re-ask lands means the two observations
 * raced, and the fail-closed reading of a flipped answer is the refusal.
 */
export function mountNullKind(cwd: string): MountNullKind {
  return mountRootVerdict(cwd).nullKind ?? 'refused';
}

/** `mountRootFor` and `mountNullKind`'s shared answer — see them. */
function mountRootVerdict(cwd: string): {
  root: string | null;
  nullKind: MountNullKind | null;
} {
  const resolved = resolve(cwd);
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  // `+ sep` so a process standing AT the review temp dir is judged inside it.
  // The marker ends in a separator, so the root itself matched no temp dir:
  // the launch-directory question went unpolicied there, and the negative was
  // memoized as trusted.
  const at = (resolved + sep).lastIndexOf(marker);
  if (at < 0) return { root: null, nullKind: 'outside' };
  const root = resolved.slice(0, at + marker.length - 1);
  // A LEXICAL root is not a safe mount target. `resolve` never touches the
  // filesystem, so a symlink at or above `.qwen/tmp` — committable as mode
  // 120000 and materialised by a fresh clone — silently widens a read-write
  // bind mount to wherever it points. Every other creating or destroying path
  // in this pipeline refuses that (`runCleanup`, `releaseWorktree`,
  // `resetScratchTree`); the mount is the one place a redirect would hand the
  // reviewed code a directory nobody chose.
  //
  // The walk's bound is geometry-aware. `outermostReviewTmpRoot(root) ===
  // root` is the flat case — one review temp dir on the path — and the bound
  // is the `.qwen` directory: `.qwen/tmp` and `.qwen` stay inside the walk (a
  // link at either redirects the whole path), but the walk does not reach the
  // CHECKOUT itself. `redirectedAncestor` lstats the stop directory before
  // the stop test fires, so a bound at the repository root policed the
  // checkout's own directory — and a checkout whose own name is a link (a
  // `--tree` argument typed through a `current -> release-N` link, a shell's
  // logical $PWD) refused at every gate even though the answer handed back
  // here is canonicalised by `realpathSync` below, so that link redirects
  // nothing the mount trusts. A bound one component higher still lstats the
  // checkout's DIRECT parent before the stop test fires, so a link there —
  // a checkout one hop below a linked directory, the everyday macOS shape —
  // was read as a redirect in a path the pipeline owns, and `--sandbox=auto`
  // silently degraded to unsandboxed execution of the reviewed code over a
  // false refusal. The sibling walks (scratch-tree's, `worktreeResidue`'s)
  // bound at the repository root for exactly this reason.
  //
  // The nested case — one review's worktree inside another's, the dogfood
  // geometry — bounds at the OUTERMOST enclosing review temp root instead:
  // the outer review's containerized phase held that directory read-write, so
  // a link planted there sits inside a writable surface and must stay inside
  // the walk, exactly as `adminEntryInsideReviewTmp` judges distrust against
  // the outermost root rather than the one the mount was cut at.
  const outermost = outermostReviewTmpRoot(root);
  const bound = outermost === root ? resolve(root, '..') : outermost;
  try {
    if (redirectedAncestor(root, bound) !== null) {
      return { root: null, nullKind: 'refused' };
    }
    const real = realpathSync(root);
    // `-v src:dst` separates its fields with `:`, so a root that contains one
    // cannot be spelled in that grammar at all: docker answers `invalid spec
    // ... too many colons` and every command in the phase hard-fails with a
    // raw mount error. Under `auto` those land as build/test failures the
    // report attributes to the PR; under `required` the gate passes and the
    // refusal that should have explained it never happens. Both designed
    // degradations are bypassed because this said "mountable" about a root
    // that is not. `unmountableRootSpelling` owns the refusal class; saying
    // so here gives `auto` its direct fallback and `required` its refusal
    // instead of the runtime's parse error on every single command.
    if (unmountableRootSpelling(real)) {
      return { root: null, nullKind: 'unmountable' };
    }
    return { root: real, nullKind: null };
  } catch {
    // A root that vanished between the spelling and the realpath is the
    // rename attack's shape — an ancestor moved out from under the path —
    // not a mountable answer that failed to materialise.
    return { root: null, nullKind: 'refused' };
  }
}

/**
 * Whether a mount root's SPELLING is one the container's mount grammar cannot
 * write. Pure, so both arms of the refusal class are pinnable on every host —
 * a UNC path cannot be constructed off Windows, and a colon in a repository
 * path is legal but rare.
 *
 * `-v src:dst` has exactly one separator. The colon arm covers a `:` anywhere
 * in the root — which on Windows is EVERY absolute path, and that is the
 * right answer rather than a casualty of it: a drive letter is a colon, and
 * the mount this builds uses one path as both source and target, which a
 * Windows path cannot be — the container side has no `C:`. So containment is
 * not available there.
 *
 * The UNC arm is the same class with no colon in it: `\\server\share\...` is
 * an absolute Windows path a colon-only check declares mountable, and the
 * mount grammar cannot spell it either. Refusing it keeps the "on Windows
 * this refuses EVERY absolute path" claim true as written, instead of sending
 * a UNC checkout's every sandboxed command into a raw mount error the report
 * attributes to the PR.
 */
export function unmountableRootSpelling(root: string): boolean {
  return root.includes(':') || root.startsWith('\\\\');
}

/**
 * Whether `cwd`'s spelling places it inside a review temp dir — the same
 * deepest-marker arithmetic `mountRootFor` cuts with, and NOTHING else: no
 * realpath, no lstat, no filesystem question of any kind.
 *
 * The gates consume this beside `mountRootFor`, not instead of it, because
 * that function's null is overloaded: "outside any temp dir, nothing to
 * police" and "inside one, but REFUSED — a symlink redirects it, or the root
 * vanished mid-check" were the same value, and every gate read a refusal as
 * "nothing to police". That is the fail-open direction inverted: the shapes
 * `mountRootFor` refuses are exactly the ones a host-side command must not
 * resolve through. So where this lexical scan says INSIDE and
 * `mountRootFor` says null, the gate splits the null with `mountNullKind` —
 * a REFUSAL fails closed, an unmountable spelling stays silent (containment
 * cannot exist there, so the mount is no trust boundary) — and where the
 * spelling carries no marker at all, the answer costs no syscall, which is
 * what keeps an ordinary checkout off this machinery. The launch-dir memo in
 * `lib/git.ts` uses this scan as the cheap pre-filter that decides what may
 * never be memoized.
 */
export function insideReviewTmpLexically(cwd: string): boolean {
  const resolved = resolve(cwd);
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  return (resolved + sep).lastIndexOf(marker) >= 0;
}

/**
 * A `rev-parse` answer, and which kind of no-answer a null was.
 *
 * `notARepository` separates the one null a gate may pass through — git ran
 * and said this is not a repository, which is the caller's own error path to
 * own — from every other null: a timeout, a spawn failure, any other fatal.
 * Reading the second as the first made two of the three gates below answer
 * "no objection" to a question git was never asked, and `revParse`'s budget
 * is a quarter of the protected commands' (or, in `worktreeResidue`, of
 * nothing at all), so a config sized to parse between the two reached the
 * command the gate had just declined to judge.
 */
type RevParse = { value: string | null; notARepository: boolean };

/**
 * git's own answer to "which repository does this path resolve to".
 *
 * ASK GIT, rather than parsing the pointer here. The first cut read the
 * gitfile and resolved it in Node, and the two resolvers disagree in ways
 * that are individually small and collectively unbounded: JS `trim()` strips
 * U+00A0 (and U+FEFF, the U+2000 block, …) while git's `read_gitfile` trims
 * only C-locale space, so `gitdir: <NBSP><real entry>` resolves to the real
 * entry here — outside the mount, admitted — and to a planted one inside it
 * there; and `resolve()` is lexical while a spawned git resolves a relative
 * target against the tree's PHYSICAL path after chdir. Every such divergence
 * admits a pointer whose real referent only git sees, and the list of them
 * has no last entry.
 *
 * So the resolver that decides is the resolver that acts. This asks git for
 * the same answer the gated command will use, and the callers then make the
 * only judgment that is theirs to make: WHERE that answer lives. Reading is safe —
 * no checkout, no index refresh — and hooks and fsmonitor are inert arguments
 * anyway, so a planted config cannot turn the question into an execution.
 *
 * The terminator `rev-parse` adds is stripped, and NOTHING else. `.trim()`
 * here re-opened the very divergence the paragraph above closes: it also
 * removes U+00A0, U+FEFF and the U+2000 block, so an admin entry whose
 * directory name ENDS in one of those is resolved by git with the character
 * kept and judged by the caller with it gone — and a twin of that name without
 * it, symlinked outside the mount, is what the judgment then lands on. The
 * resolver that decides has to receive git's answer unedited.
 */
export function resolvedGitDir(cwd: string): RevParse {
  return revParse(cwd, '--absolute-git-dir');
}

/**
 * The common dir of the repository `cwd` resolves to, WITH the kind of
 * no-answer a null was.
 *
 * One value per invocation, like every other `rev-parse` in this file: a
 * combined answer would have to be split on a newline, and a POSIX path may
 * carry one.
 *
 * The taxonomy is carried rather than flattened, for the reason `RevParse`'s
 * own docstring gives: dropping it made question 2 read a timeout, an
 * EMFILE/ENOMEM spawn failure or a git too old for `--path-format` as "no
 * objection" — and question 2 is the ONLY one that sees `gitdir: <repo>/.git`
 * (question 1 passes, the entry being outside the mount; question 3 passes,
 * a main repository having no `gitdir` backpointer to read). So a silent
 * question 2 certified the shape it exists to refuse.
 */
function resolvedCommonDir(cwd: string): RevParse {
  return revParse(cwd, '--path-format=absolute', '--git-common-dir');
}

/**
 * The sanitized single-value `rev-parse` both location questions share.
 *
 * Strips git's terminal record delimiter and NOTHING else — never `.trim()`,
 * for the reason `resolvedGitDir` gives.
 */
function revParse(cwd: string, ...flags: string[]): RevParse {
  const resolved = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null/no-hooks',
      '-c',
      'core.fsmonitor=',
      'rev-parse',
      ...flags,
    ],
    {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      // `LC_ALL`, because `notARepository` below reads git's own sentence: a
      // localized one classifies a launch directory that genuinely is no
      // repository as "could not be run" and refuses it. The pin
      // `core/utils/git-branches.ts` sets for the same reason.
      env: { ...sanitizedGitEnv(), LC_ALL: 'C' },
    },
  );
  const value =
    resolved.error || resolved.status !== 0 || !resolved.stdout
      ? null
      : resolved.stdout.replace(/\n$/, '');
  return {
    // `\n` only, not `\r?\n`: git plumbing terminates with `\n` on every
    // platform, so a `\r` in that regex is a `\r` that was the LAST BYTE OF
    // THE PATH — and the judgment then landed on the twin of a plant named
    // `evil\r`, symlinked outside the mount, while every gated command
    // resolved through the plant.
    //
    // U+FFFD is the lossy-decode class, failed closed the same way:
    // `encoding: 'utf8'` maps an undecodable byte in git's byte-exact answer
    // to U+FFFD, so a path holding an invalid UTF-8 byte is judged at the
    // U+FFFD spelling while git acts on the original bytes — a plant under
    // the raw-byte name and a decoy under the U+FFFD one, symlinked outside
    // the mount, is exactly what the location question is for. No gate may
    // judge a spelling git never printed, so the answer counts as not given.
    value: value !== null && value.includes('�') ? null : value,
    notARepository:
      resolved.status === 128 &&
      resolved.stderr.includes('not a git repository'),
  };
}

/**
 * Why a `.git` pointer is not one a host-side command may act through, or null
 * when it is.
 *
 * Two questions, because a rewritten gitfile has two shapes and the first
 * cannot see the second:
 *
 * - WHERE the admin entry lives — `adminEntryInsideReviewTmp`, the surface the
 *   reviewed code can write;
 * - WHETHER it is an admin entry at all. `gitdir: <repo>/.git` names the
 *   repository's OWN common dir, which resolves outside the mount and so
 *   passes the location question, while every command through it acts on the
 *   MAIN repository: measured, `status` rewrote the main index and `rev-parse
 *   HEAD` answered the main head, so the reads a review treats as fact came
 *   from a tree nobody verified. No `worktree add` writes that pointer — a
 *   linked worktree's admin entry is always `<common>/worktrees/<id>` — which
 *   is why `resetScratchTree` already refuses the same equality.
 *
 * git not answering the second question IS a refusal — the one exception
 * being git's own "not a git repository", which is the caller's error path to
 * own. Reading every other no-answer as "no objection" was measured to admit
 * `gitdir: <repo>/.git` outright, because question 2 is the only one of the
 * three that can see that shape; a host whose git is too old for
 * `--path-format` has no working review inside a mount either way, so
 * refusing there costs nothing that was working.
 *
 * `expectedOwner` is the tree the entry must OWN: the tree root itself from
 * `untrustedGitfile`, git's own `--show-toplevel` answer from
 * `untrustedRepositoryFrom` (whose `dir` may be any subdirectory of the
 * checkout). `root` is the mount root the caller already observed, threaded
 * rather than re-asked: a second ask can answer differently than the first —
 * the outer mount's writer flips it mid-gate — and a re-asked null used to
 * read as "nothing to police" here, admitting a location the entrance had
 * just refused (measured: the same state refused when steady, admitted when
 * the change landed between the two asks).
 */
export function untrustedPointer(
  dir: string,
  gitDir: string,
  expectedOwner: string,
  root: string,
): string | null {
  if (adminEntryInsideReviewTmp(gitDir, root, dir)) {
    return 'resolves to an admin entry inside the review temp dir, where the reviewed code can rewrite it';
  }
  const common = resolvedCommonDir(dir);
  if (common.value === null && !common.notARepository) {
    // git was ASKED and did not answer — a timeout, a spawn failure, a git
    // too old for `--path-format`. Not the same as "git ran and said this is
    // no repository", which is the caller's own error path and passes here.
    // Failing open on the first was the mis-classification `RevParse` exists
    // to prevent: it is the arm that lets `gitdir: <repo>/.git` through, and
    // one `rev-parse` losing a race with a 30 s timeout is not evidence.
    return (
      'git could not resolve its own common dir from this tree, so whether ' +
      "the pointer names the main repository instead of a linked worktree's " +
      'admin entry is unknown'
    );
  }
  if (common.value !== null && common.value === gitDir) {
    return (
      "resolves to the repository's own common dir rather than a linked " +
      "worktree's admin entry, so every command through it acts on the main " +
      'repository instead of this tree'
    );
  }
  // The backpointer round-trip the write paths already carry
  // (scratch-tree.ts), because a rewritten gitfile has a THIRD shape the two
  // questions above cannot see: ANOTHER tree's legitimate admin entry. That
  // entry is outside the mount (question 1 passes) and is not the common dir
  // (question 2 passes — a linked worktree's common dir differs from its git
  // dir), while every host-side command through it measures and mutates the
  // tree it actually belongs to. The entry's `gitdir` file names the `.git`
  // of the tree it belongs to; a borrowed entry names that tree's.
  //
  // The comparison is EXACT — the owner IS the expected tree, not an ancestor
  // of it: `dir` may be a subdirectory of its checkout, so the callers name
  // the tree rather than `dir`, and the older ancestor-tolerant comparison
  // admitted a gitfile borrowing the ENCLOSING review worktree's entry in the
  // nested geometry (the outer tree IS an ancestor of the inner one), after
  // which every read answered out of the outer tree's index — measured, a
  // `status` through the borrowed entry reported the outer tree's staged
  // file. And it cannot be canonicalised blind: the owner path lives inside
  // the read-write mount for every tree this pipeline builds, so a link
  // planted at the owner's spelling makes a naive realpath comparison agree
  // with whatever the link points at — measured, a sibling's spelling
  // replaced by a link to THIS tree round-tripped clean while commands
  // through the entry wrote the sibling's index. So a redirect between the
  // mount root and the owner is refused BEFORE anything resolves through it,
  // and an owner that cannot be resolved at all — the borrowed sibling's
  // tree deleted, a symlink loop; git keeps answering through the entry
  // regardless (measured) — does not point back at this tree, the same
  // decision `worktreeResidue` makes for the same shape.
  let backpointer: string;
  try {
    // `\n` only, never `.trim()`: the same divergence `resolvedGitDir`
    // documents — a path ending in U+00A0 or U+FEFF is resolved by git with
    // the character kept and would be judged here with it gone.
    backpointer = readFileSync(join(gitDir, 'gitdir'), 'utf8').replace(
      /\n$/,
      '',
    );
  } catch {
    return null;
  }
  const ownerSpelled = dirname(resolve(gitDir, backpointer));
  let ownerTree: string | null;
  try {
    ownerTree = realpathSync(ownerSpelled);
  } catch {
    ownerTree = null;
  }
  // The containment question is asked of the owner AS SPELLED, and the mount
  // root is the boundary, because that spelling is what makes the link
  // plantable: reviewed code holds the mount read-write, so a symlink on the
  // owner's path is its to plant exactly when the owner's path runs through
  // the root. A link anywhere else is the user's own layout — a backpointer
  // spelled through one that RESOLVES at this tree names the right tree, and
  // refusing it failed closed on a shape that redirects nothing (the alias
  // case the residue probe pins). Under the root, the link is the plant:
  // replacing the borrowed sibling's tree with a link to THIS one makes a
  // canonicalising comparison agree with itself — measured, the admitted
  // pointer then wrote the sibling's index — so the redirect is refused
  // before anything resolves through it.
  //
  // The boundary is the OUTERMOST review temp root on `root`'s own path, the
  // same widening `adminEntryInsideReviewTmp` applies two questions above and
  // for the same reason: `mountRootFor` cuts at the DEEPEST `.qwen/tmp`, but
  // in the nested geometry the OUTER review's containerized phase held the
  // enclosing `.qwen/tmp` read-write. Bounded at the deepest root, an owner
  // spelling one layer up — a sibling of the outer worktree, relinked at this
  // tree — sat outside the containment test, `redirectedAncestor` was never
  // called, and the realpath round trip then agreed with the link and
  // admitted the borrowed entry (measured: commands through it moved the
  // sibling's index, not this tree's). Widening costs the honest layouts
  // nothing for the reason given there — git writes a linked worktree's admin
  // entry under the MAIN repository, outside every layer.
  const writableRoot = outermostReviewTmpRoot(root);
  if (ownerSpelled === writableRoot || isSubpath(writableRoot, ownerSpelled)) {
    const redirect = redirectedAncestor(ownerSpelled, writableRoot);
    if (redirect !== null) {
      return (
        "resolves to a different tree's admin entry — the owner its gitdir " +
        `backpointer names resolves through a symlink inside the review ` +
        `temp dir (${redirect}), so the round trip would agree with ` +
        'whatever the link points at'
      );
    }
  }
  let expectedReal: string;
  try {
    expectedReal = realpathSync(expectedOwner);
  } catch {
    // The expected tree not resolving is the caller's own absent-path case,
    // answered before the pointer question was ever asked; reaching it here
    // means the ground moved mid-gate, which is the refusal direction.
    return 'could not resolve the tree the entry must belong to';
  }
  if (ownerTree === null) {
    // An owner that cannot be resolved — the borrowed sibling's tree
    // deleted, a symlink loop — does not point back at this tree: git keeps
    // answering through the entry regardless (its index, its HEAD), so a
    // swallow here admitted the borrow with the owner gone (measured). The
    // same shape the residue probe's round trip refuses with the same
    // words; failing open was the outlier.
    return (
      'resolves to an admin entry that does not point back at this tree — ' +
      'the owner its backpointer names cannot be resolved, so the commands ' +
      'this gates would measure whichever repository it does name'
    );
  }
  if (ownerTree !== expectedReal) {
    return (
      "resolves to a different tree's admin entry — its gitdir " +
      'backpointer names that tree, not this one, so every command ' +
      'through it would measure and mutate the tree it actually belongs to'
    );
  }
  return null;
}

/**
 * The same location question, asked from a directory that need not be a
 * worktree ROOT.
 *
 * `untrustedGitfile` demands `<tree>/.git`, which is right for the trees this
 * pipeline builds and wrong for the directory a command was launched from: any
 * subdirectory of a checkout has no `.git` of its own, and git finds the
 * repository by walking up. Requiring one there refused every worktree
 * creation whose cwd sat inside a review temp dir without being its root — the
 * nested/dogfood geometry this pipeline runs in, and 77 tests in one suite.
 *
 * So this asks git the same question `worktree add` will ask, from the same
 * place, and judges only WHERE the answer lives. No shape check: the shape
 * belongs to the tree, and this is not one.
 */
export function untrustedRepositoryFrom(
  cwd: string,
  mountRoot: (dir: string) => string | null = mountRootFor,
): string | null {
  // INSIDE-by-spelling and mount-null together need the null's KIND (see
  // `mountNullKind`): an UNMOUNTABLE spelling stays silent — where
  // containment cannot exist the mount is no trust boundary — while a
  // REFUSAL (a symlinked `.qwen/tmp`, a root that vanished mid-check) names
  // precisely a directory no host-side command may resolve through. Reading
  // the refusal as "outside any temp dir" inverted the gate's fail
  // direction, measured end-to-end with a symlinked `.qwen/tmp`.
  const root = mountRoot(cwd);
  if (root === null) {
    if (mountNullKind(cwd) !== 'refused') return null;
    return (
      `${cwd}: the path is inside the review temp dir by spelling, but no ` +
      `mount root answered for it — a redirect or a root that vanished ` +
      `mid-check refused it, so where a command run from here would land ` +
      `is unmeasured`
    );
  }
  if (!existsSync(cwd)) {
    // Inside the same spelling, a launch directory that is not there is the
    // rename attack, not "no objection": `mv .qwen .qwen-real` from inside
    // the outer mount leaves the stale spelling matching lexically while
    // `mountRootFor` stops answering, and the next call at the re-stood-up
    // spelling must be judged fresh, never inherited. Outside the spelling
    // nothing changed: absence stays the caller's own error path.
    if (!insideReviewTmpLexically(cwd)) return null;
    return (
      `${cwd}: no directory exists at this spelling inside the review temp ` +
      `dir — an ancestor was renamed out from under it, so where a command ` +
      `run from here would land is unmeasured`
    );
  }
  const target = resolvedGitDir(cwd);
  if (target.value === null) {
    // Not a repository from here at all — the caller's own error path owns
    // that, and refusing would answer a question nobody asked. Any OTHER null
    // is git not answering, and "could not be run" is not "no objection": the
    // command this gates resolves through a pointer nobody judged.
    return target.notARepository
      ? null
      : `${cwd}: git could not resolve its own git dir, so where a command run from here would land is unmeasured`;
  }
  // The tree the resolved entry must OWN, as git itself answers it. `cwd`
  // may be any subdirectory of the checkout, so the owner cannot be compared
  // against `cwd` — and comparing loosely (the owner an ANCESTOR of `cwd`)
  // admitted a gitfile borrowing the ENCLOSING review worktree's admin entry
  // in the nested geometry, after which every command here measured the
  // outer tree's index. `--show-toplevel` prints the tree the gitfile sits
  // in even through a borrowed entry (measured), which is the one answer the
  // borrow cannot bring into agreement with the entry's own backpointer.
  const toplevel = revParse(cwd, '--show-toplevel');
  if (toplevel.value === null) {
    // The repository answered --absolute-git-dir but not this — a bare repo,
    // a cwd inside `.git`. No tree owns those, so no tree's pointer is
    // certified either: fail closed, as with the git-dir question above.
    return `${cwd}: git could not resolve its own top-level directory, so where a command run from here would land is unmeasured`;
  }
  const why = untrustedPointer(cwd, target.value, toplevel.value, root);
  return why === null ? null : `${cwd} ${why}`;
}

/**
 * Whether a linked worktree's admin entry sits where reviewed code can write it.
 *
 * The gitfile inside a pipeline tree cannot move — git requires `<tree>/.git` —
 * and that tree is inside the directory the sandbox bind-mounts read-write, so
 * containerized code (and, before the sandbox, any code the review ran) can
 * rewrite it to `gitdir: <a directory it planted under the same mount>`. Put a
 * `config` carrying `filter.<x>.smudge` in that directory and the next
 * HOST-side `git checkout` executes it — out of the container, as the review
 * user, on CI with the runner's tokens.
 *
 * The identity gates that already exist do not catch this, and cannot: the
 * planted directory's own backpointer round-trips because the same writer
 * chose it, `--show-toplevel` still prints the tree the gitfile sits in, and
 * no symlink is involved anywhere. Asking git for the common dir does not help
 * either — that answer is resolved THROUGH the rewritten gitfile, so it comes
 * from the same hand.
 *
 * The question that does have an honest answer is about location, not
 * content: a real linked worktree's admin entry lives under
 * `<repo>/.git/worktrees/`, which is outside the mounted directory; a planted
 * one has to be inside it, because that is the only place the writer can
 * reach. So refuse an admin entry that resolves inside the review temp dir,
 * and let every other check stand as it is.
 *
 * `root` is the caller's ONE observation of the mount root, threaded through
 * rather than re-asked: a re-ask can answer differently than the entrance's
 * ask — the outer mount's writer flips it mid-gate — and a re-asked null read
 * as "nothing to police" here admitted a location the entrance had just
 * refused. A null threaded in means the entrance saw no root: outside any
 * temp dir, or where containment cannot exist, there is nothing to police —
 * but a REFUSED root (`mountNullKind`) is the redirect the entrance failed
 * closed on, and this question fails closed with it.
 */
export function adminEntryInsideReviewTmp(
  gitDir: string,
  root: string | null,
  tree: string,
): boolean {
  if (root === null) return mountNullKind(tree) === 'refused';
  let real: string;
  let realRoot: string;
  try {
    // `.native`, because the comparison below is a string comparison and this
    // is what decides which strings it gets. Node's JS `realpathSync` resolves
    // links in userspace and hands back the spelling it was ASKED for whenever
    // the lookup succeeded — on a case-insensitive filesystem (default macOS
    // APFS, a host this pipeline supports) a planted entry spelled with
    // different case resolves INSIDE the mount and compares OUTSIDE it. The
    // native call asks the operating system for the stored name, so both sides
    // arrive spelled the way the filesystem actually holds them.
    // `.native` when it is there, plain otherwise. The native call is what
    // makes the comparison below case-correct (see above), but a suite that
    // mocks `node:fs.realpathSync` as a bare `vi.fn` has no `.native` on it,
    // and reaching through it threw a TypeError straight into the fail-closed
    // catch — refusing every worktree creation in any checkout that happens to
    // sit under `.qwen/tmp`.
    const canonical = realpathSync.native ?? realpathSync;
    real = canonical(resolve(gitDir));
    realRoot = canonical(root);
  } catch {
    // Unresolvable is not a licence to proceed: the caller's other gates
    // report it, and answering "not inside" here would be a guess.
    return true;
  }
  // `isSubpath`, not a hand-rolled prefix test. The first cut was hand-rolled
  // and failed open at both boundaries of the question it was asking: an entry
  // whose realpath IS the mount root produced an empty relative path and was
  // read as "outside" — while the root is exactly as writable as anything
  // under it — and a direct child legitimately named `..evil-git` produced a
  // relative path starting with `..`, which the prefix test read as an escape.
  // Both are places a planted entry can sit, and both are why path containment
  // belongs in one tested helper rather than in each caller's arithmetic.
  //
  // And judged against the OUTERMOST review temp root on that path, not the
  // one the mount was cut at. `mountRootFor` takes the deepest `.qwen/tmp`
  // deliberately — the first occurrence would widen the MOUNT to the outer
  // temp dir and pull `<repo>/.git` and every sibling checkout into the
  // container — but "which directory may a container have been given
  // read-write" and "where may reviewed code already have written" are not the
  // same question. In the nested geometry `mountRootFor` documents, the OUTER
  // review's containerized phase held the outer `.qwen/tmp` read-write, so an
  // admin entry planted one layer up sits outside the inner root and inside a
  // writable surface all the same — and judging only against the inner root
  // admitted it, after which the very `worktree add` this gate protects ran
  // the planted filter.
  //
  // Widening costs the honest layouts nothing, because git does not put a
  // linked worktree's admin entry beside its tree: `worktree add` run from
  // INSIDE a linked worktree still writes its entry under the MAIN
  // repository's `.git/worktrees/`, which is outside every layer's
  // `.qwen/tmp` rather than merely outside the deepest. What it does refuse is
  // a repository whose own `.git` lives under a review temp dir — a checkout
  // cloned into one. Nothing this pipeline builds has that shape (every tree
  // it makes is a linked worktree), and a repository sitting inside the
  // directory reviewed code is handed read-write is not one a host-side write
  // should resolve through anyway.
  return isSubpath(outermostReviewTmpRoot(realRoot), real);
}

/**
 * The shallowest review temp root on a canonical review temp root's own path.
 *
 * `mountRootFor` already cut at the DEEPEST `.qwen/tmp`, so the string handed
 * in ends at one; any earlier occurrence in it is an enclosing review's temp
 * dir, and the shallowest is the widest writable surface this tree sits in.
 * Because the layers nest, the outermost alone answers for all of them — an
 * entry inside any inner layer is inside this one too.
 *
 * Lexical on purpose: the input is already canonical (`adminEntryInsideReviewTmp`
 * realpaths it before asking), so there is no link left to resolve, and a
 * separator-delimited marker cannot match half a path component. A root with
 * no `.qwen/tmp` inside it — an injected mount in a fixture — comes back
 * unchanged, so the judgement is never widened past what was handed in.
 */
function outermostReviewTmpRoot(root: string): string {
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  const at = root.indexOf(marker);
  return at < 0 ? root : root.slice(0, at + marker.length - 1);
}

/**
 * The first symlink at or above `dir`, or null when every component is real.
 *
 * The walk STOPS at `stopAt` — the checkout — and does not climb through it.
 * Components above the repository are the user's own filesystem layout, not
 * anything a probe can plant: `/var` is a symlink on every macOS box, so a
 * walk to `/` refuses every sweep there while reporting that it found a
 * redirect. What this looks for is a link inside the tree the pipeline owns,
 * which is where a probe can put one.
 */
export function redirectedAncestor(
  dir: string,
  stopAt: string = process.cwd(),
): string | null {
  try {
    // Canonical on BOTH sides of the stop test, and only there: `process.cwd()`
    // reports the resolved path while a caller's string may not (`/var` vs
    // `/private/var` on macOS is the everyday case), so a literal comparison
    // never matches and the walk climbs past the checkout into exactly the
    // system links this is not about. The symlink test above it stays lstat —
    // canonicalising THAT would resolve away the thing being looked for.
    // Where the stop is no ancestor of the walk's path neither stop test
    // fires and the walk lstats every component up to the filesystem root.
    const stop = resolve(stopAt);
    let stopReal = stop;
    try {
      stopReal = realpathSync(stopAt);
    } catch {
      // Unresolvable: the literal comparison below is the whole stop test.
    }
    for (let cur = resolve(dir); ; cur = dirname(cur)) {
      let isLink: boolean;
      try {
        isLink = lstatSync(cur).isSymbolicLink();
      } catch {
        // A component that does not EXIST — an ancestor's link target lacks
        // the rest of the path — throws here, and swallowing that at the
        // outer catch used to end the walk with the link itself un-lstat'd:
        // `.qwen` pointing at a directory with no `tmp` inside read as
        // "nothing redirects this" while every path built under it lands in
        // the link's target. Keep walking: the link is what this looks for.
        isLink = false;
      }
      if (isLink) return cur;
      if (cur === stop) return null;
      try {
        if (realpathSync(cur) === stopReal) return null;
      } catch {
        // A component that does not resolve is not the checkout; keep walking.
      }
      // `dir` was not under `stopAt` at all: nothing this owns is above it.
      if (dirname(cur) === cur) return null;
    }
  } catch {
    // A path that does not resolve has nothing above it to redirect through;
    // the caller's own absent-path handling answers that case.
    return null;
  }
}
