#!/usr/bin/env node
// Posts the `Approval gate` commit status on a PR's head commit (or on a
// merge_group commit, whose PRs already passed this gate before enqueueing).
// Requires at least one current-head approval from a write-access reviewer who
// is not an excluded bot. Configured review teams further restrict eligibility.
//
// Usage: approval-gate.mjs <owner/repo> [pr-number]
// When pr-number is omitted, resolves the event from workflow env vars
// (EVENT_NAME + EVENT_PR / EVENT_HEAD_SHA / EVENT_WORKFLOW_RUN_PR /
// DISPATCH_PR / SIGNAL_TITLE).
// GH_TOKEN posts the status (workflow token so the creator matches GitHub
// Actions); PERMISSION_TOKEN reads collaborator permissions, which the
// workflow token cannot.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const CONTEXT = 'Approval gate';
export const REQUIRED_APPROVALS = 1;
export const SIGNAL_WORKFLOW = '.github/workflows/approval-gate-signal.yml';
export const MAX_COMPARE_DIFF_FILES = 300;

const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);
const EXCLUDED_BOT_LOGIN = /^(?:qwen-(?:.*-)?bot|.*\[bot\])$/i;
const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const PR_NUMBER_RE = /^[1-9]\d*$/;
const HEAD_SHA_RE = /^[0-9a-f]{40}$/i;
const SIGNAL_TITLE_RE = /^Approval gate #([1-9]\d*)$/;

export function isExcludedBot(user) {
  if (!user?.login) return false;
  if (user.type === 'Bot') return true;
  return EXCLUDED_BOT_LOGIN.test(user.login);
}

export function parseSignalTitle(title) {
  const match = SIGNAL_TITLE_RE.exec(String(title ?? ''));
  return match ? match[1] : null;
}

export function resolvePrNumber({
  argPr,
  eventName,
  eventPr,
  dispatchPr,
  signalTitle,
  workflowRunPr,
}) {
  if (argPr !== undefined) {
    if (!PR_NUMBER_RE.test(String(argPr))) {
      throw new Error(`Invalid PR number '${argPr}'`);
    }
    return String(argPr);
  }
  let pr = null;
  if (eventName === 'pull_request_target') {
    pr = eventPr;
  } else if (eventName === 'workflow_dispatch' || eventName === 'schedule') {
    pr = dispatchPr;
  } else if (eventName === 'workflow_run') {
    pr = parseSignalTitle(signalTitle);
    // Transition fallback for same-repo PRs branched from the earlier
    // artifact-only signal workflow before it carried `Approval gate #<N>`.
    if (!pr && PR_NUMBER_RE.test(String(workflowRunPr ?? ''))) {
      pr = workflowRunPr;
    }
    if (!pr) {
      throw new Error(`Unexpected signal title '${signalTitle ?? ''}'`);
    }
  } else {
    throw new Error(`Unsupported event '${eventName ?? ''}'`);
  }
  if (!PR_NUMBER_RE.test(String(pr ?? ''))) {
    throw new Error(`Invalid PR number '${pr ?? ''}'`);
  }
  return String(pr);
}

function reviewTimestamp(review) {
  if (!review?.submitted_at) return null;
  const ts = Date.parse(review.submitted_at);
  return Number.isFinite(ts) ? ts : null;
}

function latestDecisiveReviews(reviews, authorLogin = '') {
  const authorKey = authorLogin.toLowerCase();
  const latest = new Map();
  for (const review of reviews) {
    const login = review?.user?.login;
    if (!login) continue;
    if (
      !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)
    ) {
      continue;
    }
    const key = login.toLowerCase();
    const prev = latest.get(key);
    if (prev) {
      const prevTime = reviewTimestamp(prev);
      const nextTime = reviewTimestamp(review);
      if (prevTime !== null && nextTime !== null && nextTime < prevTime) {
        continue;
      }
    }
    latest.set(key, review);
  }
  const result = [];
  for (const [key, review] of latest.entries()) {
    if (authorKey && key === authorKey) continue;
    if (isExcludedBot(review.user)) continue;
    result.push(review);
  }
  return result;
}

