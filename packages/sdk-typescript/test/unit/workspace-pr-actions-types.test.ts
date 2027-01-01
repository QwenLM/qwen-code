/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrMergeResult,
  DaemonSessionPrUpdateBranchResult,
} from '../../src/daemon/workspace-pr-actions-types.js';
import * as workspacePrActionsTypes from '../../src/daemon/workspace-pr-actions-types.js';
import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  WORKSPACE_GITHUB_PR_LABELS_MAX,
  WORKSPACE_GITHUB_PR_LABEL_NAME_MAX,
  WORKSPACE_GITHUB_PR_RERUN_MAX,
  isDaemonWorkspacePrLabelsResult,
  isDaemonWorkspacePrRerunResult,
  isDaemonWorkspacePrReviewResult,
  isDaemonWorkspacePrStateResult,
} from '../../src/daemon/workspace-pr-actions-types.js';

describe('workspace-pr-actions-types', () => {
  it('exports the workspace PR actions capability name', () => {
    expect(WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY).toBe(
      'workspace_github_pr_actions',
    );
    expect(
      'WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY' in workspacePrActionsTypes,
    ).toBe(false);
  });

  it('re-exports session merge and update result types compatibly', () => {
    const mergeResult: DaemonSessionPrMergeResult = {
      merged: true,
      method: 'squash',
      message: 'Merged.',
    };
    const updateResult: DaemonSessionPrUpdateBranchResult = {
      updated: true,
      message: 'Updating pull request branch.',
    };
    expect(mergeResult.merged).toBe(true);
    expect(updateResult.updated).toBe(true);
  });

  describe('isDaemonWorkspacePrReviewResult', () => {
    it('accepts valid review responses with optional fields', () => {
      expect(
        isDaemonWorkspacePrReviewResult({ reviewed: true, state: 'APPROVED' }),
      ).toBe(true);
      expect(
        isDaemonWorkspacePrReviewResult({
          reviewed: true,
          reviewId: '987',
          state: 'CHANGES_REQUESTED',
          commitSha: 'a'.repeat(40),
          htmlUrl: 'https://github.com/o/r/pull/1#pullrequestreview-987',
        }),
      ).toBe(true);
    });

    it('rejects malformed review responses', () => {
      expect(isDaemonWorkspacePrReviewResult(null)).toBe(false);
      expect(
        isDaemonWorkspacePrReviewResult({ reviewed: false, state: 'APPROVED' }),
      ).toBe(false);
      expect(isDaemonWorkspacePrReviewResult({ reviewed: true })).toBe(false);
      expect(
        isDaemonWorkspacePrReviewResult({
          reviewed: true,
          state: 'bad\nstate',
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrReviewResult({
          reviewed: true,
          state: 'APPROVED',
          reviewId: 'PRR_kwDO123',
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrReviewResult({
          reviewed: true,
          state: 'APPROVED',
          commitSha: 'short',
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrReviewResult({
          reviewed: true,
          state: 'APPROVED',
          htmlUrl: 'javascript:alert(1)',
        }),
      ).toBe(false);
    });
  });

  describe('isDaemonWorkspacePrStateResult', () => {
    it('accepts all state actions and lifecycle values', () => {
      for (const action of ['close', 'reopen', 'ready', 'draft'] as const) {
        for (const state of ['open', 'draft', 'closed', 'merged'] as const) {
          expect(
            isDaemonWorkspacePrStateResult({
              action,
              state,
              isDraft: state === 'draft',
            }),
          ).toBe(true);
        }
      }
    });

    it('rejects unknown actions, states, and non-boolean draft flags', () => {
      expect(
        isDaemonWorkspacePrStateResult({
          action: 'archive',
          state: 'open',
          isDraft: false,
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrStateResult({
          action: 'close',
          state: 'deleted',
          isDraft: false,
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrStateResult({
          action: 'close',
          state: 'closed',
          isDraft: 'false',
        }),
      ).toBe(false);
      expect(isDaemonWorkspacePrStateResult([])).toBe(false);
    });
  });

  describe('isDaemonWorkspacePrLabelsResult', () => {
    it('accepts added, removed, and current label lists', () => {
      expect(
        isDaemonWorkspacePrLabelsResult({
          added: ['Bug'],
          removed: ['good first issue'],
          currentLabels: ['Bug', 'docs'],
        }),
      ).toBe(true);
      expect(
        isDaemonWorkspacePrLabelsResult({ added: [], removed: ['docs'] }),
      ).toBe(true);
    });

    it('rejects malformed label arrays and over-limit values', () => {
      expect(isDaemonWorkspacePrLabelsResult(null)).toBe(false);
      expect(
        isDaemonWorkspacePrLabelsResult({ added: 'Bug', removed: [] }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrLabelsResult({ added: ['bad\nlabel'], removed: [] }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrLabelsResult({
          added: ['x'.repeat(WORKSPACE_GITHUB_PR_LABEL_NAME_MAX + 1)],
          removed: [],
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrLabelsResult({
          added: Array.from(
            { length: WORKSPACE_GITHUB_PR_LABELS_MAX + 1 },
            (_, i) => `label-${i}`,
          ),
          removed: [],
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrLabelsResult({
          added: [],
          removed: [],
          currentLabels: ['ok', 42],
        }),
      ).toBe(false);
    });
  });

  describe('isDaemonWorkspacePrRerunResult', () => {
    const headSha = 'a'.repeat(40);

    it('accepts rerun summaries with failures and skipped runs', () => {
      expect(
        isDaemonWorkspacePrRerunResult({
          headSha,
          rerunRunIds: ['111', '333'],
          skippedRunIds: ['999'],
          failedRuns: [{ runId: '111', message: 'Resource not accessible' }],
        }),
      ).toBe(true);
      expect(
        isDaemonWorkspacePrRerunResult({
          headSha,
          rerunRunIds: [],
          skippedRunIds: [],
          failedRuns: [],
        }),
      ).toBe(true);
    });

    it('rejects malformed rerun summaries', () => {
      expect(isDaemonWorkspacePrRerunResult(null)).toBe(false);
      expect(
        isDaemonWorkspacePrRerunResult({
          headSha: 'short',
          rerunRunIds: [],
          skippedRunIds: [],
          failedRuns: [],
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrRerunResult({
          headSha,
          rerunRunIds: ['0'],
          skippedRunIds: [],
          failedRuns: [],
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrRerunResult({
          headSha,
          rerunRunIds: Array.from(
            { length: WORKSPACE_GITHUB_PR_RERUN_MAX + 1 },
            (_, i) => String(101 + i),
          ),
          skippedRunIds: [],
          failedRuns: [],
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrRerunResult({
          headSha,
          rerunRunIds: [],
          skippedRunIds: [],
          failedRuns: [{ runId: '111', message: '' }],
        }),
      ).toBe(false);
      expect(
        isDaemonWorkspacePrRerunResult({
          headSha,
          rerunRunIds: [],
          skippedRunIds: [],
          failedRuns: [{ runId: '111', message: 'bad\u0000message' }],
        }),
      ).toBe(false);
    });
  });
});
