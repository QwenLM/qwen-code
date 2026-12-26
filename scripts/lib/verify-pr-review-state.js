/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isEntryPoint } from './entry-point.js';

const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const TRUSTED_REVIEW_BOT_LOGINS = new Set(['qwen-code-review-bot']);

function isMaintainerReview(entry) {
  if (MAINTAINER_ASSOCIATIONS.has(entry.authorAssociation)) return true;
  const login =
    typeof entry.author?.login === 'string'
      ? entry.author.login.trim().toLowerCase()
      : '';
  return TRUSTED_REVIEW_BOT_LOGINS.has(login);
}

// Single source of truth shared by verify-pr-prepare.mjs and the CI
// publish-verify sparse checkout (`scripts/lib/` is materialized without
// transitive watch-state/watch-gate modules).
export const REVIEW_STATE_QUERY =
  'query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { latestOpinionatedReviews(first: 100) { nodes { state submittedAt url body author { login } authorAssociation commit { oid } } } reviews(last: 100) { totalCount nodes { state submittedAt url body author { login } authorAssociation commit { oid } } } comments(last: 100) { totalCount nodes { createdAt updatedAt url body author { login } authorAssociation isMinimized } } reviewThreads(first: 50, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { isResolved isOutdated path line originalLine comments(first: 50) { totalCount nodes { createdAt url body author { login } authorAssociation originalCommit { oid } pullRequestReview { url } } } } } } } }';

/**
 * Reshapes `gh api graphql --paginate --slurp` pages of REVIEW_STATE_QUERY into
 * the review state a round reads: every review thread, resolved ones included
 * (resolving is the author's claim, not a measurement), each reviewer's
 * standing CHANGES_REQUESTED review, non-empty formal review bodies from
 * OWNER/MEMBER/COLLABORATOR reviewers across all review states (including
 * COMMENTED and APPROVED), and non-minimized top-level PR comments from
 * OWNER/MEMBER/COLLABORATOR reviewers. Returns null when the pages do not match
 * that query's shape.
 */
export function reviewState(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const isObject = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const isObjectOrNull = (value) => value == null || isObject(value);
  const pulls = pages.map((page) => page?.data?.repository?.pullRequest);
  if (
    pulls.some(
      (pull) =>
        !isObject(pull) ||
        !Array.isArray(pull?.reviewThreads?.nodes) ||
        !Array.isArray(pull?.latestOpinionatedReviews?.nodes) ||
        !Array.isArray(pull?.reviews?.nodes) ||
        !Array.isArray(pull?.comments?.nodes) ||
        !pull.latestOpinionatedReviews.nodes.every(
          (review) =>
            isObject(review) &&
            isObjectOrNull(review.author) &&
            isObjectOrNull(review.commit),
        ) ||
        !pull.reviews.nodes.every(
          (review) =>
            isObject(review) &&
            isObjectOrNull(review.author) &&
            isObjectOrNull(review.commit),
        ) ||
        !pull.comments.nodes.every(
          (comment) => isObject(comment) && isObjectOrNull(comment.author),
        ) ||
        !pull.reviewThreads.nodes.every(
          (thread) =>
            isObject(thread) &&
            Array.isArray(thread.comments?.nodes) &&
            thread.comments.nodes.every(
              (comment) =>
                isObject(comment) &&
                isObjectOrNull(comment.author) &&
                isObjectOrNull(comment.originalCommit) &&
                isObjectOrNull(comment.pullRequestReview),
            ),
        ),
    )
  ) {
    return null;
  }
  const who = (node) => ({
    author: node.author?.login ?? null,
    association: node.authorAssociation ?? null,
  });
  return {
    threads: pulls
      .flatMap((pull) => pull.reviewThreads.nodes)
      .map((thread) => ({
        resolved: thread.isResolved ?? null,
        outdated: thread.isOutdated ?? null,
        path: thread.path ?? null,
        line: thread.line ?? null,
        originalLine: thread.originalLine ?? null,
        commentCount: thread.comments.totalCount ?? null,
        comments: thread.comments.nodes.map((comment) => ({
          ...who(comment),
          createdAt: comment.createdAt ?? null,
          url: comment.url ?? null,
          review: comment.pullRequestReview?.url ?? null,
          commit: comment.originalCommit?.oid ?? null,
          body: comment.body ?? null,
        })),
      })),
    changeRequests: pulls[0].latestOpinionatedReviews.nodes
      .filter((review) => review.state === 'CHANGES_REQUESTED')
      .map((review) => ({
        ...who(review),
        submittedAt: review.submittedAt ?? null,
        commit: review.commit?.oid ?? null,
        url: review.url ?? null,
        body: review.body ?? null,
      })),
    reviewCount: pulls[0].reviews.totalCount ?? null,
    reviewBodies: pulls[0].reviews.nodes
      .filter(
        (review) =>
          isMaintainerReview(review) &&
          typeof review.body === 'string' &&
          review.body.trim() !== '',
      )
      .map((review) => ({
        ...who(review),
        state: review.state ?? null,
        submittedAt: review.submittedAt ?? null,
        commit: review.commit?.oid ?? null,
        url: review.url ?? null,
        body: review.body,
      })),
    issueCommentCount: pulls[0].comments.totalCount ?? null,
    issueComments: pulls[0].comments.nodes
      .filter((comment) => !comment.isMinimized && isMaintainerReview(comment))
      .map((comment) => ({
        ...who(comment),
        createdAt: comment.createdAt ?? null,
        updatedAt: comment.updatedAt ?? null,
        url: comment.url ?? null,
        body: comment.body ?? null,
      })),
  };
}

