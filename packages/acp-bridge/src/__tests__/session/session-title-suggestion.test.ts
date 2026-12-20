/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import {
  InvalidClientIdError,
  SessionConflictError,
  SessionNotFoundError,
} from '../../bridgeErrors.js';
import {
  runGenerateSessionRecap,
  runSuggestSessionTitle,
  SESSION_TITLE_SUGGESTION_TIMEOUT_MS,
  type SessionTitleSuggestionDeps,
  type TitleSuggestionChannelInfo,
  type TitleSuggestionSessionEntry,
} from '../../session-title-suggestion.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../status.js';

function createDeps(overrides?: {
  liveEntry?: TitleSuggestionSessionEntry;
  liveInfo?: TitleSuggestionChannelInfo;
  workspaceExtMethod?: ReturnType<typeof vi.fn>;
  resolveTrustedClientId?: ReturnType<typeof vi.fn>;
  transportClosedReject?: Promise<never>;
  channelClosedReject?: Promise<never>;
}) {
  const workspaceExtMethod = overrides?.workspaceExtMethod ?? vi.fn();
  const workspaceConnection = {
    extMethod: workspaceExtMethod,
  } as unknown as ClientSideConnection;
  const endSideRequest = vi.fn();
  const beginSideRequest = vi.fn(() => endSideRequest);
  const resolveTrustedClientId = overrides?.resolveTrustedClientId ?? vi.fn();
  const withTimeoutCalls: Array<{ timeoutMs: number; label: string }> = [];
  const withEnsuredWorkspaceControlSpy = vi.fn();
  const withEnsuredWorkspaceControl = async <T>(
    fn: (info: TitleSuggestionChannelInfo) => Promise<T>,
  ): Promise<T> => {
    withEnsuredWorkspaceControlSpy();
    return fn({
      connection: workspaceConnection,
      harness: { isDying: false },
    });
  };

  const deps: SessionTitleSuggestionDeps = {
    getLiveEntry: (id) =>
      overrides?.liveEntry?.sessionId === id ? overrides.liveEntry : undefined,
    channelInfoForEntry: () => overrides?.liveInfo,
    beginSideRequest,
    resolveTrustedClientId,
    getTransportClosedReject: () =>
      overrides?.transportClosedReject ?? new Promise<never>(() => {}),
    getChannelClosedReject: () =>
      overrides?.channelClosedReject ?? new Promise<never>(() => {}),
    withEnsuredWorkspaceControl,
    raceLongLived: async (primary, closedReject) =>
      Promise.race([primary, closedReject]),
    withTimeout: async (promise, timeoutMs, label) => {
      withTimeoutCalls.push({ timeoutMs, label });
      return promise;
    },
    recapTimeoutMs: 60_000,
  };

  return {
    deps,
    workspaceExtMethod,
    beginSideRequest,
    endSideRequest,
    resolveTrustedClientId,
    withTimeoutCalls,
    withEnsuredWorkspaceControl: withEnsuredWorkspaceControlSpy,
  };
}

describe('runGenerateSessionRecap', () => {
  it('does not start workspace control for a sleeping session', async () => {
    const { deps, withEnsuredWorkspaceControl, beginSideRequest } =
      createDeps();
    await expect(
      runGenerateSessionRecap(deps, 'cold', 'automatic'),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(withEnsuredWorkspaceControl).not.toHaveBeenCalled();
    expect(beginSideRequest).not.toHaveBeenCalled();
  });

  it('forwards automatic and only projects recap fields from the live child', async () => {
    const extMethod = vi.fn(async () => ({
      sessionId: 'wrong',
      recap: 'ok',
      outcome: 'success',
      contentVersion: 'v',
      privateField: 'hidden',
    }));
    const connection = { extMethod } as unknown as ClientSideConnection;
    const { deps, endSideRequest } = createDeps({
      liveEntry: { sessionId: 'live', connection },
      liveInfo: { connection, harness: { isDying: false } },
    });
    expect(await runGenerateSessionRecap(deps, 'live', 'automatic')).toEqual({
      sessionId: 'live',
      recap: 'ok',
      outcome: 'success',
      contentVersion: 'v',
    });
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.sessionRecap,
      { sessionId: 'live', trigger: 'automatic' },
    );
    await runGenerateSessionRecap(deps, 'live');
    expect(extMethod).toHaveBeenLastCalledWith(
      SERVE_CONTROL_EXT_METHODS.sessionRecap,
      { sessionId: 'live' },
    );
    expect(endSideRequest).toHaveBeenCalledTimes(2);
  });
});

