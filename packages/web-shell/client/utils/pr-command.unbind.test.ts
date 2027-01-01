/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonTranscriptStore,
  SessionMetadataResult,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';
import { hasPendingLocalCommands } from './message-deletion';
import {
  canonicalSessionPrUrl,
  dispatchDirectPrCommand,
  executeDirectPrCommand,
  parsePrCommandInput,
} from './pr-command';

const t = getTranslator('en');

function makeCapabilities(features: string[]): DaemonCapabilities {
  return {
    qwenCodeVersion: '0.30.1',
    features,
  } as DaemonCapabilities;
}

function createHarness(opts?: {
  prs?: DaemonSessionPrInfo[];
  statusPrs?: DaemonSessionPrInfo[];
  features?: string[];
  updateError?: Error;
}) {
  const sessionStatus = vi.fn(
    async (): Promise<DaemonSessionSummary> =>
      ({
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        ...((opts?.statusPrs ?? opts?.prs)
          ? { prs: opts?.statusPrs ?? opts?.prs }
          : {}),
      }) as DaemonSessionSummary,
  );
  const workspaceGitHubResolvePullRequest = vi.fn();
  const workspaceGitHubPullRequests = vi.fn();
  const handleUpdate = async (
    _sessionId: string,
    body: {
      unbindPr?: { number: number; url?: string };
    },
  ): Promise<SessionMetadataResult> => {
    if (opts?.updateError) throw opts.updateError;
    const current = opts?.prs ?? [];
    if (!body.unbindPr) return { prs: current };
    const targetCanonical =
      body.unbindPr.url !== undefined
        ? canonicalSessionPrUrl(body.unbindPr.url)
        : undefined;
    const matches = (entry: DaemonSessionPrInfo): boolean =>
      entry.number === body.unbindPr!.number &&
      (targetCanonical === undefined ||
        canonicalSessionPrUrl(entry.url) === targetCanonical);
    const removed = current.find(matches);
    const next = current.filter((entry) => !matches(entry));
    return {
      prs: next,
      ...(removed ? { unboundPr: removed } : {}),
    };
  };
  const scopedUpdateSessionMetadata = vi.fn(handleUpdate);
  const legacyUpdateSessionMetadata = vi.fn(handleUpdate);
  const workspaceByCwd = vi.fn(() => ({
    workspaceGitHubResolvePullRequest,
    workspaceGitHubPullRequests,
    updateSessionMetadata: scopedUpdateSessionMetadata,
  }));
  const client = {
    sessionStatus,
    workspaceByCwd,
    updateSessionMetadata: legacyUpdateSessionMetadata,
  } as unknown as DaemonClient;
  const capabilities = makeCapabilities(
    opts?.features ?? [
      'workspace_qualified_rest_core',
      'workspace_github_pr_resolve',
      'workspace_github_prs',
      'session_pr_unbind',
    ],
  );
  return {
    client,
    capabilities,
    sessionStatus,
    workspaceByCwd,
    workspaceGitHubResolvePullRequest,
    workspaceGitHubPullRequests,
    scopedUpdateSessionMetadata,
    legacyUpdateSessionMetadata,
  };
}

