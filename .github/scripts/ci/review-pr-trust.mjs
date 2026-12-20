#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const repository = process.env.GITHUB_REPOSITORY;
const event = JSON.parse(process.env.GITHUB_EVENT_JSON || '{}');

// Fail-safe default: an event that carries no review request (a routine
// comment, /triage, /resolve, or a closed PR) is written as untrusted so the
// downstream lanes select the isolated hosted path rather than reading empty
// outputs as trusted. The review-pr job only proceeds on the explicit review
// triggers, so these rows are never consumed — but they must never be read
// as trusted either (R1-9).
const failSafe = (reason) => {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `untrusted=true\npr_number=\nhead_sha=\n`,
  );
  console.log(`review-pr-trust: ${reason}; fail-safe, not a trusted review.`);
  process.exit(0);
};
const prNumber =
  event.pull_request?.number ||
  (event.issue?.number &&
    event.issue?.pull_request &&
    /^\s*@qwen-code \/review(?:[ \r\n]|$)/.test(event.comment?.body || '') &&
    event.issue.number) ||
  (/^[1-9][0-9]*$/.test(event.inputs?.pr_number || '')
    ? Number(event.inputs.pr_number)
    : undefined);
if (!repository || !Number.isInteger(prNumber) || prNumber <= 0) {
  failSafe('no PR number in this event');
}
let pr;
// A review request that could not be resolved must not end as an all-green
// run with no review and no comment (R3-1). The fail-safe below stays for
// events that carry no request at all; a request whose lookup BROKE is a
// failure the fallback-comment job reports.
let lookupFailed = false;
if (event.pull_request) pr = event.pull_request;
else {
  try {
    pr = JSON.parse(
      execFileSync('gh', ['api', `repos/${repository}/pulls/${prNumber}`], {
        encoding: 'utf8',
      }),
    );
  } catch {
    lookupFailed = true;
  }
}
if (lookupFailed) {
  // Same fail-safe OUTPUTS, so no downstream lane can read this as trusted
  // or proceed on a guessed head — but a non-zero exit, so the run is red
  // and the requested review is visibly owed instead of silently dropped.
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `untrusted=true\npr_number=\nhead_sha=\n`,
  );
  console.error('review-pr-trust: PR lookup failed; not a trusted review.');
  process.exit(1);
}
const isSameRepo =
  pr.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase();
const verifiedWrite = process.env.VERIFIED_WRITE_PERMISSION === 'true';
const isOwnFork =
  Boolean(pr.user?.login) &&
  pr.head?.repo?.owner?.login?.toLowerCase() === pr.user.login.toLowerCase();
const untrusted = !(isSameRepo || (verifiedWrite && isOwnFork));
if (
  String(pr.state).toLowerCase() !== 'open' ||
  !/^[a-f0-9]{40}$/.test(pr.head?.sha || '')
) {
  failSafe('PR is closed or has an invalid head');
}
appendFileSync(
  process.env.GITHUB_OUTPUT,
  `untrusted=${untrusted}\npr_number=${pr.number}\nhead_sha=${pr.head.sha}\n`,
);
