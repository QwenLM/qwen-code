#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const ALLOWED_COMMENT_MARKERS = [
  '<!-- qwen-issue-bot:invalid -->',
  '<!-- qwen-issue-bot:needs-info -->',
  '<!-- qwen-issue-bot:related -->',
];

const MAX_SCHEDULED_LIMIT = 50;
const MAX_LABELS_PER_ISSUE = 6;
const MAX_COMMENT_LENGTH = 8_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate a planner-produced follow-up plan fail-closed before any GitHub
 * write occurs.
 */
export function validatePlan(plan, options = {}) {
  const {
    scheduledLimit = 10,
    targetIssueNumber = null,
    availableLabels = null,
    forbiddenSecrets = [],
  } = options;

  if (
    !Number.isInteger(scheduledLimit) ||
    scheduledLimit < 1 ||
    scheduledLimit > MAX_SCHEDULED_LIMIT
  ) {
    throw new Error(
      `scheduledLimit must be an integer between 1 and ${MAX_SCHEDULED_LIMIT}, got ${String(scheduledLimit)}`,
    );
  }

  if (
    targetIssueNumber !== null &&
    (!Number.isInteger(targetIssueNumber) || targetIssueNumber <= 0)
  ) {
    throw new Error(
      `targetIssueNumber must be a positive integer or null, got ${String(targetIssueNumber)}`,
    );
  }

  if (!isPlainObject(plan)) {
    throw new Error('Plan must be a JSON object.');
  }

  if (!Array.isArray(plan.actions)) {
    throw new Error('Plan must contain an "actions" array.');
  }

  if (plan.actions.length > scheduledLimit) {
    throw new Error(
      `Plan contains ${plan.actions.length} actions, exceeding scheduledLimit ${scheduledLimit}.`,
    );
  }

  if (targetIssueNumber !== null && plan.actions.length > 1) {
    throw new Error(
      `Single-issue dispatch (#${targetIssueNumber}) allows at most 1 action, got ${plan.actions.length}.`,
    );
  }

  const labelSet =
    availableLabels instanceof Set
      ? availableLabels
      : Array.isArray(availableLabels)
        ? new Set(availableLabels)
        : null;
  const activeSecrets = forbiddenSecrets.filter(
    (s) => typeof s === 'string' && s.length >= 8,
  );
  const seenIssues = new Set();
  const validated = [];

  for (const [index, raw] of plan.actions.entries()) {
    if (!isPlainObject(raw)) {
      throw new Error(`actions[${index}] must be an object.`);
    }

    const issueNumber = raw.issueNumber;
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
      throw new Error(
        `actions[${index}].issueNumber must be a positive integer.`,
      );
    }

    if (targetIssueNumber !== null && issueNumber !== targetIssueNumber) {
      throw new Error(
        `actions[${index}].issueNumber (${issueNumber}) does not match dispatched issue #${targetIssueNumber}.`,
      );
    }

    if (seenIssues.has(issueNumber)) {
      throw new Error(
        `Duplicate action for issue #${issueNumber} at actions[${index}].`,
      );
    }
    seenIssues.add(issueNumber);

    const addLabels = [];
    if (raw.addLabels !== undefined) {
      if (!Array.isArray(raw.addLabels)) {
        throw new Error(`actions[${index}].addLabels must be an array.`);
      }
      if (raw.addLabels.length > MAX_LABELS_PER_ISSUE) {
        throw new Error(
          `actions[${index}].addLabels exceeds max ${MAX_LABELS_PER_ISSUE} labels.`,
        );
      }
      const seenLabels = new Set();
      for (const label of raw.addLabels) {
        if (typeof label !== 'string' || !label.trim()) {
          throw new Error(
            `actions[${index}].addLabels entries must be non-empty strings.`,
          );
        }
        const trimmed = label.trim();
        if (labelSet && !labelSet.has(trimmed)) {
          throw new Error(
            `actions[${index}] references unknown repository label "${trimmed}".`,
          );
        }
        if (
          trimmed !== 'status/need-information' &&
          !/^(?:type|category|scope)\/[a-z0-9-]+$/i.test(trimmed)
        ) {
          throw new Error(
            `actions[${index}] label is outside follow-up scope.`,
          );
        }
        if (!seenLabels.has(trimmed)) {
          seenLabels.add(trimmed);
          addLabels.push(trimmed);
        }
      }
    }

    let comment = null;
    if (raw.comment !== undefined && raw.comment !== null) {
      if (typeof raw.comment !== 'string' || !raw.comment.trim()) {
        throw new Error(
          `actions[${index}].comment must be a non-empty string when provided.`,
        );
      }
      const trimmed = raw.comment.trim();
      if (trimmed.length > MAX_COMMENT_LENGTH) {
        throw new Error(
          `actions[${index}].comment exceeds max length ${MAX_COMMENT_LENGTH}.`,
        );
      }
      const hasAllowedMarker = ALLOWED_COMMENT_MARKERS.some((marker) =>
        trimmed.startsWith(marker),
      );
      if (!hasAllowedMarker) {
        throw new Error(
          `actions[${index}].comment must start with an allowed qwen-issue-bot marker.`,
        );
      }
      const body = trimmed.slice(trimmed.indexOf('-->') + 3);
      if (
        !/^\r?\n/.test(body) ||
        !body.trim() ||
        /<!--|@[a-z0-9]/i.test(body)
      ) {
        throw new Error(
          `actions[${index}] needs a separate comment body without mentions or hidden markers.`,
        );
      }
      for (const secret of activeSecrets) {
        if (trimmed.includes(secret)) {
          throw new Error(
            `actions[${index}].comment contains a forbidden secret value.`,
          );
        }
      }
      comment = trimmed;
    }

    if (addLabels.length === 0 && comment === null) {
      throw new Error(
        `actions[${index}] for issue #${issueNumber} must specify addLabels or comment.`,
      );
    }

    validated.push({ issueNumber, addLabels, comment });
  }

  return validated;
}

