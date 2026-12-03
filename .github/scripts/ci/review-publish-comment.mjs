#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const repository = process.env.GITHUB_REPOSITORY;
const pr = Number(process.env.PR_NUMBER);
const expectedHead = process.env.EXPECTED_HEAD_SHA;
const inputPath = process.argv[2];
if (
  !repository ||
  !Number.isInteger(pr) ||
  pr <= 0 ||
  !/^[a-f0-9]{40}$/.test(expectedHead || '')
) {
  throw new Error('review publisher: invalid trusted target');
}
const gh = (args) =>
  execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
// A finished fork review is staged BEFORE this script runs, so a transient
// 5xx or secondary rate limit on any privileged read must not discard it —
// the same three-attempt norm every in-workflow dedup lookup uses.
function ghWithRetry(args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return gh(args);
    } catch (error) {
      if (attempt >= 3) throw error;
      execFileSync('sleep', [String(10 * attempt)]);
    }
  }
}
function readPrState() {
  return JSON.parse(
    ghWithRetry([
      'pr',
      'view',
      String(pr),
      '--repo',
      repository,
      '--json',
      'state,headRefOid',
    ]),
  );
}
function writeOutput(key, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  appendFileSync(outputPath, `${key}=${value}\n`);
}
// A step that exits here writes nothing and concludes green. Writing
// `published=false` lets the fallback job distinguish a deliberate skip from a
// real publication without reading exit 0 as a crash.
function skip(reason) {
  writeOutput('published', 'false');
  console.log(reason);
  process.exit(0);
}
const current = readPrState();
if (current.state !== 'OPEN') {
  skip('Review target is closed; nothing to publish.');
}
if (current.headRefOid !== expectedHead && process.env.ALLOW_STALE !== 'true') {
  skip('Review target moved; skip this historical review.');
}
const docsMarker = '<!-- qwen-review docs-only-medium -->';
// FALLBACK_MARKER is defined once at the workflow's top-level `env:` so the
// fallback job's cross-job dedup stays byte-identical. This script is its
// only other writer, so it reads that definition instead of a copy that a
// one-sided edit would silently desynchronize. A miss throws: falling back to
// a copy is the desync this read exists to prevent, and both sides would keep
// posting under different markers without an error.
function workflowFallbackMarker() {
  const source = readFileSync(
    join(
      process.env.GITHUB_WORKSPACE || process.cwd(),
      '.github',
      'workflows',
      'qwen-code-pr-review.yml',
    ),
    'utf8',
  );
  const found = /^\s+FALLBACK_MARKER:\s*'([^']+)'\s*$/m.exec(source)?.[1];
  if (!found) {
    throw new Error(
      'review publisher: FALLBACK_MARKER is not a single-quoted workflow env value',
    );
  }
  return found;
}
const fallbackMarker = workflowFallbackMarker();
// The in-workflow steps this job replaces skip a body already carrying a
// marker AND this run's URL, so a re-run does not duplicate it. The listing
// is one JSON document per comment, so the marker and the URL are matched
// anywhere in a body (they sit on different lines), scoped to the account
// this token posts as and paginated — a participant posting the marker can
// never capture the lookup, and a long thread cannot hide the bot's own
// notice. A FAILED listing exits: posting on it is how a transient 5xx mints
// a permanent duplicate (same norm as upsert-bot-comment.sh).
const runUrl = process.env.RUN_URL;
function alreadyPosted(marker = fallbackMarker) {
  if (!runUrl) return false;
  const bot = gh(['api', 'user', '--jq', '.login']);
  const listing = gh([
    'api',
    '--paginate',
    `repos/${repository}/issues/${pr}/comments?per_page=100`,
    '--jq',
    '.[] | {author: .user.login, body: .body}',
  ]);
  return listing
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .some(
      (comment) =>
        comment.author === bot &&
        comment.body.includes(marker) &&
        comment.body.includes(runUrl),
    );
}
// The CI_BOT_PAT account is shared with release and triage approvals, so match
// positively on provenance — the same predicate fallback-comment uses — rather
// than author + commit alone (R8-2).
function isPipelineReviewBody(body) {
  return (
    typeof body === 'string' &&
    (body.includes('via Qwen Code /review') ||
      body.includes('qwen-review-ledger'))
  );
}
// A re-run of the same head must not mint a second review. The CLI's own
// receipt lives under `.qwen/tmp` INSIDE the workspace, and this publisher
// job checks out a fresh tree on every run, so the receipt never survives the
// re-run that needs it — the PR's own review list is the only durable anchor.
// Paginated, scoped to the account this token posts as, and retried like
// every other privileged read here: a transient 5xx read as "nothing posted"
// is exactly how the duplicate is minted.
function botReviews() {
  const bot = ghWithRetry(['api', 'user', '--jq', '.login']);
  return ghWithRetry([
    'api',
    '--paginate',
    `repos/${repository}/pulls/${pr}/reviews?per_page=100`,
    '--jq',
    '.[]',
  ])
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((review) => review.user?.login === bot);
}
function reviewsOnTrustedHead(reviews = botReviews()) {
  return reviews.filter(
    (review) =>
      review.commit_id === expectedHead && isPipelineReviewBody(review.body),
  );
}
// A review created seconds ago can still be missing from the very next
// listing (read-after-write lag), and the submit it belongs to has already
// succeeded by then. Give an empty answer a few short attempts so listing
// lag is not reported as a lost submission.
function reviewsOnTrustedHeadSettled() {
  for (let attempt = 1; ; attempt++) {
    const found = reviewsOnTrustedHead();
    if (found.length > 0 || attempt >= 3) return found;
    execFileSync('sleep', ['2']);
  }
}
function comment(body, marker) {
  if (alreadyPosted(marker)) {
    console.log('This run already posted its notice; skip the duplicate.');
    return;
  }
  // `gh pr comment` prints the created URL, not JSON — send it through the
  // non-parsing path so a posted comment does not crash the publisher.
  execFileSync(
    'gh',
    ['pr', 'comment', String(pr), '--repo', repository, '--body', body],
    { stdio: 'inherit' },
  );
}
function upsert(body, updateOnly = false) {
  const path = join(process.env.RUNNER_TEMP || '/tmp', 'qwen-review-relay.md');
  writeFileSync(path, body, { mode: 0o600 });
  execFileSync(
    '.github/scripts/upsert-bot-comment.sh',
    [
      repository,
      String(pr),
      docsMarker,
      path,
      ...(updateOnly ? ['--update-only'] : []),
    ],
    { stdio: 'inherit', cwd: process.env.GITHUB_WORKSPACE || process.cwd() },
  );
}
if (
  current.headRefOid === expectedHead &&
  (process.env.SUPERSEDE_DOCS_ONLY === 'true' ||
    process.env.DOCS_ONLY_FAILED === 'true')
) {
  const failed = process.env.DOCS_ONLY_FAILED === 'true';
  try {
    upsert(
      failed
        ? `${docsMarker}\n\n📄 **Docs-only change** — this review **did not complete**. Reviewed head: \`${expectedHead}\`. See the [workflow run](${process.env.RUN_URL}).`
        : `${docsMarker}\n\n📄 ~~Docs-only change~~ **(superseded)** — this badge no longer reflects the current review state of this PR. See the latest review activity.`,
      true,
    );
  } catch {
    console.warn('::warning::Could not update the previous docs-only badge.');
  }
}
if (process.env.REVIEW_FAILED === 'true') {
  if (current.headRefOid !== expectedHead) {
    skip('Review target moved; skip this historical failure comment.');
  }
  const reason =
    process.env.FAILURE_REASON ||
    'Run review failed. See workflow logs for details.';
  const body =
    process.env.FAILURE_KIND === 'quota'
      ? `**Qwen Code review paused — model quota exhausted.** ${reason} Re-run after the quota resets.`
      : process.env.FAILURE_KIND === 'timeout'
        ? `**Qwen Code review timed out.** ${reason} Retry with \`@qwen-code /review\`.`
        : `**Qwen Code review did not complete successfully.** ${reason} Retry with \`@qwen-code /review\`.`;
  comment(
    `${fallbackMarker}\n\n${body} See [workflow logs](${process.env.RUN_URL}).`,
  );
  writeOutput('published', 'true');
  process.exit(0);
}
if (process.env.DOCS_ONLY === 'true') {
  if (current.headRefOid !== expectedHead) {
    skip('Review target moved; skip this historical medium review.');
  }
  const completion =
    /^Review complete: pr-\d+ — (Comment|Request changes), not posted \(\d+ Critical, \d+ Suggestion\)$/.test(
      process.env.COMPLETION_LINE || '',
    )
      ? process.env.COMPLETION_LINE
      : 'See the workflow run for the review outcome.';
  const body = [
    docsMarker,
    '',
    `📄 **Docs-only change** — the automatic review completed at medium effort. ${completion} Reviewed head: \`${expectedHead}\`. Full report in the [workflow run](${process.env.RUN_URL}).`,
    '',
    '<details><summary>中文说明</summary>',
    '',
    `📄 **纯文档变更** —— 自动评审已完成，评审的 head：\`${expectedHead}\`。完整报告见 [workflow 运行](${process.env.RUN_URL})。`,
    '',
    '</details>',
  ].join('\n');
  try {
    upsert(body);
  } catch {
    console.warn(
      '::warning::Could not post the docs-only relay; the review itself succeeded.',
    );
  }
  writeOutput('published', 'true');
  process.exit(0);
}

