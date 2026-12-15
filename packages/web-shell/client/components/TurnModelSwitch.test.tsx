// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { getRetryableTurnError } from '../utils/promptAdmission';
import { SessionRecoveryBanner } from './SessionRecoveryBanner';
import { isModelTurnError, TurnModelSwitch } from './TurnModelSwitch';

const state = vi.hoisted(() => ({
  current: true,
  resume: vi.fn(),
  recovery: {
    kind: 'interrupted_prompt' as const,
    canContinue: true,
    cancellationConfirmationId: 'cancel-a',
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({
    status: 'connected',
    sessionId: 'a',
    clientId: 'tab',
    currentModel: 'alpha',
    context: { sessionId: 'a', recovery: state.recovery },
  }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => state.current }),
  }),
  useActions: () => ({ continueSession: state.resume }),
  useStreamingState: () => 'idle',
}));
vi.mock('./ui/select', () => ({
  Select: ({
    onValueChange,
    children,
  }: {
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <button data-select onClick={() => onValueChange('beta(openai)')}>
      {children}
    </button>
  ),
  SelectTrigger: ({ children }: { children: ReactNode }) => children,
  SelectItem: () => null,
  SelectContent: () => null,
}));

const error = {
  kind: 'error',
  source: 'turn_error',
  text: 'terminated',
  id: 'e',
  createdAt: 1,
  updatedAt: 1,
  clientReceivedAt: 1,
} as const;
it('only offers model retry for recognized turn failures', () => {
  expect(isModelTurnError(error)).toBe(true);
  expect(
    isModelTurnError({
      ...error,
      text: 'interrupted',
      errorKind: 'model_stream_interrupted',
    }),
  ).toBe(true);
  expect(isModelTurnError({ ...error, text: 'limited', code: '429' })).toBe(
    true,
  );
  expect(isModelTurnError({ ...error, source: 'tool', code: '429' })).toBe(
    false,
  );
  expect(isModelTurnError({ ...error, errorKind: 'loop_detected' })).toBe(
    false,
  );
  expect(
    isModelTurnError({ ...error, text: 'tool failed: 429', code: '-32603' }),
  ).toBe(false);
});
it('preserves the original error only through hidden model status', () => {
  const status = {
    ...error,
    id: 's',
    kind: 'status' as const,
    source: undefined,
    text: 'Model switched: beta(openai)',
  };
  expect(getRetryableTurnError([error, status])).toBe(error);
  expect(
    getRetryableTurnError([error, { ...status, source: 'tool' }]),
  ).toBeUndefined();
  expect(
    getRetryableTurnError([error, { ...status, text: 'Other' }]),
  ).toBeUndefined();
});

describe('session-only recovery', () => {
  let root: Root;
  const idle = {
    sessionId: 'a',
    workspaceCwd: '/demo',
    hasActivePrompt: false,
    pendingPromptCount: 0,
    activeWorkState: 'idle' as const,
    hasTurnError: true,
  };
  const fresh = {
    v: 1 as const,
    sessionId: 'a',
    workspaceCwd: '/demo',
    state: { models: { currentModelId: 'beta(openai)' } },
    recovery: state.recovery,
  };
  const client = {
    sessionStatus: vi.fn(async () => idle),
    setSessionModel: vi.fn(async () => ({})),
    sessionContext: vi.fn(async () => fresh),
  };
  const retry = vi.fn();
  const models = [{ id: 'beta(openai)', label: 'Beta' }];
  const lock = { current: false };
  function render(resume = false) {
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          {resume ? (
            <SessionRecoveryBanner recoveryModels={{ client, models, lock }} />
          ) : (
            <TurnModelSwitch
              client={client}
              models={models}
              lock={lock}
              action="retry"
              onRecover={retry}
            />
          )}
        </I18nProvider>,
      ),
    );
    return document.querySelector<HTMLButtonElement>('[data-select]')!;
  }
  beforeEach(() => {
    state.current = true;
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
  it('confirms the risk and retries once after the exact selector is active', async () => {
    const trigger = render();
    expect(trigger.textContent).toBe('换模型重试');
    await act(async () => {
      trigger.click();
      trigger.click();
    });
    expect(window.confirm).toHaveBeenCalledWith(
      expect.stringContaining('可能造成重复'),
    );
    expect(client.setSessionModel).toHaveBeenCalledExactlyOnceWith(
      'a',
      'beta(openai)',
      'tab',
      { persistDefault: false },
    );
    expect(client.sessionContext).toHaveBeenCalledWith('a', 'tab');
    expect(retry).toHaveBeenCalledOnce();
  });
  it('never switches on declined confirmation or queued work', async () => {
    const trigger = render();
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await act(async () => trigger.click());
    expect(client.sessionStatus).not.toHaveBeenCalled();
    client.sessionStatus.mockResolvedValueOnce({
      ...idle,
      pendingPromptCount: 1,
    });
    await act(async () => trigger.click());
    expect(client.setSessionModel).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });
  it.each([
    'owner',
    'wrong session',
    'pending',
    'busy',
    'failure',
    'wrong provider',
  ])('does not replay after %s', async (scenario) => {
    const trigger = render();
    if (scenario === 'owner')
      client.setSessionModel.mockImplementationOnce(async () => {
        state.current = false;
        return {};
      });
    if (scenario === 'wrong session')
      client.sessionContext.mockResolvedValueOnce({ ...fresh, sessionId: 'b' });
    if (scenario === 'pending' || scenario === 'wrong provider')
      client.sessionContext.mockResolvedValueOnce({
        ...fresh,
        state: {
          models: {
            currentModelId: scenario === 'pending' ? 'alpha' : 'beta(other)',
          },
        },
      });
    if (scenario === 'busy')
      client.sessionStatus
        .mockResolvedValueOnce(idle)
        .mockResolvedValueOnce({ ...idle, hasActivePrompt: true });
    if (scenario === 'failure')
      client.setSessionModel.mockRejectedValueOnce(new Error('failed'));
    await act(async () => trigger.click());
    expect(client.setSessionModel).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });
  it('continues only with the original cancellation identity and confirmation', async () => {
    const trigger = render(true);
    expect(trigger.textContent).toBe('换模型继续');
    client.sessionContext.mockResolvedValueOnce({
      ...fresh,
      recovery: { ...state.recovery, cancellationConfirmationId: 'other' },
    });
    await act(async () => trigger.click());
    expect(state.resume).not.toHaveBeenCalled();
    await act(async () => trigger.click());
    expect(window.confirm).toHaveBeenCalledTimes(3);
    expect(state.resume).toHaveBeenCalledExactlyOnceWith({
      confirmCancellation: 'cancel-a',
    });
    expect(retry).not.toHaveBeenCalled();
  });
});
