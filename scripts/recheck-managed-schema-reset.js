/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Base-context re-evaluator triggered by `managed-schema-reset-recheck.yml`
// after `managed-schema-reset-signal.yml` observes `breaking-managed-schema-reset`
// added to or removed from an open PR touching `db/managed-schema/**`.
//
// Dependency-free (node:* builtins + sibling zero-dep script utils only) so
// the workflow can sparse-checkout these files from the default branch without
// installing packages or checking out any PR code.

import { BREAKING_RESET_LABEL } from './flyway-migration-utils.js';
import { escapeWorkflowCommand, isMainModule } from './release-script-utils.js';

export { BREAKING_RESET_LABEL };
export const SCHEMA_PREFIX =
  'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/';
export const SIGNAL_WORKFLOW_PATH =
  '.github/workflows/managed-schema-reset-signal.yml';
export const CI_WORKFLOW_FILE = 'ci.yml';
export const LINT_JOB_NAME = 'Lint & Static (ubuntu-latest, Node 22.x)';

const TITLE_RE =
  /^managed-schema-reset: PR #([1-9]\d*) \((labeled|unlabeled)\)$/;
const PR_NUMBER_RE = /^[1-9]\d*$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_PAGES = 40;

export function parseSignalTitle(title) {
  const match = TITLE_RE.exec(String(title ?? ''));
  if (!match) return null;
  return {
    prNumber: Number(match[1]),
    action: match[2],
  };
}