if (process.env.REVIEW_COMPLETED !== 'true') {
  console.log('No completed review artifact to publish.');
  process.exit(0);
}
const reviewPath = join(inputPath, `qwen-review-pr-${pr}-review.json`);
let payload;
try {
  const stat = lstatSync(reviewPath);
  if (
    !stat.isFile() ||
    realpathSync(reviewPath) !==
      join(realpathSync(inputPath), `qwen-review-pr-${pr}-review.json`) ||
    stat.size > 8 * 1024 * 1024
  ) {
    throw new Error('invalid draft file');
  }
  payload = JSON.parse(readFileSync(reviewPath, 'utf8'));
} catch {
  if (current.headRefOid === expectedHead) {
    comment(
      `${fallbackMarker}\n\n**Qwen Code review did not produce a usable draft.** Retry with \`@qwen-code /review\`. See [workflow logs](${process.env.RUN_URL}).`,
    );
  }
  throw new Error('review publisher: missing or invalid review draft');
}
if (payload?.commit_id !== expectedHead) {
  throw new Error(
    'review publisher: review payload is not pinned to the trusted head',
  );
}
const { commit_id, comments, state } = payload;
const inlineComments = Array.isArray(comments)
  ? comments.map((comment) => {
      if (!comment || typeof comment !== 'object' || Array.isArray(comment)) {
        return comment;
      }
      const { path, body, line, side, start_line, start_side } = comment;
      const anchor = { path, body, line, side };
      if (start_line === undefined || start_line === line) return anchor;
      // Fork review ranges address the new side of the diff by default.
      return {
        ...anchor,
        side: side ?? 'RIGHT',
        start_line,
        start_side: start_side ?? 'RIGHT',
      };
    })
  : comments;
