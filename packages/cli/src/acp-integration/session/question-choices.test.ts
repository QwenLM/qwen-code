/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  buildPermissionRequestContent,
  resolvePermissionOutcome,
  toPermissionOptions,
} from './permissionUtils.js';

const color = {
  question: 'Which color?',
  header: 'Color',
  multiSelect: false,
  options: [
    { label: 'Red', description: 'Warm' },
    { label: 'Blue', description: 'Cool' },
  ],
};
const drinks = {
  question: 'Which drinks?',
  header: 'Drinks',
  multiSelect: true,
  options: [
    { label: 'Tea', description: 'Green' },
    { label: 'Coffee', description: 'Black' },
  ],
};
const details = {
  type: 'ask_user_question' as const,
  questions: [color],
  title: 'Question',
  onConfirm: async () => undefined,
};
const cancel = {
  optionId: ToolConfirmationOutcome.Cancel,
  name: 'Cancel (reply in chat)',
  kind: 'reject_once',
};

describe('ACP question choices', () => {
  it('offers only the single-select labels and a chat fallback', () => {
    const options = toPermissionOptions(details);
    expect(options).toMatchObject([
      { name: 'Red', kind: 'allow_once' },
      { name: 'Blue', kind: 'allow_once' },
      cancel,
    ]);
    expect(buildPermissionRequestContent(details)).toMatchObject([
      {
        type: 'content',
        content: {
          type: 'text',
          text: expect.stringContaining(
            'Which color?\n- Red — Warm\n- Blue — Cool',
          ),
        },
      },
    ]);
    expect(
      resolvePermissionOutcome(
        {
          outcome: { outcome: 'selected', optionId: options[1].optionId },
          answers: { '0': 'Red' },
        },
        options,
        details,
      ),
    ).toEqual({
      outcome: ToolConfirmationOutcome.ProceedOnce,
      answers: { '0': 'Blue' },
    });
  });

  it('deduplicates recommended labels in the text while keeping every choice in order', () => {
    const [red, blue] = color.options;
    const options = [{ ...red, recommended: true }, red, blue];
    const request = { ...details, questions: [{ ...color, options }] };
    const expected = 'Which color?\n- Red (Recommended) — Warm\n- Blue — Cool';
    expect(buildPermissionRequestContent(request)).toMatchObject([
      { content: { text: expect.stringContaining(expected) } },
    ]);
    expect(buildPermissionRequestContent(request, true)).toMatchObject([
      { content: { text: expected } },
    ]);
    expect(toPermissionOptions(request).map((option) => option.name)).toEqual([
      'Red',
      'Red',
      'Blue',
      cancel.name,
    ]);
  });

  it('distinguishes a label matching Cancel and returns the original label', () => {
    const option = { label: cancel.name, description: 'Answer literally' };
    const request = {
      ...details,
      questions: [{ ...color, options: [option] }],
    };
    const options = toPermissionOptions(request);
    expect(options).toMatchObject([
      { name: 'Answer “Cancel (reply in chat)”', kind: 'allow_once' },
      cancel,
    ]);
    expect(
      resolvePermissionOutcome(
        { outcome: { outcome: 'selected', optionId: options[0].optionId } },
        options,
        request,
      ),
    ).toEqual({
      outcome: ToolConfirmationOutcome.ProceedOnce,
      answers: { '0': cancel.name },
    });
  });

  it.each([[drinks], [color, drinks]].map((questions) => ({ questions })))(
    'keeps complex questions readable without offering a partial answer ($questions.length questions)',
    ({ questions }) => {
      const request = { ...details, questions };
      const content = buildPermissionRequestContent(request);
      for (const question of questions) {
        for (const { label, description } of question.options) {
          expect(content).toMatchObject([
            {
              content: {
                text: expect.stringContaining(`- ${label} — ${description}`),
              },
            },
          ]);
        }
      }
      expect(content).toMatchObject([
        { content: { text: expect.stringContaining('reply in chat') } },
      ]);
      const options = toPermissionOptions(request);
      expect(options).toEqual([cancel]);
      expect(
        resolvePermissionOutcome(
          {
            outcome: { outcome: 'selected', optionId: cancel.optionId },
            answers: { '0': 'Red' },
          },
          options,
          request,
        ),
      ).toEqual({ outcome: ToolConfirmationOutcome.Cancel });
    },
  );

  it('rejects stale IDs, plain approvals and question IDs used for tools', () => {
    const options = toPermissionOptions(details);
    const selection = {
      outcome: { outcome: 'selected' as const, optionId: options[0].optionId },
    };
    expect(() =>
      resolvePermissionOutcome(
        selection,
        toPermissionOptions(details),
        details,
      ),
    ).toThrow('unoffered option');
    expect(() =>
      resolvePermissionOutcome(
        {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        },
        options,
        details,
      ),
    ).toThrow('unoffered option');
    expect(() =>
      resolvePermissionOutcome(selection, options, {
        type: 'info',
        title: 'Tool',
        prompt: 'Allow?',
        onConfirm: details.onConfirm,
      }),
    ).toThrow('invalid option');
  });

  it('keeps readable content and custom form answers for opted-in clients', () => {
    const request = { ...details, questions: [color, drinks] };
    const options = toPermissionOptions(request, false, undefined, true);
    expect(options.map((o) => o.name)).toEqual(['Submit', 'Cancel']);
    expect(buildPermissionRequestContent(request, true)).toMatchObject([
      {
        content: {
          text: 'Which color?\n- Red — Warm\n- Blue — Cool\n\nWhich drinks?\n- Tea — Green\n- Coffee — Black',
        },
      },
    ]);
    const answers = { '0': 'Violet', '1': 'Tea, Coffee' };
    expect(
      resolvePermissionOutcome(
        {
          outcome: { outcome: 'selected', optionId: options[0].optionId },
          answers,
        },
        options,
        request,
      ),
    ).toEqual({ outcome: ToolConfirmationOutcome.ProceedOnce, answers });
  });
});
