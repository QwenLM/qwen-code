#!/usr/bin/env node
// Posts the `Approval gate` commit status on a PR's head commit. Requires at
// least one current-head approval from a write-access reviewer who is not an
// excluded bot (`qwen-*-bot` machine users or GitHub Bot accounts).
//
// Usage: approval-gate.mjs <owner/repo> [pr-number]
// When pr-number is omitted, resolves the PR from workflow env vars
// (EVENT_NAME + EVENT_PR / DISPATCH_PR / SIGNAL_TITLE).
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
  for (let attempt = 1; ; attempt += 1) {
    try {
      return gh(
        [
          'api',
          `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
          '--jq',
          '.permission',
        ],
        permissionToken,
      );
    } catch (err) {
      if (isNotFoundError(err)) return 'none';
      if (attempt === 3) throw err;
      sleep(2000);
    }
  }
}

export function runGate({
  repo,
  pr,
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
  const pull = JSON.parse(gh(['api', `repos/${repo}/pulls/${pr}`]));
  if (pull.state !== 'open') {
    log(`PR #${pr} is ${pull.state}; nothing to gate.`);
    return { skipped: true, state: pull.state };
  }
  const headSha = pull.head?.sha;
  if (!HEAD_SHA_RE.test(String(headSha ?? ''))) {
    throw new Error(`Invalid PR head SHA '${headSha ?? ''}'`);
  }
  const post = (state, description) =>
    gh([
      'api',
      `repos/${repo}/statuses/${headSha}`,
      '-f',
      `state=${state}`,
      '-f',
      `context=${CONTEXT}`,
      '-f',
      `description=${description}`,
    ]);
  // Replace any earlier success before lookups that can fail, so a failed
  // run leaves pending rather than a verdict that predates a dismissal.
  post('pending', 'Evaluating approvals');

  if (!permissionToken?.trim()) {
    throw new Error(
      'PERMISSION_TOKEN is required to read collaborator permissions',
    );
  }

  const files = JSON.parse(
    gh([
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/pulls/${pr}/files?per_page=100`,
    ]),
  ).flat();
  // An incomplete listing (the API caps at 3,000) cannot rule the change out.
  const blocked = files.length !== pull.changed_files || changesSignal(files);

  const reviews = JSON.parse(
    gh([
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/pulls/${pr}/reviews?per_page=100`,
    ]),
  ).flat();
  const candidates = approvers(reviews, headSha, pull.user?.login ?? '');
  const counted = candidates.filter((login) =>
    WRITE_PERMISSIONS.has(
      readPermission({ repo, login, permissionToken, gh, sleep }),
    ),
  );

  const { ok, summary } = evaluate(counted);
  const state = !blocked && ok ? 'success' : 'pending';
  const description = blocked
    ? 'PR changes the approval-gate signal; needs an admin merge'
    : summary;
  post(state, description);
  log(`${CONTEXT}: ${state} — ${description} on ${headSha}`);
  return { skipped: false, state, description, headSha, counted };
}

function main() {
  const [repo, argPr] = process.argv.slice(2);
  const pr = resolvePrNumber({
    argPr,
    eventName: process.env.EVENT_NAME,
    eventPr: process.env.EVENT_PR,
    dispatchPr: process.env.DISPATCH_PR,
    signalTitle: process.env.SIGNAL_TITLE,
  });
  runGate({ repo, pr });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
