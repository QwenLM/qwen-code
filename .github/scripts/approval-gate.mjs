#!/usr/bin/env node
// Posts the `Approval gate` commit status on a PR's head commit. The `main`
// ruleset requires one approval; this status raises that to two for every
// PR except harness_only ones (packages/harness, packages/qwen and their
// dependency sync, as classified by ci/classify-profile.mjs).
//
// Usage: approval-gate.mjs <owner/repo> <pr-number>
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONTEXT = 'Approval gate';
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);

export function requiredApprovals(profile) {
  return profile === 'harness_only' ? 1 : 2;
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

function gh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  }).trim();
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
  const required = requiredApprovals(profile);

  const reviews = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${pr}/reviews`]),
  ).flat();
  const counted = approvers(reviews, headSha).filter((login) =>
    WRITE_PERMISSIONS.has(
      gh([
        'api',
        `repos/${repo}/collaborators/${login}/permission`,
        '--jq',
        '.permission',
      ]),
    ),
  );

  const state = counted.length >= required ? 'success' : 'pending';
  const description = `${counted.length}/${required} approvals (${profile} profile)`;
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
  console.log(`${CONTEXT}: ${state} — ${description} on ${headSha}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