export function extractNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of String(linkHeader).split(',')) {
    const match = /^<([^>]+)>(.*)$/.exec(part.trim());
    if (match && /;\s*rel=(?:"next"|next)(?:\s*;|\s*$)/i.test(match[2])) {
      return match[1];
    }
  }
  return null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createApiClient({ apiBase, token, fetchImpl }) {
  const baseUrl = new URL(apiBase);
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new Error(`Unsupported GitHub API protocol: ${baseUrl.protocol}`);
  }
  const baseOrigin = baseUrl.origin;

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'qwen-code-managed-schema-reset-recheck',
  };

  async function request(method, pathOrUrl, { allowStatuses = [] } = {}) {
    const url = pathOrUrl.startsWith('http')
      ? new URL(pathOrUrl)
      : new URL(
          pathOrUrl.replace(/^\/+/, ''),
          baseUrl.href.endsWith('/') ? baseUrl.href : `${baseUrl.href}/`,
        );
    if (url.origin !== baseOrigin) {
      throw new Error(
        `Refusing cross-origin GitHub API request to ${url.origin} (expected ${baseOrigin})`,
      );
    }

    const response = await fetchImpl(url.href, { method, headers });
    const rawText = await response.text();
    let json = null;
    if (rawText) {
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
    }
    if (!response.ok && !allowStatuses.includes(response.status)) {
      const detail =
        json?.message || rawText.slice(0, 200).replace(/\s+/g, ' ');
      throw new Error(
        `GitHub API ${method} ${url.pathname} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      );
    }
    return {
      status: response.status,
      ok: response.ok,
      json,
      headers: response.headers,
    };
  }

  async function paginate(initialPath, extractItems) {
    const items = [];
    let nextUrl = initialPath;
    for (let page = 0; page < MAX_PAGES && nextUrl; page += 1) {
      const res = await request('GET', nextUrl);
      const pageItems = extractItems(res.json);
      if (!Array.isArray(pageItems)) {
        throw new Error(
          `Unexpected GitHub API pagination shape for ${initialPath}`,
        );
      }
      items.push(...pageItems);
      const link = res.headers?.get?.('link') ?? null;
      nextUrl = extractNextLink(link);
    }
    return { items, truncated: Boolean(nextUrl) };
  }

  return { request, paginate };
}

const normalizeRepo = (name) =>
  typeof name === 'string' && name.length > 0 ? name.toLowerCase() : null;

export function selectLatestCiRun(runs, pr, prNumber) {
  const headSha = pr?.head?.sha;
  if (!SHA_RE.test(String(headSha ?? ''))) return { status: 'none' };
  const targetRepo = normalizeRepo(pr?.head?.repo?.full_name);
  const targetBranch =
    typeof pr?.head?.ref === 'string' && pr.head.ref.length > 0
      ? pr.head.ref
      : null;

  const candidates = runs.filter(
    (run) => run?.event === 'pull_request' && run?.head_sha === headSha,
  );
  if (candidates.length === 0) return { status: 'none' };

  const attributed = [];
  const unattributed = [];

  for (const run of candidates) {
    const linkedPrs = Array.isArray(run.pull_requests) ? run.pull_requests : [];
    if (linkedPrs.length > 0) {
      if (linkedPrs.some((linked) => linked?.number === prNumber)) {
        attributed.push(run);
      }
      // Runs explicitly linked only to other PR numbers are excluded, never guessed.
      continue;
    }

    const runRepo = normalizeRepo(run.head_repository?.full_name);
    const runBranch =
      typeof run.head_branch === 'string' && run.head_branch.length > 0
        ? run.head_branch
        : null;

    if (targetRepo && targetBranch && runRepo && runBranch) {
      if (runRepo === targetRepo && runBranch === targetBranch) {
        attributed.push(run);
      }
      // Explicitly belongs to a different head repo or branch; exclude.
      continue;
    }

    // Empty pull_requests and incomplete repo/branch metadata: cannot prove ownership.
    unattributed.push(run);
  }

  if (attributed.length === 0) {
    if (unattributed.length > 0) {
      return {
        status: 'ambiguous',
        runIds: unattributed.map((r) => r.id).sort((a, b) => a - b),
      };
    }
    return { status: 'none' };
  }

  const best = attributed.reduce((acc, cur) => (cur.id > acc.id ? cur : acc));
  const newerAmbiguous = unattributed.filter((r) => r.id > best.id);
  if (newerAmbiguous.length > 0) {
    return {
      status: 'ambiguous',
      runIds: newerAmbiguous.map((r) => r.id).sort((a, b) => a - b),
    };
  }
  return { status: 'matched', run: best };
}

async function fetchFreshPr(
  api,
  repo,
  prNumber,
  signalHeadSha,
  action,
  log,
  { checkLabel = true } = {},
) {
  const prRes = await api.request('GET', `/repos/${repo}/pulls/${prNumber}`);
  const pr = prRes.json;
  if (!pr || typeof pr !== 'object') {
    throw new Error(`Empty pull request response for PR #${prNumber}`);
  }
  if (pr.state !== 'open') {
    log(`PR #${prNumber} is ${pr.state}; skipping recheck.`);
    return {
      fresh: false,
      result: { actionTaken: 'noop', reason: 'pr_not_open' },
    };
  }
  if (pr.head?.sha !== signalHeadSha) {
    log(
      `PR #${prNumber} head moved (${signalHeadSha.slice(0, 12)} -> ${String(pr.head?.sha ?? '').slice(0, 12)}); skipping stale signal.`,
    );
    return {
      fresh: false,
      result: { actionTaken: 'noop', reason: 'head_moved' },
    };
  }

  if (checkLabel) {
    const hasLabel =
      Array.isArray(pr.labels) &&
      pr.labels.some((label) => label?.name === BREAKING_RESET_LABEL);
    if (action === 'labeled' && !hasLabel) {
      log(
        `PR #${prNumber} no longer carries '${BREAKING_RESET_LABEL}'; skipping superseded labeled signal.`,
      );
      return {
        fresh: false,
        result: { actionTaken: 'noop', reason: 'label_state_changed' },
      };
    }
    if (action === 'unlabeled' && hasLabel) {
      log(
        `PR #${prNumber} now carries '${BREAKING_RESET_LABEL}'; skipping superseded unlabeled signal.`,
      );
      return {
        fresh: false,
        result: { actionTaken: 'noop', reason: 'label_state_changed' },
      };
    }
  }

  return { fresh: true, pr };
}

async function verifyForkSignalWorkflowUnmodified(
  api,
  repo,
  headRepo,
  baseSha,
  headSha,
) {
  if (!REPO_RE.test(String(headRepo ?? ''))) return false;
  if (!SHA_RE.test(String(baseSha ?? ''))) return false;
  const compareRes = await api.request(
    'GET',
    `/repos/${repo}/compare/${baseSha}...${headSha}?per_page=1`,
    { allowStatuses: [404] },
  );
  const mergeBaseSha = compareRes.ok
    ? compareRes.json?.merge_base_commit?.sha
    : null;
  if (!SHA_RE.test(String(mergeBaseSha ?? ''))) return false;

  const encodedPath = SIGNAL_WORKFLOW_PATH.split('/')
    .map(encodeURIComponent)
    .join('/');
  const [mergeBaseRes, headRes] = await Promise.all([
    api.request(
      'GET',
      `/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(mergeBaseSha)}`,
      { allowStatuses: [404] },
    ),
    api.request(
      'GET',
      `/repos/${headRepo}/contents/${encodedPath}?ref=${encodeURIComponent(headSha)}`,
      { allowStatuses: [404] },
    ),
  ]);
  if (mergeBaseRes.status === 404 && headRes.status === 404) {
    // Confirm the commit itself exists in headRepo so a missing/deleted fork
    // commit cannot masquerade as "file absent".
    const commitRes = await api.request(
      'GET',
      `/repos/${headRepo}/commits/${encodeURIComponent(headSha)}`,
      { allowStatuses: [404] },
    );
    return commitRes.ok;
  }
  if (!mergeBaseRes.ok || !headRes.ok) return false;
  return (
    typeof mergeBaseRes.json?.sha === 'string' &&
    mergeBaseRes.json.sha.length > 0 &&
    mergeBaseRes.json.sha === headRes.json?.sha
  );
}

const sanitizeDiagnostic = (value) =>
  String(value ?? '').replace(/[\r\n]+/g, ' ');

/**
 * Re-evaluates `Qwen Code CI`'s `Lint & Static` job on the signaled PR head SHA
 * after `breaking-managed-schema-reset` is added or removed.
 */
export async function recheckManagedSchemaReset({
  repo,
  signalTitle,
  signalHeadSha,
  signalWorkflowPath,
  signalPrNumbers,
  signalHeadRepo,
  signalHeadBranch,
  token,
  apiBase = 'https://api.github.com',
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  cancelPollIntervalMs = 3000,
  cancelTimeoutMs = 60000,
  now = () => Date.now(),
  log = console.log,
}) {
  if (!token) {
    throw new Error('GH_TOKEN is required');
  }
  if (!REPO_RE.test(String(repo ?? ''))) {
    throw new Error(`Invalid REPO: '${sanitizeDiagnostic(repo)}'`);
  }
  if (signalWorkflowPath !== SIGNAL_WORKFLOW_PATH) {
    throw new Error(
      `Refusing signal from unexpected workflow path '${sanitizeDiagnostic(signalWorkflowPath)}' (expected '${SIGNAL_WORKFLOW_PATH}')`,
    );
  }
  const signal = parseSignalTitle(signalTitle);
  if (!signal) {
    throw new Error(
      `Unexpected SIGNAL_TITLE: '${sanitizeDiagnostic(signalTitle)}'`,
    );
  }
  if (!SHA_RE.test(String(signalHeadSha ?? ''))) {
    throw new Error(
      `Invalid SIGNAL_HEAD_SHA: '${sanitizeDiagnostic(signalHeadSha)}'`,
    );
  }
  if (!REPO_RE.test(String(signalHeadRepo ?? ''))) {
    throw new Error(
      `Invalid SIGNAL_HEAD_REPO: '${sanitizeDiagnostic(signalHeadRepo)}'`,
    );
  }
  if (typeof signalHeadBranch !== 'string' || signalHeadBranch.length === 0) {
    throw new Error('SIGNAL_HEAD_BRANCH is required');
  }

  const rawEmitterPrs = Array.isArray(signalPrNumbers)
    ? signalPrNumbers
        .map((n) => String(n ?? '').trim())
        .filter((s) => s.length > 0)
    : String(signalPrNumbers ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
  const emitterPrNumbers = [];
  for (const tokenPr of rawEmitterPrs) {
    if (!PR_NUMBER_RE.test(tokenPr)) {
      throw new Error(
        `Invalid SIGNAL_PR_NUMBERS entry: '${sanitizeDiagnostic(tokenPr)}'`,
      );
    }
    emitterPrNumbers.push(Number(tokenPr));
  }

  const api = createApiClient({ apiBase, token, fetchImpl });
  const { prNumber, action } = signal;

  if (emitterPrNumbers.length > 0 && !emitterPrNumbers.includes(prNumber)) {
    log(
      `Signal emitted by PR(s) #${emitterPrNumbers.join(', #')} does not include titled PR #${prNumber}; refusing cross-PR signal.`,
    );
    return { actionTaken: 'noop', reason: 'emitter_pr_mismatch' };
  }

  const initial = await fetchFreshPr(
    api,
    repo,
    prNumber,
    signalHeadSha,
    action,
    log,
  );
  if (!initial.fresh) return initial.result;
  const { pr } = initial;

  // Bind the emitting workflow_run to the target PR using GitHub-owned
  // payload metadata (never trusting display_title alone):
  // - Same-repo pull_request runs populate workflow_run.pull_requests; require
  //   the target PR number to appear in it and fail closed if empty.
  // - Fork pull_request runs routinely emit pull_requests: [] (verified on
  //   live runs #50710378005 / #50720277126), so bind both same-repo and fork
  //   signals to exact (head_repository.full_name, head_branch, head_sha) so
  //   an attacker fork cannot spoof another PR sharing the same commit SHA.
  const isTargetFork =
    normalizeRepo(pr.head?.repo?.full_name) !== normalizeRepo(repo);
  if (!isTargetFork && emitterPrNumbers.length === 0) {
    log(
      `Same-repo target PR #${prNumber} received a signal with empty workflow_run.pull_requests; refusing unattributed signal.`,
    );
    return { actionTaken: 'noop', reason: 'emitter_pr_missing' };
  }
  if (
    normalizeRepo(signalHeadRepo) !== normalizeRepo(pr.head?.repo?.full_name) ||
    signalHeadBranch !== pr.head?.ref
  ) {
    log(
      `Signal emitter (${signalHeadRepo}:${signalHeadBranch}) does not match target PR #${prNumber} head (${pr.head?.repo?.full_name ?? 'unknown'}:${pr.head?.ref ?? 'unknown'}); refusing cross-PR signal.`,
    );
    return { actionTaken: 'noop', reason: 'emitter_head_mismatch' };
  }

  // Emitter is now bound to PR #${prNumber}. Fork PRs execute `pull_request`
  // workflows from the PR tree, so refuse any signal from a fork that
  // modified the signal workflow itself.
  const isFork = isTargetFork;
  const filesPage = await api.paginate(
    `/repos/${repo}/pulls/${prNumber}/files?per_page=100`,
    (body) => body,
  );
  const files = filesPage.items;
  const truncated =
    filesPage.truncated ||
    (typeof pr.changed_files === 'number' && pr.changed_files > files.length);

  let touchesSchema = false;
  let touchesSignalWorkflow = false;
  for (const file of files) {
    for (const candidate of [file?.filename, file?.previous_filename]) {
      if (typeof candidate !== 'string') continue;
      if (candidate.startsWith(SCHEMA_PREFIX)) touchesSchema = true;
      if (candidate === SIGNAL_WORKFLOW_PATH) touchesSignalWorkflow = true;
    }
  }

  if (isFork && touchesSignalWorkflow) {
    log(
      `PR #${prNumber} is a fork that modifies ${SIGNAL_WORKFLOW_PATH}; refusing to act on its signal.`,
    );
    return { actionTaken: 'noop', reason: 'fork_modified_signal_workflow' };
  }
  if (isFork && truncated) {
    const verified = await verifyForkSignalWorkflowUnmodified(
      api,
      repo,
      pr.head?.repo?.full_name,
      pr.base?.sha,
      signalHeadSha,
    );
    if (!verified) {
      log(
        `PR #${prNumber} is a truncated fork PR and ${SIGNAL_WORKFLOW_PATH} could not be verified unmodified; refusing to act.`,
      );
      return {
        actionTaken: 'noop',
        reason: 'fork_unverified_signal_workflow',
      };
    }
  }
  if (!touchesSchema && !truncated) {
    log(`PR #${prNumber} does not touch ${SCHEMA_PREFIX}; skipping recheck.`);
    return { actionTaken: 'noop', reason: 'no_managed_schema_files' };
  }

  const runsPage = await api.paginate(
    `/repos/${repo}/actions/workflows/${CI_WORKFLOW_FILE}/runs?event=pull_request&head_sha=${signalHeadSha}&per_page=100`,
    (body) => body?.workflow_runs,
  );
  if (runsPage.truncated) {
    throw new Error(
      `Pagination limit exceeded while listing ${CI_WORKFLOW_FILE} runs for ${signalHeadSha}`,
    );
  }
  const selection = selectLatestCiRun(runsPage.items, pr, prNumber);
  if (selection.status === 'none') {
    log(
      `No ${CI_WORKFLOW_FILE} pull_request run attributed to PR #${prNumber} @ ${signalHeadSha.slice(0, 12)}; nothing to re-evaluate.`,
    );
    return { actionTaken: 'noop', reason: 'no_ci_run' };
  }
  if (selection.status === 'ambiguous') {
    throw new Error(
      `Ambiguous ${CI_WORKFLOW_FILE} pull_request run attribution for PR #${prNumber} @ ${signalHeadSha.slice(0, 12)} (unattributed run IDs: ${selection.runIds.join(', ')}); refusing to guess.`,
    );
  }
  const ciRun = selection.run;

  // GitHub reports unapproved first-time fork runs as
  // status="completed", conclusion="action_required" with an empty jobs list.
  if (
    ciRun.status === 'action_required' ||
    ciRun.conclusion === 'action_required'
  ) {
    log(
      `CI run ${ciRun.id} for PR #${prNumber} @ ${signalHeadSha.slice(0, 12)} is awaiting approval (action_required); skipping recheck.`,
    );
    return {
      actionTaken: 'noop',
      reason: 'ci_run_action_required',
      runId: ciRun.id,
    };
  }

  if (ciRun.status !== 'completed') {
    const beforeCancel = await fetchFreshPr(
      api,
      repo,
      prNumber,
      signalHeadSha,
      action,
      log,
    );
    if (!beforeCancel.fresh) return beforeCancel.result;

    // Eliminate the TOCTOU window where Lint & Static already ran (or is
    // running) against the pre-toggle label state while the parent CI run is
    // still in progress.
    await api.request(
      'POST',
      `/repos/${repo}/actions/runs/${ciRun.id}/cancel`,
      {
        allowStatuses: [409],
      },
    );
    const deadline = now() + cancelTimeoutMs;
    let currentStatus = ciRun.status;
    let currentConclusion = ciRun.conclusion ?? null;
    while (currentStatus !== 'completed') {
      const checkRes = await api.request(
        'GET',
        `/repos/${repo}/actions/runs/${ciRun.id}`,
      );
      currentStatus = checkRes.json?.status;
      currentConclusion = checkRes.json?.conclusion ?? null;
      // Re-check live PR openness and head SHA on every poll so a push to a
      // new SHA B never has old SHA A re-enqueued into the per-branch
      // concurrency group (which would cancel B's CI). Do NOT abort merely
      // because the label flipped back after we already cancelled this live
      // SHA's CI — finish waiting for cancellation and restart CI so it
      // evaluates under the latest label state instead of staying cancelled.
      const pollFresh = await fetchFreshPr(
        api,
        repo,
        prNumber,
        signalHeadSha,
        action,
        log,
        { checkLabel: false },
      );
      if (!pollFresh.fresh) return pollFresh.result;
      if (currentStatus === 'completed') break;
      if (now() >= deadline) {
        throw new Error(
          `Timed out waiting for CI run ${ciRun.id} to cancel before re-evaluating PR #${prNumber} (status=${currentStatus})`,
        );
      }
      await sleep(cancelPollIntervalMs);
    }
    if (currentConclusion === 'action_required') {
      log(
        `CI run ${ciRun.id} for PR #${prNumber} @ ${signalHeadSha.slice(0, 12)} settled as action_required; skipping rerun.`,
      );
      return {
        actionTaken: 'noop',
        reason: 'ci_run_action_required',
        runId: ciRun.id,
      };
    }
    await api.request('POST', `/repos/${repo}/actions/runs/${ciRun.id}/rerun`);
    log(
      `Cancelled in-progress CI run ${ciRun.id} and triggered full rerun for PR #${prNumber} @ ${signalHeadSha.slice(0, 12)} (${action}).`,
    );
    return { actionTaken: 'cancel_and_rerun_run', runId: ciRun.id };
  }

  const jobsPage = await api.paginate(
    `/repos/${repo}/actions/runs/${ciRun.id}/jobs?filter=latest&per_page=100`,
    (body) => body?.jobs,
  );
  if (jobsPage.truncated) {
    throw new Error(
      `Pagination limit exceeded while listing jobs for CI run ${ciRun.id}`,
    );
  }
  const lintJob = jobsPage.items.find((job) => job?.name === LINT_JOB_NAME);

  if (lintJob && lintJob.status === 'completed') {
    // If the parent CI run was cancelled (for example while downstream test /
    // integration jobs were running after Lint & Static finished), never treat
    // the run as already green — fall through to a full run rerun so cancelled
    // required checks recover.
    if (
      action === 'labeled' &&
      lintJob.conclusion === 'success' &&
      ciRun.conclusion !== 'cancelled'
    ) {
      log(
        `PR #${prNumber} @ ${signalHeadSha.slice(0, 12)}: ${LINT_JOB_NAME} is already green; skipping rerun.`,
      );
      return {
        actionTaken: 'noop',
        reason: 'already_green',
        jobId: lintJob.id,
      };
    }
    if (action === 'unlabeled' && lintJob.conclusion === 'failure') {
      log(
        `PR #${prNumber} @ ${signalHeadSha.slice(0, 12)}: ${LINT_JOB_NAME} is already failing; skipping rerun.`,
      );
      return { actionTaken: 'noop', reason: 'already_red', jobId: lintJob.id };
    }
    if (
      ciRun.conclusion !== 'cancelled' &&
      (lintJob.conclusion === 'success' || lintJob.conclusion === 'failure')
    ) {
      const beforeJobRerun = await fetchFreshPr(
        api,
        repo,
        prNumber,
        signalHeadSha,
        action,
        log,
      );
      if (!beforeJobRerun.fresh) return beforeJobRerun.result;
      await api.request(
        'POST',
        `/repos/${repo}/actions/jobs/${lintJob.id}/rerun`,
      );
      log(
        `Triggered rerun of ${LINT_JOB_NAME} (job ${lintJob.id}, run ${ciRun.id}) for PR #${prNumber} @ ${signalHeadSha.slice(0, 12)} (${action}).`,
      );
      return { actionTaken: 'rerun_job', runId: ciRun.id, jobId: lintJob.id };
    }
  }

  const beforeRunRerun = await fetchFreshPr(
    api,
    repo,
    prNumber,
    signalHeadSha,
    action,
    log,
  );
  if (!beforeRunRerun.fresh) return beforeRunRerun.result;
  await api.request('POST', `/repos/${repo}/actions/runs/${ciRun.id}/rerun`);
  log(
    `Triggered full rerun of CI run ${ciRun.id} for PR #${prNumber} @ ${signalHeadSha.slice(0, 12)} (${action}).`,
  );
  return { actionTaken: 'rerun_run', runId: ciRun.id };
}

if (isMainModule(import.meta.url)) {
  recheckManagedSchemaReset({
    repo: process.env.REPO,
    signalTitle: process.env.SIGNAL_TITLE,
    signalHeadSha: process.env.SIGNAL_HEAD_SHA,
    signalWorkflowPath: process.env.SIGNAL_WORKFLOW_PATH,
    signalPrNumbers: process.env.SIGNAL_PR_NUMBERS,
    signalHeadRepo: process.env.SIGNAL_HEAD_REPO,
    signalHeadBranch: process.env.SIGNAL_HEAD_BRANCH,
    token: process.env.GH_TOKEN,
    apiBase: process.env.GITHUB_API_URL || 'https://api.github.com',
  }).catch((error) => {
    console.error(`::error::${escapeWorkflowCommand(error.message)}`);
    process.exitCode = 1;
  });
}
