// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { flush, mockStore, renderApp, testState } from './test/app-fixture';

describe('App /bug desktop opener', () => {
  it('opens /bug in the system browser via Tauri opener in Desktop shell instead of window.open', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const previousTauri = (window as { __TAURI__?: unknown }).__TAURI__;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    try {
      renderApp({});
      await flush();
      mockStore.dispatch.mockClear();

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('/bug desktop motion bug');
        await vi.waitFor(() => {
          expect(invoke).toHaveBeenCalledTimes(1);
        });
      });

      expect(openSpy).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
        url: expect.stringContaining(
          'https://github.com/QwenLM/qwen-code/issues/new?template=bug_report.yml&title=desktop%20motion%20bug',
        ),
      });
      await vi.waitFor(() => {
        expect(mockStore.dispatch).toHaveBeenCalledWith([
          expect.objectContaining({
            type: 'status',
            text: 'Bug report opened in a new tab.',
          }),
        ]);
      });
    } finally {
      openSpy.mockRestore();
      if (previousTauri === undefined) {
        delete (window as { __TAURI__?: unknown }).__TAURI__;
      } else {
        (window as { __TAURI__?: unknown }).__TAURI__ = previousTauri;
      }
    }
  });

  it('surfaces a command failure when Desktop opener rejects /bug', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('opener failed'));
    const previousTauri = (window as { __TAURI__?: unknown }).__TAURI__;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    try {
      renderApp({});
      await flush();
      mockStore.dispatch.mockClear();

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('/bug broken opener');
        await vi.waitFor(() => {
          expect(invoke).toHaveBeenCalledTimes(1);
        });
      });

      expect(openSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(mockStore.dispatch).toHaveBeenCalledWith([
          expect.objectContaining({
            type: 'status',
            text: 'Command failed.',
          }),
        ]);
      });
    } finally {
      openSpy.mockRestore();
      if (previousTauri === undefined) {
        delete (window as { __TAURI__?: unknown }).__TAURI__;
      } else {
        (window as { __TAURI__?: unknown }).__TAURI__ = previousTauri;
      }
    }
  });
});