describe('runSuggestSessionTitle', () => {
  it('routes live sessions through the session channel with side-request accounting and trust check', async () => {
    const extMethod = vi.fn(async () => ({
      sessionId: 'sess-live',
      title: '  Fix sidebar blur race  ',
    }));
    const liveEntry: TitleSuggestionSessionEntry = {
      sessionId: 'sess-live',
      connection: { extMethod } as unknown as ClientSideConnection,
    };
    const {
      deps,
      beginSideRequest,
      endSideRequest,
      resolveTrustedClientId,
      withTimeoutCalls,
      withEnsuredWorkspaceControl,
    } = createDeps({
      liveEntry,
      liveInfo: {
        connection: liveEntry.connection,
        harness: { isDying: false },
      },
    });

    const result = await runSuggestSessionTitle(deps, 'sess-live', undefined, {
      clientId: 'client-1',
    });

    expect(result).toEqual({
      sessionId: 'sess-live',
      title: 'Fix sidebar blur race',
    });
    expect(resolveTrustedClientId).toHaveBeenCalledWith(liveEntry, 'client-1');
    expect(beginSideRequest).toHaveBeenCalledWith(liveEntry);
    expect(endSideRequest).toHaveBeenCalledOnce();
    expect(withEnsuredWorkspaceControl).not.toHaveBeenCalled();
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
      expect.objectContaining({
        sessionId: 'sess-live',
        requestId: expect.any(String),
      }),
    );
    // The 30s bridge backstop must wrap the RPC with the real timeout and
    // method label, not be a silently-removed identity wrapper.
    expect(withTimeoutCalls).toContainEqual({
      timeoutMs: SESSION_TITLE_SUGGESTION_TIMEOUT_MS,
      label: SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
    });
  });

  it('releases the side request when the live title RPC rejects', async () => {
    const extMethod = vi.fn(async () => {
      throw Object.assign(new Error('boom'), { code: -32000 });
    });
    const liveEntry: TitleSuggestionSessionEntry = {
      sessionId: 'sess-live',
      connection: { extMethod } as unknown as ClientSideConnection,
    };
    const { deps, endSideRequest } = createDeps({
      liveEntry,
      liveInfo: {
        connection: liveEntry.connection,
        harness: { isDying: false },
      },
    });

    await expect(
      runSuggestSessionTitle(deps, 'sess-live', undefined, {
        clientId: 'client-1',
      }),
    ).rejects.toThrow();
    // A live rejection must not leak sideRequestCount (session busy forever).
    expect(endSideRequest).toHaveBeenCalledOnce();
  });

  it('rejects an unattached client even when the live channel is missing or dying', async () => {
    const channels: Array<TitleSuggestionChannelInfo | undefined> = [
      undefined,
      {
        connection: { extMethod: vi.fn() } as unknown as ClientSideConnection,
        harness: { isDying: true },
      },
    ];
    for (const liveInfo of channels) {
      const liveEntry: TitleSuggestionSessionEntry = {
        sessionId: 'sess-live',
        connection: { extMethod: vi.fn() } as unknown as ClientSideConnection,
      };
      const { deps, withEnsuredWorkspaceControl, workspaceExtMethod } =
        createDeps({
          liveEntry,
          liveInfo,
          resolveTrustedClientId: vi.fn(() => {
            throw new InvalidClientIdError('sess-live', 'client-B');
          }),
        });

      await expect(
        runSuggestSessionTitle(deps, 'sess-live', undefined, {
          clientId: 'client-B',
        }),
      ).rejects.toBeInstanceOf(InvalidClientIdError);
      expect(withEnsuredWorkspaceControl).not.toHaveBeenCalled();
      expect(workspaceExtMethod).not.toHaveBeenCalled();
    }
  });

  it('routes cold/archived sessions through the ensured workspace control channel', async () => {
    const workspaceExtMethod = vi.fn(async () => ({
      sessionId: 'sess-cold',
      title: 'Refactor auth middleware',
    }));
    const { deps, withEnsuredWorkspaceControl } = createDeps({
      workspaceExtMethod,
    });

    const result = await runSuggestSessionTitle(deps, 'sess-cold', {
      archiveState: 'archived',
      storageSessionId: 'storage-1',
    });

    expect(result).toEqual({
      sessionId: 'sess-cold',
      title: 'Refactor auth middleware',
    });
    expect(withEnsuredWorkspaceControl).toHaveBeenCalledOnce();
    expect(workspaceExtMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
      expect.objectContaining({
        sessionId: 'sess-cold',
        archiveState: 'archived',
        storageSessionId: 'storage-1',
        requestId: expect.any(String),
      }),
    );
  });

  it('returns aborted immediately without invoking RPC when signal is already aborted', async () => {
    const workspaceExtMethod = vi.fn();
    const { deps, withEnsuredWorkspaceControl } = createDeps({
      workspaceExtMethod,
    });
    const controller = new AbortController();
    controller.abort();

    const result = await runSuggestSessionTitle(deps, 'sess-cold', {
      signal: controller.signal,
    });

    expect(result).toEqual({
      sessionId: 'sess-cold',
      title: null,
      reason: 'aborted',
    });
    expect(withEnsuredWorkspaceControl).not.toHaveBeenCalled();
    expect(workspaceExtMethod).not.toHaveBeenCalled();
  });

  it('sends cancel ext-method and resolves aborted when caller aborts mid-flight', async () => {
    let capturedRequestId: string | undefined;
    const workspaceExtMethod = vi.fn(
      (method: string, params: Record<string, unknown>) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest) {
          capturedRequestId = params['requestId'] as string;
          return new Promise(() => {});
        }
        return Promise.resolve({ cancelled: true });
      },
    );
    const { deps } = createDeps({ workspaceExtMethod });
    const controller = new AbortController();

    const pending = runSuggestSessionTitle(deps, 'sess-cold', {
      signal: controller.signal,
    });
    await Promise.resolve();
    controller.abort();

    const result = await pending;
    expect(result).toEqual({
      sessionId: 'sess-cold',
      title: null,
      reason: 'aborted',
    });
    expect(workspaceExtMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel,
      { requestId: capturedRequestId },
    );
  });

  it('maps JSON-RPC resourceNotFound and session_conflict to domain bridge errors', async () => {
    const notFoundDeps = createDeps({
      workspaceExtMethod: vi.fn(async () => {
        throw Object.assign(new Error('not found'), { code: -32002 });
      }),
    });
    await expect(
      runSuggestSessionTitle(notFoundDeps.deps, 'sess-missing'),
    ).rejects.toBeInstanceOf(SessionNotFoundError);

    const conflictDeps = createDeps({
      workspaceExtMethod: vi.fn(async () => {
        throw Object.assign(new Error('conflict'), {
          code: -32602,
          data: { errorKind: 'session_conflict' },
        });
      }),
    });
    await expect(
      runSuggestSessionTitle(conflictDeps.deps, 'sess-conflict'),
    ).rejects.toBeInstanceOf(SessionConflictError);
  });

  it('preserves recognized failure reasons and drops unknown reasons', async () => {
    const emptyDeps = createDeps({
      workspaceExtMethod: vi.fn(async () => ({
        sessionId: 'sess-empty',
        title: null,
        reason: 'empty_history',
      })),
    });
    expect(await runSuggestSessionTitle(emptyDeps.deps, 'sess-empty')).toEqual({
      sessionId: 'sess-empty',
      title: null,
      reason: 'empty_history',
    });

    const rateLimitedDeps = createDeps({
      workspaceExtMethod: vi.fn(async () => ({
        sessionId: 'sess-limited',
        title: null,
        reason: 'rate_limited',
      })),
    });
    expect(
      await runSuggestSessionTitle(rateLimitedDeps.deps, 'sess-limited'),
    ).toEqual({
      sessionId: 'sess-limited',
      title: null,
      reason: 'rate_limited',
    });

    const unknownDeps = createDeps({
      workspaceExtMethod: vi.fn(async () => ({
        sessionId: 'sess-weird',
        title: '   ',
        reason: 'unexpected_reason',
      })),
    });
    expect(
      await runSuggestSessionTitle(unknownDeps.deps, 'sess-weird'),
    ).toEqual({
      sessionId: 'sess-weird',
      title: null,
    });
  });

  it('routes a trusted client to workspace control when the live channel is missing or dying and rejects untrusted clients before beginSideRequest', async () => {
    const workspaceExtMethod = vi.fn(async () => ({
      sessionId: 'sess-live',
      title: 'Fallback control title',
    }));
    const liveEntry: TitleSuggestionSessionEntry = {
      sessionId: 'sess-live',
      connection: { extMethod: vi.fn() } as unknown as ClientSideConnection,
    };
    const fallback = createDeps({
      liveEntry,
      liveInfo: {
        connection: liveEntry.connection,
        harness: { isDying: true },
      },
      workspaceExtMethod,
    });
    expect(
      await runSuggestSessionTitle(fallback.deps, 'sess-live', undefined, {
        clientId: 'client-1',
      }),
    ).toEqual({ sessionId: 'sess-live', title: 'Fallback control title' });
    expect(fallback.resolveTrustedClientId).toHaveBeenCalledWith(
      liveEntry,
      'client-1',
    );
    expect(fallback.beginSideRequest).not.toHaveBeenCalled();
    expect(fallback.withEnsuredWorkspaceControl).toHaveBeenCalledOnce();

    const untrusted = createDeps({
      liveEntry,
      liveInfo: {
        connection: liveEntry.connection,
        harness: { isDying: false },
      },
      resolveTrustedClientId: vi.fn(() => {
        throw new InvalidClientIdError('sess-live', 'client-B');
      }),
    });
    await expect(
      runSuggestSessionTitle(untrusted.deps, 'sess-live', undefined, {
        clientId: 'client-B',
      }),
    ).rejects.toBeInstanceOf(InvalidClientIdError);
    expect(untrusted.beginSideRequest).not.toHaveBeenCalled();
  });

  it('rejects in-flight title suggestion when the channel closes', async () => {
    const channelCloseError = new Error('channel closed');
    let triggerClose!: (err: Error) => void;
    const channelClosedReject = new Promise<never>((_resolve, reject) => {
      triggerClose = reject;
    });
    const { deps } = createDeps({
      workspaceExtMethod: vi.fn(() => new Promise(() => {})),
      channelClosedReject,
    });

    const pending = runSuggestSessionTitle(deps, 'sess-cold');
    await Promise.resolve();
    triggerClose(channelCloseError);

    await expect(pending).rejects.toBe(channelCloseError);
  });
});
