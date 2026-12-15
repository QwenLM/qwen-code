/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  extractHttpStatus,
  getWorktreeGitLockedError,
  isRecord,
  isRecoverableAcpCapacityError,
  isAcpChildCapacityError,
  isSessionLimitExceededError,
  isSystemOverloadedError,
  isWorktreeRestoreIntegrityError,
} from './httpErrors';

describe('worktree restore integrity errors', () => {
  it.each([
    'worktree_sidecar_invalid',
    'worktree_workspace_unavailable',
    'worktree_workspace_mismatch',
    'worktree_checkout_unavailable',
    'worktree_path_invalid',
    'worktree_marker_invalid',
    'worktree_marker_missing',
    'worktree_active_session_conflict',
    'worktree_relocation_rejected',
  ])('recognizes %s as a non-retryable restore error', (code) => {
    expect(
      isWorktreeRestoreIntegrityError(
        new DaemonHttpError(409, { code }, 'conflict'),
      ),
    ).toBe(true);
    expect(
      isWorktreeRestoreIntegrityError(
        new DaemonHttpError(500, { code }, 'error'),
      ),
    ).toBe(false);
  });
  it('does not classify unrelated conflicts', () => {
    expect(
      isWorktreeRestoreIntegrityError(
        new DaemonHttpError(409, { code: 'restore_in_progress' }, 'busy'),
      ),
    ).toBe(false);
  });
});

describe('child capacity classification', () => {
  const code = 'acp_child_capacity_exhausted';
  it.each([
    { code },
    { data: { errorKind: code } },
    { data: { code } },
    { code: 'standalone_creation_rolled_back', capacity: { code } },
    { data: { code: 'standalone_creation_rolled_back', capacity: { code } } },
  ])('recognizes a capacity cause in %j', (body) => {
    expect(
      isAcpChildCapacityError(new DaemonHttpError(503, body, 'capacity')),
    ).toBe(true);
  });
  it.each([
    { code: 'daemon_draining' },
    { code: 'standalone_creation_rolled_back' },
    undefined,
    null,
    [],
  ])('does not classify unrelated 503s (%j)', (body) => {
    expect(isAcpChildCapacityError(new DaemonHttpError(503, body, code))).toBe(
      false,
    );
  });
});

describe('session limit classification', () => {
  it.each([
    { code: 'session_limit_exceeded' },
    { data: { errorKind: 'session_limit_exceeded' } },
    { data: { code: 'session_limit_exceeded' } },
  ])('recognizes a session limit in %j', (body) => {
    expect(
      isSessionLimitExceededError(new DaemonHttpError(503, body, 'limit')),
    ).toBe(true);
  });

  it.each([
    { code: 'acp_child_capacity_exhausted' },
    { code: 'daemon_draining' },
    undefined,
    null,
    [],
  ])('does not classify unrelated 503s (%j)', (body) => {
    expect(
      isSessionLimitExceededError(new DaemonHttpError(503, body, 'x')),
    ).toBe(false);
  });
});

describe('httpErrors', () => {
  it('extracts status from DaemonHttpError', () => {
    expect(
      extractHttpStatus(
        new DaemonHttpError(429, undefined, 'Too many requests'),
      ),
    ).toBe(429);
  });

  it('extracts duck-typed numeric status values', () => {
    expect(extractHttpStatus({ status: 500 })).toBe(500);
  });

  it('ignores non-numeric status values and non-record inputs', () => {
    expect(extractHttpStatus({ status: '500' })).toBeUndefined();
    expect(extractHttpStatus(null)).toBeUndefined();
  });

  it('recognizes records without treating arrays or null as records', () => {
    expect(isRecord({ status: 500 })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });
});

it('only resumes a standalone creation after confirmed rollback', () => {
  const capacity = { code: 'acp_child_capacity_exhausted' };
  for (const code of [
    'standalone_creation_outcome_unknown',
    'standalone_creation_rollback_failed',
  ]) {
    expect(
      isRecoverableAcpCapacityError(
        new DaemonHttpError(503, { code, capacity, retryable: true }, code),
      ),
    ).toBe(false);
  }
  expect(
    isRecoverableAcpCapacityError(
      new DaemonHttpError(
        503,
        { code: 'standalone_creation_rolled_back', capacity, retryable: true },
        'capacity',
      ),
    ),
  ).toBe(true);
  expect(
    isRecoverableAcpCapacityError(
      new DaemonHttpError(
        503,
        { data: { errorKind: capacity.code } },
        'capacity',
      ),
    ),
  ).toBe(true);
});

describe('system overload classification', () => {
  it.each([
    { code: 'system_overloaded' },
    { data: { errorKind: 'system_overloaded' } },
    { data: { code: 'system_overloaded' } },
  ])('recognizes an overload refusal in %j', (body) => {
    expect(
      isSystemOverloadedError(new DaemonHttpError(503, body, 'load')),
    ).toBe(true);
  });
  it.each([{ code: 'daemon_draining' }, undefined, null, []])(
    'does not classify unrelated 503s (%j)',
    (body) => {
      expect(isSystemOverloadedError(new DaemonHttpError(503, body, 'x'))).toBe(
        false,
      );
    },
  );
});

describe('getWorktreeGitLockedError', () => {
  it('parses 409 worktree_git_locked responses for stale and live locks', () => {
    expect(
      getWorktreeGitLockedError(
        new DaemonHttpError(
          409,
          {
            code: 'worktree_git_locked',
            stale: true,
            lockPath: '.git/index.lock',
            ageMs: 900_000,
          },
          'locked',
        ),
      ),
    ).toEqual({
      stale: true,
      lockPath: '.git/index.lock',
      ageMs: 900_000,
    });

    expect(
      getWorktreeGitLockedError(
        new DaemonHttpError(
          409,
          { code: 'worktree_git_locked', stale: false },
          'locked',
        ),
      ),
    ).toEqual({
      stale: false,
      lockPath: '.git/index.lock',
    });
  });

  it('ignores non-409 status or other error codes', () => {
    expect(
      getWorktreeGitLockedError(
        new DaemonHttpError(500, { code: 'worktree_git_locked' }, '500'),
      ),
    ).toBeUndefined();
    expect(
      getWorktreeGitLockedError(
        new DaemonHttpError(409, { code: 'worktree_merge_in_progress' }, '409'),
      ),
    ).toBeUndefined();
    expect(getWorktreeGitLockedError(new Error('other'))).toBeUndefined();
  });
});