// A reviewer's latest decisive review (APPROVED, CHANGES_REQUESTED, DISMISSED)
// decides their stance; COMMENTED and PENDING reviews do not. Compare
// submitted_at when present because GitHub lists reviews by creation id, so a
// pending draft submitted after a quick review appears earlier in the array.
// Only approvals on the current head commit from non-author, non-bot reviewers
// count.
export function approvers(reviews, headSha, authorLogin = '') {
  if (!headSha) return [];
  return latestDecisiveReviews(reviews, authorLogin)
    .filter(
      (review) => review.state === 'APPROVED' && review.commit_id === headSha,
    )
    .map((review) => review.user.login);
}

// Non-author, non-bot reviewers whose latest decisive review is APPROVED on an
// earlier commit (candidates for no-op sync/rebase preservation). Requires a
// valid commit SHA and submitted_at timestamp so base-retarget ordering can be
// verified fail-closed.
export function staleApprovalReviews(reviews, headSha, authorLogin = '') {
  if (!headSha) return [];
  return latestDecisiveReviews(reviews, authorLogin).filter(
    (review) =>
      review.state === 'APPROVED' &&
      review.commit_id !== headSha &&
      HEAD_SHA_RE.test(String(review.commit_id ?? '')) &&
      reviewTimestamp(review) !== null,
  );
}

// A truncated compare can still report the expected section count and even a
// full hunk header; verify every hunk body carries exactly the line counts its
// header declares so a diff cut off mid-hunk fails closed.
function diffHunksComplete(diffText) {
  const lines = diffText.split('\n');
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith('@@ ')) {
      i++;
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    if (!match) return false;
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    let oldSeen = 0;
    let newSeen = 0;
    i++;
    // Stop at the next file section as well as the next hunk so the next
    // section's `---`/`+++` header lines are never counted as hunk body.
    while (
      i < lines.length &&
      !lines[i].startsWith('@@ ') &&
      !lines[i].startsWith('diff --git ')
    ) {
      const body = lines[i];
      if (body[0] === '+') newSeen++;
      else if (body[0] === '-') oldSeen++;
      else if (body[0] === ' ') {
        oldSeen++;
        newSeen++;
      }
      i++;
    }
    if (oldSeen !== oldCount || newSeen !== newCount) return false;
  }
  return true;
}

// Compute a verbatim semantic hash of a unified `git diff` so approvals can
// survive a no-op base-branch merge or clean rebase without weakening review
// guarantees. Normalizes ONLY the blob index SHAs (keeping trailing file
// modes); every other line — hunk start line numbers and counts, function and
// section headers, file modes, renames, context, added/removed lines, and all
// whitespace — is hashed verbatim. Keeping the hunk start offsets makes the
// normalization injective over edits, so relocating an approved edit into a
// byte-identical duplicated block changes the hash and conservatively forces
// a fresh approval instead of silently reusing one. Fails closed (returns
// null) on empty diffs, binary files, incomplete or truncated sections, or
// file-count mismatches (such as GitHub compare truncation).
export function canonicalDiffHash(diffText, expectedFileCount) {
  if (typeof diffText !== 'string' || !diffText.startsWith('diff --git ')) {
    return null;
  }
  if (!Number.isInteger(expectedFileCount) || expectedFileCount <= 0) {
    return null;
  }
  if (/^(?:Binary files |GIT binary patch)/m.test(diffText)) {
    return null;
  }
  const sections = diffText.split(/(?=^diff --git )/m).filter(Boolean);
  if (sections.length !== expectedFileCount) {
    return null;
  }
  // A truncated compare can still report the expected section count; require
  // every section to reach its hunk header so an incomplete patch fails closed.
  if (sections.some((section) => !/^@@ /m.test(section))) {
    return null;
  }
  if (!diffHunksComplete(diffText)) {
    return null;
  }
  const normalizedLines = diffText.split('\n').map((line) => {
    if (line.startsWith('index ')) {
      return line.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/, 'index');
    }
    return line;
  });
  return createHash('sha256').update(normalizedLines.join('\n')).digest('hex');
}

export function evaluate(logins, { preserved = false, tier = 'non-bot' } = {}) {
  const count = logins.length;
  const ok = count >= REQUIRED_APPROVALS;
  const suffix = ok && preserved ? ' (preserved across no-op sync)' : '';
  return {
    ok,
    summary: `${count}/${REQUIRED_APPROVALS} ${tier} approvals${suffix}`,
  };
}

