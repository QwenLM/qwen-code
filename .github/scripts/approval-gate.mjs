#!/usr/bin/env node
// Posts the `Approval gate` commit status on a PR's head commit (or on a
// merge_group commit, whose PRs already passed this gate before enqueueing).
// Requires at least one current-head approval from a write-access reviewer who
// is not an excluded bot (`qwen-*-bot` machine users or GitHub Bot accounts).
//
// Usage: approval-gate.mjs <owner/repo> [pr-number]
// When pr-number is omitted, resolves the event from workflow env vars
// (EVENT_NAME + EVENT_PR / EVENT_HEAD_SHA / EVENT_WORKFLOW_RUN_PR /
// DISPATCH_PR / SIGNAL_TITLE).
// GH_TOKEN posts the status (workflow token so the creator matches GitHub
// Actions); PERMISSION_TOKEN reads collaborator permissions, which the
// workflow token cannot.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const CONTEXT = 'Approval gate';
export const REQUIRED_APPROVALS = 1;
export const SIGNAL_WORKFLOW = '.github/workflows/approval-gate-signal.yml';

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
  } else if (eventName === 'workflow_dispatch') {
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

// A reviewer's latest decisive review (APPROVED, CHANGES_REQUESTED, DISMISSED)
// decides their stance; COMMENTED and PENDING reviews do not. Compare
// submitted_at when present because GitHub lists reviews by creation id, so a
// pending draft submitted after a quick review appears earlier in the array.
// Only approvals on the current head commit from non-author, non-bot reviewers
// count.
export function approvers(reviews, headSha, authorLogin = '') {
  if (!headSha) return [];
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
    if (review.state !== 'APPROVED' || review.commit_id !== headSha) continue;
    if (authorKey && key === authorKey) continue;
    if (isExcludedBot(review.user)) continue;
    result.push(review.user.login);
  }
  return result;
}

export function evaluate(logins) {
  const count = logins.length;
  return {
    ok: count >= REQUIRED_APPROVALS,
    summary: `${count}/${REQUIRED_APPROVALS} non-bot approvals`,
  };
}

export function changesSignal(files) {
  return files.some(
    (file) =>
      file.filename === SIGNAL_WORKFLOW ||
      file.previous_filename === SIGNAL_WORKFLOW,
  );
}

function defaultGh(args, token = process.env.GH_TOKEN) {
  const env = { ...process.env };
  if (token !== undefined) env.GH_TOKEN = token;
  return execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
    env,
  }).trim();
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

export function runGate({
  repo,
  pr,
  eventHeadSha = '',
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

  let pull;
  try {
    pull = JSON.parse(
      retryTransient(() => gh(['api', `repos/${repo}/pulls/${pr}`]), { sleep }),
    );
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
  post('pending', 'Evaluating approvals');

  if (!permissionToken?.trim()) {
    throw new Error(
      'PERMISSION_TOKEN is required to read collaborator permissions',
    );
  }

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

  const reviews = JSON.parse(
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
  const candidates = approvers(reviews, headSha, pull.user?.login ?? '');
  const counted = candidates.filter((login) =>
    WRITE_PERMISSIONS.has(
      readPermission({ repo, login, permissionToken, gh, sleep }),
    ),
  );

  const { ok, summary } = evaluate(counted);
  const state = !blocked && ok ? 'success' : 'pending';
  const description = touchesSignal
    ? 'PR changes the approval-gate signal; needs an admin merge'
    : listingIncomplete
      ? `File listing incomplete (${files.length}/${pull.changed_files}); needs an admin merge`
      : summary;
  post(state, description);
  log(`${CONTEXT}: ${state} — ${description} on ${headSha}`);
  return { skipped: false, state, description, headSha, counted };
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
  runGate({ repo, pr, eventHeadSha: process.env.EVENT_HEAD_SHA });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
