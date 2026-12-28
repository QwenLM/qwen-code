/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Envelope, PrBindingRole } from '@qwen-code/channel-base';

export interface PrCiFailure {
  headSha: string;
  runId: number;
  runAttempt: number;
  workflowName: string;
  checkName: string;
}

export function isPrCiFailure(value: unknown): value is PrCiFailure {
  if (!value || typeof value !== 'object') return false;
  const { headSha, runId, runAttempt, workflowName, checkName } =
    value as PrCiFailure;
  return (
    typeof headSha === 'string' &&
    /^[a-f0-9]{40}$/i.test(headSha) &&
    Number.isSafeInteger(runId) &&
    runId > 0 &&
    Number.isSafeInteger(runAttempt) &&
    runAttempt > 0 &&
    typeof workflowName === 'string' &&
    workflowName.length <= 1024 &&
    workflowName.trim().length > 0 &&
    typeof checkName === 'string' &&
    checkName.length <= 1024 &&
    checkName.trim().length > 0
  );
}

function patrolFailure(body: string, number: number): PrCiFailure | undefined {
  const marker = '<!-- qwen-ci-flaky-rerun';
  const start = body.indexOf(marker);
  const end = '\n\n</details>\n\n';
  if (start < 0 || !body.endsWith(end, start)) return;
  const match =
    /^<!-- qwen-ci-flaky-rerun v=5 pr=([1-9]\d*) head=([a-f0-9]{40}) run=([1-9]\d*) attempt=([1-9]\d*) workflow=(\S+) check=(\S+) action=(comment|rerun|no_action) key=check-[a-f0-9]{16} count=[1-3] -->$/.exec(
      body.slice(start),
    );
  if (!match || match[1] !== String(number)) return;
  const [en, zh, extra] = body
    .slice(0, start - end.length)
    .split('\n\n<details>\n<summary>中文说明</summary>\n\n');
  if (!zh || extra !== undefined) return;
  const lines = (text: string) => /^[^<>\r\n]+$/.test(text);
  if (match[7] === 'comment') {
    if (!en.startsWith('CI is failing because: ') || !lines(en) || !lines(zh))
      return;
  } else {
    const rerun = match[7] === 'rerun';
    const suffix = rerun
      ? '\n\nFailed jobs were re-run on the same commit. No Update Branch is needed — if the rerun passes, the failure was a flake.'
      : '\n\nNo automatic action was taken. Inspect the failed job before rerunning or updating the branch.';
    const zhSuffix = rerun
      ? '\n\n已在同一 commit 上重跑失败的 job，无需 Update Branch；重跑通过即为 flake。'
      : '\n\n未采取自动动作。请先人工查看失败 job，再决定重跑或更新分支。';
    if (
      !en.startsWith(
        rerun
          ? 'CI Failure Patrol: this failure looks transient, not a PR regression: '
          : 'CI Failure Patrol: this failure could not be confidently classified: ',
      ) ||
      !zh.startsWith(
        rerun
          ? 'CI 失败巡逻：此失败疑似瞬时问题，而非 PR 引入的回归：'
          : 'CI 失败巡逻：无法确信归类此失败：',
      ) ||
      !en.endsWith(suffix) ||
      !zh.endsWith(zhSuffix) ||
      !lines(en.slice(0, -suffix.length)) ||
      !lines(zh.slice(0, -zhSuffix.length))
    )
      return;
  }
  try {
    const failure = {
      headSha: match[2],
      runId: Number(match[3]),
      runAttempt: Number(match[4]),
      workflowName: decodeURIComponent(match[5]),
      checkName: decodeURIComponent(match[6]),
    };
    return isPrCiFailure(failure) ? failure : undefined;
  } catch {
    return undefined;
  }
}

export function ciFailureKey(
  pr: { host: string; repo: string; number: number },
  failure: PrCiFailure,
  role?: PrBindingRole,
): string {
  const host = pr.host.toLowerCase();
  const identity = JSON.stringify([
    host === 'www.github.com' ? 'github.com' : host,
    pr.repo.toLowerCase(),
    pr.number,
    failure.headSha.toLowerCase(),
    failure.runId,
    failure.runAttempt,
    failure.workflowName,
    failure.checkName,
    role ?? 'untyped',
  ]);
  return `pr-ci:${createHash('sha256').update(identity).digest('hex')}`;
}

export type GithubEnvelope = Envelope & {
  /**
   * `sender` is the member login `identifyNotice` verified against the trusted
   * CI bot. It lives inside the identity so it survives `singleNoticeFields`:
   * a digest speaks as the channel account to clear the sender allowlist, and
   * must still key the same receipt as the Watch for the notice it carries.
   */
  ciFailure?: PrCiFailure & { origin: string; number: number; sender: string };
};

export type GithubNoticeInput = Pick<
  GithubEnvelope,
  'senderId' | 'isExplicitMention' | 'inputSource' | 'ciFailure'
>;

function trusted(envelope: GithubNoticeInput, login: unknown): boolean {
  return (
    typeof login === 'string' &&
    !!login &&
    login.toLowerCase() === envelope.senderId &&
    envelope.isExplicitMention === false
  );
}

export function validateTrustedCiBotLogin(
  value: unknown,
  channelName: string,
): string | undefined {
  return value !== undefined && typeof value !== 'string'
    ? `[Channel:${channelName}] trustedCiBotLogin must be a string.`
    : undefined;
}

export function identifyNotice(
  envelope: GithubNoticeInput,
  login: unknown,
  body: string,
  number: number,
  origin: string,
): void {
  if (!trusted(envelope, login)) return;
  const failure = patrolFailure(body, number);
  if (failure) {
    envelope.inputSource = 'automated';
    envelope.ciFailure = {
      ...failure,
      origin,
      number,
      sender: envelope.senderId,
    };
  }
}

export function singleNoticeFields(batch: Array<{ envelope: GithubEnvelope }>) {
  const ciFailure = batch.length === 1 && batch[0].envelope.ciFailure;
  return ciFailure ? { ciFailure, isExplicitMention: false } : {};
}

export function boundEventKey(
  envelope: GithubEnvelope,
  login: unknown,
  origin: string,
  number: number,
  role?: PrBindingRole,
): string {
  const failure = envelope.ciFailure;
  if (
    typeof login === 'string' &&
    !!login &&
    envelope.isExplicitMention === false &&
    isPrCiFailure(failure) &&
    failure.sender === login.toLowerCase() &&
    failure.origin === origin &&
    failure.number === number
  ) {
    return ciFailureKey(
      { host: new URL(origin).host, repo: envelope.chatId, number },
      failure,
      role,
    );
  }
  // Retries can recreate the task, so key the event rather than the task ID.
  const raw = `github:${envelope.chatId}:${envelope.messageId ?? ''}`;
  return raw.length <= 200
    ? raw
    : `github:h:${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}