export const PUBLISH_PR_METADATA_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      commits(last: 100) {
        totalCount
        nodes {
          commit {
            oid
          }
        }
      }
      files(first: 100) {
        totalCount
        nodes {
          path
          changeType
        }
      }
    }
  }
}
`;

const FIDELITY_TRIGGER_NON_PROD_PATH_RE =
  /(?:^|\/)(?:docs|\.qwen|__tests__|__fixtures__|test|tests)\/|\.(?:md|mdx|txt)$|\.(?:test|spec)\.[cm]?[jt]sx?$|^scripts\/verify-pr-(?:check|prepare|guard|fidelity-probe|vm-runner|vm-local)\./i;
// Split a path segment on non-alphanumerics AND camelCase boundaries, and peel
// standard Unix constructor prefixes (`mk`, `un`, `re`) so names like
// `vmRootfs.mjs`, `packImage.mjs`, `mkrootfs.sh`, and `mkinitramfs.sh` yield
// their canonical tokens without growing an ad-hoc keyword table.
function segmentTokens(segment) {
  const base = segment.replace(/\.[^.]+$/, '');
  const parts = base
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const out = [];
  for (const tok of parts) {
    out.push(tok);
    if (tok.startsWith('mk') && tok.length >= 4) {
      out.push('mk', tok.slice(2));
    } else if (tok.startsWith('un') && tok.length >= 5) {
      out.push('un', tok.slice(2));
    }
  }
  return out;
}

const FIDELITY_TRIGGER_TOKENS = new Set([
  'repack',
  'repacker',
  'unpack',
  'unpacker',
  'cpio',
  'initrd',
  'initramfs',
  'squashfs',
  'rootfs',
  'ext2',
  'ext3',
  'ext4',
  'e2fsprogs',
  'mkfs',
  'mke2fs',
  'debugfs',
  'qcow',
  'qcow2',
  'untar',
  'unzip',
  'genimage',
  'mkdosfs',
  'initcpio',
  'appimage',
]);
const FIDELITY_IMAGE_VERBS = new Set([
  'build',
  'bake',
  'pack',
  'repack',
  'unpack',
  'extract',
  'compress',
  'decompress',
  'create',
  'expand',
  'resize',
  'grow',
  'shrink',
  'derive',
  'stage',
  'assemble',
  'make',
  'mk',
  'restore',
  'flash',
  'provision',
]);
// Generic pipeline verbs only qualify across segments of a build directory
// (`sandbox/image/prepare.sh`), never inside one camelCase identifier —
// otherwise an unrelated `imagePrepare.ts` hook would be flagged.
const FIDELITY_IMAGE_WEAK_VERBS = new Set([
  'prepare',
  'publish',
  'release',
  'tar',
]);
const FIDELITY_IMAGE_NOUNS = new Set([
  'image',
  'images',
  'rootfs',
  'vm',
  'sandbox',
  'container',
  'docker',
  'disk',
  'fs',
  'filesystem',
  'zip',
  'archive',
  'archives',
  'appimage',
  'iso',
  'volume',
  'ext2',
  'ext3',
  'ext4',
  'qcow',
  'qcow2',
  'initrd',
  'initramfs',
  'squashfs',
]);
const FIDELITY_TRIGGER_COMPOUND_RE =
  /(?:disk|vm|fs|image)[-_](?:image|host|disk|build|tools|derive)|(?:image|rootfs|disk)[-_](?:expand|resize|grow|shrink|tools|derive)|(?:extract(?:ion)?|prebake|gen|decompress|compress|create)[-_](?:images?|rootfs|disk)|tar[.-]gz/i;
// Any Dockerfile, Containerfile, or Makefile (prefix, suffix, or extension
// form, such as `scripts/verify-pr-vm-rootfs.Dockerfile` or `Makefile`) is an
// image/build-derivation artifact regardless of extension.
const FIDELITY_TRIGGER_FILENAME_RE =
  /(?:^|\/)(?:(?:Dockerfile|Containerfile|GNUmakefile|Makefile|justfile|Earthfile)(?:[.-][^/]*)?|[^/]+\.(?:Dockerfile|Containerfile|mk))$/i;
const FIDELITY_IMAGE_DIRS = new Set([
  'image',
  'images',
  'rootfs',
  'vm',
  'docker',
  'container',
  'containers',
  'disk',
  'disks',
  'iso',
  'initrd',
  'initramfs',
]);
const FIDELITY_IMAGE_DIR_RE =
  /^image(?:s|build(?:er)?|tools?|rootfs|disk|vm|prepare|publish|create|derive|repack|pack|expand|resize)?$/i;

function isFidelityTriggerPath(p) {
  if (FIDELITY_TRIGGER_FILENAME_RE.test(p)) return true;
  // Fail closed on the changed-path vocabulary regardless of extension: an
  // unrecognized build language (`.java`, `.nix`, …) under an image/build
  // directory, or naming an image-derivation token, must not silently license
  // `transform: "none"`.
  const inBuildDir =
    /^(?:scripts|tools|\.github\/scripts|\.github\/workflows|\.github\/actions|docker|container|containers|sandbox|vm|rootfs|infra)\//i.test(
      p,
    ) || /\/(?:scripts|tools)\//i.test(p);
  const segments = p.split('/');
  const strongVerbSegments = [];
  const weakVerbSegments = [];
  const nounSegments = [];
  for (let idx = 0; idx < segments.length; idx += 1) {
    const segment = segments[idx];
    const isDir = idx < segments.length - 1;
    if (FIDELITY_TRIGGER_COMPOUND_RE.test(segment)) return true;
    const dirKey = segment.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (
      isDir &&
      (FIDELITY_IMAGE_DIR_RE.test(dirKey) || FIDELITY_IMAGE_DIRS.has(dirKey))
    ) {
      return true;
    }
    const toks = segmentTokens(segment);
    const base = segment.replace(/\.[^.]+$/, '');
    const isCamel = /[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(base);
    let segStrong = false;
    let segWeak = false;
    let segNoun = false;
    for (const token of toks) {
      if (FIDELITY_TRIGGER_TOKENS.has(token)) return true;
      if (FIDELITY_IMAGE_VERBS.has(token)) segStrong = true;
      if (FIDELITY_IMAGE_WEAK_VERBS.has(token)) segWeak = true;
      if (FIDELITY_IMAGE_NOUNS.has(token)) segNoun = true;
    }
    if (segStrong && segNoun) return true;
    // Hyphen/underscore workflow and build names (`publish-image.yml`) carry
    // an image implication; a camelCase identifier (`imagePrepare.ts`) does
    // not, so weak verbs never pair inside one camelCase token.
    if (inBuildDir && segWeak && segNoun && !isCamel) return true;
    if (segStrong) strongVerbSegments.push(idx);
    if (segWeak && !isCamel) weakVerbSegments.push(idx);
    if (segNoun) nounSegments.push(idx);
  }
  // Cross-segment verb + noun within build directories (e.g.
  // `scripts/rootfs/build.go`, `docker/build.sh`); same-segment strong
  // verb + noun already triggered above for package builders such as
  // `packages/.../buildImage.ts`. A weak verb must sit in a different segment
  // from the noun, so `scripts/imagePrepare.ts` does not trigger while
  // `sandbox/image/prepare.sh` does.
  if (inBuildDir) {
    if (strongVerbSegments.length > 0 && nounSegments.length > 0) return true;
    if (weakVerbSegments.some((v) => nounSegments.some((n) => n !== v))) {
      return true;
    }
  }
  return false;
}

/**
 * Host-verifiable path-based detector for extract-repack / archive / image-
 * derivation production files. Operates solely on trusted changed-path lists
 * (`git diff --raw --no-renames -z` on host prepare, or GitHub GraphQL PR
 * `files` on the CI publish lane) so `.gitattributes -diff`/`binary` and
 * arbitrary tool choices (e.g. a `tar`-based repacker) cannot bypass it.
 */
export function detectFidelityTriggerPaths(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return [];
  const triggered = new Set();
  for (const rawPath of changedPaths) {
    const p = String(rawPath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p || FIDELITY_TRIGGER_NON_PROD_PATH_RE.test(p)) continue;
    if (isFidelityTriggerPath(p)) {
      triggered.add(p);
    }
  }
  return [...triggered].sort();
}

/**
 * Fetches live PR review state via `gh` and writes digest-bound host snapshots
 * (`pr.json`, `pr.sha256`, and on success `review-threads.json` +
 * `review-threads.sha256`) for the CI publish-verify lane. On fetch failure
 * writes `reviewSha256: null` so the checker fails closed on `merge-ready`.
 */
export function writePublishReviewContext(outDir, repo, prNumber, headOid) {
  mkdirSync(outDir, { recursive: true });
  const [owner, name] = String(repo).split('/');
  const pr = Number(prNumber);
  let reviewSha256 = null;
  try {
    const raw = execFileSync(
      'gh',
      [
        'api',
        'graphql',
        '--paginate',
        '--slurp',
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${pr}`,
        '-f',
        `query=${REVIEW_STATE_QUERY}`,
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    const state = reviewState(JSON.parse(raw));
    if (state) {
      const revText = `${JSON.stringify(state, null, 2)}\n`;
      writeFileSync(`${outDir}/review-threads.json`, revText);
      reviewSha256 = createHash('sha256').update(revText, 'utf8').digest('hex');
      writeFileSync(`${outDir}/review-threads.sha256`, `${reviewSha256}\n`);
    }
  } catch {
    reviewSha256 = null;
  }
  // Enrich the host-held publish context with the PR's real commits (R8-2)
  // and path-based fidelityTriggerPaths (R10-6 / R11-1 / Verify C1) BEFORE
  // computing pr.sha256. Default fidelityTriggerPaths to `null` (fail-closed)
  // so truncated (>100 files), null, data-less GraphQL replies, or failed
  // fetches never fail open for `transform: "none"`.
  let commits = undefined;
  let fidelityTriggerPaths = null;
  if (reviewSha256 !== null) {
    try {
      const metaRaw = execFileSync(
        'gh',
        [
          'api',
          'graphql',
          '-f',
          `owner=${owner}`,
          '-f',
          `name=${name}`,
          '-F',
          `number=${pr}`,
          '-f',
          `query=${PUBLISH_PR_METADATA_QUERY}`,
        ],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      );
      const parsedMeta = JSON.parse(metaRaw);
      const rootMeta = Array.isArray(parsedMeta) ? parsedMeta[0] : parsedMeta;
      const prMeta = rootMeta?.data?.repository?.pullRequest;
      // The context stamps the round's pinned head, but this fetch runs at
      // publish time: a head that landed mid-round would derive trigger paths
      // and commits from a different diff, switching the transform gate off
      // (or forcing it on). `null`, not `[]`, is the fail-closed spelling.
      const liveHead =
        typeof prMeta?.headRefOid === 'string'
          ? prMeta.headRefOid.toLowerCase()
          : null;
      if (
        prMeta &&
        typeof prMeta === 'object' &&
        liveHead === String(headOid).toLowerCase()
      ) {
        const commitNodes = prMeta.commits?.nodes;
        const commitTotal = prMeta.commits?.totalCount;
        if (Array.isArray(commitNodes) && typeof commitTotal === 'number') {
          const validCommitOids = commitNodes
            .map((n) => n?.commit?.oid)
            .filter(
              (oid) => typeof oid === 'string' && /^[0-9a-f]{7,40}$/i.test(oid),
            )
            .map((oid) => ({ oid: oid.toLowerCase() }));
          if (validCommitOids.length === commitTotal) {
            commits = validCommitOids;
          }
        }
        const fileNodes = prMeta.files?.nodes;
        const fileTotal = prMeta.files?.totalCount;
        if (Array.isArray(fileNodes) && typeof fileTotal === 'number') {
          const validFilePaths = fileNodes
            .map((n) => n?.path)
            .filter((p) => typeof p === 'string');
          if (validFilePaths.length === fileTotal) {
            const hasRenames = fileNodes.some(
              (n) => n?.changeType === 'RENAMED',
            );
            let pathsToClassify = validFilePaths;
            if (hasRenames) {
              // GraphQL PullRequestChangedFile has no previousFilename field;
              // fetch the REST files list when a rename is present so a PR
              // cannot evade the trigger detector by renaming an image script.
              try {
                const restRaw = execFileSync(
                  'gh',
                  [
                    'api',
                    `repos/${owner}/${name}/pulls/${pr}/files?per_page=100`,
                  ],
                  { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
                );
                const restFiles = JSON.parse(restRaw);
                if (
                  Array.isArray(restFiles) &&
                  restFiles.length === fileTotal
                ) {
                  const combined = [...validFilePaths];
                  for (const rf of restFiles) {
                    if (
                      typeof rf?.previous_filename === 'string' &&
                      rf.previous_filename.trim() !== ''
                    ) {
                      combined.push(rf.previous_filename);
                    }
                  }
                  pathsToClassify = combined;
                } else {
                  pathsToClassify = null;
                }
              } catch {
                pathsToClassify = null;
              }
            }
            fidelityTriggerPaths =
              pathsToClassify === null
                ? null
                : detectFidelityTriggerPaths(pathsToClassify);
          } else {
            fidelityTriggerPaths = null;
          }
        } else {
          fidelityTriggerPaths = null;
        }
      } else {
        fidelityTriggerPaths = null;
      }
    } catch {
      fidelityTriggerPaths = null;
    }
  }
  const ctxObj = {
    repo,
    pr,
    headRefOid: headOid,
    reviewSha256,
    ...(commits !== undefined ? { commits } : {}),
    fidelityTriggerPaths,
  };
  const ctxText = `${JSON.stringify(ctxObj, null, 2)}\n`;
  const ctxSha = createHash('sha256').update(ctxText, 'utf8').digest('hex');
  writeFileSync(`${outDir}/pr.json`, ctxText);
  writeFileSync(`${outDir}/pr.sha256`, `${ctxSha}\n`);
  return { ctxSha, reviewSha256, commits, fidelityTriggerPaths };
}

