/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import {
  ToolConfirmationOutcome,
  type ToolAskUserQuestionConfirmationDetails,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { LoadedSettings } from '../../../config/settings.js';
import { ContextMenuProvider } from '../../context-menu/ContextMenuContext.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { VirtualViewportContext } from '../../contexts/VirtualViewportContext.js';
import { AskUserQuestionDialog } from './AskUserQuestionDialog.js';

function makeSettings(ui: {
  useTerminalBuffer?: boolean;
  mouseTracking?: boolean;
}): LoadedSettings {
  const user = { ui };
  return new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: user, originalSettings: user },
    { path: '', settings: {}, originalSettings: {} },
    true,
    new Set(),
  );
}

function enableTty(
  result: ReturnType<typeof render>,
): (col: number, row: number, event?: 'click' | 'move') => Promise<void> {
  Object.defineProperty(result.stdout, 'isTTY', {
    value: true,
    configurable: true,
  });
  Object.defineProperty(result.stdin, 'isRawModeSupported', {
    value: true,
    configurable: true,
  });

  return async (
    col: number,
    row: number,
    event: 'click' | 'move' = 'click',
  ) => {
    await act(async () => {
      if (event === 'move') {
        result.stdin.write(`\x1b[<35;${col};${row}M`);
      } else {
        result.stdin.write(`\x1b[<0;${col};${row}M`);
        result.stdin.write(`\x1b[<0;${col};${row}m`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function lastRenderedFrame(result: ReturnType<typeof render>): string {
  for (let i = result.frames.length - 1; i >= 0; i--) {
    const plain = (result.frames[i] ?? '').replace(ANSI_RE, '');
    if (plain.trim().length > 0) {
      return plain;
    }
  }
  return '';
}

function findTextPosition(
  frame: string,
  text: string,
): { col: number; row: number } {
  const lines = frame.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const idx = lines[i]!.indexOf(text);
    if (idx !== -1) {
      return { col: idx + 1, row: i + 1 };
    }
  }
  throw new Error(`Could not find "${text}" in frame:\n${frame}`);
}

describe('AskUserQuestionDialog mouse interactions', () => {
  it('toggles multi-select checkboxes, switches tabs, and submits via mouse clicks', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'Scope',
          question: 'Which areas should change?',
          multiSelect: true,
          options: [
            { label: 'Frontend', description: 'UI components' },
            { label: 'Backend', description: 'API routes' },
          ],
        },
        {
          header: 'Priority',
          question: 'How urgent is this?',
          multiSelect: false,
          options: [
            { label: 'High', description: 'Do now' },
            { label: 'Low', description: 'Later' },
          ],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Hover and click second multi-select option
    const backendPos = findTextPosition(lastRenderedFrame(result), 'Backend');
    await sendMouse(backendPos.col, backendPos.row, 'move');
    expect(lastRenderedFrame(result)).toContain('❯ [ ] 2. Backend');

    await sendMouse(backendPos.col, backendPos.row, 'click');
    expect(lastRenderedFrame(result)).toContain('❯ [✓] 2. Backend');
    expect(onConfirm).not.toHaveBeenCalled();

    // Click first option too — both stay checked
    const frontendPos = findTextPosition(lastRenderedFrame(result), 'Frontend');
    await sendMouse(frontendPos.col, frontendPos.row, 'click');
    expect(lastRenderedFrame(result)).toContain('❯ [✓] 1. Frontend');
    expect(lastRenderedFrame(result)).toContain('[✓] 2. Backend');

    // Clicking Frontend again untoggles it
    await sendMouse(frontendPos.col, frontendPos.row, 'click');
    expect(lastRenderedFrame(result)).toContain('❯ [ ] 1. Frontend');
    expect(lastRenderedFrame(result)).toContain('[✓] 2. Backend');

    // Click the Priority tab
    const priorityTab = findTextPosition(lastRenderedFrame(result), 'Priority');
    await sendMouse(priorityTab.col, priorityTab.row, 'click');
    expect(lastRenderedFrame(result)).toContain('How urgent is this?');

    // Click single-select option "High" -> selects and advances to Submit tab
    const highPos = findTextPosition(lastRenderedFrame(result), 'High');
    await sendMouse(highPos.col, highPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(lastRenderedFrame(result)).toContain(
      'Ready to submit your answers?',
    );

    // Let the post-advance guard window expire before clicking the Submit tab
    // row; this test is about the checkbox/tab wiring, not that guard.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });

    // Click "1. Submit answers" on the Submit tab
    const submitRow = findTextPosition(
      lastRenderedFrame(result),
      'Submit answers',
    );
    await sendMouse(submitRow.col, submitRow.row, 'click');

    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      {
        answers: { '0': 'Backend', '1': 'High' },
      },
    );

    result.unmount();
  });

  it('keeps both checkbox toggles when two clicks arrive in one input batch', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'Scope',
          question: 'Which areas should change?',
          multiSelect: true,
          options: [
            { label: 'Frontend', description: 'UI components' },
            { label: 'Backend', description: 'API routes' },
          ],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const frame = lastRenderedFrame(result);
    const frontendPos = findTextPosition(frame, 'Frontend');
    const backendPos = findTextPosition(frame, 'Backend');

    // Two presses from a single stdin chunk are batched into one render, so each
    // toggle must derive from the updater's `prev` rather than the frame state.
    await act(async () => {
      result.stdin.write(`\x1b[<0;${frontendPos.col};${frontendPos.row}M`);
      result.stdin.write(`\x1b[<0;${backendPos.col};${backendPos.row}M`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const toggledFrame = lastRenderedFrame(result);
    expect(toggledFrame).toContain('[✓] 1. Frontend');
    expect(toggledFrame).toContain('[✓] 2. Backend');
    expect(onConfirm).not.toHaveBeenCalled();

    // Toggling the same checkbox twice in one batch must net to no change;
    // reading the frame state instead would uncheck it.
    await act(async () => {
      result.stdin.write(`\x1b[<0;${backendPos.col};${backendPos.row}M`);
      result.stdin.write(`\x1b[<0;${backendPos.col};${backendPos.row}M`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const netFrame = lastRenderedFrame(result);
    expect(netFrame).toContain('[✓] 2. Backend');
    expect(netFrame).toContain('[✓] 1. Frontend');

    result.unmount();
  });

  it('allows clicking Submit tab directly and clicking Cancel on the Submit tab', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick one',
          multiSelect: true,
          options: [{ label: 'Alpha', description: '' }],
        },
        {
          header: 'Second',
          question: 'Pick two',
          multiSelect: false,
          options: [{ label: 'Beta', description: '' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const submitTab = findTextPosition(lastRenderedFrame(result), 'Submit');
    await sendMouse(submitTab.col, submitTab.row, 'click');
    expect(lastRenderedFrame(result)).toContain(
      'Ready to submit your answers?',
    );

    const cancelRow = findTextPosition(lastRenderedFrame(result), '2. Cancel');
    await sendMouse(cancelRow.col, cancelRow.row, 'click');
    expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);

    result.unmount();
  });

  it('selects single-question radio option on click and guards custom input against hover focus theft', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Question',
      questions: [
        {
          header: 'Choice',
          question: 'Pick an option',
          multiSelect: false,
          options: [
            { label: 'Option A', description: 'First choice' },
            { label: 'Option B', description: 'Second choice' },
          ],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Hovering "Type something..." does not steal focus to TextInput
    const customPos = findTextPosition(
      lastRenderedFrame(result),
      'Type something...',
    );
    await sendMouse(customPos.col, customPos.row, 'move');
    expect(lastRenderedFrame(result)).toContain('❯ 1. Option A');

    // Clicking "Type something..." focuses TextInput
    await sendMouse(customPos.col, customPos.row, 'click');
    expect(lastRenderedFrame(result)).not.toContain('❯ 1. Option A');

    // Hovering Option A while typing does not yank focus away from TextInput
    const optAPos = findTextPosition(lastRenderedFrame(result), 'Option A');
    await sendMouse(optAPos.col, optAPos.row, 'move');
    expect(lastRenderedFrame(result)).not.toContain('❯ 1. Option A');

    // Clicking Option B explicitly selects and submits it
    const optBPos = findTextPosition(lastRenderedFrame(result), 'Option B');
    await sendMouse(optBPos.col, optBPos.row, 'click');
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      {
        answers: { '0': 'Option B' },
      },
    );

    result.unmount();
  });

  it('advances one question only when a single-select option is clicked twice rapidly', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick the first',
          multiSelect: false,
          options: [{ label: 'Alpha', description: '' }],
        },
        {
          header: 'Second',
          question: 'Pick the second',
          multiSelect: false,
          options: [{ label: 'Beta', description: '' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const alphaPos = findTextPosition(lastRenderedFrame(result), 'Alpha');
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(lastRenderedFrame(result)).toContain('Pick the second');
    expect(lastRenderedFrame(result)).not.toContain(
      'Ready to submit your answers?',
    );

    // Let the post-advance double-click guard expire before answering the
    // second question; this test is about the merge, not that guard.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });

    const betaPos = findTextPosition(lastRenderedFrame(result), 'Beta');
    await sendMouse(betaPos.col, betaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    const submitFrame = lastRenderedFrame(result);
    expect(submitFrame).toContain('Ready to submit your answers?');
    expect(submitFrame).toContain('First: Alpha');
    expect(submitFrame).toContain('Second: Beta');

    result.unmount();
  });

  it('stays on the clicked tab when a tab is selected during the pending auto-advance', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick the first',
          multiSelect: false,
          options: [{ label: 'Alpha', description: '' }],
        },
        {
          header: 'Second',
          question: 'Pick the second',
          multiSelect: false,
          options: [{ label: 'Beta', description: '' }],
        },
        {
          header: 'Third',
          question: 'Pick the third',
          multiSelect: false,
          options: [{ label: 'Gamma', description: '' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Clicking an option arms the 150ms auto-advance. The two clicks below take
    // ~40ms, so the tab click lands inside that window.
    const alphaPos = findTextPosition(lastRenderedFrame(result), 'Alpha');
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    const thirdTab = findTextPosition(lastRenderedFrame(result), 'Third');
    await sendMouse(thirdTab.col, thirdTab.row, 'click');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    expect(lastRenderedFrame(result)).toContain('Pick the third');
    expect(lastRenderedFrame(result)).not.toContain(
      'Ready to submit your answers?',
    );
    expect(onConfirm).not.toHaveBeenCalled();

    result.unmount();
  });

  it('ignores mouse clicks when mouse tracking is disabled', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Question',
      questions: [
        {
          header: 'Choice',
          question: 'Pick an option',
          multiSelect: false,
          options: [{ label: 'Option A', description: '' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: false })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const optAPos = findTextPosition(lastRenderedFrame(result), 'Option A');
    await sendMouse(optAPos.col, optAPos.row, 'click');
    expect(onConfirm).not.toHaveBeenCalled();

    result.unmount();
  });

  it('does not record the next question when a double-click straddles the auto-advance', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick the first',
          multiSelect: false,
          options: [{ label: 'Alpha', description: '' }],
        },
        {
          header: 'Second',
          question: 'Pick the second',
          multiSelect: false,
          options: [{ label: 'Beta', description: '' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Answer the first question, then let the 150ms auto-advance fire.
    const alphaPos = findTextPosition(lastRenderedFrame(result), 'Alpha');
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(lastRenderedFrame(result)).toContain('Pick the second');

    // The second half of the double-click lands on the same cell, which is now
    // the second question's first option. It must not answer that question.
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const afterStrayClick = lastRenderedFrame(result);
    expect(afterStrayClick).toContain('Pick the second');
    expect(afterStrayClick).not.toContain('Ready to submit your answers?');
    expect(afterStrayClick).not.toContain('Second: Beta');

    // Past the guard window the same click is an ordinary answer again.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const betaPos = findTextPosition(lastRenderedFrame(result), 'Beta');
    await sendMouse(betaPos.col, betaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const submitFrame = lastRenderedFrame(result);
    expect(submitFrame).toContain('Ready to submit your answers?');
    expect(submitFrame).toContain('First: Alpha');
    expect(submitFrame).toContain('Second: Beta');

    result.unmount();
  });

  it('still lets a rapid re-selection inside one question win, with the guard in place', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick the first',
          multiSelect: false,
          options: [
            { label: 'Alpha', description: '' },
            { label: 'Gamma', description: '' },
          ],
        },
        {
          header: 'Second',
          question: 'Pick the second',
          multiSelect: false,
          options: [{ label: 'Beta', description: '' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Two clicks inside the pending 150ms window: the second one changes the
    // selection of the same question and must still win.
    const alphaPos = findTextPosition(lastRenderedFrame(result), 'Alpha');
    const gammaPos = findTextPosition(lastRenderedFrame(result), 'Gamma');
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    await sendMouse(gammaPos.col, gammaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(lastRenderedFrame(result)).toContain('Pick the second');
    expect(lastRenderedFrame(result)).not.toContain(
      'Ready to submit your answers?',
    );

    // Past the auto-advance guard window the second question answers normally.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const betaPos = findTextPosition(lastRenderedFrame(result), 'Beta');
    await sendMouse(betaPos.col, betaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const submitFrame = lastRenderedFrame(result);
    expect(submitFrame).toContain('Ready to submit your answers?');
    expect(submitFrame).toContain('First: Gamma');
    expect(submitFrame).toContain('Second: Beta');

    result.unmount();
  });

  it("does not tick the next question's multi-select checkbox when a double-click straddles the advance", async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick the first',
          multiSelect: false,
          options: [{ label: 'Alpha', description: '' }],
        },
        {
          header: 'Second',
          question: 'Pick the second',
          multiSelect: true,
          options: [{ label: 'Frontend', description: 'UI' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const alphaPos = findTextPosition(lastRenderedFrame(result), 'Alpha');
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(lastRenderedFrame(result)).toContain('Pick the second');
    expect(lastRenderedFrame(result)).toContain('❯ [ ] 1. Frontend');

    // Same cell, now the second question's first checkbox row.
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    expect(lastRenderedFrame(result)).toContain('❯ [ ] 1. Frontend');
    expect(lastRenderedFrame(result)).not.toContain('[✓] 1. Frontend');
    expect(lastRenderedFrame(result)).not.toContain(
      'Ready to submit your answers?',
    );

    // Control: once the window has passed, the same click ticks the box.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    expect(lastRenderedFrame(result)).toContain('[✓] 1. Frontend');

    result.unmount();
  });

  it("does not focus the next question's custom input when a double-click straddles the advance", async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick the first',
          multiSelect: false,
          options: [
            { label: 'Alpha', description: '' },
            { label: 'Bravo', description: '' },
            { label: 'Charlie', description: '' },
            { label: 'Delta', description: '' },
          ],
        },
        {
          header: 'Second',
          question: 'Pick the second',
          multiSelect: false,
          options: [
            { label: 'Echo', description: '' },
            { label: 'Foxtrot', description: '' },
            { label: 'Golf', description: '' },
          ],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Answer the first question from its fourth row, so the advance moves the
    // custom-input row of the second question under the same cell.
    const deltaPos = findTextPosition(lastRenderedFrame(result), 'Delta');
    await sendMouse(deltaPos.col, deltaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(lastRenderedFrame(result)).toContain('Pick the second');
    expect(lastRenderedFrame(result)).toContain('❯ 1. Echo');

    await sendMouse(deltaPos.col, deltaPos.row, 'click');
    // Still on the first option, not inside the TextInput.
    expect(lastRenderedFrame(result)).toContain('❯ 1. Echo');

    // Control: past the window the same cell focuses the custom input.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await sendMouse(deltaPos.col, deltaPos.row, 'click');
    expect(lastRenderedFrame(result)).not.toContain('❯ 1. Echo');

    result.unmount();
  });

  it('does not let the Submit tab row cancel the answers when a double-click straddles the advance', async () => {
    const onConfirm = vi.fn(async () => {});
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Questions',
      questions: [
        {
          header: 'First',
          question: 'Pick the first',
          multiSelect: false,
          options: [{ label: 'Alpha', description: '' }],
        },
        {
          header: 'Second',
          question: 'Pick the second',
          multiSelect: false,
          options: [{ label: 'Beta', description: '' }],
        },
      ],
      onConfirm,
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <AskUserQuestionDialog
                confirmationDetails={details}
                availableWidth={80}
                onConfirm={onConfirm}
              />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const alphaPos = findTextPosition(lastRenderedFrame(result), 'Alpha');
    await sendMouse(alphaPos.col, alphaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    // Wait past the guard window so answering the second question is a
    // deliberate click, then let its own auto-advance reach the Submit tab.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const betaPos = findTextPosition(lastRenderedFrame(result), 'Beta');
    await sendMouse(betaPos.col, betaPos.row, 'click');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(lastRenderedFrame(result)).toContain(
      'Ready to submit your answers?',
    );

    // The straddling press lands on the Submit tab's Cancel row.
    const cancelPos = findTextPosition(lastRenderedFrame(result), 'Cancel');
    await sendMouse(cancelPos.col, cancelPos.row, 'click');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(lastRenderedFrame(result)).toContain(
      'Ready to submit your answers?',
    );

    // Control: past the window the Cancel row acts normally.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await sendMouse(cancelPos.col, cancelPos.row, 'click');
    expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);

    result.unmount();
  });
});
