/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createAndAttachSessionForPrompt } from './sessionPreparation';

type CreateSessionArgs = Parameters<typeof createAndAttachSessionForPrompt>[0];

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createSessionActions(
  overrides: Partial<CreateSessionArgs['sessionActions']> = {},
): CreateSessionArgs['sessionActions'] {
  return {
    createSession: vi.fn(async () => ({ sessionId: 'session-1' })),
    attachSession: vi.fn(async () => undefined),
    clearSession: vi.fn(async () => undefined),
    releaseSession: vi.fn(async () => undefined),
    setApprovalMode: vi.fn(async () => ({ mode: 'plan' })),
    setModel: vi.fn(async () => ({ model: 'qwen3' })),
    setReasoningEffort: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('createAndAttachSessionForPrompt S3 fast path', () => {
  it('folds sanitized displayName and titleSource into workspace createSession', async () => {
    const actions = createSessionActions({
      createSession: vi.fn(async () => ({
        sessionId: 'session-1',
        displayName: 'Fix nav bar',
      })),
    });

    await createAndAttachSessionForPrompt({
      sessionActions: actions,
      workspaceCwd: '/workspace',
      sessionContext: { kind: 'workspace', cwd: '/workspace' },
      displayName: '  Fix nav bar  ',
      titleSource: 'auto',
      getCurrentSessionId: () => 'session-1',
    });

    expect(actions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace',
        displayName: 'Fix nav bar',
        titleSource: 'auto',
      }),
    );
  });

  it('truncates create displayName to 200 UTF-16 code units', async () => {
    const actions = createSessionActions();
    await createAndAttachSessionForPrompt({
      sessionActions: actions,
      workspaceCwd: '/workspace',
      displayName: 'a'.repeat(300),
      titleSource: 'auto',
      getCurrentSessionId: () => 'session-1',
    });
    expect(actions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'a'.repeat(200),
        titleSource: 'auto',
      }),
    );
  });

  it('omits displayName when empty, control-char, or standalone', async () => {
    for (const invalidDisplayName of ['', ' \t ', 'bad\ntitle']) {
      const wsActions = createSessionActions();
      await createAndAttachSessionForPrompt({
        sessionActions: wsActions,
        workspaceCwd: '/workspace',
        displayName: invalidDisplayName,
        titleSource: 'manual',
        getCurrentSessionId: () => 'session-1',
      });
      expect(wsActions.createSession).not.toHaveBeenCalledWith(
        expect.objectContaining({ displayName: expect.anything() }),
      );
      expect(wsActions.createSession).not.toHaveBeenCalledWith(
        expect.objectContaining({ titleSource: expect.anything() }),
      );
    }

    const standaloneActions = createSessionActions();
    await createAndAttachSessionForPrompt({
      sessionActions: standaloneActions,
      sessionContext: { kind: 'standalone' },
      displayName: 'Standalone title',
      titleSource: 'auto',
      getCurrentSessionId: () => 'session-1',
    });
    expect(standaloneActions.createSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ displayName: expect.anything() }),
    );
  });

  it('does not block attachSession on async fallback work started in onSessionMetadataFallback', async () => {
    const fallbackPending = createDeferred<void>();
    const order: string[] = [];
    const actions = createSessionActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return { sessionId: 'session-1' };
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
    });

    await createAndAttachSessionForPrompt({
      sessionActions: actions,
      workspaceCwd: '/workspace',
      displayName: 'Async title',
      onSessionAllocated: () => {
        order.push('allocated');
      },
      onSessionMetadataFallback: (_sessionId, _detached, created) => {
        order.push(`fallback:${String(created.displayName)}`);
        void fallbackPending.promise.then(() => {
          order.push('fallback-settled');
        });
      },
      getCurrentSessionId: () => 'session-1',
    });

    expect(order).toEqual([
      'create',
      'allocated',
      'fallback:undefined',
      'attach',
    ]);
    fallbackPending.resolve();
    await fallbackPending.promise;
  });

  it('skips all post-create model/plan/reasoning setters when POST /session confirms startupConfig + planModeApplied', async () => {
    const actions = createSessionActions({
      createSession: vi.fn(async () => ({
        sessionId: 'session-1',
        modelApplied: true,
        planModeApplied: true,
        displayName: 'Ship S3',
      })),
    });

    await createAndAttachSessionForPrompt({
      sessionActions: actions,
      workspaceCwd: '/workspace',
      modelId: 'gpt-5.4(openai)',
      reasoningEffort: 'high',
      supportsSessionStartupConfig: true,
      modeId: 'default',
      planMode: true,
      displayName: 'Ship S3',
      titleSource: 'auto',
      getCurrentSessionId: () => 'session-1',
    });

    expect(actions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        startupConfig: {
          modelServiceId: 'gpt-5.4(openai)',
          reasoningEffort: 'high',
        },
        approvalMode: 'default',
        planMode: true,
        displayName: 'Ship S3',
        titleSource: 'auto',
      }),
    );
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(actions.setApprovalMode).not.toHaveBeenCalled();
    expect(actions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it('preserves detached navigation, superseded abort, external onSessionCreated failure, and planMode/reasoningEffort rollbacks', async () => {
    // 1. Navigation away during create keeps detachedSession and skips attachSession.
    const detachedClient = {
      sessionId: 'session-detached',
      close: vi.fn(async () => undefined),
      updateMetadata: vi.fn(async () => ({ displayName: 'Detached' })),
    };
    const navActions = createSessionActions({
      createSession: vi.fn(async (opts) => {
        if (opts?.navigationOutcome) opts.navigationOutcome.bound = false;
        return detachedClient;
      }),
    });
    const navResult = await createAndAttachSessionForPrompt({
      sessionActions: navActions,
      workspaceCwd: '/workspace',
      displayName: 'Detached',
      getCurrentSessionId: () => 'other-session',
    });
    expect(navResult.detachedSession).toBe(detachedClient);
    expect(navActions.attachSession).not.toHaveBeenCalled();

    // 2. Superseded attachSession does not release/clear the session.
    const supersededActions = createSessionActions({
      attachSession: vi.fn(async () => {
        throw new DOMException(
          'Session load superseded by a newer request',
          'AbortError',
        );
      }),
    });
    await expect(
      createAndAttachSessionForPrompt({
        sessionActions: supersededActions,
        workspaceCwd: '/workspace',
        displayName: 'Superseded',
        getCurrentSessionId: () => 'session-1',
        warn: vi.fn(),
      }),
    ).rejects.toThrow('superseded');
    expect(supersededActions.releaseSession).not.toHaveBeenCalled();
    expect(supersededActions.clearSession).not.toHaveBeenCalled();

    // 3. External onSessionCreated rejection releases and clears the created session.
    const rejectActions = createSessionActions();
    await expect(
      createAndAttachSessionForPrompt({
        sessionActions: rejectActions,
        workspaceCwd: '/workspace',
        displayName: 'Rejected',
        onSessionCreated: async () => {
          throw new Error('host veto');
        },
        getCurrentSessionId: () => 'session-1',
      }),
    ).rejects.toThrow('host veto');
    expect(rejectActions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(rejectActions.clearSession).toHaveBeenCalledOnce();

    // 4. Fallback planMode failure still rolls back the session.
    const planFailActions = createSessionActions({
      setApprovalMode: vi.fn(async () => {
        throw new Error('plan denied');
      }),
    });
    await expect(
      createAndAttachSessionForPrompt({
        sessionActions: planFailActions,
        workspaceCwd: '/workspace',
        modeId: 'default',
        planMode: true,
        getCurrentSessionId: () => 'session-1',
      }),
    ).rejects.toThrow('plan denied');
    expect(planFailActions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(planFailActions.clearSession).toHaveBeenCalledOnce();

    // 5. Fallback reasoningEffort failure still rolls back the session.
    const effortFailActions = createSessionActions({
      setReasoningEffort: vi.fn(async () => {
        throw new Error('effort unsupported');
      }),
    });
    await expect(
      createAndAttachSessionForPrompt({
        sessionActions: effortFailActions,
        workspaceCwd: '/workspace',
        reasoningEffort: 'high',
        getCurrentSessionId: () => 'session-1',
      }),
    ).rejects.toThrow('effort unsupported');
    expect(effortFailActions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(effortFailActions.clearSession).toHaveBeenCalledOnce();
  });
});
