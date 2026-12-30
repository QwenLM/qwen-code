// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { expect, it } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';

const dialog = '[data-dialog-title="Connect a Provider"]';

it.each([
  'empty',
  'loading',
  'failed',
  'restricted',
  'configured',
  'visible model',
  'other workspace',
  'active session',
])(
  'offers first model setup only for an empty workspace: %s',
  async (state) => {
    mockConnection.sessionId = state === 'active session' ? 's1' : undefined;
    mockConnection.currentModel = 'coder-model';
    mockConnection.models = [
      { id: state === 'visible model' ? 'demo' : 'coder-model(qwen-oauth)' },
    ];
    if (state !== 'loading') {
      mockConnection.providers = {
        v: 1,
        initialized: state !== 'failed',
        providers: [],
        workspaceCwd: state === 'other workspace' ? '/other' : '/workspace',
        current: {
          modelId: 'coder-model',
          authType: state === 'configured' ? 'openai' : undefined,
        },
      };
    }
    const { container } = renderApp({
      modelManagement: { allowAdd: state !== 'restricted' },
    });
    await flush();
    const connect = testState.latestChatEditorProps?.onConnectModel;
    expect(Boolean(connect)).toBe(state === 'empty');
    if (connect) {
      act(() => connect());
      expect(container.querySelector(dialog)).not.toBeNull();
    }
  },
);

it.each([true, false])(
  'respects allowAdd=%s on first-send model authentication',
  async (allowAdd) => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        500,
        {
          code: -32000,
          error:
            'Authentication required: Use /auth to sign in or configure a model first.',
          data: { authMethods: [{ id: 'openai' }] },
        },
        'auth',
      ),
    );
    const { container } = renderApp({ modelManagement: { allowAdd } });
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first');
    });
    await flush();
    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    expect(Boolean(container.querySelector(dialog))).toBe(allowAdd);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  },
);
