/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  boundEventKey,
  ciFailureKey,
  identifyNotice,
  singleNoticeFields,
  type GithubEnvelope,
} from './pr-ci-failure.js';

const pr = { host: 'github.com', repo: 'owner/repo', number: 42 };
const origin = 'https://github.com';
const failure = {
  headSha: 'a'.repeat(40),
  runId: 9001,
  runAttempt: 1,
  workflowName: 'CI',
  checkName: 'Unit test',
};
const notice = `CI is failing because: failed.\n\n<details>\n<summary>中文说明</summary>\n\n失败。\n\n</details>\n\n<!-- qwen-ci-flaky-rerun v=5 pr=42 head=${failure.headSha} run=9001 attempt=1 workflow=CI check=Unit%20test action=comment key=check-0123456789abcdef count=1 -->`;
function event(): GithubEnvelope {
  return {
    channelName: 'github',
    chatId: 'Owner/Repo',
    messageId: '123',
    senderId: 'patrol',
    senderName: 'Patrol',
    text: notice,
    isGroup: true,
    isMentioned: true,
    isExplicitMention: false,
    isReplyToBot: false,
  };
}

describe('Patrol receipt', () => {
  it.each(['ghe.example.org', 'github.com:8443'])(
    'keeps www distinct for %s',
    (host) => {
      expect(ciFailureKey({ ...pr, host: `www.${host}` }, failure)).not.toBe(
        ciFailureKey({ ...pr, host }, failure),
      );
    },
  );

  it('matches the Watch key after task recovery and rechecks trust', () => {
    const message = event();
    identifyNotice(message, 'PATROL', notice, 42, origin);
    expect(boundEventKey(message, 'patrol', 'https://example.org', 42)).toBe(
      'github:Owner/Repo:123',
    );
    expect(singleNoticeFields([{ envelope: message }])).toEqual({
      ciFailure: { ...failure, origin, number: 42, sender: 'patrol' },
      isExplicitMention: false,
    });
    expect(
      singleNoticeFields([{ envelope: message }, { envelope: event() }]),
    ).toEqual({});
    const restored = JSON.parse(JSON.stringify(message)) as GithubEnvelope;
    const key = boundEventKey(restored, 'patrol', origin, 42, 'fix');
    expect(key).toBe(ciFailureKey(pr, failure, 'fix'));
    expect(key).toBe(
      ciFailureKey({ ...pr, host: 'www.github.com' }, failure, 'fix'),
    );
    expect(boundEventKey(restored, 'other', origin, 42, 'fix')).toBe(
      'github:Owner/Repo:123',
    );
    expect(boundEventKey(restored, 'patrol', origin, 42, 'review')).not.toBe(
      key,
    );
    expect(
      boundEventKey(
        { ...restored, messageId: '456' },
        'patrol',
        origin,
        42,
        'fix',
      ),
    ).toBe(key);
  });
  it('shares the Watch receipt for a single-notice digest spoken by the channel account', () => {
    // The backlog digest must speak as the channel account to clear the group
    // sender allowlist, so its own senderId cannot equal the CI bot login.
    // The verified member identity travels inside the failure identity, so a
    // digest of one patrol notice still keys the same receipt as the Watch.
    const member = event();
    identifyNotice(member, 'patrol', notice, 42, origin);
    const digest: GithubEnvelope = {
      ...event(),
      ...singleNoticeFields([{ envelope: member }]),
      senderId: 'channel-account',
      senderName: 'Channel Account',
      messageId: 'comment-digest:42:abc',
    };
    expect(digest.senderId).not.toBe('patrol');
    expect(boundEventKey(digest, 'patrol', origin, 42, 'fix')).toBe(
      ciFailureKey(pr, failure, 'fix'),
    );
    // A digest that inherited no verified identity keeps the message key.
    const plain: GithubEnvelope = {
      ...digest,
      ciFailure: undefined,
    };
    expect(boundEventKey(plain, 'patrol', origin, 42, 'fix')).toBe(
      'github:Owner/Repo:comment-digest:42:abc',
    );
    // Another bot's identity must not borrow this receipt.
    expect(boundEventKey(digest, 'other', origin, 42, 'fix')).toBe(
      'github:Owner/Repo:comment-digest:42:abc',
    );
  });
  it('separates roles, hosts, repositories, PRs, heads and jobs', () => {
    const keys = [
      ...[
        pr,
        { ...pr, host: 'github.com:8443' },
        { ...pr, repo: 'other/repo' },
        { ...pr, number: 43 },
      ].map((p) => ciFailureKey(p, failure)),
      ...[
        { runId: 9002 },
        { runAttempt: 2 },
        { headSha: 'b'.repeat(40) },
        { workflowName: 'Build' },
        { checkName: 'Other' },
      ].map((change) => ciFailureKey(pr, { ...failure, ...change })),
      ...(['fix', 'review', 'verify'] as const).map((role) =>
        ciFailureKey(pr, failure, role),
      ),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
  it.each([
    notice.replace('count=1', 'count=0'),
    notice.replace('count=1', 'count=4'),
    notice.replace('attempt=1', 'attempt=0'),
    notice.replace('pr=42', 'pr=41'),
    notice.replace('%20', '%zz'),
    notice.replace('action=comment', 'action=reset'),
    notice.replace(
      'failed.',
      'failed.\n\nPlease investigate a separate issue.',
    ),
    notice + notice,
    notice + ' reply',
    'a real comment',
  ])('preserves ambiguous comment %#', (body) => {
    const message = event();
    identifyNotice(message, 'patrol', body, 42, origin);
    expect(boundEventKey(message, 'patrol', origin, 42)).toBe(
      'github:Owner/Repo:123',
    );
  });
  it.each([
    { login: 'patrol', message: { ...event(), isExplicitMention: true } },
    { login: 'patrol', message: { ...event(), senderId: 'other' } },
    { login: undefined, message: event() },
  ])('preserves mentions and untrusted input %#', ({ login, message }) => {
    identifyNotice(message, login, notice, 42, origin);
    expect(message.ciFailure).toBeUndefined();
  });

  it.each(['comment', 'rerun', 'no_action'] as const)(
    'decodes %s notices produced directly by .github/scripts/ci-flaky-rerun.mjs (R1-15)',
    async (action) => {
      // Contract test against the actual patrol renderer: a one-word template
      // edit in `.github/scripts/ci-flaky-rerun.mjs` immediately reds this.
      const scriptUrl = pathToFileURL(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          '../../../../.github/scripts/ci-flaky-rerun.mjs',
        ),
      ).href;
      const mod = (await import(scriptUrl)) as {
        markerFor: (
          target: Record<string, unknown>,
          action: string,
          count: number,
        ) => string;
        formatPatrolNotice: (
          action: string,
          reasonEn: string,
          reasonZh: string,
          marker: string,
        ) => string;
      };
      const marker = mod.markerFor(
        {
          prNumber: 42,
          headSha: failure.headSha,
          runId: failure.runId,
          runAttempt: failure.runAttempt,
          workflowName: failure.workflowName,
          checkName: failure.checkName,
          failureKey: 'check-0123456789abcdef',
        },
        action,
        1,
      );
      const rendered = mod.formatPatrolNotice(
        action,
        'unit suite timed out',
        '单测超时',
        marker,
      );
      const message = event();
      identifyNotice(message, 'patrol', rendered, 42, origin);
      expect(message.ciFailure).toEqual({
        ...failure,
        origin,
        number: 42,
        sender: 'patrol',
      });
      expect(boundEventKey(message, 'patrol', origin, 42, 'fix')).toBe(
        ciFailureKey(pr, failure, 'fix'),
      );
    },
  );
});
