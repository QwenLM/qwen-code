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

const releaseStepScriptAbsolutePath = join(
  process.cwd(),
  '.github/scripts/run-release-step.sh',
);

const timelinePage = (sources, hasPreviousPage = false) => ({
  data: {
    repository: {
      issue: {
        timelineItems: {
          pageInfo: { hasPreviousPage },
          nodes: sources.map((source) =>
            source === null
              ? null
              : { __typename: 'CrossReferencedEvent', source },
          ),
        },
      },
    },
  },
});

const linkedPr = (number, state) => ({
  __typename: 'PullRequest',
  number,
  state,
  url: `https://github.example/QwenLM/qwen-code/pull/${number}`,
});

describe('release workflow reconcile-failure', () => {
  it.skipIf(process.platform === 'win32')(
    'closes assigned and merged-PR-linked issues while commenting on opt-out and open-PR skips',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'release-reconcile-'));
      const bin = join(directory, 'bin');
      const ghLog = join(directory, 'gh-calls');
      const commentsDir = join(directory, 'comments');
      const graphqlDir = join(directory, 'graphql');
      const issues = join(directory, 'issues.json');
      mkdirSync(bin);
      mkdirSync(commentsDir);
      mkdirSync(graphqlDir);
      const writeGraphql = (number, payload) => {
        writeFileSync(
          join(graphqlDir, `${number}.json`),
          typeof payload === 'string' ? payload : JSON.stringify(payload),
        );
      };
      writeFileSync(
        issues,
        JSON.stringify([
          {
            number: 15672,
            url: 'https://github.example/QwenLM/qwen-code/issues/15672',
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            assignees: [{ login: 'maintainer' }],
            title: 'Release Failed for v1.2.3 on 2026-10-26',
          },
          {
            number: 15673,
            url: 'https://github.example/QwenLM/qwen-code/issues/15673',
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-10-27',
          },
          {
            number: 15674,
            url: 'https://github.example/QwenLM/qwen-code/issues/15674',
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-10-28',
          },
          {
            number: 15675,
            url: 'https://github.example/QwenLM/qwen-code/issues/15675',
            labels: [{ name: 'status/need-information' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-10-29',
          },
          {
            number: 15676,
            url: 'https://github.example/QwenLM/qwen-code/issues/15676',
            labels: [{ name: 'status/need-retesting' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-10-30',
          },
          {
            number: 15677,
            url: 'https://github.example/QwenLM/qwen-code/issues/15677',
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-10-31',
          },
          {
            number: 15678,
            url: 'https://github.example/QwenLM/qwen-code/issues/15678',
            labels: [{ name: 'autofix/in-progress' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-11-01',
          },
          {
            number: 15679,
            url: 'https://github.example/QwenLM/qwen-code/issues/15679',
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-11-02',
          },
          {
            number: 15680,
            url: 'https://github.example/QwenLM/qwen-code/issues/15680',
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-11-03',
          },
          {
            number: 15681,
            url: 'https://github.example/QwenLM/qwen-code/issues/15681',
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-11-04',
          },
        ]),
      );
      writeGraphql(15672, timelinePage([]));
      writeGraphql(15673, timelinePage([]));
      writeGraphql(15674, timelinePage([]));
      writeGraphql(15677, timelinePage([linkedPr(400, 'OPEN')]));
      writeGraphql(
        15679,
        timelinePage([linkedPr(401, 'MERGED'), linkedPr(402, 'CLOSED')]),
      );
      writeGraphql(
        15680,
        timelinePage([linkedPr(403, 'MERGED'), linkedPr(404, 'OPEN')]),
      );
      // Issue cross-references carry no PR state and must not hold the
      // reconciliation open; #19429's own timeline mixes both source kinds.
      writeGraphql(15681, timelinePage([{ __typename: 'Issue', number: 700 }]));
      writeFileSync(
        join(bin, 'gh'),
        '#!/bin/sh\n' +
          'printf "%s\\n" "$*" >> "$GH_CALL_LOG"\n' +
          'if [ "$1" = issue ] && [ "$2" = list ]; then\n' +
          '  cat "$GH_ISSUES"\n' +
          '  exit 0\n' +
          'fi\n' +
          'if [ "$1" = api ] && [ "$2" = graphql ]; then\n' +
          '  issue_num=""\n' +
          '  for arg in "$@"; do\n' +
          '    case "$arg" in\n' +
          '      number=*) issue_num="${arg#number=}" ;;\n' +
          '    esac\n' +
          '  done\n' +
          '  if [ -f "$GH_GRAPHQL_DIR/$issue_num.fail" ]; then\n' +
          '    exit 1\n' +
          '  fi\n' +
          '  cat "$GH_GRAPHQL_DIR/$issue_num.json"\n' +
          '  exit 0\n' +
          'fi\n' +
          'if [ "$1" = issue ] && [ "$2" = comment ]; then\n' +
          '  issue_num="$3"\n' +
          '  body_file=""\n' +
          '  prev=""\n' +
          '  for arg in "$@"; do\n' +
          '    if [ "$prev" = "--body-file" ]; then body_file="$arg"; fi\n' +
          '    prev="$arg"\n' +
          '  done\n' +
          '  if [ -n "$body_file" ] && [ -f "$body_file" ]; then\n' +
          '    cp "$body_file" "$GH_COMMENTS_DIR/$issue_num.txt"\n' +
          '  fi\n' +
          '  exit 0\n' +
          'fi\n' +
          'if [ "$1" = issue ] && [ "$2" = close ] && [ "$3" = 15673 ]; then\n' +
          '  exit 1\n' +
          'fi\n' +
          'if [ "$1" = issue ] && [ "$2" = edit ]; then\n' +
          '  case "$*" in\n' +
          '    *autofix/approved*) exit 1 ;;\n' +
          '  esac\n' +
          'fi\n' +
          'exit 0\n',
        { mode: 0o755 },
      );
      try {
        const environment = {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_CALL_LOG: ghLog,
          GH_COMMENTS_DIR: commentsDir,
          GH_GRAPHQL_DIR: graphqlDir,
          GH_ISSUES: issues,
          GH_REPO: 'QwenLM/qwen-code',
          RELEASE_TAG: 'v1.2.3',
          DETAILS_URL: 'https://github.example/run/1',
          RUN_ATTEMPT: '2',
        };
        const result = spawnSync(
          'bash',
          [releaseStepScriptAbsolutePath, 'reconcile-failure'],
          { cwd: directory, encoding: 'utf8', env: environment },
        );
        expect(result.status, result.stderr).toBe(0);
        const calls = readFileSync(ghLog, 'utf8');
        expect(calls).not.toContain('-linked:pr');
        expect(calls).not.toContain('issue create');
        expect(calls).toContain('owner=QwenLM');
        expect(calls).toContain('name=qwen-code');

        // Assigned issue (#15672), unadopted issues (#15673, #15674),
        // merged/closed-PR-only issue (#15679) and issue-cross-reference-only
        // issue (#15681) are closed.
        for (const closed of [15672, 15673, 15674, 15679, 15681]) {
          expect(calls).toContain(`issue comment ${closed}`);
          expect(calls).toContain(
            `issue close ${closed} --repo QwenLM/qwen-code --reason not planned`,
          );
          const body = readFileSync(join(commentsDir, `${closed}.txt`), 'utf8');
          expect(body).toContain('Closing as not planned.');
          expect(body).toContain('Release tag: v1.2.3');
          expect(body).toContain(
            'Run: https://github.example/run/1 (attempt 2)',
          );
        }
        // One absent label must not abort the remaining removals or the close.
        expect(calls).toContain('--remove-label status/ready-for-agent');
        expect(calls).toContain('--remove-label autofix/in-progress');

        // Opt-out labeled issues are left open and receive a skip comment.
        for (const [number, label] of [
          [15675, 'status/need-information'],
          [15676, 'status/need-retesting'],
          [15678, 'autofix/in-progress'],
        ]) {
          expect(calls).not.toContain(`issue edit ${number}`);
          expect(calls).not.toContain(`issue close ${number}`);
          expect(calls).not.toContain(`number=${number}`);
          const body = readFileSync(join(commentsDir, `${number}.txt`), 'utf8');
          expect(body).toContain('Release tag: v1.2.3');
          expect(body).toContain(
            'Run: https://github.example/run/1 (attempt 2)',
          );
          expect(body).toContain(label);
        }

        // Open-PR-linked issues (including mixed OPEN + MERGED) are left open
        // and receive a skip comment naming the open PR URL(s).
        for (const [number, openPrUrl] of [
          [15677, 'https://github.example/QwenLM/qwen-code/pull/400'],
          [15680, 'https://github.example/QwenLM/qwen-code/pull/404'],
        ]) {
          expect(calls).not.toContain(`issue edit ${number}`);
          expect(calls).not.toContain(`issue close ${number}`);
          const body = readFileSync(join(commentsDir, `${number}.txt`), 'utf8');
          expect(body).toContain('Release tag: v1.2.3');
          expect(body).toContain(
            'Run: https://github.example/run/1 (attempt 2)',
          );
          expect(body).toContain(openPrUrl);
        }
        expect(
          readFileSync(join(commentsDir, '15680.txt'), 'utf8'),
        ).not.toContain('pull/403');
        expect(result.stdout).toContain(
          'https://github.example/QwenLM/qwen-code/issues/15677 has open linked pull request(s)',
        );

        // When only an open-PR-linked issue exists, stdout does not claim
        // there is nothing to reconcile.
        writeFileSync(
          issues,
          JSON.stringify([
            {
              number: 15677,
              url: 'https://github.example/QwenLM/qwen-code/issues/15677',
              labels: [{ name: 'type/bug' }],
              author: { login: 'app/github-actions' },
              title: 'Release Failed for v1.2.3 on 2026-10-31',
            },
          ]),
        );
        writeFileSync(ghLog, '');
        const linkedOnly = spawnSync(
          'bash',
          [releaseStepScriptAbsolutePath, 'reconcile-failure'],
          { cwd: directory, encoding: 'utf8', env: environment },
        );
        expect(linkedOnly.status, linkedOnly.stderr).toBe(0);
        expect(linkedOnly.stdout).toContain(
          'https://github.example/QwenLM/qwen-code/issues/15677',
        );
        expect(linkedOnly.stdout).not.toContain('nothing to reconcile');
        const linkedCalls = readFileSync(ghLog, 'utf8');
        expect(linkedCalls).toContain('issue comment 15677');
        expect(linkedCalls).not.toContain('issue close 15677');

        // When no matching workflow-owned issues are open, emit the empty notice.
        writeFileSync(issues, '[]');
        writeFileSync(ghLog, '');
        const emptyResult = spawnSync(
          'bash',
          [releaseStepScriptAbsolutePath, 'reconcile-failure'],
          { cwd: directory, encoding: 'utf8', env: environment },
        );
        expect(emptyResult.status, emptyResult.stderr).toBe(0);
        expect(emptyResult.stdout).toContain(
          'No workflow-owned release-failure issue is open for v1.2.3; nothing to reconcile.',
        );
        expect(readFileSync(ghLog, 'utf8')).not.toContain('api graphql');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed and comments when linked-PR lookup fails or is incomplete',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'release-reconcile-fail-'));
      const bin = join(directory, 'bin');
      const ghLog = join(directory, 'gh-calls');
      const commentsDir = join(directory, 'comments');
      const graphqlDir = join(directory, 'graphql');
      const issues = join(directory, 'issues.json');
      mkdirSync(bin);
      mkdirSync(commentsDir);
      mkdirSync(graphqlDir);
      const failureCases = [
        { number: 16001, failExit: true },
        {
          number: 16002,
          payload: {
            errors: [{ message: 'Resource not accessible by integration' }],
            data: { repository: { issue: null } },
          },
        },
        {
          number: 16003,
          payload: { data: { repository: { issue: null } } },
        },
        { number: 16004, payload: timelinePage([null]) },
        {
          number: 16005,
          payload: timelinePage([linkedPr(501, 'MERGED')], true),
        },
        { number: 16006, raw: 'not-valid-json' },
        // An unrecognized state must not be read as "not open".
        { number: 16007, payload: timelinePage([linkedPr(502, 'UNSTABLE')]) },
        // A source whose discriminator is missing or unrecognized is invisible
        // to the PR-state filters, so it must not be read as "no open PR".
        { number: 16008, payload: timelinePage([{ number: 601 }]) },
        {
          number: 16009,
          payload: timelinePage([{ __typename: 'Discussion', number: 602 }]),
        },
        // Partial data alongside errors[] is not trustworthy either.
        {
          number: 16010,
          payload: {
            errors: [{ message: 'Something went wrong' }],
            ...timelinePage([linkedPr(603, 'MERGED')]),
          },
        },
      ];
      writeFileSync(
        issues,
        JSON.stringify(
          failureCases.map(({ number }) => ({
            number,
            url: `https://github.example/QwenLM/qwen-code/issues/${number}`,
            labels: [{ name: 'type/bug' }],
            author: { login: 'app/github-actions' },
            title: 'Release Failed for v1.2.3 on 2026-11-01',
          })),
        ),
      );
      for (const item of failureCases) {
        if (item.failExit) {
          writeFileSync(join(graphqlDir, `${item.number}.fail`), '1');
        } else {
          writeFileSync(
            join(graphqlDir, `${item.number}.json`),
            item.raw ?? JSON.stringify(item.payload),
          );
        }
      }
      writeFileSync(
        join(bin, 'gh'),
        '#!/bin/sh\n' +
          'printf "%s\\n" "$*" >> "$GH_CALL_LOG"\n' +
          'if [ "$1" = issue ] && [ "$2" = list ]; then\n' +
          '  cat "$GH_ISSUES"\n' +
          '  exit 0\n' +
          'fi\n' +
          'if [ "$1" = api ] && [ "$2" = graphql ]; then\n' +
          '  issue_num=""\n' +
          '  for arg in "$@"; do\n' +
          '    case "$arg" in\n' +
          '      number=*) issue_num="${arg#number=}" ;;\n' +
          '    esac\n' +
          '  done\n' +
          '  if [ -f "$GH_GRAPHQL_DIR/$issue_num.fail" ]; then\n' +
          '    exit 1\n' +
          '  fi\n' +
          '  cat "$GH_GRAPHQL_DIR/$issue_num.json"\n' +
          '  exit 0\n' +
          'fi\n' +
          'if [ "$1" = issue ] && [ "$2" = comment ]; then\n' +
          '  issue_num="$3"\n' +
          '  body_file=""\n' +
          '  prev=""\n' +
          '  for arg in "$@"; do\n' +
          '    if [ "$prev" = "--body-file" ]; then body_file="$arg"; fi\n' +
          '    prev="$arg"\n' +
          '  done\n' +
          '  if [ -n "$body_file" ] && [ -f "$body_file" ]; then\n' +
          '    cp "$body_file" "$GH_COMMENTS_DIR/$issue_num.txt"\n' +
          '  fi\n' +
          '  exit 0\n' +
          'fi\n' +
          'exit 0\n',
        { mode: 0o755 },
      );
      try {
        const result = spawnSync(
          'bash',
          [releaseStepScriptAbsolutePath, 'reconcile-failure'],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              GH_CALL_LOG: ghLog,
              GH_COMMENTS_DIR: commentsDir,
              GH_GRAPHQL_DIR: graphqlDir,
              GH_ISSUES: issues,
              GH_REPO: 'QwenLM/qwen-code',
              RELEASE_TAG: 'v1.2.3',
              DETAILS_URL: 'https://github.example/run/1',
              RUN_ATTEMPT: '2',
            },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        const calls = readFileSync(ghLog, 'utf8');
        for (const { number } of failureCases) {
          expect(result.stdout).toContain(
            `::warning::Could not verify linked pull requests for https://github.example/QwenLM/qwen-code/issues/${number}`,
          );
          expect(calls).toContain(`issue comment ${number}`);
          expect(calls).not.toContain(`issue edit ${number}`);
          expect(calls).not.toContain(`issue close ${number}`);
          const body = readFileSync(join(commentsDir, `${number}.txt`), 'utf8');
          expect(body).toContain('Release tag: v1.2.3');
          expect(body).toContain(
            'Run: https://github.example/run/1 (attempt 2)',
          );
          expect(body).toContain(
            'linked pull request status could not be verified',
          );
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
