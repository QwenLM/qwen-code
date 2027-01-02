/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  type DaemonSessionPrActivity,
  type DaemonSessionPrInfo,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import { derivePrAttention } from '../../utils/prAttention';
import {
  SESSION_PR_ACTIONS_FEATURE,
  SESSION_PR_RETARGET_FEATURE,
} from '../sidebar/session-pr-actions';
import { SESSION_PR_REFRESH_FEATURE } from '../sidebar/session-pr-refresh';
import {
  buildPrBarDirectActions,
  createPrBarDirectActionsHost,
  formatPrBarRerunResult,
  resolvePrBarRerunTarget,
} from './pr-bar-direct-actions';
import { prMessages } from './pr-messages';

const headSha = 'A'.repeat(40);
const observedAt = '2026-12-21T10:00:00Z';
const text = prMessages.en;

function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
  activityOverrides: Partial<DaemonSessionPrActivity> = {},
): DaemonSessionPrInfo {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    ...overrides,
    activity: {
      observedAt,
      commentsObservedAt: observedAt,
      headSha,
      ...activityOverrides,
    },
  };
}

function makeWorkspace(
  cwd: string,
  overrides: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: `ws-${cwd.replace(/[^a-z0-9]/gi, '-')}`,
    cwd,
    primary: false,
    trusted: true,
    ...overrides,
  };
}

describe('resolvePrBarRerunTarget', () => {
  it('always emits a host-qualified repoSlug for github.com, www.github.com, and GHES hosts', () => {
    const githubPr = makePr(
      { url: 'https://github.com/QwenLM/qwen-code/pull/42' },
      { checks: 'failing' },
    );
    expect(
      resolvePrBarRerunTarget(githubPr, derivePrAttention(undefined, githubPr)),
    ).toEqual({
      number: 42,
      repoSlug: 'github.com/QwenLM/qwen-code',
      expectedHeadSha: headSha.toLowerCase(),
    });
    const wwwGithubPr = makePr(
      { url: 'https://www.github.com/QwenLM/qwen-code/pull/42' },
      { checks: 'failing' },
    );
    expect(
      resolvePrBarRerunTarget(
        wwwGithubPr,
        derivePrAttention(undefined, wwwGithubPr),
      ),
    ).toEqual({
      number: 42,
      repoSlug: 'github.com/QwenLM/qwen-code',
      expectedHeadSha: headSha.toLowerCase(),
    });
    const ghesPr = makePr(
      { number: 7, url: 'https://GHES.Corp.Example:8443/org/repo/pull/7' },
      { checks: 'failing', headSha: 'b'.repeat(64) },
    );
    expect(
      resolvePrBarRerunTarget(ghesPr, derivePrAttention(undefined, ghesPr)),
    ).toEqual({
      number: 7,
      repoSlug: 'ghes.corp.example:8443/org/repo',
      expectedHeadSha: 'b'.repeat(64),
    });
    const wwwGhesPr = makePr(
      { number: 9, url: 'https://www.ghe.corp.example/org/repo/pull/9' },
      { checks: 'failing' },
    );
    expect(
      resolvePrBarRerunTarget(
        wwwGhesPr,
        derivePrAttention(undefined, wwwGhesPr),
      ),
    ).toEqual({
      number: 9,
      repoSlug: 'www.ghe.corp.example/org/repo',
      expectedHeadSha: headSha.toLowerCase(),
    });
  });
  it('rejects non-open PRs, non-failing CI, short SHAs, mismatched PR numbers, and unsafe hosts', () => {
    const cases: DaemonSessionPrInfo[] = [
      makePr({ state: 'closed' }, { checks: 'failing' }),
      makePr({ state: 'merged' }, { checks: 'failing' }),
      makePr({ state: undefined }, { checks: 'failing' }),
      makePr({}, { checks: 'passing' }),
      makePr({}, { checks: 'failing', headSha: 'abcdef123456' }),
      makePr(
        { number: 99, url: 'https://github.com/QwenLM/qwen-code/pull/42' },
        { checks: 'failing' },
      ),
      makePr(
        { url: 'http://localhost/owner/repo/pull/42' },
        { checks: 'failing' },
      ),
      makePr(
        { url: 'https://user:pass@github.com/owner/repo/pull/42' },
        { checks: 'failing' },
      ),
    ];
    for (const pr of cases) {
      expect(
        resolvePrBarRerunTarget(pr, derivePrAttention(undefined, pr)),
      ).toBeNull();
    }
  });
});