export function changesSignal(files) {
  return files.some(
    (file) =>
      file.filename === SIGNAL_WORKFLOW ||
      file.previous_filename === SIGNAL_WORKFLOW,
  );
}

export function defaultGh(args, token = process.env.GH_TOKEN) {
  const env = { ...process.env };
  if (token !== undefined) env.GH_TOKEN = token;
  const output = execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
    env,
  });
  // Strip only the transport newline on raw unified diffs. The final `\r` of
  // a CRLF content line belongs to the diff, not to the transport, so it must
  // survive verbatim into `canonicalDiffHash`, where a final-line LF and CRLF
  // stay distinguishable. Trailing spaces/tabs are likewise preserved.
  if (args.includes('Accept: application/vnd.github.v3.diff')) {
    return output.replace(/\n$/, '');
  }
  return output.trim();
}

function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isNotFoundError(err) {
  const text = `${err?.stderr ?? ''}\n${err?.message ?? ''}`;
  return /\bHTTP 404\b/.test(text);
}

function retryTransient(fn, { sleep = defaultSleep } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (isNotFoundError(err) || attempt === 3) throw err;
      sleep(2000);
    }
  }
}

function postStatus(gh, repo, headSha, state, description, { sleep } = {}) {
  return retryTransient(
    () =>
      gh([
        'api',
        `repos/${repo}/statuses/${headSha}`,
        '-f',
        `state=${state}`,
        '-f',
        `context=${CONTEXT}`,
        '-f',
        `description=${description}`,
      ]),
    { sleep },
  );
}