describe('Web Shell /pr unbind', () => {
  it('parses ~number, ~#number, ~url, unbind, and remove forms and rejects malformed syntax', () => {
    expect(parsePrCommandInput('~42')).toEqual({
      kind: 'unbind-number',
      number: 42,
    });
    expect(parsePrCommandInput('~#42')).toEqual({
      kind: 'unbind-number',
      number: 42,
    });
    expect(parsePrCommandInput('~ 42')).toEqual({
      kind: 'unbind-number',
      number: 42,
    });
    expect(parsePrCommandInput('unbind 42')).toEqual({
      kind: 'unbind-number',
      number: 42,
    });
    expect(parsePrCommandInput('REMOVE #42')).toEqual({
      kind: 'unbind-number',
      number: 42,
    });
    expect(
      parsePrCommandInput('~https://github.com/o/r/pull/42/files?w=1'),
    ).toEqual({
      kind: 'unbind-url',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
    });
    expect(
      parsePrCommandInput('unbind https://user:pw@github.com/o/r/pull/42/'),
    ).toEqual({
      kind: 'unbind-url',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
    });

    for (const bad of [
      '~',
      '~~42',
      'unbind',
      'remove',
      'unbind ~42',
      '~0',
      '~abc',
      '~https://github.com/o/r/pull/42/ https://github.com/o/r/pull/43',
    ]) {
      expect(parsePrCommandInput(bad)).toEqual({ kind: 'invalid' });
    }
  });

  it('unbinds directly via workspace-qualified metadata PATCH even when live status is stale, and refreshes catalog on empty prs (R1-2, R1-27)', async () => {
    const h = createHarness({
      // Sidecar has #42 (e.g. out-of-band `gh pr create`), while live status is stale (`[]`).
      prs: [
        {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
          state: 'closed',
        },
      ],
      statusPrs: [],
    });
    const res = await executeDirectPrCommand({
      rawArgs: '~42',
      sessionId: 'sess-1',
      clientId: 'cli-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(h.sessionStatus).not.toHaveBeenCalled();
    expect(h.workspaceGitHubResolvePullRequest).not.toHaveBeenCalled();
    expect(h.workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(h.scopedUpdateSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      { unbindPr: { number: 42 } },
      'cli-1',
    );
    expect(h.legacyUpdateSessionMetadata).not.toHaveBeenCalled();
    expect(res).toEqual({
      message:
        'Unbound PR #42 from this session: https://github.com/QwenLM/qwen-code/pull/42',
      boundPrs: [],
    });

    const onBoundPrs = vi.fn();
    const dispatchStatus = vi.fn();
    const store = {
      appendLocalUserMessage: vi.fn(),
    } as unknown as DaemonTranscriptStore;
    await dispatchDirectPrCommand({
      inputText: '/pr unbind https://github.com/QwenLM/qwen-code/pull/42',
      rawArgs: ' unbind https://github.com/QwenLM/qwen-code/pull/42',
      echoInput: false,
      store,
      isOwnerCurrent: () => true,
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
      onBoundPrs,
      dispatchStatus,
    });
    expect(h.scopedUpdateSessionMetadata).toHaveBeenLastCalledWith(
      'sess-1',
      {
        unbindPr: {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
        },
      },
      undefined,
    );
    expect(onBoundPrs).toHaveBeenCalledTimes(1);
    expect(dispatchStatus).toHaveBeenCalledWith(
      'Unbound PR #42 from this session: https://github.com/QwenLM/qwen-code/pull/42',
      expect.any(String),
    );
    expect(hasPendingLocalCommands(store)).toBe(false);
  });

  it('matches variant URL spellings canonically and verifies post-removal / error / legacy-route branches (R1-17, R1-27, R1-29)', async () => {
    // R1-29: stored URL uses different case & trailing slash; canonical match succeeds.
    const variant = createHarness({
      prs: [
        {
          number: 42,
          url: 'https://GITHUB.COM/qwenlm/qwen-code/pull/42/',
          state: 'open',
        },
      ],
    });
    const variantRes = await executeDirectPrCommand({
      rawArgs: 'unbind https://github.com/QwenLM/qwen-code/pull/42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: variant.client,
      capabilities: variant.capabilities,
      t,
    });
    expect(variantRes).toEqual({
      message:
        'Unbound PR #42 from this session: https://GITHUB.COM/qwenlm/qwen-code/pull/42/',
      boundPrs: [],
    });

    // R1-27 (a): daemon acks 200 while target PR is still present in returned `prs`.
    const ackWithoutRemoval = createHarness({
      prs: [
        { number: 42, url: 'https://GITHUB.COM/qwenlm/qwen-code/pull/42/' },
      ],
    });
    ackWithoutRemoval.scopedUpdateSessionMetadata.mockResolvedValue({
      prs: [
        { number: 42, url: 'https://GITHUB.COM/qwenlm/qwen-code/pull/42/' },
      ],
      unboundPr: {
        number: 42,
        url: 'https://GITHUB.COM/qwenlm/qwen-code/pull/42/',
      },
    });
    expect(
      await executeDirectPrCommand({
        rawArgs: 'unbind https://github.com/QwenLM/qwen-code/pull/42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: ackWithoutRemoval.client,
        capabilities: ackWithoutRemoval.capabilities,
        t,
      }),
    ).toEqual({ message: 'Failed to unbind PR #42.' });

    // R1-27 (b): updateSessionMetadata error with detail vs empty message.
    const errWithDetail = createHarness({
      updateError: new Error('sidecar locked'),
    });
    expect(
      await executeDirectPrCommand({
        rawArgs: '~42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: errWithDetail.client,
        capabilities: errWithDetail.capabilities,
        t,
      }),
    ).toEqual({ message: 'Failed to unbind PR #42: sidecar locked' });

    const errBlank = createHarness({ updateError: new Error('   ') });
    expect(
      await executeDirectPrCommand({
        rawArgs: '~42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: errBlank.client,
        capabilities: errBlank.capabilities,
        t,
      }),
    ).toEqual({ message: 'Failed to unbind PR #42.' });

    // R1-27 (c): legacy route when `workspace_qualified_rest_core` is absent.
    const legacy = createHarness({
      features: ['workspace_github_prs', 'session_pr_unbind'],
      prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
    });
    const legacyRes = await executeDirectPrCommand({
      rawArgs: '~42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: legacy.client,
      capabilities: legacy.capabilities,
      t,
    });
    expect(legacy.legacyUpdateSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      { unbindPr: { number: 42 } },
      undefined,
    );
    expect(legacy.scopedUpdateSessionMetadata).not.toHaveBeenCalled();
    expect(legacyRes.boundPrs).toEqual([]);
  });

  it('guards unbind on capability, reports not-bound, and names the bound URL on cross-repo mismatch (R1-17)', async () => {
    const noCap = createHarness({
      features: ['workspace_qualified_rest_core'],
      prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
    });
    expect(
      await executeDirectPrCommand({
        rawArgs: '~42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: noCap.client,
        capabilities: noCap.capabilities,
        t,
      }),
    ).toEqual({
      message: 'This daemon does not support unbinding pull requests.',
    });
    expect(noCap.scopedUpdateSessionMetadata).not.toHaveBeenCalled();

    const mismatch = createHarness({
      prs: [{ number: 42, url: 'https://github.com/acme/api/pull/42' }],
    });
    expect(
      await executeDirectPrCommand({
        rawArgs: '~99',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: mismatch.client,
        capabilities: mismatch.capabilities,
        t,
      }),
    ).toEqual({ message: 'PR #99 is not bound to this session.' });
    expect(
      await executeDirectPrCommand({
        rawArgs: '~https://github.com/acme/web/pull/42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: mismatch.client,
        capabilities: mismatch.capabilities,
        t,
      }),
    ).toEqual({
      message:
        'PR #42 is bound to a different URL on this session: https://github.com/acme/api/pull/42',
    });
  });

  it('retries URL unbind with the stored www spelling', async () => {
    const stored = 'https://www.github.com/qwenlm/qwen-code/pull/42';
    const harness = createHarness({
      prs: [{ number: 42, url: stored }],
    });
    expect(
      await executeDirectPrCommand({
        rawArgs: '~https://github.com/QwenLM/qwen-code/pull/42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: harness.client,
        capabilities: harness.capabilities,
        t,
      }),
    ).toEqual({
      message: `Unbound PR #42 from this session: ${stored}`,
      boundPrs: [],
    });
    expect(harness.scopedUpdateSessionMetadata).toHaveBeenCalledTimes(2);
  });
});
