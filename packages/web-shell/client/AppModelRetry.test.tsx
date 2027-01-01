// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

const modelError = {
  kind: 'error' as const,
  source: 'turn_error',
  id: 'turn-error-model',
  errorKind: 'model_stream_interrupted' as const,
  text: 'terminated',
};

async function showRetryableModelError() {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  mockWorkspace.client.sessionStatus.mockResolvedValue({
    sessionId: 'session-1',
    workspaceCwd: '/tmp/project',
    hasActivePrompt: false,
    pendingPromptCount: 0,
    hasRunningBackgroundTasks: false,
    activeWorkState: 'idle',
    hasTurnError: true,
  });
  Object.assign(mockWorkspace.client, {
    sessionContext: vi.fn().mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: { models: { currentModelId: 'beta' } },
      recovery: { kind: 'interrupted_prompt', canContinue: true },
    }),
    setSessionModel: vi.fn().mockResolvedValue({}),
  });
  mockConnection.models = [
    { id: 'alpha', label: 'Alpha' },
    { id: 'beta', label: 'Beta' },
  ];
  mockConnection.currentModel = 'alpha';
  const rendered = renderApp();
  await flush();
  testState.prompt = 'recover model';
  await clickSubmit(rendered.container);
  mockSessionActions.sendPrompt.mockClear();
  act(() => {
    testState.blocks = [modelError];
    rendered.rerender();
  });
  await flush();
  return rendered;
}

describe('App model switch recovery wiring', () => {
  it('offers switch model retry for a model turn error', async () => {
    const { container } = await showRetryableModelError();
    expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
    expect(
      container.querySelector('[aria-label="Switch model and retry"]'),
    ).not.toBeNull();
  });

  it('blocks the original retry while continuation holds the recovery lock', async () => {
    const { container, rerender } = await showRetryableModelError();
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
      recovery: { kind: 'interrupted_prompt', canContinue: true },
    };
    rerender();
    await flush();
    const finish = deferred<void>();
    mockSessionActions.continueSession.mockReturnValueOnce(finish.promise);
    const continueButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="session-recovery-banner"] button',
    );
    expect(continueButton?.textContent).toBe('Continue execution');
    const composer = testState.latestChatEditorProps;
    expect(composer).toMatchObject({
      continueAction: { label: 'Continue execution', pending: false },
    });
    await act(async () => {
      composer!.continueAction!.onClick();
      continueButton!.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.continueSession).toHaveBeenCalledOnce();
    const retryButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="retry"]',
    );
    expect(retryButton).not.toBeNull();
    await act(async () => {
      retryButton!.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    await act(async () => {
      finish.resolve();
      await finish.promise;
    });
  });

  it('does not offer the model switch in a stopped runtime', async () => {
    const { container, rerender } = await showRetryableModelError();
    expect(
      container.querySelector('[aria-label="Switch model and retry"]'),
    ).not.toBeNull();
    act(() => {
      mockConnection.runtimeStopped = true;
      rerender();
    });
    await flush();
    expect(
      container.querySelector('[aria-label="Switch model and retry"]'),
    ).toBeNull();
  });
});