// Retry transient API failures so an approved PR is not stranded until the
// next event re-runs the gate, while treating a 404 user lookup as no write
// permission so a deleted/non-user account cannot block a valid approval.
export function readPermission({
  repo,
  login,
  permissionToken,
  gh = defaultGh,
  sleep = defaultSleep,
}) {
  try {
    return retryTransient(
      () =>
        gh(
          [
            'api',
            `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
            '--jq',
            '.permission',
          ],
          permissionToken,
        ),
      { sleep },
    );
  } catch (err) {
    if (isNotFoundError(err)) return 'none';
    throw err;
  }
}

function isPermanentClientError(err) {
  const text = `${err?.stderr ?? ''}\n${err?.message ?? ''}`;
  return /\bHTTP (?:404|406|422)\b/.test(text);
}

function readCompareDiff({ repo, baseSha, targetSha, gh, sleep }) {
  try {
    return retryTransient(
      () => {
        try {
          return gh([
            'api',
            '-H',
            'Accept: application/vnd.github.v3.diff',
            `repos/${repo}/compare/${baseSha}...${targetSha}`,
          ]);
        } catch (err) {
          if (isPermanentClientError(err)) return null;
          throw err;
        }
      },
      { sleep },
    );
  } catch {
    return null;
  }
}

function readLatestBaseRefChangeMs({ repo, pr, gh, sleep }) {
  try {
    const events = JSON.parse(
      retryTransient(
        () =>
          gh([
            'api',
            '--paginate',
            '--slurp',
            `repos/${repo}/issues/${pr}/events?per_page=100`,
          ]),
        { sleep },
      ),
    ).flat();
    let latest = null;
    for (const event of events) {
      if (event?.event !== 'base_ref_changed') continue;
      const ts = event.created_at ? Date.parse(event.created_at) : NaN;
      if (!Number.isFinite(ts)) return Number.POSITIVE_INFINITY;
      if (latest === null || ts > latest) latest = ts;
    }
    return latest;
  } catch {
    // Fail closed if base-retarget history cannot be verified.
    return Number.POSITIVE_INFINITY;
  }
}

export function preservedApprovalReviews({
  repo,
  pr,
  pull,
  reviews,
  permissionToken,
  gh = defaultGh,
  sleep = defaultSleep,
  hashes = new Map(),
}) {
  const headSha = pull?.head?.sha;
  const baseSha = pull?.base?.sha;
  const changedFiles = pull?.changed_files;
  if (
    !HEAD_SHA_RE.test(String(headSha ?? '')) ||
    !HEAD_SHA_RE.test(String(baseSha ?? '')) ||
    !Number.isInteger(changedFiles) ||
    changedFiles <= 0 ||
    changedFiles > MAX_COMPARE_DIFF_FILES
  ) {
    return [];
  }
  const stale = staleApprovalReviews(reviews, headSha, pull.user?.login ?? '');
  if (stale.length === 0) return [];

  const writeStale = stale.filter((review) =>
    WRITE_PERMISSIONS.has(
      readPermission({
        repo,
        login: review.user.login,
        permissionToken,
        gh,
        sleep,
      }),
    ),
  );
  if (writeStale.length === 0) return [];

  const latestBaseChangeMs = readLatestBaseRefChangeMs({ repo, pr, gh, sleep });
  if (latestBaseChangeMs === Number.POSITIVE_INFINITY) return [];
  const afterBaseChange = writeStale.filter((review) => {
    const submittedMs = reviewTimestamp(review);
    if (submittedMs === null) return false;
    return latestBaseChangeMs === null || submittedMs > latestBaseChangeMs;
  });
  if (afterBaseChange.length === 0) return [];

  const headHash = readDiffHash({
    repo,
    baseSha,
    targetSha: headSha,
    changedFiles,
    gh,
    sleep,
    hashes,
  });
  if (!headHash) return [];

  return afterBaseChange.filter(
    (review) =>
      readDiffHash({
        repo,
        baseSha,
        targetSha: review.commit_id,
        changedFiles,
        gh,
        sleep,
        hashes,
      }) === headHash,
  );
}

// GitHub only enqueues PRs into a merge_group after every PR-stage required
// check (including this gate) already succeeded on each PR head. Post success
// on the synthetic queue commit so re-enabling merge queue does not stall.
export function runMergeGroup({
  repo,
  headSha,
  gh = defaultGh,
  sleep = defaultSleep,
  log = console.log,
}) {
  if (!REPO_RE.test(String(repo ?? ''))) {
    throw new Error('usage: approval-gate.mjs <owner/repo> [pr-number]');
  }
  if (!HEAD_SHA_RE.test(String(headSha ?? ''))) {
    throw new Error(`Invalid merge_group head SHA '${headSha ?? ''}'`);
  }
  const description = 'Approved before entering merge queue';
  postStatus(gh, repo, headSha, 'success', description, { sleep });
  log(`${CONTEXT}: success — ${description} on ${headSha}`);
  return { skipped: false, state: 'success', description, headSha };
}

export const MANAGED_SCHEMA_APPROVERS = ['doudouOUC'];
const MANAGED_SCHEMA_APPROVER_LOGINS = new Set(
  MANAGED_SCHEMA_APPROVERS.map((login) => login.toLowerCase()),
);
const MANAGED_SCHEMA_PROTECTED_PATH =
  /^(?:packages\/managed-agent-server\/persistence\/src\/main\/resources\/db\/managed-schema\/|scripts\/(?:check-flyway-migrations\.js|check-immutable-managed-schema\.js|flyway-migration-utils\.js|recheck-managed-schema-reset\.js)$|\.github\/workflows\/managed-schema-reset-(?:signal|recheck)\.yml$)/;
const SENSITIVE_PATH =
  /^(?:\.github\/(?:workflows\/|scripts\/|actions\/|CODEOWNERS$)|packages\/core\/src\/)/;
const NON_PRODUCTION =
  /^(?:docs\/)|(?:^|\/)(?:__tests__|tests|generated)\/|\.(?:md|mdx|(?:test|spec|generated)\.[cm]?[jt]sx?|schema\.(?:ts|json))$/;

export function needsManagedSchemaOwner(files) {
  for (const { filename, previous_filename } of files) {
    const paths = previous_filename
      ? [filename, previous_filename]
      : [filename];
    if (
      paths.some((path) => path && MANAGED_SCHEMA_PROTECTED_PATH.test(path))
    ) {
      return true;
    }
  }
  return false;
}

export function needsMaintainer(files) {
  let lines = 0;
  for (const { filename, previous_filename, changes } of files) {
    const paths = previous_filename
      ? [filename, previous_filename]
      : [filename];
    if (
      paths.some(
        (path) =>
          !path ||
          SENSITIVE_PATH.test(path) ||
          MANAGED_SCHEMA_PROTECTED_PATH.test(path),
      )
    ) {
      return true;
    }
    if (paths.every((path) => NON_PRODUCTION.test(path))) continue;
    if (!Number.isSafeInteger(changes) || changes < 0) return true;
    lines += changes;
    if (lines > 500) return true;
  }
  return false;
}

function readTeams({ repo, config, permissionToken, reviewBot, gh, sleep }) {
  const { reviewers, maintainers } = JSON.parse(config);
  if (
    ![reviewers, maintainers].every(
      (slug) => typeof slug === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(slug),
    ) ||
    reviewers === maintainers
  ) {
    throw new Error('APPROVAL_GATE_TEAMS requires two distinct team slugs');
  }
  const [owner] = repo.split('/');
  const members = (slug) => {
    const pages = JSON.parse(
      retryTransient(
        () =>
          gh(
            [
              'api',
              '--paginate',
              '--slurp',
              `orgs/${owner}/teams/${slug}/members?per_page=100`,
            ],
            permissionToken,
          ),
        { sleep },
      ),
    );
    const logins = new Set(
      pages
        .flat()
        .filter((user) => user.type === 'User' && !isExcludedBot(user))
        .map((user) => user.login.toLowerCase()),
    );
    logins.delete(reviewBot);
    if (!logins.size) throw new Error('Approval team has no eligible members');
    return logins;
  };
  return {
    reviewers: members(reviewers),
    maintainers: members(maintainers),
    reviewBot,
  };
}

const LEDGER_MARKER = '<!-- qwen-review-ledger ';
const LEDGER_STATES = [
  'COMMENTED',
  'CHANGES_REQUESTED',
  'APPROVED',
  'DISMISSED',
];

function isLedgerReview(review, reviewBot) {
  return (
    review?.user?.login?.toLowerCase() === reviewBot &&
    LEDGER_STATES.includes(review.state) &&
    review.body?.includes(LEDGER_MARKER)
  );
}

// The body-only test keys on `sev`, `file` and `k`; a record missing one of
// them cannot be classified, so the ledger is incomplete rather than clean.
function isCompleteFinding(finding) {
  return (
    (finding?.sev === 'C' || finding?.sev === 'S') &&
    typeof finding.file === 'string' &&
    (finding.k === undefined || finding.k === 1)
  );
}

// Unanchorable findings (including 422 retries) have no thread to resolve.
// Missing evidence differs from a later ledger that explicitly clears a finding.
function hasBodyCritical(reviews, headSha, reviewBot) {
  const latest = reviews
    .filter((r) => r.commit_id === headSha && isLedgerReview(r, reviewBot))
    .sort((a, b) => (reviewTimestamp(a) ?? 0) - (reviewTimestamp(b) ?? 0))
    .at(-1);
  if (!latest) return undefined;
  const start = latest.body.lastIndexOf(LEDGER_MARKER) + LEDGER_MARKER.length;
  const end = latest.body.indexOf(' -->', start);
  if (end < 0) return true;
  try {
    const ledger = JSON.parse(latest.body.slice(start, end));
    return (
      ledger?.v !== 1 ||
      Boolean(ledger.dropped) ||
      !Array.isArray(ledger.findings) ||
      ledger.findings.some(
        (f) =>
          !isCompleteFinding(f) ||
          (f.sev === 'C' &&
            (f.file === '(body)' || f.file === '(unknown)') &&
            f.k !== 1),
      )
    );
  } catch {
    return true;
  }
}

// One compare per revision, shared by approval preservation and the body-only
// carry-over so a no-op sync chain is never hashed twice.
function readDiffHash({
  repo,
  baseSha,
  targetSha,
  changedFiles,
  gh,
  sleep,
  hashes,
}) {
  if (!hashes.has(targetSha)) {
    const diff = readCompareDiff({ repo, baseSha, targetSha, gh, sleep });
    hashes.set(targetSha, canonicalDiffHash(diff, changedFiles));
  }
  return hashes.get(targetSha);
}

// A body-only Critical has no thread to resolve, so it stays open on every
// revision carrying the same diff until a ledger supersedes it — including
// revisions that never received a preserved approval.
function carriesBodyCritical({
  repo,
  pull,
  reviews,
  reviewBot,
  gh,
  sleep,
  hashes,
}) {
  const headSha = pull?.head?.sha;
  const commits = new Set();
  for (const review of reviews) {
    const commit = review.commit_id;
    if (
      commit !== headSha &&
      HEAD_SHA_RE.test(String(commit ?? '')) &&
      isLedgerReview(review, reviewBot)
    ) {
      commits.add(commit);
    }
  }
  const criticalCommits = [...commits].filter((commit) =>
    hasBodyCritical(reviews, commit, reviewBot),
  );
  if (criticalCommits.length === 0) return false;

  const baseSha = pull?.base?.sha;
  const changedFiles = pull?.changed_files;
  if (
    !HEAD_SHA_RE.test(String(headSha ?? '')) ||
    !HEAD_SHA_RE.test(String(baseSha ?? '')) ||
    !Number.isInteger(changedFiles) ||
    changedFiles <= 0 ||
    changedFiles > MAX_COMPARE_DIFF_FILES
  ) {
    return true;
  }

  const headHash = readDiffHash({
    repo,
    baseSha,
    targetSha: headSha,
    changedFiles,
    gh,
    sleep,
    hashes,
  });
  if (headHash === null) return true;

  for (const commit of criticalCommits) {
    const hash = readDiffHash({
      repo,
      baseSha,
      targetSha: commit,
      changedFiles,
      gh,
      sleep,
      hashes,
    });
    if (hash === null || hash === headHash) {
      return true;
    }
  }
  return false;
}

function hasOpenCritical({ repo, pr, headSha, reviewBot, gh, sleep }) {
  const [owner, name] = repo.split('/');
  const pages = JSON.parse(
    retryTransient(
      () =>
        gh([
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
          `query=query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              headRefOid
              reviewThreads(first: 100, after: $endCursor) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes { isResolved comments(first: 1) { nodes { author { login } body } } }
              }
            }
          }
        }`,
        ]),
      { sleep },
    ),
  );
  let seen = 0;
  let expected;
  for (const page of pages) {
    const pull = page.data.repository.pullRequest;
    const { nodes, totalCount } = pull.reviewThreads;
    expected ??= totalCount;
    if (
      page.errors?.length ||
      pull.headRefOid !== headSha ||
      expected !== totalCount
    ) {
      throw new Error('Review thread snapshot changed');
    }
    for (const thread of nodes) {
      seen++;
      if (thread.isResolved === true) continue;
      const root = thread.comments.nodes[0];
      if (typeof root?.body !== 'string')
        throw new Error('Missing thread root');
      if (
        (!root.author || root.author.login.toLowerCase() === reviewBot) &&
        (root.body.trimStart().startsWith('**[Critical]**') ||
          root.body.trimEnd().endsWith('<!-- qwen-review critical -->'))
      )
        return true;
    }
  }
  if (seen !== expected) throw new Error('Incomplete review thread listing');
  return false;
}

export function runGate({
  repo,
  pr,
  eventHeadSha = '',
  teamConfig = '',
  reviewBot = 'qwen-code-review-bot',
  permissionToken = process.env.PERMISSION_TOKEN,
  gh = defaultGh,
  sleep = defaultSleep,
  log = console.log,
}) {
  if (
    !REPO_RE.test(String(repo ?? '')) ||
    !PR_NUMBER_RE.test(String(pr ?? ''))
  ) {
    throw new Error('usage: approval-gate.mjs <owner/repo> [pr-number]');
  }

  const readPull = (number) =>
    JSON.parse(
      retryTransient(() => gh(['api', `repos/${repo}/pulls/${number}`]), {
        sleep,
      }),
    );
  let pull;
  try {
    pull = readPull(pr);
  } catch (err) {
    // Even if the very first PR lookup fails across all retries (e.g. a 5xx
    // right after an approval dismissal), clear any prior success on the event
    // head SHA before exiting non-zero.
    if (!isNotFoundError(err) && HEAD_SHA_RE.test(String(eventHeadSha ?? ''))) {
      try {
        postStatus(
          gh,
          repo,
          eventHeadSha,
          'pending',
          'Evaluating approvals (PR lookup failed)',
          { sleep },
        );
      } catch {
        // Keep the original lookup error if the fallback status write fails.
      }
    }
    throw err;
  }

  if (pull.state !== 'open') {
    log(`PR #${pr} is ${pull.state}; nothing to gate.`);
    return { skipped: true, state: pull.state };
  }
  const headSha = pull.head?.sha;
  if (!HEAD_SHA_RE.test(String(headSha ?? ''))) {
    throw new Error(`Invalid PR head SHA '${headSha ?? ''}'`);
  }
  const post = (state, description) =>
    postStatus(gh, repo, headSha, state, description, { sleep });
  // Replace any earlier success before lookups that can fail, so a failed
  // run leaves pending rather than a verdict that predates a dismissal.
  post('pending', 'Evaluating approvals for all PRs on this commit');

  if (!permissionToken?.trim()) {
    throw new Error(
      'PERMISSION_TOKEN is required to read collaborator permissions',
    );
  }

  // Read the trusted rosters once, after replacing any stale green status.
  const teams = teamConfig
    ? readTeams({
        repo,
        config: teamConfig,
        permissionToken,
        reviewBot: reviewBot.toLowerCase(),
        gh,
        sleep,
      })
    : null;
  const evaluatePr = (number, current) =>
    evaluatePull({
      repo,
      pr: number,
      pull: current,
      teams,
      permissionToken,
      gh,
      sleep,
    });
  let verdict = evaluatePr(pr, pull);
  // A status belongs to the commit. A sibling can be on another branch or
  // have no review signal at all, so discovery cannot supply this list.
  if (verdict.state === 'success') {
    const [owner, name] = repo.split('/');
    const pages = JSON.parse(
      retryTransient(
        () =>
          gh([
            'api',
            'graphql',
            '--paginate',
            '--slurp',
            '-f',
            `owner=${owner}`,
            '-f',
            `name=${name}`,
            '-f',
            `query=query($owner: String!, $name: String!, $endCursor: String) {
              repository(owner: $owner, name: $name) {
                pullRequests(states: OPEN, first: 100, after: $endCursor) {
                  nodes { number headRefOid }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }`,
          ]),
        { sleep },
      ),
    );
    const heads = pages
      .flatMap((page) => page.data.repository.pullRequests.nodes)
      .filter((node) => node.headRefOid === headSha);
    if (!heads.some(({ number }) => number === Number(pr))) {
      throw new Error(`Cannot confirm PR #${pr} is open on ${headSha}`);
    }
    for (const { number } of heads) {
      if (number === Number(pr)) continue;
      const sibling = readPull(number);
      if (sibling.state !== 'open' || sibling.head.sha !== headSha) continue;
      const result = evaluatePr(number, sibling);
      if (result.state !== 'success') {
        verdict = {
          ...result,
          description: `#${number}: ${result.description}`,
        };
        break;
      }
    }
  }
  const { state, description } = verdict;
  post(state, description);
  log(`${CONTEXT}: ${state} — ${description} on ${headSha}`);
  return { skipped: false, headSha, ...verdict };
}

