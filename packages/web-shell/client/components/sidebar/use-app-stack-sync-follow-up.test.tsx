// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  activeGoalSnapshot,
  deferred,
  editorClear,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  rawEnqueuePrompt,
  renderApp,
  testState,
} from '../../test/app-fixture';

const prompt = 'Stack sync request from the Web Shell.';
const sync = () =>
  testState.sendStackSyncFollowUp!('session-1', prompt, '/tmp/project');

describe('App stack sync to a downstream session', () => {
  const send = () =>
    testState.sendStackSyncFollowUp!('session-2', prompt, '/tmp/project');

  it('does not report a lost or mismatched acknowledgement as refusal or success', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    const post = mockWorkspace.client.sendToSubSession
      .mockReset()
      .mockRejectedValueOnce(new TypeError('lost response'))
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          { code: 'sub_session_send_refused' },
          'timeout after dispatch',
        ),
      )
      .mockResolvedValueOnce({ sessionId: 'wrong-target' });
    renderApp({ language: 'en' });
    await flush();
    await act(async () => {
      for (let i = 1; i <= 3; i++) {
        await expect(send()).rejects.toMatchObject({
          name: 'StackSyncDeliveryUncertainError',
        });
        expect(post).toHaveBeenCalledTimes(i);
      }
    });
    expect(post).toHaveBeenCalledWith(
      'session-1',
      { prompt, targetSessionId: 'session-2' },
      'client-1',
    );
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('treats an SDK-marked preflight refusal as retryable', async () => {
    const { DaemonClient } = await import('@qwen-code/sdk/daemon');
    const preflight = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: vi.fn(async () => {
        throw new TypeError('preflight offline');
      }),
    });
    const marked = await preflight
      .sendToSubSession('session-1', {
        prompt,
        daemon: 'peer',
        workspace: '/tmp/project',
      })
      .catch((error: unknown) => error);
    const bindingChanged = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: vi.fn(async () =>
        Response.json({
          features: ['session_sub_session_send_managed'],
          managedSubSessionBinding: 'other',
        }),
      ),
    });
    const bindingError = await bindingChanged
      .sendToSubSession('session-1', {
        prompt,
        workspace: 'managed:ws',
        managedSubSessionBinding: 'here',
      })
      .catch((error: unknown) => error);
    const capabilitiesDown = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: vi.fn(async () => Response.json({}, { status: 500 })),
    });
    const capabilitiesError = await capabilitiesDown
      .sendToSubSession('session-1', {
        prompt,
        daemon: 'peer',
        workspace: '/tmp/project',
      })
      .catch((error: unknown) => error);
    const post = mockWorkspace.client.sendToSubSession
      .mockReset()
      .mockRejectedValueOnce(marked)
      .mockRejectedValueOnce(bindingError)
      .mockRejectedValueOnce(capabilitiesError)
      .mockResolvedValueOnce({ sessionId: 'session-2' });
    renderApp({ language: 'en' });
    await flush();
    await act(async () => {
      await expect(send()).rejects.toThrow('not accepted');
      await expect(send()).rejects.toThrow('not accepted');
      await expect(send()).rejects.toThrow('not accepted');
      await expect(send()).resolves.toBeUndefined();
    });
    expect(post).toHaveBeenCalledTimes(4);
  });

  it('treats local launch refusal reasons and binding mismatches as retryable', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    const post = mockWorkspace.client.sendToSubSession
      .mockReset()
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          { code: 'sub_session_send_refused', reason: 'too_many' },
          'Too many concurrent sub-sessions.',
        ),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          { code: 'managed_sub_session_binding_mismatch' },
          'binding changed',
        ),
      )
      .mockResolvedValueOnce({ sessionId: 'session-2' });
    renderApp({ language: 'en' });
    await flush();
    await act(async () => {
      await expect(send()).rejects.toMatchObject({ name: 'Error' });
      await expect(send()).rejects.toMatchObject({ name: 'Error' });
      await expect(send()).resolves.toBeUndefined();
    });
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('keeps preflight and explicit rejections retryable', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    const post = mockWorkspace.client.sendToSubSession
      .mockReset()
      .mockRejectedValueOnce(new DaemonHttpError(403, {}, 'denied'))
      .mockResolvedValueOnce({ sessionId: 'session-2' });
    const onSubmitBefore = vi
      .fn()
      .mockRejectedValueOnce(new Error('host refusal'));
    renderApp({ language: 'en', onSubmitBefore });
    await flush();
    await act(async () => {
      await expect(send()).rejects.toThrow('not accepted');
      expect(post).not.toHaveBeenCalled();
      await expect(send()).rejects.toThrow('not accepted');
      await expect(send()).resolves.toBeUndefined();
    });
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe('App stack sync in the current session', () => {
  it('queues only the sync prompt without clearing an unrelated draft', async () => {
    testState.streamingState = 'responding';
    renderApp({ language: 'en' });
    await flush();
    testState.prompt = 'unfinished draft';
    await act(async () => {
      await sync();
    });
    expect(rawEnqueuePrompt.mock.calls.at(-1)?.[0]).toBe(prompt);
    expect(rawEnqueuePrompt.mock.calls.at(-1)?.[9]).toBe(true);
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('unfinished draft');
  });

  it('preserves the draft and waits for admission after host preparation', async () => {
    const preparation = deferred<undefined>();
    const prepareSubmit = vi.fn(() => preparation.promise);
    mockSessionActions.sendPrompt.mockImplementationOnce(
      async (_text, options) => {
        options.onAdmitted({ promptId: 'sync' });
      },
    );
    renderApp({ language: 'en', prepareSubmit });
    await flush();
    testState.prompt = 'unfinished draft';
    const sent = vi.fn();
    await act(async () => {
      const result = sync().then(sent);
      await Promise.resolve();
      expect(sent).not.toHaveBeenCalled();
      preparation.resolve(undefined);
      await result;
    });
    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(sent).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt.mock.calls[0]?.[0]).toBe(prompt);
    expect(mockSessionActions.sendPrompt.mock.calls[0]?.[1]).toMatchObject({
      suppressInputHistory: true,
    });
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('unfinished draft');
  });

  it('keeps the editor empty when the session refuses a sync before admission', async () => {
    mockSessionActions.sendPrompt.mockRejectedValueOnce(new Error('refused'));
    renderApp({ language: 'en' });
    await flush();
    testState.prompt = '';
    await act(async () => {
      await expect(sync()).rejects.toThrow('not accepted');
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    expect(editorClear).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('');
  });

  it('reports delivery-unknown when admission started and the connection drops', async () => {
    mockSessionActions.sendPrompt.mockImplementationOnce(
      async (_text, options) => {
        options.onAdmissionStarted?.();
        throw new Error('socket closed');
      },
    );
    renderApp({ language: 'en' });
    await flush();
    await act(async () => {
      await expect(sync()).rejects.toThrow('Delivery could not be confirmed');
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('blocks provider-driven sync while a Goal gate owns the session', async () => {
    mockConnection.goalState = activeGoalSnapshot('ship it');
    renderApp({ language: 'en' });
    await flush();
    await act(async () => {
      await expect(sync()).rejects.toThrow('not accepted');
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('reports an early refusal even when host preparation is configured', async () => {
    mockConnection.loadingTranscript = true;
    const prepareSubmit = vi.fn(async () => undefined);
    renderApp({ language: 'en', prepareSubmit });
    await flush();
    await act(async () => {
      await expect(sync()).rejects.toThrow('not accepted');
    });
    expect(prepareSubmit).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it.each(['idle', 'responding'] as const)(
    'reports a rejected host preflight while %s',
    async (state) => {
      testState.streamingState = state;
      const onSubmitBefore = vi.fn().mockRejectedValue(new Error('cancelled'));
      renderApp({ language: 'en', onSubmitBefore });
      await flush();
      await act(async () => {
        await expect(sync()).rejects.toThrow('not accepted');
      });
      expect(onSubmitBefore).toHaveBeenCalledOnce();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      expect(editorClear).not.toHaveBeenCalled();
    },
  );
});
