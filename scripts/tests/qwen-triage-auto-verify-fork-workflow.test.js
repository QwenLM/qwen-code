/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const rawTriage = readFileSync('.github/workflows/qwen-triage.yml', 'utf8');
const triageDoc = parse(rawTriage);

const permStep = triageDoc.jobs.authorize.steps.find((s) => s.id === 'perm');
const resolveStep = triageDoc.jobs.verify.steps.find(
  (s) => s.name === 'Resolve PR and snapshot metadata',
);
const publishStep = triageDoc.jobs['publish-verify'].steps.find(
  (s) => s.name === 'Post verification report comment',
);

/**
 * Evaluates a GitHub Actions expression extracted from qwen-triage.yml against
 * a concrete event/needs/vars context. Throws if any expression token is left
 * unmodelled so the suite fails closed when a new term is added to the YAML.
 */
function evalGhaExpr(rawExpr, ctx) {
  const {
    eventName = 'pull_request_target',
    action = 'synchronize',
    repo = 'QwenLM/qwen-code',
    workflow = 'Qwen Triage',
    runId = '999',
    prNumber = 42,
    issueNumber = null,
    issueState = 'open',
    isIssuePr = false,
    commentBody = '',
    tmuxPr = '',
    prState = 'open',
    draft = false,
    headRepo = undefined,
    headRepoFullName = 'wenshao/qwen-code',
    headOwnerLogin = 'wenshao',
    headOwnerType = 'User',
    prUserLogin = 'wenshao',
    authorAssociation = 'COLLABORATOR',
    precheckDecision = '',
    verifiedWrite = '',
    verifyLane = '',
    shouldRun = '',
    verifyOnPushDisabled = '',
    ecsDisabled = '',
  } = ctx;

  const eq = (a, b) =>
    String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  const contains = (haystack, needle) =>
    Array.isArray(haystack)
      ? haystack.some((v) => eq(v, needle))
      : String(haystack ?? '')
          .toLowerCase()
          .includes(String(needle ?? '').toLowerCase());
  const startsWith = (str, prefix) =>
    String(str ?? '')
      .toLowerCase()
      .startsWith(String(prefix ?? '').toLowerCase());
  const fromJSON = (s) => JSON.parse(s);
  const format = (tpl, ...args) =>
    tpl.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
  const always = () => true;

  const github = {
    repository: repo,
    workflow,
    run_id: runId,
    event_name: eventName,
    event: {
      action,
      pull_request:
        eventName === 'pull_request_target'
          ? {
              number: prNumber,
              state: prState,
              draft,
              author_association: authorAssociation,
              user: { login: prUserLogin },
              head: {
                repo:
                  headRepo === null
                    ? null
                    : {
                        full_name: headRepoFullName,
                        owner: { login: headOwnerLogin, type: headOwnerType },
                      },
              },
            }
          : undefined,
      issue:
        eventName === 'issue_comment'
          ? {
              number: issueNumber ?? prNumber,
              state: issueState,
              pull_request: isIssuePr ? {} : null,
            }
          : undefined,
      comment:
        eventName === 'issue_comment' ? { body: commentBody } : undefined,
      inputs:
        eventName === 'workflow_dispatch' ? { tmux_pr: tmuxPr } : undefined,
    },
  };
  const needs = {
    'precheck-pr': {
      outputs: {
        decision: precheckDecision,
        verified_write_permission: verifiedWrite,
      },
    },
    authorize: {
      outputs: {
        verify_lane: verifyLane,
        should_run: shouldRun,
      },
    },
  };
  const vars = {
    QWEN_VERIFY_ON_PUSH_DISABLED: verifyOnPushDisabled,
    MAINTAINER_ECS_RUNNER_DISABLED: ecsDisabled,
  };

  let expr = rawExpr
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Safe optional chaining and bracket lookup for hyphenated job IDs.
  expr = expr
    .replace(/\bneeds\.precheck-pr\b/g, "needs['precheck-pr']")
    .replace(/\bgithub\.event\.pull_request\./g, 'github.event.pull_request?.')
    .replace(/\.head\.repo\./g, '.head?.repo?.')
    .replace(/\.owner\./g, '.owner?.')
    .replace(/\bgithub\.event\.issue\./g, 'github.event.issue?.')
    .replace(/\bgithub\.event\.comment\./g, 'github.event.comment?.')
    .replace(/\bgithub\.event\.inputs\./g, 'github.event.inputs?.')
    .replace(
      /('[^']*'|\b[A-Za-z_][\w.?[\]'-]*)\s*==\s*('[^']*'|\b[A-Za-z_][\w.?[\]'-]*)/g,
      (_, lhs, rhs) =>
        rhs === 'true' || rhs === 'false' || lhs === 'true' || lhs === 'false'
          ? `(${lhs} === ${rhs})`
          : `eq(${lhs}, ${rhs})`,
    )
    .replace(
      /('[^']*'|\b[A-Za-z_][\w.?[\]'-]*)\s*!=\s*('[^']*'|\b[A-Za-z_][\w.?[\]'-]*)/g,
      (_, lhs, rhs) =>
        rhs === 'true' || rhs === 'false' || lhs === 'true' || lhs === 'false'
          ? `(${lhs} !== ${rhs})`
          : `!eq(${lhs}, ${rhs})`,
    );

  const fn = new Function(
    'github',
    'needs',
    'vars',
    'always',
    'contains',
    'startsWith',
    'fromJSON',
    'format',
    'eq',
    `return (${expr});`,
  );
  return fn(
    github,
    needs,
    vars,
    always,
    contains,
    startsWith,
    fromJSON,
    format,
    eq,
  );
}