describe('formatPrBarRerunResult', () => {
  it('formats full success, partial failure, skipped-only, and zero-runs outcomes', () => {
    expect(
      formatPrBarRerunResult(
        {
          headSha: headSha.toLowerCase(),
          rerunRunIds: ['101', '102'],
          skippedRunIds: [],
          failedRuns: [],
        },
        text,
      ),
    ).toEqual({
      kind: 'success',
      message: 'Requested rerun for 2 failed CI runs.',
    });
    expect(
      formatPrBarRerunResult(
        {
          headSha: headSha.toLowerCase(),
          rerunRunIds: ['101'],
          skippedRunIds: ['201', '202'],
          failedRuns: [],
        },
        text,
      ),
    ).toEqual({
      kind: 'success',
      message:
        'Requested rerun for 1 failed CI run. 2 more failed runs were not queued.',
    });
    expect(
      formatPrBarRerunResult(
        {
          headSha: headSha.toLowerCase(),
          rerunRunIds: ['101'],
          skippedRunIds: ['201'],
          failedRuns: [{ runId: '301', message: 'Run is already queued.' }],
        },
        text,
      ),
    ).toEqual({
      kind: 'error',
      message:
        'Failed to rerun 1 CI run. Requested rerun for 1 failed CI run. 1 more failed run was not queued. Run is already queued.',
    });
    expect(
      formatPrBarRerunResult(
        {
          headSha: headSha.toLowerCase(),
          rerunRunIds: [],
          skippedRunIds: [],
          failedRuns: [],
        },
        text,
      ),
    ).toEqual({
      kind: 'error',
      message: 'No rerunnable failed CI runs found.',
    });
    expect(
      formatPrBarRerunResult(
        {
          headSha: headSha.toLowerCase(),
          rerunRunIds: [],
          skippedRunIds: ['401'],
          failedRuns: [],
        },
        text,
      ),
    ).toEqual({
      kind: 'error',
      message: 'Failed to rerun 1 CI run.',
    });
  });
});

