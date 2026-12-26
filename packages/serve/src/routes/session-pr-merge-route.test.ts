/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { getAdvertisedServeFeatures } from '../capabilities.js';
import { sendBridgeError } from '../server/error-response.js';
import type { RefreshBoundSessionPrResult } from '../server/session-pr-refresh.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { resolveTrustedRuntime } from '../workspace-route-runtime.js';
import { registerSessionPrMergeRoutes } from './session-pr-merge-route.js';

function createRuntimeWithDirs(
  rootDir: string,
  name: string,
  primary: boolean,
  trusted: boolean,
  generationClosed = false,
): WorkspaceRuntime {
  const workspaceCwd = path.join(rootDir, name, 'repo');
  const runtimeBaseDir = path.join(rootDir, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(runtimeBaseDir, { recursive: true });
  const bridge = {
    markSessionCatalogChanged: vi.fn(),
  } as unknown as AcpSessionBridge;
  const generationGuard = createWorkspaceGenerationGuard();
  if (generationClosed) {
    generationGuard.close();
  }
  return {
    workspaceId: randomUUID(),
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: name },
    },
    bridge,
    generationGuard,
  } as unknown as WorkspaceRuntime;
}

function seedSessionWithPrs(
  runtime: WorkspaceRuntime,
  sessionId: string,
  prs: Array<Omit<SessionPr, 'createdAt'> & { createdAt?: string }>,
): void {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
  const chatsDir = path.dirname(prPath);
  fs.mkdirSync(chatsDir, { recursive: true });
  fs.writeFileSync(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      uuid: '00000000-0000-4000-8000-000000000001',
      parentUuid: null,
      sessionId,
      cwd: runtime.workspaceCwd,
      type: 'user',
      timestamp: '2026-12-15T00:00:00Z',
    })}\n`,
    'utf8',
  );
  const normalizedPrs: SessionPr[] = prs.map((pr) => ({
    ...pr,
    createdAt: pr.createdAt ?? '2026-12-15T00:00:00Z',
  }));
  fs.writeFileSync(prPath, JSON.stringify({ prs: normalizedPrs }), 'utf8');
}

describe('session-pr-merge-route', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const headSha = 'a'.repeat(40);
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-pr-merge-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function createApp(options: {
    runtimes: WorkspaceRuntime[];
    strictMutateBlocks?: boolean;
    getMergeInfo?: Parameters<
      typeof registerSessionPrMergeRoutes
    >[1]['getMergeInfo'];
    mergePr?: Parameters<typeof registerSessionPrMergeRoutes>[1]['mergePr'];
    enableAutoMerge?: Parameters<
      typeof registerSessionPrMergeRoutes
    >[1]['enableAutoMerge'];
    disableAutoMerge?: Parameters<
      typeof registerSessionPrMergeRoutes
    >[1]['disableAutoMerge'];
    isAllowedHost?: Parameters<
      typeof registerSessionPrMergeRoutes
    >[1]['isAllowedHost'];
    refreshBound?: (
      selected: WorkspaceRuntime,
      id: string,
      number: number,
    ) => Promise<RefreshBoundSessionPrResult>;
  }) {
    const registry = createWorkspaceRegistry(options.runtimes);
    const app = express();
    app.use(express.json());
    if (options.refreshBound) {
      (app.locals as Record<string, unknown>)['sessionPrRefreshBound'] =
        options.refreshBound;
    }
    const mutateCalls: Array<{ strict?: boolean }> = [];
    registerSessionPrMergeRoutes(app, {
      mutate: (opts) => {
        mutateCalls.push(opts ?? {});
        return (_req, res, next) => {
          if (options.strictMutateBlocks) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
          }
          next();
        };
      },
      requireTrustedRuntimeForWorkspaceRoute: (req, res) =>
        resolveTrustedRuntime(registry, req, res),
      sendBridgeError,
      getMergeInfo: options.getMergeInfo,
      mergePr: options.mergePr,
      enableAutoMerge: options.enableAutoMerge,
      disableAutoMerge: options.disableAutoMerge,
      isAllowedHost: options.isAllowedHost ?? (async () => true),
      refreshBootWaitMs: 25,
    });
    return { app, mutateCalls };
  }

  it('omits session_pr_merge on hosted-harness and advertises it otherwise', () => {
    expect(
      getAdvertisedServeFeatures(undefined, { hostedHarness: true }),
    ).not.toContain('session_pr_merge');
    expect(getAdvertisedServeFeatures(undefined, {})).toContain(
      'session_pr_merge',
    );
  });

  it('GET merge-info resolves the selected workspace runtime and returns live merge policy', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const secondary = createRuntimeWithDirs(tmpRoot, 'secondary', false, true);
    seedSessionWithPrs(secondary, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const getMergeInfo = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      isDraft: false,
      title: 'Ship merge controls',
      headSha,
      headRefName: 'feat/merge',
      baseRefName: 'main',
      mergeable: 'mergeable' as const,
      mergeStateStatus: 'clean' as const,
      isMergeQueueEnabled: true,
      allowedMergeMethods: ['squash' as const, 'merge' as const],
      autoMergeAllowed: true,
      autoMergeRequest: null,
      viewerLogin: 'wenshao',
    }));
    const { app } = createApp({ runtimes: [primary, secondary], getMergeInfo });

    const res = await request(app).get(
      `/workspaces/${secondary.workspaceId}/session/${sessionId}/prs/42/merge-info`,
    );
    expect(res.status).toBe(200);
    expect(res.body.allowedMergeMethods).toEqual(['squash', 'merge']);
    expect(res.body.headSha).toBe(headSha);
    expect(res.body.isMergeQueueEnabled).toBe(true);
    expect(getMergeInfo).toHaveBeenCalledWith(
      'https://github.com/QwenLM/qwen-code/pull/42',
      secondary.workspaceCwd,
      expect.objectContaining({
        env: secondary.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('POST merge requires strict mutation, expectedHeadSha, and refreshes bound PR', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const mergePr = vi.fn(async () => ({
      kind: 'ok' as const,
      merged: true as const,
      method: 'squash' as const,
      sha: 'b'.repeat(40),
      message: 'Pull request merged.',
    }));
    const refreshBound = vi.fn(async () => ({
      kind: 'ok' as const,
      pr: {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'merged' as const,
      },
    }));
    const { app, mutateCalls } = createApp({
      runtimes: [primary],
      mergePr,
      refreshBound,
    });
    expect(mutateCalls.every((c) => c.strict === true)).toBe(true);

    const res = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({
        method: 'squash',
        expectedHeadSha: headSha,
        commitTitle: 'feat: merge',
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      merged: true,
      method: 'squash',
      sha: 'b'.repeat(40),
      message: 'Pull request merged.',
      pr: {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'merged',
      },
    });
    expect(refreshBound).toHaveBeenCalledWith(primary, sessionId, 42);
  });

  it('rejects unknown fields, missing/bad expectedHeadSha, rebase commit overrides, and non-empty disable body with 400 and zero gh calls', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const mergePr = vi.fn();
    const enableAutoMerge = vi.fn();
    const disableAutoMerge = vi.fn();
    const { app } = createApp({
      runtimes: [primary],
      mergePr,
      enableAutoMerge,
      disableAutoMerge,
    });

    const missingSha = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({ method: 'squash' });
    expect(missingSha.status).toBe(400);

    const malformedSha = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({ method: 'squash', expectedHeadSha: 'not-a-sha' });
    expect(malformedSha.status).toBe(400);

    const shortSha = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge`,
      )
      .send({ method: 'squash', expectedHeadSha: 'abcdef1' });
    expect(shortSha.status).toBe(400);

    const unknownField = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge`,
      )
      .send({
        method: 'squash',
        expectedHeadSha: headSha,
        pullRequestId: 'forged',
      });
    expect(unknownField.status).toBe(400);

    const rebaseWithTitle = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({
        method: 'rebase',
        expectedHeadSha: headSha,
        commitTitle: 'not allowed',
      });
    expect(rebaseWithTitle.status).toBe(400);

    const badDisable = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge/disable`,
      )
      .send({ pullRequestId: 'forged' });
    expect(badDisable.status).toBe(400);

    const arrayDisable = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge/disable`,
      )
      .send(['forged']);
    expect(arrayDisable.status).toBe(400);

    expect(mergePr).not.toHaveBeenCalled();
    expect(enableAutoMerge).not.toHaveBeenCalled();
    expect(disableAutoMerge).not.toHaveBeenCalled();
  });

  it('supports enable and disable auto-merge routes and sanitizes workspace paths in errors', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const enableAutoMerge = vi.fn(async () => ({
      kind: 'ok' as const,
      autoMergeEnabled: true as const,
      method: 'squash' as const,
      enabledAt: '2026-12-15T12:00:00Z',
    }));
    const disableAutoMerge = vi.fn(async () => ({
      kind: 'error' as const,
      reason: 'unprocessable' as const,
      message: `Failed in ${primary.workspaceCwd}: Auto-merge is not enabled`,
    }));
    const { app } = createApp({
      runtimes: [primary],
      enableAutoMerge,
      disableAutoMerge,
    });

    const enabled = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge`,
      )
      .send({ method: 'squash', expectedHeadSha: headSha });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({
      autoMergeEnabled: true,
      method: 'squash',
      enabledAt: '2026-12-15T12:00:00Z',
    });

    const disabled = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge/disable`,
      )
      .send({});
    expect(disabled.status).toBe(422);
    expect(disabled.body.code).toBe('pr_action_unprocessable');
    expect(disabled.body.error).not.toContain(primary.workspaceCwd);
  });

  it('fails closed on untrusted workspace, disallowed host, binding URL number mismatch, and terminal PRs', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const untrusted = createRuntimeWithDirs(tmpRoot, 'untrusted', false, false);
    seedSessionWithPrs(primary, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/99',
        state: 'open',
      },
      {
        number: 43,
        url: 'https://github.com/QwenLM/qwen-code/pull/43',
        state: 'merged',
      },
    ]);
    const mergePr = vi.fn();
    const { app } = createApp({
      runtimes: [primary, untrusted],
      mergePr,
    });

    const untrustedRes = await request(app).get(
      `/workspaces/${untrusted.workspaceId}/session/${sessionId}/prs/42/merge-info`,
    );
    expect(untrustedRes.status).toBe(403);

    const mismatchedRes = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({ method: 'squash', expectedHeadSha: headSha });
    expect(mismatchedRes.status).toBe(404);
    expect(mismatchedRes.body.code).toBe('pr_not_bound');

    const terminalRes = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/43/auto-merge`,
      )
      .send({ method: 'squash', expectedHeadSha: headSha });
    expect(terminalRes.status).toBe(409);
    expect(terminalRes.body.code).toBe('pr_terminal');

    expect(mergePr).not.toHaveBeenCalled();

    // Disallowed host fails closed with 403 pr_host_not_allowed and zero gh calls.
    const hostDeniedApp = createApp({
      runtimes: [primary],
      mergePr,
      isAllowedHost: async () => false,
    }).app;
    seedSessionWithPrs(primary, sessionId, [
      {
        number: 45,
        url: 'https://ghe.untrusted.example/QwenLM/qwen-code/pull/45',
        state: 'open',
      },
    ]);
    const disallowedHostRes = await request(hostDeniedApp)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/45/merge`,
      )
      .send({ method: 'squash', expectedHeadSha: headSha });
    expect(disallowedHostRes.status).toBe(403);
    expect(disallowedHostRes.body.code).toBe('pr_host_not_allowed');
    expect(mergePr).not.toHaveBeenCalled();
  });

  it('maps head_mismatch to 409 pr_head_mismatch on merge and auto-merge routes', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const { app } = createApp({
      runtimes: [primary],
      mergePr: vi.fn(async () => ({
        kind: 'error' as const,
        reason: 'head_mismatch' as const,
        message: 'Head branch was modified.',
      })),
      enableAutoMerge: vi.fn(async () => ({
        kind: 'error' as const,
        reason: 'head_mismatch' as const,
        message: 'The pull request head commit changed.',
      })),
    });

    const mergeRes = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({ method: 'squash', expectedHeadSha: headSha });
    expect(mergeRes.status).toBe(409);
    expect(mergeRes.body.code).toBe('pr_head_mismatch');

    const autoRes = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge`,
      )
      .send({ method: 'squash', expectedHeadSha: headSha });
    expect(autoRes.status).toBe(409);
    expect(autoRes.body.code).toBe('pr_head_mismatch');
  });

  it('forwards defaultCommitMessages on merge-info and accepts explicit empty commitMessage for squash/merge', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const getMergeInfo = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      isDraft: false,
      headSha,
      allowedMergeMethods: ['squash' as const],
      autoMergeAllowed: true,
      autoMergeRequest: null,
      defaultCommitMessages: {
        squash: {
          title: 'feat: default (#42)',
          message: '* commit 1',
        },
      },
    }));
    const mergePr = vi.fn(async () => ({
      kind: 'ok' as const,
      merged: true as const,
      method: 'squash' as const,
      message: 'Merged',
    }));
    const enableAutoMerge = vi.fn(async () => ({
      kind: 'ok' as const,
      autoMergeEnabled: true as const,
      method: 'squash' as const,
    }));
    const { app } = createApp({
      runtimes: [primary],
      getMergeInfo,
      mergePr,
      enableAutoMerge,
    });

    const infoRes = await request(app).get(
      `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge-info`,
    );
    expect(infoRes.status).toBe(200);
    expect(infoRes.body.defaultCommitMessages).toEqual({
      squash: {
        title: 'feat: default (#42)',
        message: '* commit 1',
      },
    });

    const mergeRes = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({ method: 'squash', expectedHeadSha: headSha, commitMessage: '' });
    expect(mergeRes.status).toBe(200);
    expect(mergePr).toHaveBeenCalledWith(
      'https://github.com/QwenLM/qwen-code/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({
        method: 'squash',
        expectedHeadSha: headSha,
        commitMessage: '',
      }),
    );

    const autoRes = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge`,
      )
      .send({
        method: 'squash',
        expectedHeadSha: headSha,
        commitMessage: '  ',
      });
    expect(autoRes.status).toBe(200);
    expect(enableAutoMerge).toHaveBeenCalledWith(
      'https://github.com/QwenLM/qwen-code/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({
        method: 'squash',
        expectedHeadSha: headSha,
        commitMessage: '',
      }),
    );

    const rebaseNonEmpty = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/merge`,
      )
      .send({
        method: 'rebase',
        expectedHeadSha: headSha,
        commitMessage: 'Not allowed for rebase',
      });
    expect(rebaseNonEmpty.status).toBe(400);
    expect(rebaseNonEmpty.body.code).toBe('invalid_pr_action');

    const rebaseAutoNonEmpty = await request(app)
      .post(
        `/workspaces/${primary.workspaceId}/session/${sessionId}/prs/42/auto-merge`,
      )
      .send({
        method: 'rebase',
        expectedHeadSha: headSha,
        commitMessage: 'Not allowed for rebase',
      });
    expect(rebaseAutoNonEmpty.status).toBe(400);
    expect(rebaseAutoNonEmpty.body.code).toBe('invalid_pr_action');
  });
});