function defaultRunGh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function listAvailableLabels(repo, runGh) {
  const raw = runGh([
    'label',
    'list',
    '--repo',
    repo,
    '--limit',
    '200',
    '--json',
    'name',
  ]);
  const parsed = JSON.parse(raw);
  return new Set(parsed.map((entry) => entry.name));
}

function fetchIssueSnapshot(repo, issueNumber, runGh) {
  const raw = runGh([
    'issue',
    'view',
    String(issueNumber),
    '--repo',
    repo,
    '--json',
    'state,assignees,labels,comments',
  ]);
  return JSON.parse(raw);
}

/**
 * Validate and apply follow-up actions via explicit `gh` argv (no shell).
 */
export function publishPlan(plan, options) {
  const {
    repo,
    dryRun = true,
    scheduledLimit = 10,
    targetIssueNumber = null,
    forbiddenSecrets = [],
    runGh = defaultRunGh,
  } = options;

  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error(`Invalid repository "${String(repo)}".`);
  }

  const availableLabels = listAvailableLabels(repo, runGh);
  const actions = validatePlan(plan, {
    scheduledLimit,
    targetIssueNumber,
    availableLabels,
    forbiddenSecrets,
  });

  const results = [];
  for (const action of actions) {
    const issue = fetchIssueSnapshot(repo, action.issueNumber, runGh);
    if (issue.state !== 'OPEN') {
      results.push({
        issueNumber: action.issueNumber,
        skipped: true,
        reason: `issue state is ${issue.state}`,
      });
      continue;
    }

    const existingLabels = new Set(
      (issue.labels ?? []).map((entry) => entry.name),
    );
    const existingComments = (issue.comments ?? []).map(
      (entry) => entry.body ?? '',
    );

    if ((issue.assignees ?? []).length > 0) {
      results.push({
        issueNumber: action.issueNumber,
        skipped: true,
        reason: 'issue has assignees',
      });
      continue;
    }

    // An existing marker means this bot or the maintainer intake bot already
    // handled the issue, so the whole action is dropped — labels included —
    // unless a maintainer dispatched that exact issue by number.
    const hasExistingBotMarker = existingComments.some(
      (body) =>
        body.includes('<!-- qwen-issue-bot:') ||
        body.includes('<!-- qwen-maintain:'),
    );
    if (hasExistingBotMarker && targetIssueNumber === null) {
      results.push({
        issueNumber: action.issueNumber,
        skipped: true,
        reason: 'already bot-marked',
      });
      continue;
    }

    const labelsToAdd = action.addLabels.filter(
      (label) => !existingLabels.has(label),
    );

    let commentToPost = action.comment;
    if (commentToPost !== null) {
      const isNeedsInfo = commentToPost.startsWith(
        '<!-- qwen-issue-bot:needs-info -->',
      );
      const hasMissingInfoAlready =
        existingLabels.has('status/need-information') ||
        existingComments.some((body) =>
          body.includes('Missing Required Information'),
        );
      if (hasExistingBotMarker || (isNeedsInfo && hasMissingInfoAlready)) {
        commentToPost = null;
      }
    }

    if (labelsToAdd.length === 0 && commentToPost === null) {
      results.push({
        issueNumber: action.issueNumber,
        skipped: true,
        reason: 'already up to date',
      });
      continue;
    }

    if (!dryRun) {
      if (labelsToAdd.length > 0) {
        const editArgs = [
          'issue',
          'edit',
          String(action.issueNumber),
          '--repo',
          repo,
        ];
        for (const label of labelsToAdd) {
          editArgs.push('--add-label', label);
        }
        runGh(editArgs);
      }
      if (commentToPost !== null) {
        runGh([
          'issue',
          'comment',
          String(action.issueNumber),
          '--repo',
          repo,
          '--body',
          commentToPost,
        ]);
      }
    }

    results.push({
      issueNumber: action.issueNumber,
      skipped: false,
      dryRun,
      addedLabels: labelsToAdd,
      commented: commentToPost !== null,
    });
  }

  return { dryRun, count: results.length, results };
}

function main() {
  const planFile = process.env.PLAN_FILE;
  const repo = process.env.REPOSITORY || process.env.GITHUB_REPOSITORY;
  const dryRun = (process.env.DRY_RUN || 'true') !== 'false';
  const scheduledLimit = Number.parseInt(
    process.env.SCHEDULED_LIMIT || '10',
    10,
  );
  const rawIssue = (process.env.ISSUE_NUMBER || '').trim();
  const targetIssueNumber = rawIssue ? Number.parseInt(rawIssue, 10) : null;

  if (!planFile || !existsSync(planFile)) {
    throw new Error('Missing follow-up plan artifact.');
  }

  const rawText = readFileSync(planFile, 'utf8').trim();
  if (!rawText) {
    throw new Error('Empty follow-up plan artifact.');
  }

  const plan = JSON.parse(rawText);
  const summary = publishPlan(plan, {
    repo,
    dryRun,
    scheduledLimit,
    targetIssueNumber,
    forbiddenSecrets: [
      process.env.GH_TOKEN || '',
      process.env.GITHUB_TOKEN || '',
      process.env.OPENAI_API_KEY || '',
    ],
  });
  console.log(JSON.stringify(summary, null, 2));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