if (state && typeof state === 'object') {
  delete state.planPath;
  delete state.findingsPath;
  delete state.lintDiffPath;
  delete state.ledgerPrNumber;
  delete state.prevLedger;
}
// The trusted CLI derives the verdict and body from the draft findings.
writeFileSync(
  reviewPath,
  JSON.stringify({ commit_id, comments: inlineComments, state }),
  { mode: 0o600 },
);
function submit(prevReviewsPath) {
  execFileSync(
    'npm',
    [
      'run',
      'dev',
      '--',
      'review',
      'submit',
      '--pr',
      String(pr),
      '--repo',
      repository,
      '--review',
      reviewPath,
      '--host',
      'github.com',
      '--user-authorized',
      '--comment-only',
      ...(prevReviewsPath ? ['--prev-reviews', prevReviewsPath] : []),
    ],
    { stdio: 'inherit', cwd: process.env.GITHUB_WORKSPACE || process.cwd() },
  );
}
// The submit is minutes long (tsx boot plus the full submit path), so the
// gate's snapshot is stale: re-read the live state and head immediately
// before anything else is written.
function liveState() {
  const live = readPrState();
  if (live.state === 'OPEN') return live;
  console.log('Review target closed during publication; nothing more to post.');
  return null;
}

// Both publication legs share this gate: a review of ours already anchored to
// the trusted head means a previous attempt (or a re-run) got through, and the
// submit is what must not repeat. A failed lookup exits instead of publishing —
// same norm as the notice dedup, because guessing "nothing posted" duplicates.
// The salvage leg is the exception: it does not end at the review, so it falls
// through with the submit skipped and still gets to its notice below.
const ownReviews = botReviews();
const publishedForHead = reviewsOnTrustedHead(ownReviews);
if (publishedForHead.length > 0 && process.env.ALLOW_STALE !== 'true') {
  console.log(
    `Review for ${expectedHead} is already published by this account; skipping the duplicate.`,
  );
  writeOutput('published', 'true');
  process.exit(0);
}

