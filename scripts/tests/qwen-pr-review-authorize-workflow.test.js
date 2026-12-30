/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Split out of qwen-pr-review-workflow.test.js, which the diff-scoped
// test-file-size guard blocks from growing past the 2,500-line hard ceiling.
// The filename ends in `-workflow.test.js` so scripts/tests/vitest.config.ts's
// win32 exclude glob (`scripts/tests/qwen-*-workflow.test.js`) still covers this
// bash-driven replay.

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const workflow = readFileSync(
  '.github/workflows/qwen-code-pr-review.yml',
  'utf8',
);

describe('qwen pr review authorize principal permission, executed', () => {
  it('computes verified_write_permission separately from should_review across pull_request_target, comment, review, and dispatch events (replayed)', () => {
    const authorizeJob = parse(workflow).jobs['authorize'];
    // The dispatch cases below only reach a runner while authorize.if admits
    // the review commands: with a resolve-only clause the job is skipped,
    // VERIFIED_WRITE_PERMISSION arrives empty, and review-pr's pool gate then
    // skips a verified writer's own-fork dispatch review.
    expect(String(authorizeJob.if)).toMatch(
      /github\.event_name == 'workflow_dispatch' &&\s*\(github\.event\.inputs\.command == 'resolve' \|\|\s*github\.event\.inputs\.command == 'review' \|\|\s*github\.event\.inputs\.command == ''\)/,
    );
    const authorizeStep = authorizeJob.steps.find(
      (s) => s.id === 'principal_permission',
    );
    const runAuth = ({
      eventName,
      prAction = '',
      commentUser = '',
      reviewUser = '',
      sender = '',
      prAuthor = '',
      precheckVerifiedWrite = '',
      permissionsByUser = {},
      dispatchPrNumber = '',
      dispatchPrAuthor = '',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-review-auth-'));
      try {
        const binDir = join(dir, 'bin');
        const runnerTemp = join(dir, 'temp');
        const outputFile = join(dir, 'github-output');
        const summaryFile = join(dir, 'github-summary');
        const callLog = join(dir, 'calls.log');
        mkdirSync(binDir);
        mkdirSync(runnerTemp);
        writeFileSync(outputFile, '');
        writeFileSync(summaryFile, '');
        writeFileSync(callLog, '');

        const cases = Object.entries(permissionsByUser)
          .map(
            ([u, p]) =>
              `  repos/QwenLM/qwen-code/collaborators/${u}/permission) printf '%s\\n' ${JSON.stringify(p)}; exit 0 ;;`,
          )
          .join('\n');
        const pullsCase = dispatchPrAuthor
          ? `  repos/QwenLM/qwen-code/pulls/${dispatchPrNumber}) printf '%s\\n' ${JSON.stringify(dispatchPrAuthor)}; exit 0 ;;\n`
          : '';
        writeFileSync(
          join(binDir, 'gh'),
          `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(callLog)}
case "$2" in
  user) printf 'qwen-code-review-bot\\n'; exit 0 ;;
${pullsCase}${cases}
  *) printf 'HTTP 404: Not Found\\n' >&2; exit 1 ;;
esac
`,
        );
        chmodSync(join(binDir, 'gh'), 0o755);

        const res = spawnSync(
          '/bin/bash',
          ['--noprofile', '--norc', '-c', authorizeStep.run],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${binDir}:${process.env.PATH ?? ''}`,
              RUNNER_TEMP: runnerTemp,
              GITHUB_REPOSITORY: 'QwenLM/qwen-code',
              GITHUB_OUTPUT: outputFile,
              GITHUB_STEP_SUMMARY: summaryFile,
              GH_TOKEN: 'stub-token',
              EVENT_NAME: eventName,
              PR_ACTION: prAction,
              COMMENT_USER: commentUser,
              REVIEW_USER: reviewUser,
              SENDER: sender,
              PR_NUMBER: '42',
              PRECHECK_VERIFIED_WRITE: precheckVerifiedWrite,
              PR_AUTHOR: prAuthor,
              DISPATCH_PR_NUMBER: dispatchPrNumber,
            },
          },
        );
        const outputs = Object.fromEntries(
          readFileSync(outputFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => l.split('=', 2)),
        );
        const calls = readFileSync(callLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean);
        return { status: res.status, outputs, calls };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // 1. Maintainer requests review on an external fork PR: should_review=true,
    //    verified_write_permission stays false (never promoted from requester).
    const reqExternal = runAuth({
      eventName: 'pull_request_target',
      prAction: 'review_requested',
      sender: 'maintainer',
      prAuthor: 'outsider',
      precheckVerifiedWrite: 'false',
      permissionsByUser: { maintainer: 'write', outsider: 'none' },
    });
    expect(reqExternal.status).toBe(0);
    expect(reqExternal.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
      review_login: 'qwen-code-review-bot',
    });

    // 2. Maintainer comments /review on their own fork PR (review / review_comment / issue_comment):
    //    reuses the principal lookup (1 API call) and emits verified_write_permission=true.
    for (const [eventName, extra] of [
      ['issue_comment', { commentUser: 'maintainer' }],
      ['pull_request_review', { reviewUser: 'maintainer' }],
      ['pull_request_review_comment', { commentUser: 'maintainer' }],
    ]) {
      const ownFork = runAuth({
        eventName,
        prAuthor: 'maintainer',
        permissionsByUser: { maintainer: 'admin' },
        ...extra,
      });
      expect(ownFork.status, eventName).toBe(0);
      expect(ownFork.outputs, eventName).toEqual({
        should_review: 'true',
        verified_write_permission: 'true',
        review_login: 'qwen-code-review-bot',
      });
      // One permission lookup for the principal — the author, here — plus the
      // single identity read every branch owes the fork lane. Counting them
      // apart keeps the "reused lookup" intent from hiding behind the extra
      // call, and pins that the identity is resolved once, not per branch.
      expect(
        ownFork.calls.filter((call) => call.includes('/collaborators/')),
        eventName,
      ).toHaveLength(1);
      expect(
        ownFork.calls.filter((call) => call === 'api user --jq .login'),
        eventName,
      ).toHaveLength(1);
    }

    // 3. Maintainer comments /review on an external or read-only collaborator's fork PR:
    //    should_review=true, verified_write_permission=false (fail-closed).
    for (const [author, perm] of [
      ['outsider', 'none'],
      ['reader', 'read'],
    ]) {
      const extFork = runAuth({
        eventName: 'pull_request_review_comment',
        commentUser: 'maintainer',
        prAuthor: author,
        permissionsByUser: { maintainer: 'write', [author]: perm },
      });
      expect(extFork.status, author).toBe(0);
      expect(extFork.outputs, author).toEqual({
        should_review: 'true',
        verified_write_permission: 'false',
        review_login: 'qwen-code-review-bot',
      });
      expect(
        extFork.calls.filter((call) => call.includes('/collaborators/')),
        author,
      ).toHaveLength(2);
    }

    // 4. Maintainer comments /review on another maintainer's fork PR:
    //    both should_review and verified_write_permission are true.
    const peerFork = runAuth({
      eventName: 'pull_request_review',
      reviewUser: 'maintainerA',
      prAuthor: 'maintainerB',
      permissionsByUser: { maintainerA: 'write', maintainerB: 'maintain' },
    });
    expect(peerFork.status).toBe(0);
    expect(peerFork.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'true',
      review_login: 'qwen-code-review-bot',
    });
    expect(
      peerFork.calls.filter((call) => call.includes('/collaborators/')),
    ).toHaveLength(2);

    // 5. A dispatch that resolves no PR author stays fail-closed.
    const dispatch = runAuth({
      eventName: 'workflow_dispatch',
      sender: 'maintainer',
      permissionsByUser: { maintainer: 'admin' },
    });
    expect(dispatch.status).toBe(0);
    expect(dispatch.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
      review_login: 'qwen-code-review-bot',
    });

    // 6. Dispatch review of a write-access author's own fork: the author is
    //    read from the pr_number input, so review-trust reports untrusted=false
    //    and review-pr keeps the static pool instead of skipping behind the
    //    ephemeral-pool gate.
    const dispatchOwnFork = runAuth({
      eventName: 'workflow_dispatch',
      sender: 'maintainerA',
      dispatchPrNumber: '42',
      dispatchPrAuthor: 'maintainerB',
      permissionsByUser: { maintainerA: 'write', maintainerB: 'write' },
    });
    expect(dispatchOwnFork.status).toBe(0);
    expect(dispatchOwnFork.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'true',
      review_login: 'qwen-code-review-bot',
    });
    expect(
      dispatchOwnFork.calls.filter((call) =>
        call.includes('/collaborators/maintainerB/permission'),
      ),
    ).toHaveLength(1);

    // 7. The dispatcher's own write access never promotes a third-party head.
    const dispatchExternalFork = runAuth({
      eventName: 'workflow_dispatch',
      sender: 'maintainer',
      dispatchPrNumber: '42',
      dispatchPrAuthor: 'outsider',
      permissionsByUser: { maintainer: 'admin', outsider: 'none' },
    });
    expect(dispatchExternalFork.status).toBe(0);
    expect(dispatchExternalFork.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
      review_login: 'qwen-code-review-bot',
    });
  });
});
