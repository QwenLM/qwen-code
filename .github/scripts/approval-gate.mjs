#!/usr/bin/env node
// Posts the `Approval gate` commit status on a PR's head commit. The `main`
// ruleset requires one approval; this status raises that to two for every
// PR except harness_only ones (packages/harness, packages/qwen and their
// dependency sync, as classified by ci/classify-profile.mjs), which need one
// human approval.
//
// Usage: approval-gate.mjs <owner/repo> <pr-number>
// GH_TOKEN posts the status; PERMISSION_TOKEN reads collaborator
// permissions, which the workflow token cannot.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONTEXT = 'Approval gate';
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);
// Review events reach the gate only through this workflow, and a PR runs its
// own copy of it, so a PR that changes it could suppress the re-check a
// dismissal needs.
export const SIGNAL_WORKFLOW = '.github/workflows/approval-gate-signal.yml';

// The review bot approves on green with write access, so a single approval
// on a harness_only PR must come from a person; elsewhere the bot may be one
// of the two, as the ruleset allowed before this gate.
const BOT_LOGIN = /(-bot|\[bot\])$/;

export function evaluate(profile, logins) {
  if (profile === 'harness_only') {
    const humans = logins.filter((login) => !BOT_LOGIN.test(login)).length;
    return { ok: humans >= 1, summary: `${humans}/1 human approvals` };
  }
  return { ok: logins.length >= 2, summary: `${logins.length}/2 approvals` };
}

// A reviewer's latest approve, request-changes or dismissal decides their
// stance; comments do not. Only approvals of the current head count, so an
// approval that predates a push never satisfies the gate.
export function approvers(reviews, headSha) {
  const latest = new Map();
  for (const review of reviews) {
    if (!review.user?.login) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state))
      continue;
    latest.set(review.user.login, review);
  }
  return [...latest.values()]
    .filter(
      (review) => review.state === 'APPROVED' && review.commit_id === headSha,
    )
    .map((review) => review.user.login);
}

export function changesSignal(files) {
  return files.some(
    (file) =>
      file.filename === SIGNAL_WORKFLOW ||
      file.previous_filename === SIGNAL_WORKFLOW,
  );
}

function gh(args, token = process.env.GH_TOKEN) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
    env: { ...process.env, GH_TOKEN: token },
  }).trim();
}

// A transient API failure would otherwise strand an approved PR until the
// next event re-runs the gate.
function permission(repo, login) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return gh(
        [
          'api',
          `repos/${repo}/collaborators/${login}/permission`,
          '--jq',
          '.permission',
        ],
        process.env.PERMISSION_TOKEN,
      );
    } catch (err) {
      if (attempt === 3) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
  }
}

function main() {
  const [repo, pr] = process.argv.slice(2);
  if (!repo || !/^[1-9]\d*$/.test(pr ?? '')) {
    throw new Error('usage: approval-gate.mjs <owner/repo> <pr-number>');
  }
  const pull = JSON.parse(gh(['api', `repos/${repo}/pulls/${pr}`]));
  if (pull.state !== 'open') {
    console.log(`PR #${pr} is ${pull.state}; nothing to gate.`);
    return;
  }
  const headSha = pull.head.sha;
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
  // Replace any earlier success before a lookup that can fail, so a failed
  // run leaves pending rather than a verdict that predates a dismissal.
  post('pending', 'Evaluating approvals');

  // Any classifier failure keeps the two-approval default.
  let profile = 'full';
  try {
    profile = execFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        'ci/classify-pr-profile.sh',
      ),
      [repo, pr],
      { encoding: 'utf8' },
    ).trim();
  } catch (err) {
    console.log(`::warning::Classifier failed (${err.message}); requiring 2.`);
  }
  const files = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${pr}/files`]),
  ).flat();
  // An incomplete listing (the API caps at 3,000) cannot rule the change out.
  const blocked = files.length !== pull.changed_files || changesSignal(files);

  const reviews = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${pr}/reviews`]),
  ).flat();
  const counted = approvers(reviews, headSha).filter((login) =>
    WRITE_PERMISSIONS.has(permission(repo, login)),
  );

  const { ok, summary } = evaluate(profile, counted);
  const state = !blocked && ok ? 'success' : 'pending';
  const description = blocked
    ? 'PR changes the approval-gate signal; needs an admin merge'
    : `${summary} (${profile} profile)`;
  post(state, description);
  console.log(`${CONTEXT}: ${state} — ${description} on ${headSha}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