describe('qwen-triage automatic verify for maintainer personal forks', () => {
  it('routes precheck-pr, authorize, runs-on, verify.if, and concurrency across fork shapes', () => {
    const precheckIf = triageDoc.jobs['precheck-pr'].if;
    const authorizeIf = triageDoc.jobs.authorize.if;
    const authorizeRunsOn = triageDoc.jobs.authorize['runs-on'];
    const verifyIf = triageDoc.jobs.verify.if;
    const verifyGroup = triageDoc.jobs.verify.concurrency.group;

    // 1. Maintainer personal fork (e.g. wenshao/qwen-code): runs across all 4
    //    lifecycle actions, routes authorize to ecs-qwen once precheck API-verifies
    //    write access, and joins the shared per-PR verify concurrency group.
    for (const action of [
      'opened',
      'synchronize',
      'reopened',
      'ready_for_review',
    ]) {
      for (const assoc of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
        const base = {
          action,
          authorAssociation: assoc,
          headRepoFullName: 'wenshao/qwen-code',
          headOwnerLogin: 'wenshao',
          headOwnerType: 'User',
          prUserLogin: 'wenshao',
        };
        expect(evalGhaExpr(precheckIf, base), `${action}/${assoc}`).toBe(true);
        expect(
          evalGhaExpr(authorizeIf, {
            ...base,
            verifiedWrite: 'true',
            precheckDecision: 'allow_triage',
          }),
          `authorize ${action}/${assoc}`,
        ).toBe(true);
        expect(
          evalGhaExpr(authorizeRunsOn, { ...base, verifiedWrite: 'true' }),
          `runs-on ${action}/${assoc}`,
        ).toEqual(['self-hosted', 'linux', 'x64', 'ecs-qwen']);
        expect(
          evalGhaExpr(verifyIf, { ...base, verifyLane: 'true' }),
          `verify.if ${action}/${assoc}`,
        ).toBe(true);
        expect(
          evalGhaExpr(verifyGroup, { ...base, verifyLane: 'true' }),
          `verify.group ${action}/${assoc}`,
        ).toBe('Qwen Triage-verify-42');
      }
    }

    // 2. External contributor pushes (synchronize/reopened): zero compute —
    //    skips precheck-pr, authorize, and verify completely.
    for (const assoc of ['FIRST_TIME_CONTRIBUTOR', 'CONTRIBUTOR', 'NONE']) {
      for (const action of ['synchronize', 'reopened']) {
        const ext = {
          action,
          authorAssociation: assoc,
          headRepoFullName: 'outsider/qwen-code',
          headOwnerLogin: 'outsider',
          headOwnerType: 'User',
          prUserLogin: 'outsider',
        };
        expect(evalGhaExpr(precheckIf, ext), `${action}/${assoc}`).toBe(false);
        expect(evalGhaExpr(authorizeIf, ext), `auth ${action}/${assoc}`).toBe(
          false,
        );
      }
      // Still gets precheck on opened/ready_for_review for automatic triage.
      expect(
        evalGhaExpr(precheckIf, {
          action: 'opened',
          authorAssociation: assoc,
          headRepoFullName: 'outsider/qwen-code',
          headOwnerLogin: 'outsider',
          headOwnerType: 'User',
          prUserLogin: 'outsider',
        }),
      ).toBe(true);
    }

    // 3. Read-only COLLABORATOR whose precheck returned allow_triage but
    //    verified_write_permission='false': MUST skip authorize on
    //    synchronize/reopened (no hosted runner burn), while still reaching
    //    authorize on opened/ready_for_review for automatic triage.
    for (const action of ['synchronize', 'reopened']) {
      expect(
        evalGhaExpr(authorizeIf, {
          action,
          authorAssociation: 'COLLABORATOR',
          precheckDecision: 'allow_triage',
          verifiedWrite: 'false',
        }),
        `read-only collaborator ${action}`,
      ).toBe(false);
    }
    for (const action of ['opened', 'ready_for_review']) {
      expect(
        evalGhaExpr(authorizeIf, {
          action,
          authorAssociation: 'COLLABORATOR',
          precheckDecision: 'allow_triage',
          verifiedWrite: 'false',
        }),
        `read-only collaborator triage ${action}`,
      ).toBe(true);
      expect(
        evalGhaExpr(authorizeRunsOn, {
          action,
          authorAssociation: 'COLLABORATOR',
          precheckDecision: 'allow_triage',
          verifiedWrite: 'false',
        }),
      ).toEqual(['ubuntu-latest']);
    }

    // 4. Draft fork PRs and QWEN_VERIFY_ON_PUSH_DISABLED='true' skip
    //    precheck-pr on synchronize/reopened; non-personal forks (org fork,
    //    third-party fork, deleted fork) are blocked at every layer.
    expect(
      evalGhaExpr(precheckIf, { action: 'synchronize', draft: true }),
    ).toBe(false);
    expect(
      evalGhaExpr(precheckIf, {
        action: 'synchronize',
        verifyOnPushDisabled: 'true',
      }),
    ).toBe(false);
    expect(
      evalGhaExpr(precheckIf, {
        action: 'opened',
        verifyOnPushDisabled: 'true',
      }),
    ).toBe(true);

    for (const [label, forkShape] of [
      [
        'org fork',
        {
          headRepoFullName: 'my-org/qwen-code',
          headOwnerLogin: 'my-org',
          headOwnerType: 'Organization',
          prUserLogin: 'my-org',
        },
      ],
      [
        'third-party fork',
        {
          headRepoFullName: 'other/qwen-code',
          headOwnerLogin: 'other',
          headOwnerType: 'User',
          prUserLogin: 'wenshao',
        },
      ],
      [
        'deleted fork (null head.repo)',
        {
          headRepo: null,
          prUserLogin: 'wenshao',
        },
      ],
      [
        'deleted fork (empty strings)',
        {
          headRepoFullName: '',
          headOwnerLogin: '',
          headOwnerType: '',
          prUserLogin: 'wenshao',
        },
      ],
    ]) {
      expect(
        evalGhaExpr(precheckIf, { action: 'synchronize', ...forkShape }),
        `precheck ${label}`,
      ).toBe(false);
      expect(
        evalGhaExpr(verifyIf, { verifyLane: 'true', ...forkShape }),
        `verify.if ${label}`,
      ).toBe(false);
      expect(
        evalGhaExpr(verifyGroup, { verifyLane: 'true', ...forkShape }),
        `verify.group ${label}`,
      ).toBe('Qwen Triage-verify-run-999');
    }
  });

  it('authorizes maintainer personal forks while failing closed on non-write senders and non-personal forks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-verify-fork-auth-'));
    try {
      const apiCalls = join(dir, 'api-calls.log');
      writeFileSync(
        join(dir, 'gh'),
        [
          '#!/usr/bin/env bash',
          'printf "%s\\n" "$*" >> "$API_CALLS"',
          'case "$*" in',
          '  *collaborators/*)',
          '    u="${2##*collaborators/}"; u="${u%%/*}"',
          '    if [ -n "${STUB_FAIL_USER:-}" ] && [ "$u" = "$STUB_FAIL_USER" ]; then exit 1; fi',
          '    for r in ${STUB_READ_USERS:-}; do',
          '      if [ "$u" = "$r" ]; then echo read; exit 0; fi',
          '    done',
          '    printf "%s\\n" "${STUB_PERM:-write}"',
          '    exit 0 ;;',
          '  *pulls/*/files*)',
          '    if [ -n "${STUB_DOCS_ONLY:-}" ]; then',
          '      echo \'[{"filename":"docs/guide.md"}]\'',
          '    else',
          '      echo \'[{"filename":"packages/web-shell/src/App.tsx"}]\'',
          '    fi',
          '    exit 0 ;;',
          'esac',
          'exit 0',
        ].join('\n'),
        { mode: 0o755 },
      );

      let n = 0;
      const run = (env = {}) => {
        const out = join(dir, `out-${n}`);
        const summary = join(dir, `summary-${n}`);
        const temp = join(dir, `t-${n}`);
        mkdirSync(temp, { recursive: true });
        writeFileSync(out, '');
        writeFileSync(summary, '');
        writeFileSync(apiCalls, '');
        n += 1;
        const res = spawnSync('bash', ['-c', permStep.run], {
          cwd: temp,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            API_CALLS: apiCalls,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_OUTPUT: out,
            GITHUB_STEP_SUMMARY: summary,
            RUNNER_TEMP: temp,
            EVENT_NAME: 'pull_request_target',
            PR_ACTION: 'synchronize',
            PR_NUMBER: '20427',
            PR_AUTHOR: 'wenshao',
            PR_SENDER: 'wenshao',
            PR_DRAFT: 'false',
            PR_HEAD_REPO: 'wenshao/qwen-code',
            PR_HEAD_OWNER: 'wenshao',
            PR_HEAD_OWNER_TYPE: 'User',
            IS_PR: 'false',
            ISSUE_NUMBER: '',
            ISSUE_AUTHOR: '',
            COMMENT_USER: '',
            COMMENT_BODY: '',
            TMUX_PR: '',
            VERIFY_ON_PUSH_DISABLED: '',
            ...env,
          },
        });
        expect(res.status, res.stderr).toBe(0);
        const lines = readFileSync(out, 'utf8').trim().split('\n');
        const val = (k) =>
          lines
            .filter((l) => l.startsWith(`${k}=`))
            .pop()
            ?.slice(k.length + 1) ?? '';
        const permCalls = readFileSync(apiCalls, 'utf8')
          .split('\n')
          .filter((l) => l.includes('/collaborators/'));
        return {
          shouldRun: val('should_run'),
          lane: val('verify_lane'),
          trust: val('verify_trust'),
          summary: readFileSync(summary, 'utf8'),
          permCalls,
        };
      };

      // Maintainer personal fork: authorized across all 4 actions.
      for (const action of ['synchronize', 'reopened']) {
        const r = run({ PR_ACTION: action });
        expect(r.lane, action).toBe('true');
        expect(r.trust, action).toBe('trusted');
        expect(r.shouldRun, action).toBe('false');
        expect(r.permCalls).toHaveLength(1);
      }
      for (const action of ['opened', 'ready_for_review']) {
        const r = run({ PR_ACTION: action });
        expect(r.lane, action).toBe('true');
        expect(r.trust, action).toBe('trusted');
        expect(r.shouldRun, action).toBe('true');
      }

      // Case-insensitive owner/author/sender match dedupes the permission check.
      const mixedCase = run({
        PR_AUTHOR: 'Wenshao',
        PR_SENDER: 'WENSHAO',
        PR_HEAD_OWNER: 'wenshao',
        PR_HEAD_REPO: 'Wenshao/qwen-code',
      });
      expect(mixedCase.lane).toBe('true');
      expect(mixedCase.permCalls).toHaveLength(1);

      // Different sender who ALSO holds write access is checked and authorized.
      const coMaintainer = run({ PR_SENDER: 'other-maintainer' });
      expect(coMaintainer.lane).toBe('true');
      expect(coMaintainer.permCalls).toHaveLength(2);

      // Adversarial fork cases: fail closed on verify, never fail triage on open.
      const nonWriteSender = run({
        PR_ACTION: 'opened',
        PR_SENDER: 'fork-collab',
        STUB_READ_USERS: 'fork-collab',
      });
      expect(nonWriteSender.lane).toBe('');
      expect(nonWriteSender.trust).toBe('');
      expect(nonWriteSender.shouldRun).toBe('true');
      expect(nonWriteSender.summary).toContain('sender fork-collab');

      const senderApiDown = run({
        PR_ACTION: 'opened',
        PR_SENDER: 'other-maintainer',
        STUB_FAIL_USER: 'other-maintainer',
      });
      expect(senderApiDown.lane).toBe('');
      expect(senderApiDown.shouldRun).toBe('true');

      expect(run({ PR_SENDER: '' }).lane).toBe('');
      expect(
        run({
          PR_HEAD_OWNER_TYPE: 'Organization',
          PR_HEAD_OWNER: 'wenshao',
        }).lane,
      ).toBe('');
      expect(
        run({
          PR_HEAD_OWNER: 'someone-else',
          PR_HEAD_REPO: 'someone-else/qwen-code',
        }).lane,
      ).toBe('');
      expect(
        run({
          PR_HEAD_OWNER: 'wenshao',
          PR_HEAD_REPO: 'evil/qwen-code',
        }).lane,
      ).toBe('');
      expect(run({ PR_HEAD_REPO: '' }).lane).toBe('');

      // Docs-only personal fork PR still pre-screens cleanly without dropping triage.
      const docsFork = run({ PR_ACTION: 'opened', STUB_DOCS_ONLY: '1' });
      expect(docsFork.lane).toBe('');
      expect(docsFork.shouldRun).toBe('true');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-verifies live fork ownership at verify execution time and chains with publish-verify', () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-verify-fork-exec-'));
    try {
      const calls = join(dir, 'calls.log');
      const bodyOut = join(dir, 'body.md');
      const listing = join(dir, 'listing.json');
      writeFileSync(listing, '[]');

      const LIVE_OID = 'a'.repeat(40);
      writeFileSync(
        join(dir, 'gh'),
        [
          '#!/usr/bin/env bash',
          'all="$*"',
          'printf "%s\\n" "$all" >> "$CALLS"',
          'for a in "$@"; do case "$a" in body=@*) cp "${a#body=@}" "$BODY_OUT";; esac; done',
          'case "$all" in',
          '  *collaborators/*)',
          '    printf "%s\\n" "${STUB_PERM:-write}"; exit 0 ;;',
          '  *"--json state,isDraft,mergeable"*)',
          `    printf '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"${LIVE_OID}"}\\n'; exit 0 ;;`,
          '  *"--json state --jq .state") echo OPEN; exit 0 ;;',
          '  *pulls/*/files*)',
          '    if [[ "$all" == *"@tsv"* ]]; then',
          '      printf "packages/web-shell/src/App.tsx\\t\\n"',
          '    else',
          '      echo \'[{"filename":"packages/web-shell/src/App.tsx"}]\'',
          '    fi',
          '    exit 0 ;;',
          '  *"--json number,title"*)',
          `    printf '{"headRefOid":"${LIVE_OID}","author":{"login":"%s"}}\\n' "\${STUB_PR_AUTHOR:-wenshao}"; exit 0 ;;`,
          '  *repos/*/pulls/20427*"--jq"*)',
          '    if [ -n "${STUB_LIVE_HEAD_FAIL:-}" ]; then exit 1; fi',
          '    if [ -n "${STUB_LIVE_HEAD_HTML:-}" ]; then echo "<html>502</html>"; exit 0; fi',
          '    jq_filter=""',
          '    while [ "$#" -gt 0 ]; do',
          '      if [ "$1" = "--jq" ]; then jq_filter="$2"; break; fi',
          '      shift',
          '    done',
          '    if [ -n "${STUB_LIVE_HEAD_EMPTY_OBJ:-}" ]; then',
          '      raw_pr="{}"',
          '    elif [ -n "${STUB_LIVE_HEAD_DELETED:-}" ]; then',
          '      raw_pr=\'{"head":{"repo":null}}\'',
          '    else',
          '      raw_pr="$(printf \'{"head":{"repo":{"full_name":"%s","owner":{"login":"%s","type":"%s"}}}}\' "${STUB_LIVE_REPO-wenshao/qwen-code}" "${STUB_LIVE_OWNER-wenshao}" "${STUB_LIVE_TYPE-User}")"',
          '    fi',
          '    jq -c "$jq_filter" <<< "$raw_pr"',
          '    exit $? ;;',
          '  *"api user"*) echo qwen-code-review-bot; exit 0 ;;',
          '  *repos/*/pulls/20427*) echo open; exit 0 ;;',
          '  *"-X PATCH"*) echo "PATCH $all" >> "$CALLS"; exit 0 ;;',
          '  *comments*--method*GET*) cat "$LISTING"; exit 0 ;;',
          '  *issues/*/comments*) echo "POST $all" >> "$CALLS"; exit 0 ;;',
          'esac',
          'exit 0',
        ].join('\n'),
        { mode: 0o755 },
      );

      let n = 0;
      const stage = (script, env = {}, cwd) => {
        const temp = join(dir, `t-${n}`);
        const out = join(dir, `out-${n}`);
        mkdirSync(temp, { recursive: true });
        writeFileSync(out, '');
        n += 1;
        const res = spawnSync('bash', ['-c', script], {
          cwd: cwd ?? temp,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            CALLS: calls,
            LISTING: listing,
            BODY_OUT: bodyOut,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '1',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_STEP_SUMMARY: '/dev/null',
            GITHUB_OUTPUT: out,
            RUNNER_TEMP: temp,
            ...env,
          },
        });
        const outputs = {};
        for (const line of readFileSync(out, 'utf8').split('\n')) {
          const eq = line.indexOf('=');
          if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
        }
        return { status: res.status, stderr: res.stderr, outputs };
      };

      // 1. End-to-end happy path: authorize -> resolve (AUTOMATIC_FORK_ROUND=true)
      const auth = stage(permStep.run, {
        EVENT_NAME: 'pull_request_target',
        PR_ACTION: 'synchronize',
        PR_NUMBER: '20427',
        PR_AUTHOR: 'wenshao',
        PR_SENDER: 'wenshao',
        PR_DRAFT: 'false',
        PR_HEAD_REPO: 'wenshao/qwen-code',
        PR_HEAD_OWNER: 'wenshao',
        PR_HEAD_OWNER_TYPE: 'User',
        IS_PR: 'false',
        ISSUE_NUMBER: '',
        ISSUE_AUTHOR: '',
        COMMENT_USER: '',
        COMMENT_BODY: '',
        TMUX_PR: '',
        VERIFY_ON_PUSH_DISABLED: '',
      });
      expect(auth.status, auth.stderr).toBe(0);
      expect(auth.outputs.verify_lane).toBe('true');
      expect(auth.outputs.verify_trust).toBe('trusted');

      const runResolve = (env = {}) => {
        writeFileSync(calls, '');
        return stage(resolveStep.run, {
          PR_NUMBER: '20427',
          RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
          VERIFY_TRUST: auth.outputs.verify_trust,
          SPONSORED_OID: '',
          AUTOMATIC_FORK_ROUND: 'true',
          REVIEW_OPENAI_API_KEY: 'k',
          REVIEW_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
          OPENAI_MODEL: 'm',
          ...env,
        });
      };

      const ok = runResolve({ STUB_PR_AUTHOR: 'Wenshao' });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.outputs.decision).toBe('run');
      expect(ok.outputs.head_oid).toBe(LIVE_OID);

      // Same-repo / manual rounds skip the extra pulls/N fork ownership read.
      const sameRepo = runResolve({ AUTOMATIC_FORK_ROUND: 'false' });
      expect(sameRepo.status, sameRepo.stderr).toBe(0);
      expect(sameRepo.outputs.decision).toBe('run');
      expect(readFileSync(calls, 'utf8')).not.toContain('pulls/20427 --jq');

      // 2. Transferred to Organization, transferred to another User, or deleted
      //    while queued -> real skip (exit 0, verdict=skipped), silenced by
      //    publish-verify on automatic rounds.
      const work = join(dir, 'pub-work');
      mkdirSync(work, { recursive: true });
      const runPublish = (resolved, result) => {
        writeFileSync(calls, '');
        const r = stage(
          publishStep.run,
          {
            PR_NUMBER: '20427',
            RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
            AUTOMATIC_ROUND: 'true',
            VERIFY_RESULT: result,
            VERDICT: resolved.outputs.verdict ?? '',
            VERIFY_HEAD_OID: resolved.outputs.head_oid ?? '',
            VERIFY_JOB_HEAD_OID: resolved.outputs.head_oid ?? '',
            SKIP_REASON: resolved.outputs.skip_reason ?? '',
            PREPARE_FAILURE_PHASE: '',
            DOWNLOAD_OUTCOME: 'failure',
          },
          work,
        );
        const writes = readFileSync(calls, 'utf8')
          .split('\n')
          .filter((l) => l.startsWith('POST ') || l.startsWith('PATCH '));
        return { ...r, writes };
      };

      for (const [label, env] of [
        ['org transfer', { STUB_LIVE_TYPE: 'Organization' }],
        [
          'user transfer',
          { STUB_LIVE_OWNER: 'other', STUB_LIVE_REPO: 'other/qwen-code' },
        ],
        ['deleted fork (head.repo=null)', { STUB_LIVE_HEAD_DELETED: '1' }],
      ]) {
        const skipped = runResolve(env);
        expect(skipped.status, label).toBe(0);
        expect(skipped.outputs.decision, label).toBe('skip');
        expect(skipped.outputs.verdict, label).toBe('skipped');
        expect(skipped.outputs.head_oid, label).toBeUndefined();
        const pub = runPublish(skipped, 'success');
        expect(pub.status, `publish ${label}`).toBe(0);
        expect(pub.writes, `silent ${label}`).toEqual([]);
      }

      // 3. Unreadable API, empty `{}` proxy body, or corrupt non-JSON response
      //    -> infra error (exit 1, empty verdict) so publish-verify posts the
      //    failure notice instead of silently dropping the round.
      for (const [label, env] of [
        ['API error', { STUB_LIVE_HEAD_FAIL: '1' }],
        ['empty {} proxy response', { STUB_LIVE_HEAD_EMPTY_OBJ: '1' }],
        ['non-JSON HTML', { STUB_LIVE_HEAD_HTML: '1' }],
      ]) {
        const failed = runResolve(env);
        expect(failed.status, label).toBe(1);
        expect(failed.outputs.decision, label).toBe('skip');
        expect(failed.outputs.verdict, label).toBeUndefined();
        const pub = runPublish(failed, 'failure');
        expect(pub.status, `publish ${label}`).toBe(0);
        expect(pub.writes.length, `not silent ${label}`).toBeGreaterThan(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
