// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  mockConnection,
  mockSessionActions,
  rawEnqueuePrompt,
  renderApp,
  editorFocus,
  flush,
  testState,
} from './test/app-fixture';

describe('App typed /compress', () => {
  it('routes typed /compress through compression controls when the builtin command is available', async () => {
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.sendPrompt.mockReturnValueOnce(new Promise(() => {}));
    renderApp();
    await flush();
    await act(async () => {
      expect(testState.latestChatEditorProps!.onSubmit('/compress')).toBe(true);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      '/compress',
      { suppressInputHistory: true },
    );
    expect(
      testState.latestChatEditorProps!.contextUsageControls?.compressing,
    ).toBe(true);
    expect(
      document.body.querySelector(
        '[data-web-shell-streaming-status], [data-testid="streaming-status"]',
      ),
    ).not.toBeNull();
    expect(
      document.body.querySelector('[data-web-shell-composer-compression]'),
    ).toBeNull();
  });

  it('forwards focus instructions typed after /compress', async () => {
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.sendPrompt.mockReturnValueOnce(new Promise(() => {}));
    renderApp();
    await flush();
    await act(async () => {
      expect(
        testState.latestChatEditorProps!.onSubmit('/compress focus on API'),
      ).toBe(true);
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      '/compress focus on API',
      { suppressInputHistory: true },
    );
  });

  it('does not refocus the editor after a strip action on coarse pointers', async () => {
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    mockSessionActions.sendPrompt.mockRejectedValueOnce(new Error('boom'));
    const original = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(hover: none) and (pointer: coarse)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    try {
      const { container } = renderApp();
      await flush();
      await act(async () => {
        expect(testState.latestChatEditorProps!.onSubmit('/compress')).toBe(
          true,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      const strip = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-compression]',
      );
      expect(strip?.dataset['result']).toBe('failed');
      const dismissButton = strip!.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss"]',
      )!;
      await act(async () => {
        dismissButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-web-shell-composer-compression]'),
      ).toBeNull();
      expect(editorFocus).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) {
        delete (window as unknown as { matchMedia?: unknown }).matchMedia;
      } else {
        Object.defineProperty(window, 'matchMedia', {
          configurable: true,
          writable: true,
          value: original,
        });
      }
    }
  });

  it.each([
    [
      'images',
      [{ data: 'image-data', media_type: 'image/png' }],
      undefined,
      undefined,
    ],
    ['files', undefined, [{ name: 'notes.txt' }], undefined],
    [
      'input annotations',
      undefined,
      undefined,
      {
        inputAnnotations: [
          {
            start: 0,
            end: 9,
            text: '/compress',
            type: 'file',
            data: { path: 'notes.txt' },
          },
        ],
      },
    ],
  ])(
    'rejects /compress with %s on the main composer',
    async (_kind, images, files, metadata) => {
      mockConnection.commands = [
        { name: 'compress', description: '', source: 'builtin-command' },
      ];
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();
      let accepted: boolean | void;
      await act(async () => {
        accepted = testState.latestChatEditorProps!.onSubmit(
          '/compress',
          images,
          files,
          undefined,
          metadata,
        );
        await flush();
      });
      expect(accepted).toBe(false);
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Remove attachments before /compress.',
      );
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    },
  );
});

describe('App typed /compress fallback', () => {
  it('forwards typed /compress when context usage is disabled', async () => {
    mockSessionActions.sendPrompt.mockResolvedValue({ stopReason: 'end_turn' });
    renderApp({ backendCapabilities: { contextUsage: false } });
    await flush();
    await act(async () => {
      testState.latestChatEditorProps!.onSubmit('/compress');
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt.mock.calls.at(-1)![0]).toBe(
      '/compress',
    );
    expect(
      mockSessionActions.sendPrompt.mock.calls.at(-1)![1],
    ).not.toHaveProperty('suppressInputHistory');
  });

  it('queues typed /compress mid-turn when compression controls cannot run', async () => {
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    testState.streamingState = 'responding';
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps!.onSubmit('/compress');
      await Promise.resolve();
    });
    expect(rawEnqueuePrompt).toHaveBeenCalled();
    expect(rawEnqueuePrompt.mock.calls.at(-1)![0]).toBe('/compress');
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });
});