describe('buildPrBarDirectActions', () => {
  it('builds updateBranch for clean behind PRs and sets approval confirmation gate accurately', async () => {
    const updateBranch = vi.fn(async () => ({
      updated: true,
      message: 'Updated.',
    }));
    const behindPr = makePr(
      {},
      { mergeable: 'mergeable', mergeStateStatus: 'behind', checks: 'passing' },
    );
    const actions = buildPrBarDirectActions({
      pr: behindPr,
      attention: derivePrAttention(undefined, behindPr),
      primaryKind: 'behind',
      text,
      host: { prActions: { updateBranch } },
    });
    expect(actions.updateBranch?.requiresApprovalConfirmation).toBe(false);
    expect(actions.rerunFailedChecks).toBeUndefined();
    const result = await actions.updateBranch!.run();
    expect(updateBranch).toHaveBeenCalledWith(behindPr);
    expect(result).toEqual({ kind: 'success', message: 'Branch updated.' });
    const approvedByDecision = makePr(
      {},
      {
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
        checks: 'passing',
        reviewDecision: 'approved',
      },
    );
    expect(
      buildPrBarDirectActions({
        pr: approvedByDecision,
        attention: derivePrAttention(undefined, approvedByDecision),
        primaryKind: 'behind',
        text,
        host: { prActions: { updateBranch } },
      }).updateBranch?.requiresApprovalConfirmation,
    ).toBe(true);
    const approvedByCount = makePr(
      {},
      {
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
        checks: 'passing',
        reviewDecision: 'review_required',
        approvedBy: ['alice'],
        approvedByTotal: 1,
      },
    );
    expect(
      buildPrBarDirectActions({
        pr: approvedByCount,
        attention: derivePrAttention(undefined, approvedByCount),
        primaryKind: 'behind',
        text,
        host: { prActions: { updateBranch } },
      }).updateBranch?.requiresApprovalConfirmation,
    ).toBe(true);
  });
  it('suppresses updateBranch when conflicting, standalone, invalid PR URL, or handler missing', () => {
    const updateBranch = vi.fn();
    const conflictingPr = makePr(
      {},
      { mergeable: 'conflicting', mergeStateStatus: 'behind' },
    );
    expect(
      buildPrBarDirectActions({
        pr: conflictingPr,
        attention: derivePrAttention(undefined, conflictingPr),
        primaryKind: 'behind',
        text,
        host: { prActions: { updateBranch } },
      }).updateBranch,
    ).toBeUndefined();
    const behindPr = makePr(
      {},
      { mergeable: 'mergeable', mergeStateStatus: 'behind' },
    );
    expect(
      buildPrBarDirectActions({
        pr: behindPr,
        attention: derivePrAttention(undefined, behindPr),
        primaryKind: 'behind',
        text,
        host: { standalone: true, prActions: { updateBranch } },
      }).updateBranch,
    ).toBeUndefined();
    expect(
      buildPrBarDirectActions({
        pr: makePr(
          { url: 'https://github.com/owner/repo/issues/42' },
          { mergeable: 'mergeable', mergeStateStatus: 'behind' },
        ),
        attention: derivePrAttention(undefined, behindPr),
        primaryKind: 'behind',
        text,
        host: { prActions: { updateBranch } },
      }).updateBranch,
    ).toBeUndefined();
    expect(
      buildPrBarDirectActions({
        pr: behindPr,
        attention: derivePrAttention(undefined, behindPr),
        primaryKind: 'behind',
        text,
        host: {
          prActions: { updateBranch },
          workspaceScope: {
            kind: 'untrusted',
            cwd: '/repo',
            workspace: makeWorkspace('/repo', { trusted: false }),
          },
        },
      }).updateBranch,
    ).toBeUndefined();
    expect(
      buildPrBarDirectActions({
        pr: behindPr,
        attention: derivePrAttention(undefined, behindPr),
        primaryKind: 'behind',
        text,
        host: {
          prActions: { updateBranch },
          workspaceScope: { kind: 'unknown', cwd: '/repo' },
        },
      }).updateBranch,
    ).toBeUndefined();
    expect(
      buildPrBarDirectActions({
        pr: behindPr,
        attention: derivePrAttention(undefined, behindPr),
        primaryKind: 'behind',
        text,
        host: {},
      }).updateBranch,
    ).toBeUndefined();
  });
  it('extracts structured HTTP error messages when updateBranch fails', async () => {
    const behindPr = makePr(
      {},
      { mergeable: 'mergeable', mergeStateStatus: 'behind' },
    );
    const actions = buildPrBarDirectActions({
      pr: behindPr,
      attention: derivePrAttention(undefined, behindPr),
      primaryKind: 'behind',
      text,
      host: {
        prActions: {
          updateBranch: vi.fn().mockRejectedValue({
            status: 409,
            body: { error: 'Head SHA moved.' },
          }),
        },
      },
    });
    expect(await actions.updateBranch!.run()).toEqual({
      kind: 'error',
      message: 'Update branch failed. Head SHA moved.',
    });
  });
  it('invokes rerunWorkspaceGitHubPrFailedChecks with host-qualified repo slug and workspace cwd, then triggers best-effort refresh', async () => {
    const workspaceJsonRequest = vi.fn(async () => ({
      headSha: headSha.toLowerCase(),
      rerunRunIds: ['555'],
      skippedRunIds: [],
      failedRuns: [],
    }));
    const refreshPr = vi.fn().mockResolvedValue(undefined);
    const refreshWorkspace = vi.fn();
    const ghesPr = makePr(
      { number: 18, url: 'https://ghe.corp.example:8443/org/repo/pull/18' },
      { checks: 'failing', failingChecks: ['Build'] },
    );
    const actions = buildPrBarDirectActions({
      pr: ghesPr,
      attention: derivePrAttention(undefined, ghesPr),
      primaryKind: 'ci',
      text,
      host: {
        client: { workspaceJsonRequest },
        workspaceScope: { kind: 'primary', cwd: '/repo/demo' },
        features: [WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY],
        refreshPr,
        refreshWorkspace,
      },
    });
    expect(actions.rerunFailedChecks).toBeDefined();
    const outcome = await actions.rerunFailedChecks!.run();
    expect(outcome).toEqual({
      kind: 'success',
      message: 'Requested rerun for 1 failed CI run.',
    });
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo/demo'),
      '/github/prs/18/rerun-failed-checks?repo=ghe.corp.example%3A8443%2Forg%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/rerun-failed-checks',
      expect.objectContaining({
        method: 'POST',
        body: { expectedHeadSha: headSha.toLowerCase() },
        mode: 'rest',
      }),
    );
    expect(refreshPr).toHaveBeenCalledWith(ghesPr);
    expect(refreshWorkspace).not.toHaveBeenCalled();
  });
  it('falls back to refreshWorkspace when refreshPr fails and never masks rerun success', async () => {
    const workspaceJsonRequest = vi.fn(async () => ({
      headSha: headSha.toLowerCase(),
      rerunRunIds: ['555'],
      skippedRunIds: [],
      failedRuns: [],
    }));
    const refreshPr = vi.fn().mockRejectedValue(new Error('network blip'));
    const refreshWorkspace = vi.fn();
    const pr = makePr({}, { checks: 'failing' });
    const actions = buildPrBarDirectActions({
      pr,
      attention: derivePrAttention(undefined, pr),
      primaryKind: 'all',
      text,
      host: {
        client: { workspaceJsonRequest },
        workspaceCwd: '/repo/demo',
        features: [WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY],
        refreshPr,
        refreshWorkspace,
      },
    });
    const outcome = await actions.rerunFailedChecks!.run();
    expect(outcome.kind).toBe('success');
    await Promise.resolve();
    expect(refreshPr).toHaveBeenCalledOnce();
    expect(refreshWorkspace).toHaveBeenCalledWith('/repo/demo');
  });
  it('blocks rerunFailedChecks for missing capability, standalone, untrusted/unknown scopes, or empty cwd', () => {
    const client = { workspaceJsonRequest: vi.fn() };
    const pr = makePr({}, { checks: 'failing' });
    const attention = derivePrAttention(undefined, pr);
    for (const host of [
      { client, workspaceCwd: '/repo', features: [] },
      {
        client,
        workspaceCwd: '/repo',
        features: [WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY],
        standalone: true,
      },
      {
        client,
        workspaceCwd: '   ',
        features: [WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY],
      },
      {
        client,
        workspaceCwd: '/repo',
        workspaceScope: {
          kind: 'untrusted' as const,
          cwd: '/repo',
          workspace: makeWorkspace('/repo', { trusted: false }),
        },
        features: [WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY],
      },
      {
        client,
        workspaceCwd: '/repo',
        workspaceScope: { kind: 'unknown' as const, cwd: '/repo' },
        features: [WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY],
      },
    ]) {
      expect(
        buildPrBarDirectActions({
          pr,
          attention,
          primaryKind: 'ci',
          text,
          host,
        }).rerunFailedChecks,
      ).toBeUndefined();
    }
  });
  it('surfaces daemon errors cleanly when rerunWorkspaceGitHubPrFailedChecks rejects', async () => {
    const pr = makePr({}, { checks: 'failing' });
    const actions = buildPrBarDirectActions({
      pr,
      attention: derivePrAttention(undefined, pr),
      primaryKind: 'ci',
      text,
      host: {
        client: {
          workspaceJsonRequest: vi.fn().mockRejectedValue({
            status: 409,
            body: { error: 'PR head commit changed.' },
          }),
        },
        workspaceCwd: '/repo',
        features: [WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY],
      },
    });
    expect(await actions.rerunFailedChecks!.run()).toEqual({
      kind: 'error',
      message: 'Failed to rerun failed CI. PR head commit changed.',
    });
  });
});

