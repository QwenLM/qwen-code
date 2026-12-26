/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  AutofixCentralDriver,
  formatAutofixCentralPrompt,
  type AutofixCentralEvent,
} from './autofix-central-driver.js';
import type { PrWatchState } from './pr-watch-store.js';

function makeConflictEvent(
  overrides: Partial<AutofixCentralEvent> = {},
): AutofixCentralEvent {
  return {
    prKey: 'github.com/qwenlm/qwen-code#21894',
    prNumber: 21894,
    prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
    host: 'github.com',
    repo: 'QwenLM/qwen-code',
    sessionId: 'sess-1',
    workspaceCwd: '/ws/repo',
    reason: 'merge_conflict',
    fingerprint: 'merge_conflict:sha1',
    summary: 'PR has merge conflicts with base branch',
    headSha: 'a'.repeat(40),
    headRefName: 'feat/web-shell-unified-changes-panel',
    baseRefName: 'main',
    detectedAt: '2026-12-22T07:00:00.000Z',
    ...overrides,
  };
}

describe('formatAutofixCentralPrompt merge_conflict integration', () => {
  it('uses shared structured conflict prompt with branch refs and execution guardrails', () => {
    const prompt = formatAutofixCentralPrompt(makeConflictEvent());

    expect(prompt).toContain('[Daemon Central PR Watch]');
    expect(prompt).toContain('Reason: merge_conflict');
    expect(prompt).toContain('PR #21894');
    expect(prompt).toContain('feat/web-shell-unified-changes-panel');
    expect(prompt).toContain('main');
    expect(prompt).not.toContain('origin/main');
    expect(prompt).toContain("Verify the PR's base repository");
    expect(prompt).toContain('git diff --name-only --diff-filter=U');
    expect(prompt).toContain('git status');
    expect(prompt).toContain('mergeable');
    expect(prompt).toContain('mergeStateStatus');
    expect(prompt).toContain('Do not auto-merge the PR');
    expect(prompt).toContain('Do not create a recurring keepalive cron');
  });

  it('does not trust preflight hints unless a matching remote base ref was resolved', () => {
    const prompt = formatAutofixCentralPrompt(makeConflictEvent(), {
      status: 'conflicting',
      baseRef: 'refs/remotes/origin/main',
      baseSha: '1'.repeat(40),
      headRef: 'feat/web-shell-unified-changes-panel',
      headSha: 'b'.repeat(40),
      behindCount: 7,
      aheadCount: 1,
      conflictedFiles: ['secret-from-wrong-fork.ts'],
      totalConflictedFiles: 1,
      truncated: false,
      isShallow: false,
    });
    expect(prompt).not.toContain('origin/main');
    expect(prompt).not.toContain('secret-from-wrong-fork.ts');
    expect(prompt).toContain("Verify the PR's base repository");

    const trusted = formatAutofixCentralPrompt(
      makeConflictEvent(),
      {
        status: 'conflicting',
        baseRef: 'refs/remotes/upstream/main',
        baseSha: '1'.repeat(40),
        headRef: 'workspace-head',
        headSha: 'a'.repeat(40),
        behindCount: 7,
        aheadCount: 1,
        conflictedFiles: ['shared.ts'],
        totalConflictedFiles: 1,
        truncated: false,
        isShallow: false,
      },
      'refs/remotes/upstream/main',
    );
    expect(trusted).toContain('upstream/main');
    expect(trusted).toContain('1. Fetch the latest upstream/main');
    expect(trusted).not.toContain('refs/remotes/');
    expect(trusted).toContain('shared.ts');
    expect(trusted).toContain('7');
    expect(trusted).toContain('feat/web-shell-unified-changes-panel');
    expect(trusted).not.toContain('workspace-head');
  });

  it('rejects resolved preflight hints when the checkout head SHA does not match the event', () => {
    const prompt = formatAutofixCentralPrompt(
      makeConflictEvent(),
      {
        status: 'conflicting',
        baseRef: 'refs/remotes/upstream/main',
        baseSha: '1'.repeat(40),
        headRef: 'main',
        headSha: 'b'.repeat(40),
        behindCount: 7,
        aheadCount: 1,
        conflictedFiles: ['shared.ts'],
        totalConflictedFiles: 1,
        truncated: false,
        isShallow: false,
      },
      'refs/remotes/upstream/main',
    );
    expect(prompt).not.toContain('upstream/main');
    expect(prompt).not.toContain('shared.ts');
    expect(prompt).not.toContain('behind base by 7');
    expect(prompt).toContain("Verify the PR's base repository");
  });

  it('does not trust preflight hints without an event head SHA and accepts SHA-256 heads', () => {
    const eventWithoutHeadSha = makeConflictEvent();
    delete eventWithoutHeadSha.headSha;
    const untrusted = formatAutofixCentralPrompt(
      eventWithoutHeadSha,
      {
        status: 'conflicting',
        baseRef: 'refs/remotes/upstream/main',
        baseSha: '1'.repeat(40),
        headRef: 'main',
        headSha: 'a'.repeat(40),
        behindCount: 7,
        aheadCount: 1,
        conflictedFiles: ['shared.ts'],
        totalConflictedFiles: 1,
        truncated: false,
        isShallow: false,
      },
      'refs/remotes/upstream/main',
    );
    expect(untrusted).not.toContain('shared.ts');
    expect(untrusted).not.toContain('upstream/main');
    expect(untrusted).toContain("Verify the PR's base repository");

    const sha256 = 'c'.repeat(64);
    const trusted = formatAutofixCentralPrompt(
      makeConflictEvent({ headSha: sha256 }),
      {
        status: 'conflicting',
        baseRef: 'refs/remotes/upstream/main',
        baseSha: '1'.repeat(64),
        headRef: 'main',
        headSha: sha256,
        behindCount: 7,
        aheadCount: 1,
        conflictedFiles: ['shared.ts'],
        totalConflictedFiles: 1,
        truncated: false,
        isShallow: false,
      },
      'refs/remotes/upstream/main',
    );
    expect(trusted).toContain('shared.ts');
    expect(trusted).toContain('upstream/main');
  });

  it('delivers structured conflict prompts through AutofixCentralDriver when merge_conflict transitions arrive', async () => {
    const delivered: string[] = [];
    const runtime = {
      workspaceId: 'ws-1',
      workspaceCwd: '/ws/repo',
      primary: true,
      trusted: true,
    } as WorkspaceRuntime;

    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: async ({ promptText }) => {
        delivered.push(promptText);
        return { deduplicated: false };
      },
    });

    try {
      const state: PrWatchState = {
        pr: { host: 'github.com', repo: 'QwenLM/qwen-code', number: 21894 },
        state: 'open',
        headSha: 'b'.repeat(40),
        headRefName: 'feat/conflict-branch',
        baseRefName: 'main',
        mergeable: 'conflicting',
        observedAt: '2026-12-22T07:05:00.000Z',
        pending: [],
        delivered: [],
      };

      await driver.handlePrWatchState({
        state,
        recipient: {
          sessionId: 'sess-1',
          workspaceCwd: '/ws/repo',
          url: 'https://github.com/QwenLM/qwen-code/pull/21894',
        },
        pending: [
          {
            key: 'merge_conflict:bbbb',
            type: 'merge_conflict',
            summary: 'PR has merge conflicts',
            detectedAt: '2026-12-22T07:05:00.000Z',
            headSha: 'b'.repeat(40),
          },
        ],
      });

      await vi.waitFor(() => {
        expect(delivered).toHaveLength(1);
      });
      expect(delivered[0]).toContain('feat/conflict-branch');
      expect(delivered[0]).toContain('main');
      expect(delivered[0]).not.toContain('origin/main');
      expect(delivered[0]).toContain("Verify the PR's base repository");
      expect(delivered[0]).toContain('git diff --name-only --diff-filter=U');
      expect(delivered[0]).toContain('Do not auto-merge the PR');
    } finally {
      driver.dispose();
    }
  });
});
