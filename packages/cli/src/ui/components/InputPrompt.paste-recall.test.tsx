/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import {
  markedPaste,
  props,
  mockInputHistory,
  mockBuffer,
  mockedUseInputHistory,
  mockedUseUIState,
  mockedUseAgentViewState,
} from './input-prompt-test-setup.js';
import { renderWithProviders, withProviders } from '../../test-utils/render.js';
import { act } from '@testing-library/react';
import { useState } from 'react';
import { useTextBuffer } from './shared/text-buffer.js';
import {
  InputPrompt,
  wrapClipboardPaste,
  CLIPBOARD_PASTE_FRAMING,
} from './InputPrompt.js';
import { describe, it, expect, vi } from 'vitest';
import type { useUIState } from '../contexts/UIStateContext.js';
import type { useAgentViewState } from '../contexts/AgentViewContext.js';

describe('InputPrompt paste recall', () => {
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  it('submits the draft paste restored by Ctrl+Z after recall', async () => {
    const label = '[Pasted Content 1200 chars]';
    const body = 'B'.repeat(1200);
    function Prompt() {
      const [pastes, setPastes] = useState(new Map([[label, body]]));
      const buffer = useTextBuffer({
        initialText: label,
        viewport: { height: 5, width: 90 },
        isValidPath: () => false,
        pasteHistory: {
          capture: () => pastes,
          restore: (snapshot) => setPastes(new Map(snapshot)),
        },
      });
      return (
        <InputPrompt
          {...props}
          buffer={buffer}
          pendingPastes={pastes}
          onPendingPastesChange={setPastes}
        />
      );
    }
    const { stdin, unmount } = renderWithProviders(<Prompt />);
    const history = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!history) throw new Error('useInputHistory was not called');
    act(() => history.onChange('recalled prompt', 'recall'));
    await flush();
    act(() => stdin.write('\x1a'));
    await flush();
    act(() => stdin.write('\r'));
    await flush();
    expect(props.onSubmit).toHaveBeenCalledWith(
      markedPaste(body),
      expect.objectContaining({
        humanInput: { text: body },
        pasteExpansions: new Map([[label, body]]),
      }),
    );
    unmount();
  });

  it('restores the paste map when history recalls a collapsed paste', async () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'pasted body'.padEnd(1200, 'x');
    const pasteExpansions = new Map([[placeholder, body]]);
    const onPendingPastesChange = vi.fn();
    props.pendingPastes = new Map();
    props.onPendingPastesChange = onPendingPastesChange;
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: placeholder,
          recallText: body,
          pasteExpansions,
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');

    act(() => historyArgs.onChange(body));

    expect(onPendingPastesChange).toHaveBeenCalledWith(pasteExpansions);
    expect(props.buffer.setText).toHaveBeenCalledWith(placeholder);
    unmount();
  });

  it.each(['', ' #2'])(
    'keeps the surviving paste framed after discarding its twin (%j)',
    async (suffix) => {
      const base = '[Pasted Content 1200 chars]';
      const label = base + suffix;
      const body = '/sample '.padEnd(1200, 'x');
      mockedUseUIState.mockReturnValue({
        isFeedbackDialogOpen: false,
        messageQueue: [],
        pendingLlmHistoryItems: [],
        history: [
          {
            id: 1,
            type: 'user',
            text: label,
            recallText: body,
            pasteExpansions: new Map([
              [base, body],
              [base + ' #2', body],
            ]),
          },
        ],
      } as unknown as ReturnType<typeof useUIState>);
      const { stdin, unmount } = renderWithProviders(
        <InputPrompt {...props} />,
      );
      const history = mockedUseInputHistory.mock.calls.at(-1)?.[0];
      if (!history) throw new Error('useInputHistory was not called');
      act(() => history.onChange(body, 'recall'));
      await flush();
      expect(props.buffer.text).toBe(label);
      act(() => stdin.write('\r'));
      await flush();
      expect(props.onSubmit).toHaveBeenCalledWith(
        markedPaste(body),
        expect.objectContaining({
          humanInput: { text: body },
          pasteExpansions: new Map([[label, body]]),
        }),
      );
      unmount();
    },
  );

  it('skips a newer local-only item with the same recall text', () => {
    const body = 'a'.repeat(1200);
    const label = '[Pasted Content 1200 chars]';
    const sent = new Map([[label, body]]);
    const onPendingPastesChange = vi.fn();
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: label,
          recallText: body,
          pasteExpansions: sent,
        },
        { id: 2, type: 'user', text: body, sentToModel: false },
      ],
    } as unknown as ReturnType<typeof useUIState>);
    const { unmount } = renderWithProviders(
      <InputPrompt {...props} onPendingPastesChange={onPendingPastesChange} />,
    );
    const history = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!history) throw new Error('useInputHistory was not called');
    act(() => history.onChange(body, 'recall'));
    expect(props.buffer.setText).toHaveBeenLastCalledWith(label);
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(sent);
    unmount();
  });

  it('ignores a non-empty JSON object in place of a live paste map', async () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'pasted body'.padEnd(1200, 'x');
    const persisted = { [placeholder]: body };
    props.pendingPastes = new Map();
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: placeholder,
          recallText: body,
          pasteExpansions: persisted,
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');

    expect(() => historyArgs.onChange(body)).not.toThrow();
    expect(props.buffer.setText).toHaveBeenCalledWith(body);
    unmount();
  });

  it.each([
    { label: 'base', recalledSuffix: '', nextSuffix: ' #2' },
    { label: 'suffixed', recalledSuffix: ' #2', nextSuffix: ' #3' },
    { label: 'longer', recalledSuffix: ' #25', nextSuffix: ' #3' },
  ])(
    'a recalled map-less $label placeholder stays inert across a later same-size paste',
    async ({ recalledSuffix, nextSuffix }) => {
      const placeholder = `[Pasted Content 1200 chars]${recalledSuffix}`;
      const body = 'B'.repeat(1200);
      const onPendingPastesChange = vi.fn();
      mockedUseUIState.mockReturnValue({
        isFeedbackDialogOpen: false,
        messageQueue: [],
        pendingLlmHistoryItems: [],
        history: [
          {
            id: 1,
            type: 'user',
            text: placeholder,
            recallText: body,
            pasteExpansions: new Map([[placeholder, body]]),
          },
          {
            id: 2,
            type: 'user',
            text: placeholder,
            recallText: placeholder,
            pasteExpansions: { [placeholder]: body },
          },
        ],
      } as unknown as ReturnType<typeof useUIState>);

      function StatefulPrompt() {
        const [pastes, setPastes] = useState<Map<string, string>>(new Map());
        return (
          <InputPrompt
            {...props}
            pendingPastes={pastes}
            onPendingPastesChange={(next) => {
              onPendingPastesChange(next);
              setPastes(next);
            }}
          />
        );
      }

      const { stdin, unmount } = renderWithProviders(<StatefulPrompt />);
      const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
      if (!historyArgs) throw new Error('useInputHistory was not called');
      act(() => historyArgs.onChange(body));
      await flush();
      const secondHistoryArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
      if (!secondHistoryArgs) throw new Error('useInputHistory was not called');
      act(() => secondHistoryArgs.onChange(placeholder));
      await flush();
      expect(mockBuffer.text).toBe(placeholder);

      const newBody = 'N'.repeat(1200);
      act(() => stdin.write(`\x1b[200~${newBody}\x1b[201~`));
      await flush();
      const newPlaceholder = `[Pasted Content 1200 chars]${nextSuffix}`;
      expect(props.buffer.insert).toHaveBeenCalledWith(newPlaceholder, {
        paste: false,
      });
      props.buffer.setText(`${placeholder}${newPlaceholder}`);

      act(() => stdin.write('\r'));
      await flush();
      expect(props.onSubmit).toHaveBeenCalledWith(
        `${placeholder}\n${wrapClipboardPaste(newBody)}\n${CLIPBOARD_PASTE_FRAMING}`,
        expect.objectContaining({
          humanInput: { text: `${placeholder}${newBody}` },
          pasteExpansions: new Map([[newPlaceholder, newBody]]),
        }),
      );
      unmount();
    },
  );

  it('a map-less recall keeps the draft map restorable on return', async () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const draftBody = 'D'.repeat(1200);
    const originalPastes = new Map([[placeholder, draftBody]]);
    const onPendingPastesChange = vi.fn();
    props.buffer.text = 'draft text';
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: 'old prompt',
          recallText: 'old prompt',
          pasteExpansions: {},
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    function StatefulPrompt() {
      const [pastes, setPastes] = useState<Map<string, string>>(originalPastes);
      return (
        <InputPrompt
          {...props}
          pendingPastes={pastes}
          onPendingPastesChange={(next) => {
            onPendingPastesChange(next);
            setPastes(next);
          }}
        />
      );
    }

    const { unmount } = renderWithProviders(<StatefulPrompt />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');
    act(() => historyArgs.onChange('old prompt'));
    await flush();
    // Messages from a resumed session may be missing from the UI history.
    act(() => historyArgs.onChange(placeholder, 'recall'));
    await flush();
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(new Map());
    const secondHistoryArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!secondHistoryArgs) throw new Error('useInputHistory was not called');
    act(() => secondHistoryArgs.onChange('draft text', 'draft'));
    await flush();
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(originalPastes);

    // Submitting a map-less recall ends this draft's history navigation.
    const history = () => mockedUseInputHistory.mock.calls.at(-1)![0];
    act(() => history().onChange('old prompt', 'recall'));
    act(() => history().onSubmit('old prompt'));
    expect(props.onSubmit).toHaveBeenCalledOnce();
    act(() => history().onChange('old prompt', 'recall'));
    act(() => history().onChange('', 'draft'));
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(new Map());
    unmount();
  });

  it('does not expand a recalled literal with the draft paste when another label is mapped', async () => {
    const base = '[Pasted Content 1200 chars]';
    const body = 'A'.repeat(1200);
    const recallText = `${base} ${body}`;
    const pasteExpansions = new Map([[base + ' #2', body]]);
    props.buffer.setText(base);
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: base + ' ' + base + ' #2',
          recallText,
          pasteExpansions,
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);
    function StatefulPrompt() {
      const [pastes, setPastes] = useState(new Map([[base, 'B'.repeat(1200)]]));
      return (
        <InputPrompt
          {...props}
          pendingPastes={pastes}
          onPendingPastesChange={setPastes}
        />
      );
    }
    const { stdin, unmount } = renderWithProviders(<StatefulPrompt />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');
    act(() => historyArgs.onChange(recallText, 'recall'));
    await flush();
    act(() => stdin.write('\r'));
    await flush();
    expect(props.onSubmit).toHaveBeenCalledWith(
      `${base}\n${wrapClipboardPaste(body)}\n${CLIPBOARD_PASTE_FRAMING}`,
      expect.objectContaining({
        humanInput: { text: recallText },
        pasteExpansions,
      }),
    );
    unmount();
  });

  it('restores a paste-bearing draft that matches map-less history text', async () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'D'.repeat(1200);
    const draftText = `fix ${placeholder}`;
    const originalPastes = new Map([[placeholder, body]]);
    const onPendingPastesChange = vi.fn();
    props.buffer.text = draftText;
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [{ id: 1, type: 'user', text: draftText }],
    } as unknown as ReturnType<typeof useUIState>);

    function StatefulPrompt() {
      const [pastes, setPastes] = useState<Map<string, string>>(originalPastes);
      return (
        <InputPrompt
          {...props}
          pendingPastes={pastes}
          onPendingPastesChange={(next) => {
            onPendingPastesChange(next);
            setPastes(next);
          }}
        />
      );
    }

    const { stdin, unmount } = renderWithProviders(<StatefulPrompt />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');
    act(() => historyArgs.onChange(draftText, 'recall'));
    await flush();
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(new Map());

    const secondHistoryArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!secondHistoryArgs) throw new Error('useInputHistory was not called');
    act(() => secondHistoryArgs.onChange(draftText, 'draft'));
    await flush();
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(originalPastes);

    act(() => stdin.write('\r'));
    await flush();
    expect(props.onSubmit).toHaveBeenCalledWith(
      `fix\n${wrapClipboardPaste(body)}\n${CLIPBOARD_PASTE_FRAMING}`,
      expect.objectContaining({
        humanInput: { text: `fix ${body}` },
        pasteExpansions: originalPastes,
      }),
    );
    unmount();
  });

  it('history recall does not suffix identical placeholders across items', async () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const firstBody = 'first'.padEnd(1200, 'x');
    const secondBody = 'second'.padEnd(1200, 'y');
    const onPendingPastesChange = vi.fn();
    props.pendingPastes = new Map();
    props.onPendingPastesChange = onPendingPastesChange;
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: placeholder,
          recallText: firstBody,
          pasteExpansions: new Map([[placeholder, firstBody]]),
        },
        {
          id: 2,
          type: 'user',
          text: placeholder,
          recallText: secondBody,
          pasteExpansions: new Map([[placeholder, secondBody]]),
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    function StatefulPrompt() {
      const [pastes, setPastes] = useState<Map<string, string>>(new Map());
      return (
        <InputPrompt
          {...props}
          pendingPastes={pastes}
          onPendingPastesChange={(next) => {
            onPendingPastesChange(next);
            setPastes(next);
          }}
        />
      );
    }

    const { unmount } = renderWithProviders(<StatefulPrompt />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');

    act(() => historyArgs.onChange(firstBody));
    const secondHistoryArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!secondHistoryArgs) throw new Error('useInputHistory was not called');
    act(() => secondHistoryArgs.onChange(secondBody));

    expect(props.buffer.setText).toHaveBeenLastCalledWith(placeholder);
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(
      new Map([[placeholder, secondBody]]),
    );
    unmount();
  });

  it('history recall drops pastes absent from the recalled text', async () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'pasted body'.padEnd(1200, 'x');
    const onPendingPastesChange = vi.fn();
    props.pendingPastes = new Map();
    props.onPendingPastesChange = onPendingPastesChange;
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: 'hello',
          recallText: 'hello',
          pasteExpansions: new Map([[placeholder, body]]),
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');

    act(() => historyArgs.onChange('hello'));

    expect(onPendingPastesChange).toHaveBeenCalledWith(new Map());
    expect(props.buffer.setText).toHaveBeenCalledWith('hello');
    unmount();
  });

  it('history return restores the original paste map', async () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const originalBody = 'original'.padEnd(1200, 'x');
    const recalledBody = 'recalled'.padEnd(1200, 'y');
    const originalPastes = new Map([[placeholder, originalBody]]);
    const onPendingPastesChange = vi.fn();
    props.buffer.text = 'original draft';
    props.pendingPastes = originalPastes;
    props.onPendingPastesChange = onPendingPastesChange;
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: placeholder,
          recallText: recalledBody,
          pasteExpansions: new Map([[placeholder, recalledBody]]),
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');

    act(() => historyArgs.onChange(recalledBody));
    act(() => historyArgs.onChange('original draft', 'draft'));

    expect(onPendingPastesChange).toHaveBeenLastCalledWith(originalPastes);
    expect(props.buffer.setText).toHaveBeenLastCalledWith('original draft');
    unmount();
  });

  it('keeps the recalled paste map when arena resets history navigation', async () => {
    const placeholder = '[Pasted Content 1500 chars]';
    const recalledPlaceholder = placeholder;
    const originalBody = 'A'.repeat(1500);
    const recalledBody = 'R'.repeat(1500);
    const onPendingPastesChange = vi.fn();
    props.buffer.setText(placeholder);
    props.userMessages = [recalledBody];
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: placeholder,
          recallText: recalledBody,
          pasteExpansions: new Map([[placeholder, recalledBody]]),
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    function StatefulPrompt() {
      const [pastes, setPastes] = useState<Map<string, string>>(
        new Map([[placeholder, originalBody]]),
      );
      return (
        <InputPrompt
          {...props}
          pendingPastes={pastes}
          onPendingPastesChange={(next) => {
            onPendingPastesChange(next);
            setPastes(next);
          }}
        />
      );
    }

    const { stdin, rerender, unmount } = renderWithProviders(
      <StatefulPrompt />,
    );
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');
    act(() => historyArgs.onChange(recalledBody));
    await flush();
    expect(mockBuffer.text).toBe(recalledPlaceholder);

    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map([['agent-1', {}]]),
      agentShellFocused: false,
      agentInputBufferText: '',
      agentTabBarFocused: false,
      agentApprovalModes: new Map(),
    } as unknown as ReturnType<typeof useAgentViewState>);
    rerender(withProviders(<StatefulPrompt />));
    await flush();
    expect(mockInputHistory.resetHistoryNav).toHaveBeenCalled();
    const arenaHistoryArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!arenaHistoryArgs) throw new Error('useInputHistory was not called');
    act(() => arenaHistoryArgs.onChange(recalledBody));
    await flush();
    act(() => arenaHistoryArgs.onChange(recalledPlaceholder, 'draft'));
    await flush();

    expect(mockBuffer.text).toBe(recalledPlaceholder);
    expect(onPendingPastesChange).toHaveBeenLastCalledWith(
      new Map([[recalledPlaceholder, recalledBody]]),
    );

    act(() => stdin.write('\r'));
    await flush();
    expect(props.onSubmit).toHaveBeenCalledWith(
      markedPaste(recalledBody),
      expect.objectContaining({
        humanInput: { text: recalledBody },
      }),
    );
    unmount();
  });

  it('history discard does not restore a paste replaced after double ESC', async () => {
    const placeholder = '[Pasted Content 1500 chars]';
    const originalBody = 'A'.repeat(1500);
    const recalledBody = 'R'.repeat(1500);
    const replacementBody = 'B'.repeat(1500);
    const onPendingPastesChange = vi.fn();
    props.buffer.text = placeholder;
    mockedUseUIState.mockReturnValue({
      isFeedbackDialogOpen: false,
      messageQueue: [],
      pendingLlmHistoryItems: [],
      history: [
        {
          id: 1,
          type: 'user',
          text: placeholder,
          recallText: recalledBody,
          pasteExpansions: new Map([[placeholder, recalledBody]]),
        },
      ],
    } as unknown as ReturnType<typeof useUIState>);

    function StatefulPrompt() {
      const [pastes, setPastes] = useState<Map<string, string>>(
        new Map([[placeholder, originalBody]]),
      );
      return (
        <InputPrompt
          {...props}
          pendingPastes={pastes}
          onPendingPastesChange={(next) => {
            onPendingPastesChange(next);
            setPastes(next);
          }}
        />
      );
    }

    const { stdin, unmount } = renderWithProviders(<StatefulPrompt />);
    const historyArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!historyArgs) throw new Error('useInputHistory was not called');

    act(() => historyArgs.onChange(recalledBody));
    stdin.write('\x1B');
    await wait(50);
    stdin.write('\x1B');
    await wait(50);
    act(() => {
      stdin.write(`\x1b[200~${replacementBody}\x1b[201~`);
    });
    await flush();
    props.buffer.text = placeholder;

    const returnedHistoryArgs = mockedUseInputHistory.mock.calls.at(-1)?.[0];
    if (!returnedHistoryArgs) {
      throw new Error('useInputHistory was not called');
    }
    act(() => returnedHistoryArgs.onChange(recalledBody));
    act(() => returnedHistoryArgs.onChange(placeholder, 'draft'));

    expect(onPendingPastesChange).toHaveBeenLastCalledWith(
      new Map([[placeholder, replacementBody]]),
    );
    unmount();
  });
});