// Only refusal lines that genuinely arise when a PR gains new review items or
// crosses the 100-item GraphQL window AFTER the round started. Security
// violations (e.g. PR-writable review-threads.json), malformed assertions,
// missing report citations for already-recorded reviewCoverage entries, and
// invalid no-defect-claimed dismissals stay classified as check-refused.
const REVIEW_COVERAGE_ERROR_RE =
  /^ {2}error (?:merge-ready omits (?:open|resolved) blocking |merge-ready (?:is not allowed when --review-threads snapshot is truncated|requires \{ kind: "(?:issueComments|reviews)", detail \} in assertions\.json notCovered for the detected window truncation:))/;

function checkLogOnlyReviewErrors(checkLogPath) {
  if (typeof checkLogPath !== 'string' || checkLogPath.trim() === '') {
    return false;
  }
  const text = readFileSync(checkLogPath, 'utf8');
  const errorLines = text
    .split('\n')
    .filter((line) => line.startsWith('  error '));
  return (
    errorLines.length > 0 &&
    errorLines.every((line) => REVIEW_COVERAGE_ERROR_RE.test(line))
  );
}

// A round is judged against a snapshot fetched at publish time. When the PR
// gained review items after the round started, its artifacts are consistent and
// the review state moved — a distinct reason, not "artifacts fail the check".
// Trust ONLY the host-recorded 64-hex SHA (never a PR-writable artifact file)
// and require checkLogPath to exist with every error line matching a new-review
// or window-truncation refusal.
export function reviewStateAdvanced(
  _roundDir,
  liveShaPath,
  { recordedSha = '', checkLogPath = '' } = {},
) {
  try {
    const startSha =
      typeof recordedSha === 'string' &&
      /^[0-9a-f]{64}$/.test(recordedSha.trim())
        ? recordedSha.trim()
        : '';
    if (startSha === '') return false;
    const live = readFileSync(liveShaPath, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(live) || startSha === live) return false;
    return checkLogOnlyReviewErrors(checkLogPath);
  } catch {
    return false;
  }
}

