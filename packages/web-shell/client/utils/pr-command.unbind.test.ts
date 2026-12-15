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
  DaemonSessionStatus,
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';
import { hasPendingLocalCommands } from './message-deletion';
import {
  dispatchDirectPrCommand,
  executeDirectPrCommand,
  parsePrCommandInput,
} from './pr-command';

const t = getTranslator('en');

function makeCapabilities(features: string[]): DaemonCapabilities {
  return {
    qwenCodeVersion: '0.30.1',
    features,
  };
}

function createHarness(opts?: {
  prs?: DaemonSessionPrInfo[];
  prsUnreadable?: boolean;
  statusError?: Error;
  features?: string[];
  updateError?: Error;
}) {
  const sessionStatus = vi.fn(async (): Promise<DaemonSessionStatus> => {
    if (opts?.statusError) throw opts.statusError;
    return {
      sessionId: 'sess-1',
      status: 'idle',
      ...(opts?.prs ? { prs: opts.prs } : {}),
      ...(opts?.prsUnreadable ? { prsUnreadable: true } : {}),
    };
  });
  const workspaceGitHubResolvePullRequest = vi.fn();
  const workspaceGitHubPullRequests = vi.fn();
  const updateSessionMetadata = vi.fn(
    async (
      sessionId: string,
      body: {
        unbindPr?: { number: number; url?: string };
      },
    ) => {
      if (opts?.updateError) throw opts.updateError;
      return {
        sessionId,
        prs: body.unbindPr
          ? (opts?.prs ?? []).filter(
              (entry) => entry.number !== body.unbindPr!.number,
            )
          : [],
      };
    },
  );
  const workspaceByCwd = vi.fn(() => ({
    workspaceGitHubResolvePullRequest,
    workspaceGitHubPullRequests,
    updateSessionMetadata,
  }));
  const client = {
    sessionStatus,
    workspaceByCwd,
    updateSessionMetadata,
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
    workspaceGitHubResolvePullRequest,
    workspaceGitHubPullRequests,
    updateSessionMetadata,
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

  it('unbinds bound PR via ~N and unbind URL without calling gh, and refreshes catalog on empty prs', async () => {
    const h = createHarness({
      prs: [
        {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
          state: 'closed',
        },
      ],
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
    expect(h.workspaceGitHubResolvePullRequest).not.toHaveBeenCalled();
    expect(h.workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(h.updateSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      { unbindPr: { number: 42 } },
      'cli-1',
    );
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
    expect(h.updateSessionMetadata).toHaveBeenLastCalledWith(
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

  it('guards unbind on capability, bound membership, URL match, and sidecar readability', async () => {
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
    expect(noCap.updateSessionMetadata).not.toHaveBeenCalled();

    const mismatch = createHarness({
      prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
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
        rawArgs: '~https://github.com/other/repo/pull/42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: mismatch.client,
        capabilities: mismatch.capabilities,
        t,
      }),
    ).toEqual({ message: 'PR #42 is not bound to this session.' });
    expect(mismatch.updateSessionMetadata).not.toHaveBeenCalled();

    const unreadable = createHarness({ prsUnreadable: true });
    expect(
      await executeDirectPrCommand({
        rawArgs: '~42',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: unreadable.client,
        capabilities: unreadable.capabilities,
        t,
      }),
    ).toEqual({
      message: 'Could not read the PR bindings for this session.',
    });
    expect(unreadable.updateSessionMetadata).not.toHaveBeenCalled();
  });
});
