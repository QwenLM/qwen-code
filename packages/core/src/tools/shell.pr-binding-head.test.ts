/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/session-pr-service.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/session-pr-service.js')
  >()),
  upsertSessionPrs: vi.fn(),
}));
vi.mock('../utils/github-prs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/github-prs.js')>()),
  fetchCurrentBranchPullRequest: vi.fn(),
  fetchPullRequestsForHead: vi.fn(),
}));

import { upsertSessionPrs } from '../services/session-pr-service.js';
import type { SessionService } from '../services/sessionService.js';
import {
  fetchCurrentBranchPullRequest,
  fetchPullRequestsForHead,
} from '../utils/github-prs.js';
import {
  bindGhPrCreateOutcomes,
  extractGhPrCreateInvocations,
  snapshotGhPrCreateHeads,
} from './shell-pr-binding.js';

describe('shell-pr-binding', () => {
  const fetchCurrentBranchPullRequestMock = vi.mocked(
    fetchCurrentBranchPullRequest,
  );
  const fetchPullRequestsForHeadMock = vi.mocked(fetchPullRequestsForHead);
  const upsertSessionPrsMock = vi.mocked(upsertSessionPrs);
  const emitSessionPrBound = vi.fn();
  const sessionService = {
    getSessionLocation: vi.fn().mockResolvedValue('active'),
    getPrSessionPathForArchiveState: vi
      .fn()
      .mockReturnValue('/test/proj/chats/session-1.pr.json'),
    emitSessionPrBound,
  } as unknown as SessionService;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchCurrentBranchPullRequestMock.mockReset();
    fetchPullRequestsForHeadMock.mockReset();
    vi.mocked(sessionService.getSessionLocation).mockResolvedValue('active');
    upsertSessionPrsMock.mockImplementation(async (_path, candidates) => ({
      prs: [],
      added: candidates.map((c) => c.number),
      alreadyBound: [],
      unresolved: [],
    }));
  });

  describe('extractGhPrCreateInvocations', () => {
    it('extracts creates inside command substitutions and control-flow bodies', async () => {
      expect(
        await extractGhPrCreateInvocations(
          'PR_URL=$(gh pr create --repo QwenLM/qwen-code --head wenshao:feat/a --fill)',
        ),
      ).toEqual([{ repo: 'QwenLM/qwen-code', head: 'wenshao:feat/a' }]);

      expect(
        await extractGhPrCreateInvocations(
          'if PR_URL=$(gh pr create -R o/r -Hwenshao:feat/b --fill); then echo "$PR_URL"; fi',
        ),
      ).toEqual([{ repo: 'o/r', head: 'wenshao:feat/b' }]);
    });

    it('extracts multiple creates in source order', async () => {
      expect(
        await extractGhPrCreateInvocations(
          [
            'PR1=$(gh pr create --repo o/r --head wenshao:slice-1 --fill)',
            'PR2=$(gh pr create --repo o/r --head wenshao:slice-2 --fill)',
          ].join('\n'),
        ),
      ).toEqual([
        { repo: 'o/r', head: 'wenshao:slice-1' },
        { repo: 'o/r', head: 'wenshao:slice-2' },
      ]);
    });

    it('does not misread values of value-taking flags such as --title "-Hfake"', async () => {
      expect(
        await extractGhPrCreateInvocations(
          'gh pr create --title "-Hfake" --body "-Rother/repo" --fill',
        ),
      ).toEqual([{}]);
    });

    it('does not misread unquoted value-taking flag values as --head / --repo', async () => {
      expect(
        await extractGhPrCreateInvocations(
          'gh pr create --title -Hfake --fill',
        ),
      ).toEqual([{}]);
      expect(
        await extractGhPrCreateInvocations(
          'gh pr create --body -Rother/repo --fill',
        ),
      ).toEqual([{}]);
    });

    it('marks non-literal --head / --repo expansions as unresolved (fail closed)', async () => {
      expect(
        await extractGhPrCreateInvocations(
          'gh pr create --head "$BRANCH" --repo "$REPO" --fill',
        ),
      ).toEqual([{ headUnresolved: true, repoUnresolved: true }]);
    });

    it('skips dormant function definitions', async () => {
      expect(
        await extractGhPrCreateInvocations(
          'helper() { gh pr create --head wenshao:dormant --fill; }; echo ok',
        ),
      ).toEqual([]);
    });
  });

  describe('bindGhPrCreateOutcomes', () => {
    it('binds explicit --head creates on detached HEAD and verifies fork owner', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'PR_URL=$(gh pr create --repo o/r --head wenshao:feat/x --fill)',
      );
      fetchPullRequestsForHeadMock
        .mockResolvedValueOnce({ status: 'ok', prs: [] })
        .mockResolvedValueOnce({
          status: 'ok',
          prs: [
            {
              number: 100,
              url: 'https://github.com/o/r/pull/100',
              state: 'open',
              headRefName: 'feat/x',
              headOwner: 'someone-else',
            },
            {
              number: 101,
              url: 'https://github.com/o/r/pull/101',
              state: 'open',
              headRefName: 'feat/x',
              headOwner: 'wenshao',
            },
          ],
        });

      const preHead = await snapshotGhPrCreateHeads('/repo', invocations);
      await bindGhPrCreateOutcomes({
        output:
          'https://github.com/o/r/pull/100\nhttps://github.com/o/r/pull/101\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: undefined,
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: preHead,
      });

      expect(upsertSessionPrsMock).toHaveBeenCalledTimes(1);
      expect(upsertSessionPrsMock).toHaveBeenCalledWith(
        '/test/proj/chats/session-1.pr.json',
        [expect.objectContaining({ number: 101, source: 'create' })],
      );
      expect(emitSessionPrBound).toHaveBeenCalledTimes(1);
    });

    it('binds multiple PRs created in one multi-slice command', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'PR1=$(gh pr create --repo o/r --head wenshao:s1 --fill)\nPR2=$(gh pr create --repo o/r --head wenshao:s2 --fill)',
      );
      fetchPullRequestsForHeadMock
        .mockResolvedValueOnce({ status: 'ok', prs: [] })
        .mockResolvedValueOnce({ status: 'ok', prs: [] })
        .mockResolvedValueOnce({
          status: 'ok',
          prs: [
            {
              number: 41,
              url: 'https://github.com/o/r/pull/41',
              state: 'open',
              headRefName: 's1',
              headOwner: 'wenshao',
            },
          ],
        })
        .mockResolvedValueOnce({
          status: 'ok',
          prs: [
            {
              number: 42,
              url: 'https://github.com/o/r/pull/42',
              state: 'open',
              headRefName: 's2',
              headOwner: 'wenshao',
            },
          ],
        });

      const preHead = await snapshotGhPrCreateHeads('/repo', invocations);
      await bindGhPrCreateOutcomes({
        output:
          'https://github.com/o/r/pull/41\nhttps://github.com/o/r/pull/42\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: undefined,
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: preHead,
      });

      expect(upsertSessionPrsMock).toHaveBeenCalledTimes(2);
      expect(upsertSessionPrsMock).toHaveBeenNthCalledWith(
        1,
        '/test/proj/chats/session-1.pr.json',
        [expect.objectContaining({ number: 41, source: 'create' })],
      );
      expect(upsertSessionPrsMock).toHaveBeenNthCalledWith(
        2,
        '/test/proj/chats/session-1.pr.json',
        [expect.objectContaining({ number: 42, source: 'create' })],
      );
    });

    it('declines an explicit --head PR that already existed before the run or had an errored snapshot', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'gh pr create --repo o/r --head wenshao:feat/x --fill',
      );
      const existing = {
        status: 'ok' as const,
        prs: [
          {
            number: 77,
            url: 'https://github.com/o/r/pull/77',
            state: 'open' as const,
            headRefName: 'feat/x',
            headOwner: 'wenshao',
          },
        ],
      };
      fetchPullRequestsForHeadMock
        .mockResolvedValueOnce(existing)
        .mockResolvedValueOnce(existing);

      const preHead = await snapshotGhPrCreateHeads('/repo', invocations);
      await bindGhPrCreateOutcomes({
        output: 'https://github.com/o/r/pull/77\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: 'main',
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: preHead,
      });
      expect(upsertSessionPrsMock).not.toHaveBeenCalled();

      // Errored pre-run snapshot must fail closed even when post-run succeeds.
      fetchPullRequestsForHeadMock
        .mockResolvedValueOnce({ status: 'error' })
        .mockResolvedValueOnce(existing);
      const erroredPre = await snapshotGhPrCreateHeads('/repo', invocations);
      await bindGhPrCreateOutcomes({
        output: 'https://github.com/o/r/pull/77\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: 'main',
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: erroredPre,
      });
      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    it('deduplicates repeated --head invocations in a retry command', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'gh pr create --repo o/r --head wenshao:feat/x --fill || gh pr create --repo o/r --head wenshao:feat/x --fill',
      );
      fetchPullRequestsForHeadMock
        .mockResolvedValueOnce({ status: 'ok', prs: [] })
        .mockResolvedValueOnce({
          status: 'ok',
          prs: [
            {
              number: 77,
              url: 'https://github.com/o/r/pull/77',
              state: 'open',
              headRefName: 'feat/x',
              headOwner: 'wenshao',
            },
          ],
        });

      const preHead = await snapshotGhPrCreateHeads('/repo', invocations);
      await bindGhPrCreateOutcomes({
        output: 'https://github.com/o/r/pull/77\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: undefined,
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: preHead,
      });

      expect(fetchPullRequestsForHeadMock).toHaveBeenCalledTimes(2);
      expect(upsertSessionPrsMock).toHaveBeenCalledTimes(1);
    });

    it('binds a headless command-substitution create through the branch path', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'PR_URL=$(gh pr create --fill) && echo "$PR_URL"',
      );
      fetchCurrentBranchPullRequestMock.mockResolvedValueOnce({
        status: 'pr',
        number: 88,
        url: 'https://github.com/o/r/pull/88',
        state: 'open',
        headRefName: 'feat/sub',
      });

      await bindGhPrCreateOutcomes({
        output: 'https://github.com/o/r/pull/88\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: 'feat/sub',
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: new Map(),
      });

      expect(upsertSessionPrsMock).toHaveBeenCalledWith(
        '/test/proj/chats/session-1.pr.json',
        [expect.objectContaining({ number: 88, source: 'create' })],
      );
    });

    it('falls back to the branch path for a dynamic --head expansion', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'gh pr create --head "$(git branch --show-current)" --fill',
      );
      expect(invocations).toEqual([{ headUnresolved: true }]);
      fetchCurrentBranchPullRequestMock.mockResolvedValueOnce({
        status: 'pr',
        number: 4201,
        url: 'https://github.com/o/r/pull/4201',
        state: 'open',
        headRefName: 'fix/x',
      });

      await bindGhPrCreateOutcomes({
        output: 'https://github.com/o/r/pull/4201\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: 'fix/x',
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: new Map(),
      });

      expect(fetchPullRequestsForHeadMock).not.toHaveBeenCalled();
      expect(upsertSessionPrsMock).toHaveBeenCalledWith(
        '/test/proj/chats/session-1.pr.json',
        [expect.objectContaining({ number: 4201, source: 'create' })],
      );
    });

    it('declines a dynamic --head that resolved to a different branch', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'gh pr create --head "$(printf other-target)" --fill',
      );
      expect(invocations).toEqual([{ headUnresolved: true }]);
      fetchCurrentBranchPullRequestMock.mockResolvedValueOnce({
        status: 'pr',
        number: 4201,
        url: 'https://github.com/o/r/pull/4201',
        state: 'open',
        headRefName: 'other-target',
      });

      await bindGhPrCreateOutcomes({
        output: 'https://github.com/o/r/pull/4201\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: 'fix/x',
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: new Map(),
      });

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    it('declines an explicit --head create whose PR belongs to another repo', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'gh pr create --repo o/r --head wenshao:feat/x --fill',
      );
      fetchPullRequestsForHeadMock
        .mockResolvedValueOnce({ status: 'ok', prs: [] })
        .mockResolvedValueOnce({
          status: 'ok',
          prs: [
            {
              number: 4201,
              url: 'https://github.com/other/x/pull/4201',
              state: 'open',
              headRefName: 'feat/x',
              headOwner: 'wenshao',
            },
          ],
        });

      const preHead = await snapshotGhPrCreateHeads('/repo', invocations);
      await bindGhPrCreateOutcomes({
        output: 'https://github.com/other/x/pull/4201\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: undefined,
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: preHead,
      });

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    it('does not bind when output only contains a longer URL with the created URL as a prefix', async () => {
      const invocations = await extractGhPrCreateInvocations(
        'gh pr create --repo o/r --head wenshao:feat/x --fill',
      );
      fetchPullRequestsForHeadMock
        .mockResolvedValueOnce({ status: 'ok', prs: [] })
        .mockResolvedValueOnce({
          status: 'ok',
          prs: [
            {
              number: 42,
              url: 'https://github.com/o/r/pull/42',
              state: 'open',
              headRefName: 'feat/x',
              headOwner: 'wenshao',
            },
          ],
        });

      const preHead = await snapshotGhPrCreateHeads('/repo', invocations);
      await bindGhPrCreateOutcomes({
        output: 'https://github.com/o/r/pull/429\n',
        cwd: '/repo',
        sessionId: 'session-1',
        sessionService,
        preRunPrSnapshot: { status: 'none' },
        preRunBranch: undefined,
        preRunRepoKeys: { resolved: 'github.com/o/r' },
        ghCreateEnv: undefined,
        invocations,
        preRunHeadSnapshots: preHead,
      });

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });
  });
});