const REVIEW_FETCH_NULL_ERROR_PREFIX =
  '  error merge-ready is not allowed when host --context recorded reviewSha256=null';

export function preparePublishCheckArgs(outDir, repo, prStr, headOid) {
  mkdirSync(outDir, { recursive: true });
  // Clear stale review/context outputs while preserving any host-staged
  // fidelity-probe.json + .sha256 already placed in outDir.
  for (const name of [
    'pr.json',
    'pr.sha256',
    'review-threads.json',
    'review-threads.sha256',
    'fetch-failed',
  ]) {
    rmSync(`${outDir}/${name}`, { force: true });
  }
  let fetchFailed = false;
  try {
    const { reviewSha256 } = writePublishReviewContext(
      outDir,
      repo,
      prStr,
      headOid,
    );
    if (reviewSha256 === null) {
      fetchFailed = true;
      process.stderr.write(
        'verify-pr review-state: failed to fetch live review snapshot (wrote reviewSha256=null)\n',
      );
    }
  } catch (err) {
    fetchFailed = true;
    const msg = String(err?.message ?? err ?? 'unknown error').slice(0, 300);
    process.stderr.write(`${msg}\n`);
  }
  if (fetchFailed) {
    process.stderr.write(
      '::warning::publish-verify review-state helper failed; refusing merge-ready fail-closed.\n',
    );
    writeFileSync(`${outDir}/fetch-failed`, '1\n');
    if (
      !existsSync(`${outDir}/pr.json`) ||
      !existsSync(`${outDir}/pr.sha256`)
    ) {
      const fallback = `${JSON.stringify({ repo, pr: Number(prStr), headRefOid: headOid, reviewSha256: null, fidelityTriggerPaths: null })}\n`;
      const sha = createHash('sha256').update(fallback, 'utf8').digest('hex');
      writeFileSync(`${outDir}/pr.json`, fallback);
      writeFileSync(`${outDir}/pr.sha256`, `${sha}\n`);
    }
  }
  const readSha = (name) => {
    try {
      const v = readFileSync(`${outDir}/${name}`, 'utf8').trim();
      return /^[0-9a-f]{64}$/.test(v) ? v : null;
    } catch {
      return null;
    }
  };
  const args = [];
  const ctxSha = readSha('pr.sha256');
  if (ctxSha !== null && existsSync(`${outDir}/pr.json`)) {
    args.push('--context', `${outDir}/pr.json`, '--context-sha256', ctxSha);
    const revSha = readSha('review-threads.sha256');
    if (revSha !== null && existsSync(`${outDir}/review-threads.json`)) {
      args.push(
        '--review-threads',
        `${outDir}/review-threads.json`,
        '--review-threads-sha256',
        revSha,
      );
    }
    const probeSha = readSha('fidelity-probe.sha256');
    if (probeSha !== null && existsSync(`${outDir}/fidelity-probe.json`)) {
      args.push(
        '--fidelity-probe',
        `${outDir}/fidelity-probe.json`,
        '--fidelity-probe-sha256',
        probeSha,
      );
    }
  }
  return { args, fetchFailed };
}