const priorLedgerReviews = ownReviews
  .filter(
    (review) =>
      review.state !== 'PENDING' &&
      typeof review.body === 'string' &&
      review.body.includes('qwen-review-ledger'),
  )
  .map(({ body, submitted_at, id }) => ({ body, submitted_at, id }));
let prevReviewsPath;
if (priorLedgerReviews.length > 0) {
  prevReviewsPath = join(
    process.env.RUNNER_TEMP || '/tmp',
    'qwen-review-prev-reviews.json',
  );
  writeFileSync(prevReviewsPath, JSON.stringify(priorLedgerReviews), {
    mode: 0o600,
  });
}

if (process.env.ALLOW_STALE === 'true') {
  if (publishedForHead.length === 0) submit(prevReviewsPath);
  const live = liveState();
  if (!live) {
    writeOutput('published', 'true');
    process.exit(0);
  }
  if (publishedForHead.length === 0) {
    // The gate proved no review of ours was anchored here, so the submit that
    // just exited must be the one that landed (R5-1).
    if (reviewsOnTrustedHeadSettled().length === 0) {
      throw new Error(
        'review publisher: the submitted review is not visible on the trusted head (listing lag, not necessarily a lost submission)',
      );
    }
  }
  // Falling through from the gate means the review landed on an earlier
  // attempt but the notice may never have: a crash between the submit and this
  // line would otherwise leave a reviewed head with no explanation, and the
  // notice dedups on marker + RUN_URL, so re-running the same workflow run
  // posts it at most once.
  const movedTo = /^[a-f0-9]{40}$/.test(process.env.MOVED_TO || '')
    ? process.env.MOVED_TO
    : live.headRefOid;
  const body = `<!-- qwen-review-salvaged ${expectedHead} -->\n\n⏳ **Historical-head review** — this COMMENT-only review targets \`${expectedHead}\`. The current head is \`${movedTo}\`; a later review covers the new head. See [workflow logs](${runUrl}).`;
  try {
    comment(body, `<!-- qwen-review-salvaged ${expectedHead} -->`);
  } catch {
    console.warn(
      '::warning::Could not post the historical-head notice; the review itself succeeded.',
    );
  }
  writeOutput('published', 'true');
  process.exit(0);
}
// A head that moves DURING the multi-minute submit pins the review to the old
// one, and a closed PR turns the publication into nothing at all. Re-read the
// live state so both are named instead of leaving a green run that presents a
// stale review as current (R4-23); the note dedups on its marker, so a crash
// between the submit and this line only costs the notice, never a duplicate.
submit(prevReviewsPath);
const live = liveState();
if (!live) {
  writeOutput('published', 'true');
  process.exit(0);
}
if (live.headRefOid !== expectedHead) {
  try {
    comment(
      `<!-- qwen-review-salvaged ${expectedHead} -->\n\n⏳ **Historical-head review** — this COMMENT-only review targets \`${expectedHead}\`. The current head is \`${live.headRefOid}\`; a later review covers the new head. See [workflow logs](${runUrl}).`,
      `<!-- qwen-review-salvaged ${expectedHead} -->`,
    );
  } catch {
    console.warn(
      '::warning::Could not post the historical-head notice; the review itself succeeded.',
    );
  }
}
writeOutput('published', 'true');
process.exit(0);
