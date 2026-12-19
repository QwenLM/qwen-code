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
} from '../review/lib/gh.js';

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
      return 'retry';
    case 'diff_budget_exceeded':
    case 'protected_path_touched':
    case 'test_skip_detected':
    case 'max_open_prs_reached':
      return 'triage_only';
    case 'already_green':
      return 'reconcile';
    case 'worktree_dirty':
    case 'worktree_untrusted':
      return 'cleanup';
    default:
      return 'report';
  }
}

export class AutofixCiRefusal extends Error {
  readonly code: CiRefusalCode;
  readonly next: CiRefusalNext;

  constructor(code: CiRefusalCode, message: string, next?: CiRefusalNext) {
    super(message);
    this.name = 'AutofixCiRefusal';
    this.code = code;
    this.next = next ?? ciNextStep(code);
  }
}

function errorMessage(err: unknown): string {
  if (isGhAuthError(err)) return GH_NOT_AUTHENTICATED_MESSAGE;
  if (err instanceof Error) return err.message;
  return String(err);
}

export function reportCiRefusal(err: unknown): never {
  const code: CiRefusalCode =
    err instanceof AutofixCiRefusal ? err.code : 'failed';
  const next: CiRefusalNext =
    err instanceof AutofixCiRefusal ? err.next : ciNextStep(code);
  const message = stripVTControlCharacters(errorMessage(err))
    .replace(/\s+/g, ' ')
    .trim();
  writeStderrLine(JSON.stringify({ refused: code, next, message }));
  process.exit(1);
}

export function withCiRefusalHandler<T>(
  handler: (argv: ArgumentsCamelCase<T>) => void | Promise<void>,
): NonNullable<CommandModule<object, T>['handler']> {
  return async (argv) => {
    try {
      await handler(argv);
    } catch (err) {
      reportCiRefusal(err);
    }
  };
}