describe('createPrBarDirectActionsHost', () => {
  it('wires scoped updateBranch, refreshPr, and rerun capabilities while denying standalone and untrusted scopes', () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        updateSessionPrBranch: vi.fn(),
        listSessionPrBlockingReviews: vi.fn(),
        dismissSessionPrReview: vi.fn(),
        refreshSessionPr: vi.fn(),
      })) as unknown as Parameters<
        typeof createPrBarDirectActionsHost
      >[0]['client']['workspaceByCwd'],
      workspaceJsonRequest: vi.fn(),
    };
    const refreshWorkspace = vi.fn();
    expect(
      createPrBarDirectActionsHost({
        sessionId: 's1',
        sessionWorkspaceCwd: '/repo',
        workspaces: [makeWorkspace('/repo', { primary: true })],
        features: [
          SESSION_PR_ACTIONS_FEATURE,
          SESSION_PR_REFRESH_FEATURE,
          WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
        ],
        standalone: true,
        client,
        refreshWorkspace,
      }),
    ).toBeUndefined();
    const untrustedHost = createPrBarDirectActionsHost({
      sessionId: 's1',
      sessionWorkspaceCwd: '/untrusted',
      workspaces: [
        makeWorkspace('/repo', { primary: true }),
        makeWorkspace('/untrusted', { trusted: false }),
      ],
      features: [
        SESSION_PR_ACTIONS_FEATURE,
        SESSION_PR_REFRESH_FEATURE,
        WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
      ],
      client,
      refreshWorkspace,
    });
    expect(untrustedHost?.prActions).toBeUndefined();
    expect(untrustedHost?.refreshPr).toBeUndefined();
    expect(untrustedHost?.workspaceScope?.kind).toBe('untrusted');
    const trustedHost = createPrBarDirectActionsHost({
      sessionId: 's1',
      sessionWorkspaceCwd: '/repo',
      workspaces: [makeWorkspace('/repo', { primary: true })],
      features: [
        SESSION_PR_ACTIONS_FEATURE,
        SESSION_PR_RETARGET_FEATURE,
        SESSION_PR_REFRESH_FEATURE,
        WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
      ],
      client,
      refreshWorkspace,
    });
    expect(trustedHost?.prActions?.updateBranch).toBeTypeOf('function');
    expect(trustedHost?.prActions?.retarget?.getRetargetInfo).toBeTypeOf(
      'function',
    );
    expect(trustedHost?.refreshPr).toBeTypeOf('function');
    expect(trustedHost?.sessionId).toBe('s1');
    expect(trustedHost?.workspaceScope).toEqual({
      kind: 'primary',
      cwd: '/repo',
    });
    const pr = makePr(
      {},
      { mergeable: 'mergeable', mergeStateStatus: 'behind', checks: 'failing' },
    );
    const attention = derivePrAttention(undefined, pr);
    expect(
      buildPrBarDirectActions({
        pr,
        attention,
        primaryKind: 'ci',
        sessionId: 'other-session',
        sessionWorkspaceCwd: '/repo',
        text,
        host: trustedHost,
      }),
    ).toEqual({});
    expect(
      buildPrBarDirectActions({
        pr,
        attention,
        primaryKind: 'ci',
        sessionId: 's1',
        sessionWorkspaceCwd: '/other-repo',
        text,
        host: trustedHost,
      }),
    ).toEqual({});
  });
});
