/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';
import type { ArgumentsCamelCase, CommandModule } from 'yargs';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  GH_NOT_AUTHENTICATED_MESSAGE,
  isGhAuthError,
} from '../review/lib/gh-auth-error.js';

export const CI_REFUSAL_CODES = [
  'busy',
  'not_git_repo',
  'invalid_config',
  'settings_unreadable',
  'not_prepared',
  'worktree_untrusted',
  'worktree_dirty',
  'no_commits',
  'diff_budget_exceeded',
  'protected_path_touched',
  'test_skip_detected',
  'verification_failed',
  'invalid_revert',
  'superseded',
  'already_green',
  'duplicate_remote_pr',
  'max_open_prs_reached',
  'no_failed_job',
  'rerun_failed',
  'push_failed',
  'pr_create_failed',
  'failed',
] as const;

export type CiRefusalCode = (typeof CI_REFUSAL_CODES)[number];

export type CiRefusalNext =
  | 'retry'
  | 'triage_only'
  | 'reconcile'
  | 'cleanup'
  | 'report';

export function ciNextStep(code: CiRefusalCode): CiRefusalNext {
  switch (code) {
    case 'busy':
    case 'superseded':
      return 'retry';
    case 'diff_budget_exceeded':
    case 'protected_path_touched':
    case 'test_skip_detected':
    case 'verification_failed':
    case 'invalid_revert':
    case 'max_open_prs_reached':
      return 'triage_only';
    case 'already_green':
      return 'reconcile';
    case 'worktree_untrusted':
      return 'cleanup';
    case 'worktree_dirty':
      return 'report';
    default:
      return 'report';
  }
}

export class AutofixCiRefusal extends Error {
  readonly code: CiRefusalCode;
  readonly next: CiRefusalNext;
  readonly reason?: string;

  constructor(
    code: CiRefusalCode,
    message: string,
    next?: CiRefusalNext,
    reason?: string,
  ) {
    super(message);
    this.name = 'AutofixCiRefusal';
    this.code = code;
    this.next = next ?? ciNextStep(code);
    this.reason = reason;
  }
}

/** Keeps the serialized refusal line well inside the tool's stderr tail cap. */
export const MAX_REFUSAL_MESSAGE = 8000;

/* eslint-disable no-control-regex */
const UNSAFE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
/* eslint-enable no-control-regex */

function errorMessage(err: unknown): string {
  const raw = isGhAuthError(err)
    ? GH_NOT_AUTHENTICATED_MESSAGE
    : err instanceof Error
      ? err.message
      : String(err);
  return stripVTControlCharacters(raw).replace(UNSAFE, '');
}

function boundMessage(whole: string): string {
  const collapsed = whole.replace(/\s+/g, ' ').trim();
  let message = collapsed;
  for (
    let half = MAX_REFUSAL_MESSAGE / 2;
    JSON.stringify(message).length > MAX_REFUSAL_MESSAGE && half >= 1;
    half = Math.floor(half / 2)
  ) {
    message = `${collapsed.slice(0, half)} … ${collapsed.slice(-half)}`;
  }
  return message;
}

export interface CiRefusalLine {
  refused: CiRefusalCode;
  next: CiRefusalNext;
  message: string;
}

export function ciRefusalLine(
  err: unknown,
  command?: 'cleanup',
): CiRefusalLine {
  const code: CiRefusalCode =
    err instanceof AutofixCiRefusal ? err.code : 'failed';
  let next: CiRefusalNext =
    err instanceof AutofixCiRefusal ? err.next : ciNextStep(code);
  if (command === 'cleanup' && code === 'worktree_untrusted') {
    next = 'report';
  }
  return { refused: code, next, message: boundMessage(errorMessage(err)) };
}

export function reportCiRefusal(err: unknown, command?: 'cleanup'): void {
  writeStderrLine(JSON.stringify(ciRefusalLine(err, command)));
  process.exitCode = 1;
}

export function withCiRefusalHandler<T>(
  handler: (argv: ArgumentsCamelCase<T>) => void | Promise<void>,
  options?: { command?: 'cleanup' },
): NonNullable<CommandModule<object, T>['handler']> {
  return async (argv) => {
    try {
      await handler(argv);
    } catch (err) {
      if (!(err instanceof AutofixCiRefusal) && err instanceof Error) {
        const frames = (err.stack ?? '')
          .split('\n')
          .filter((line) => /^\s+at /.test(line));
        if (frames.length > 0) writeStderrLine(frames.join('\n'));
      }
      reportCiRefusal(err, options?.command);
    }
  };
}
