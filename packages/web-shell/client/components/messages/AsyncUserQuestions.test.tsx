// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { parseAskUserQuestionParams } from '@qwen-code/qwen-code-core/core/ask-user-question-restore.js';
import type {
  DaemonTranscriptBlock,
  DaemonToolTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import {
  collectPendingAsyncUserQuestions,
  useAsyncUserQuestionTail,
  type PendingAsyncUserQuestion,
} from './AsyncUserQuestions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const base = { id: 'item', clientReceivedAt: 1, createdAt: 1, updatedAt: 1 };
const question: DaemonToolTranscriptBlock = {
  ...base,
  id: 'ask',
  kind: 'tool',
  toolName: 'ask_user_question_async',
  toolCallId: 'question-1',
  status: 'completed',
  title: 'Ask',
  preview: { kind: 'generic' },
  rawInput: {
    questions: [
      {
        header: 'Range',
        question: 'Which month?',
        options: [
          { label: 'May', description: 'Last month' },
          { label: 'June', description: 'This month' },
        ],
      },
    ],
  },
};
const text =
  '<ask_user_reply>{"toolUseId":"question-1","answers":[{"questionIndex":0,"answer":"June"}]}</ask_user_reply>';
const enqueuePrompt = vi.fn(() => true);

function Tail({
  blocks,
  queued,
  onAskDetails,
  disabled,
}: {
  blocks: DaemonTranscriptBlock[];
  queued: boolean;
  onAskDetails?: (request: PendingAsyncUserQuestion) => void;
  disabled?: boolean;
}) {
  return useAsyncUserQuestionTail({
    sessionId: 'session',
    blocks,
    queuedPrompts: queued ? [{ id: 1, text }] : [],
    enqueuePrompt,
    onError: vi.fn(),
    onAskDetails,
    disabled,
    tail: null,
  });
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  enqueuePrompt.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(
  blocks: DaemonTranscriptBlock[],
  queued = false,
  options?: {
    onAskDetails?: (request: PendingAsyncUserQuestion) => void;
    disabled?: boolean;
  },
) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <Tail
          blocks={blocks}
          queued={queued}
          onAskDetails={options?.onAskDetails}
          disabled={options?.disabled}
        />
      </I18nProvider>,
    ),
  );
  return container.querySelector('[data-web-shell-ask-panel]');
}

it('keeps keyboard selection during streaming and submits once', async () => {
  const panel = render([question, question])!;
  expect(container.querySelectorAll('[data-web-shell-ask-panel]')).toHaveLength(
    1,
  );
  expect(panel.contains(document.activeElement)).toBe(false);
  const options = panel.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  act(() => {
    options[0].focus();
    options[0].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
  });
  expect(document.activeElement).toBe(options[1]);
  render([question, { ...base, kind: 'assistant', text: 'Working' }]);
  const submit = [...panel.querySelectorAll('button')].find(
    (btn) => btn.textContent === 'Submit',
  )!;
  await act(async () => {
    options[1].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    submit.click();
  });
  expect(enqueuePrompt).toHaveBeenCalledExactlyOnceWith(text);
});

it('hides queued, live and replayed answers and reopens a removed answer', () => {
  expect(render([question], true)).toBeNull();
  expect(render([question])).not.toBeNull();
  const source = 'mid_turn_message_injected';
  const data = { items: [{ content: [{ type: 'text', text }] }] };
  const status = { ...base, kind: 'status' as const, source, text };
  expect(render([question, status])).toBeNull();
  expect(render([question, { ...status, text: '', data }])).toBeNull();
  expect(
    render([question, { ...base, kind: 'user', meta: { source }, text }]),
  ).toBeNull();
});

it('only restores completed foreground questions in the latest turn', () => {
  expect(
    render([
      question,
      { ...base, kind: 'user', text: 'New request' },
      { ...question, status: 'failed' },
      { ...question, toolName: 'ask_user_question' },
      { ...question, parentToolCallId: 'agent' },
      { ...question, rawInput: { questions: [null] } },
    ]),
  ).toBeNull();
  expect(render([question, { ...base, kind: 'prompt_cancelled' }])).toBeNull();
});