function evaluatePull({ repo, pr, pull, teams, permissionToken, gh, sleep }) {
  const headSha = pull.head.sha;
  const files = JSON.parse(
    retryTransient(
      () =>
        gh([
          'api',
          '--paginate',
          '--slurp',
          `repos/${repo}/pulls/${pr}/files?per_page=100`,
        ]),
      { sleep },
    ),
  ).flat();
  const touchesSignal = changesSignal(files);
  // An incomplete listing (the API caps at 3,000) cannot rule the change out.
  const listingIncomplete = files.length !== pull.changed_files;
  const blocked = touchesSignal || listingIncomplete;

  const allReviews = JSON.parse(
    retryTransient(
      () =>
        gh([
          'api',
          '--paginate',
          '--slurp',
          `repos/${repo}/pulls/${pr}/reviews?per_page=100`,
        ]),
      { sleep },
    ),
  ).flat();
  let reviews = allReviews;
  let tier;
  let bodyCritical;
  if (teams && !blocked) {
    bodyCritical = hasBodyCritical(allReviews, headSha, teams.reviewBot);
    const restricted =
      needsMaintainer(files) ||
      bodyCritical ||
      (reviews.some((r) => r.state === 'APPROVED') &&
        hasOpenCritical({
          repo,
          pr,
          headSha,
          reviewBot: teams.reviewBot,
          gh,
          sleep,
        }));
    tier = restricted ? 'maintainer team' : 'review team';
    // Filter the full history before either current or preserved approvals.
    reviews = reviews.filter(({ user }) => {
      const login = user?.login?.toLowerCase();
      return (
        teams.maintainers.has(login) ||
        (!restricted && teams.reviewers.has(login))
      );
    });
  }
  const candidates = approvers(reviews, headSha, pull.user?.login ?? '');
  let countedCurrent = candidates.filter((login) =>
    WRITE_PERMISSIONS.has(
      readPermission({ repo, login, permissionToken, gh, sleep }),
    ),
  );
  const diffHashes = new Map();
  let preserved =
    !blocked && countedCurrent.length < REQUIRED_APPROVALS
      ? preservedApprovalReviews({
          repo,
          pr,
          pull,
          reviews,
          permissionToken,
          gh,
          sleep,
          hashes: diffHashes,
        })
      : [];
  // No-op syncs carry the reviewed diff and its body-only findings together.
  if (
    teams &&
    tier === 'review team' &&
    bodyCritical === undefined &&
    carriesBodyCritical({
      repo,
      pull,
      reviews: allReviews,
      reviewBot: teams.reviewBot,
      gh,
      sleep,
      hashes: diffHashes,
    })
  ) {
    tier = 'maintainer team';
    countedCurrent = countedCurrent.filter((login) =>
      teams.maintainers.has(login.toLowerCase()),
    );
    preserved = preserved.filter((r) =>
      teams.maintainers.has(r.user.login.toLowerCase()),
    );
  }
  const counted = [...countedCurrent, ...preserved.map((r) => r.user.login)];
  const requiresSchemaOwner =
    !blocked &&
    needsManagedSchemaOwner(files) &&
    !MANAGED_SCHEMA_APPROVER_LOGINS.has((pull.user?.login ?? '').toLowerCase());
  let missingSchemaOwnerApproval = false;
  if (requiresSchemaOwner) {
    const ownerInCounted = counted.some((login) =>
      MANAGED_SCHEMA_APPROVER_LOGINS.has(login.toLowerCase()),
    );
    if (!ownerInCounted) {
      const ownerReviews = allReviews.filter(({ user }) =>
        MANAGED_SCHEMA_APPROVER_LOGINS.has(user?.login?.toLowerCase()),
      );
      const ownerCurrent = approvers(
        ownerReviews,
        headSha,
        pull.user?.login ?? '',
      ).filter((login) =>
        WRITE_PERMISSIONS.has(
          readPermission({ repo, login, permissionToken, gh, sleep }),
        ),
      );
      const ownerPreserved =
        ownerCurrent.length === 0
          ? preservedApprovalReviews({
              repo,
              pr,
              pull,
              reviews: ownerReviews,
              permissionToken,
              gh,
              sleep,
              hashes: diffHashes,
            })
          : [];
      missingSchemaOwnerApproval =
        ownerCurrent.length === 0 && ownerPreserved.length === 0;
    }
  }

  const { ok, summary } = evaluate(counted, {
    tier,
    preserved:
      preserved.length > 0 && countedCurrent.length < REQUIRED_APPROVALS,
  });
  const state =
    !blocked && ok && !missingSchemaOwnerApproval ? 'success' : 'pending';
  const schemaApproverList = MANAGED_SCHEMA_APPROVERS.map(
    (login) => `@${login}`,
  ).join(' / ');
  const description = touchesSignal
    ? 'PR changes the approval-gate signal; needs an admin merge'
    : listingIncomplete
      ? `File listing incomplete (${files.length}/${pull.changed_files}); needs an admin merge`
      : missingSchemaOwnerApproval
        ? `Waiting for Managed schema approval from ${schemaApproverList}`
        : summary;
  return { state, description, counted };
}

function main() {
  const [repo, argPr] = process.argv.slice(2);
  if (argPr === undefined && process.env.EVENT_NAME === 'merge_group') {
    runMergeGroup({ repo, headSha: process.env.EVENT_HEAD_SHA });
    return;
  }
  const pr = resolvePrNumber({
    argPr,
    eventName: process.env.EVENT_NAME,
    eventPr: process.env.EVENT_PR,
    dispatchPr: process.env.DISPATCH_PR,
    signalTitle: process.env.SIGNAL_TITLE,
    workflowRunPr: process.env.EVENT_WORKFLOW_RUN_PR,
  });
  runGate({
    repo,
    pr,
    eventHeadSha: process.env.EVENT_HEAD_SHA,
    teamConfig: process.env.APPROVAL_GATE_TEAMS,
    reviewBot: process.env.REVIEW_BOT_LOGIN || 'qwen-code-review-bot',
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