export function classifyPublishRefusal({
  roundDir,
  checkLogPath,
  pubCtxDir = '',
  recordedSha = '',
} = {}) {
  let errorLines = [];
  try {
    errorLines = readFileSync(checkLogPath, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('  error '));
  } catch {
    return 'error';
  }
  for (const line of errorLines.slice(0, 20)) {
    process.stderr.write(`${line.slice(0, 300)}\n`);
  }
  const fetchFailed =
    pubCtxDir !== '' && existsSync(`${pubCtxDir}/fetch-failed`);
  if (
    fetchFailed &&
    errorLines.length > 0 &&
    errorLines.every((line) => line.startsWith(REVIEW_FETCH_NULL_ERROR_PREFIX))
  ) {
    return 'error';
  }
  if (
    pubCtxDir !== '' &&
    reviewStateAdvanced(roundDir, `${pubCtxDir}/review-threads.sha256`, {
      recordedSha,
      checkLogPath,
    })
  ) {
    return 'review-state-advanced';
  }
  return 'refused';
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  if (process.argv[2] === '--prepare-check') {
    const [outDir, repo, prStr, headOid] = process.argv.slice(3);
    if (!outDir || !repo || !prStr || !headOid) {
      process.stderr.write(
        'usage: verify-pr-review-state.js --prepare-check <outDir> <owner/repo> <pr> <headOid>\n',
      );
      process.exit(2);
    }
    const { args } = preparePublishCheckArgs(outDir, repo, prStr, headOid);
    if (args.length > 0) process.stdout.write(`${args.join('\n')}\n`);
    process.exit(0);
  }
  if (process.argv[2] === '--classify-refusal') {
    const [roundDir, checkLogPath, pubCtxDir = '', recordedSha = ''] =
      process.argv.slice(3);
    process.stdout.write(
      classifyPublishRefusal({
        roundDir,
        checkLogPath,
        pubCtxDir,
        recordedSha,
      }),
    );
    process.exit(0);
  }
  if (process.argv[2] === '--advanced') {
    process.stdout.write(
      reviewStateAdvanced(process.argv[3], process.argv[4], {
        checkLogPath: process.argv[5] ?? '',
        recordedSha: process.argv[6] ?? '',
      })
        ? 'yes'
        : 'no',
    );
    process.exit(0);
  }
  const [outDir, repo, prStr, headOid] = process.argv.slice(2);
  if (!outDir || !repo || !prStr || !headOid) {
    process.stderr.write(
      'usage: verify-pr-review-state.js <outDir> <owner/repo> <pr> <headOid>\n',
    );
    process.exit(2);
  }
  const { reviewSha256 } = writePublishReviewContext(
    outDir,
    repo,
    prStr,
    headOid,
  );
  if (reviewSha256 === null) {
    process.stderr.write(
      'verify-pr review-state: failed to fetch live review snapshot (wrote reviewSha256=null)\n',
    );
    process.exit(1);
  }
}