it('unwraps an idle reply once, preserving a later paste of the same text', () => {
  const reply = { ...base, kind: 'user' as const, text };
  const messages = transcriptBlocksToDaemonMessages([
    question,
    reply,
    { ...reply, id: 'paste' },
  ]);
  expect(messages.slice(-2)).toMatchObject([
    { role: 'user', content: 'June' },
    { role: 'user', content: text },
  ]);
});

it('renders Ask for details only when onAskDetails is provided and passes each card request', () => {
  const findDetailsButtons = () =>
    [...container.querySelectorAll('button')].filter(
      (btn) => btn.textContent === 'Ask for details',
    );

  render([question]);
  expect(findDetailsButtons()).toHaveLength(0);

  const secondQuestion: DaemonToolTranscriptBlock = {
    ...question,
    id: 'ask-2',
    toolCallId: 'question-2',
    rawInput: {
      questions: [
        {
          header: 'Format',
          question: 'Which format?',
          options: [
            { label: 'CSV', description: 'Spreadsheet rows' },
            { label: 'JSON', description: 'Structured objects' },
          ],
        },
      ],
    },
  };
  const onAskDetails = vi.fn();
  render([question, secondQuestion], false, { onAskDetails });

  const buttons = findDetailsButtons();
  expect(buttons).toHaveLength(2);

  act(() => {
    buttons[0].click();
    buttons[1].click();
  });

  expect(onAskDetails).toHaveBeenCalledTimes(2);
  expect(onAskDetails).toHaveBeenNthCalledWith(1, {
    id: 'question-1',
    rawInput: question.rawInput,
  });
  expect(onAskDetails).toHaveBeenNthCalledWith(2, {
    id: 'question-2',
    rawInput: secondQuestion.rawInput,
  });
  expect(enqueuePrompt).not.toHaveBeenCalled();

  render([question], false, { onAskDetails, disabled: true });
  const [disabledButton] = findDetailsButtons();
  expect(disabledButton.disabled).toBe(true);
  act(() => {
    disabledButton.click();
  });
  expect(onAskDetails).toHaveBeenCalledTimes(2);
});

it('drops non-question keys from the collected raw input', () => {
  const rawInput = question.rawInput as { questions: unknown[] };
  const widened = {
    ...question,
    rawInput: { ...rawInput, unexpected: 1 },
  };
  expect(collectPendingAsyncUserQuestions([widened], [])).toEqual([
    { id: 'question-1', rawInput: { questions: rawInput.questions } },
  ]);
});

it('does not forward the declared metadata field', () => {
  const rawInput = question.rawInput as { questions: unknown[] };
  const widened = {
    ...question,
    rawInput: { ...rawInput, metadata: { source: 'plan' } },
  };
  expect(collectPendingAsyncUserQuestions([widened], [])).toEqual([
    { id: 'question-1', rawInput: { questions: rawInput.questions } },
  ]);
});

it('preserves declared optional per-question fields', () => {
  const questions = [
    {
      header: 'Range',
      question: 'Which months?',
      multiSelect: true,
      options: [
        { label: 'May', description: 'Last month', recommended: true },
        { label: 'June', description: 'This month' },
      ],
    },
  ];
  expect(
    collectPendingAsyncUserQuestions(
      [{ ...question, rawInput: { questions } }],
      [],
    ),
  ).toEqual([
    {
      id: 'question-1',
      rawInput: {
        questions: [
          {
            header: 'Range',
            question: 'Which months?',
            multiSelect: true,
            options: [
              { label: 'May', description: 'Last month', recommended: true },
              { label: 'June', description: 'This month' },
            ],
          },
        ],
      },
    },
  ]);
});

it('keeps PendingAsyncUserQuestion structurally identical to core AskUserQuestionParams', () => {
  expectTypeOf<
    PendingAsyncUserQuestion['rawInput']['questions']
  >().toEqualTypeOf<
    NonNullable<ReturnType<typeof parseAskUserQuestionParams>>['questions']
  >();
});
