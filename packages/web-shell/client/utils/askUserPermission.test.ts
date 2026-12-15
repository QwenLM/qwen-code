/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { PermissionRequest } from '../adapters/types';
import {
  formatAskUserQuestions,
  isAskUserPermission,
} from './askUserPermission';

const req = (r: Partial<PermissionRequest>): PermissionRequest =>
  r as PermissionRequest;

describe('isAskUserPermission', () => {
  it('is false without a questions array', () => {
    expect(isAskUserPermission(null)).toBe(false);
    expect(isAskUserPermission(req({}))).toBe(false);
    expect(isAskUserPermission(req({ rawInput: {} }))).toBe(false);
    expect(
      isAskUserPermission(req({ rawInput: { questions: 'nope' } as never })),
    ).toBe(false);
  });

  it('is true when questions are present and no tool name is given', () => {
    expect(
      isAskUserPermission(
        req({ rawInput: { questions: [{ question: 'q' }] } }),
      ),
    ).toBe(true);
  });

  it('defers to the tool name when one is present', () => {
    // A normal tool that happens to carry a questions array is NOT ask-user.
    expect(
      isAskUserPermission(
        req({ toolName: 'write_file', rawInput: { questions: [{}] } }),
      ),
    ).toBe(false);
  });
});

describe('formatAskUserQuestions', () => {
  it('formats questions with option labels and descriptions', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          {
            question: 'Pick a color',
            options: [
              { label: 'Red', description: 'warm' },
              { label: 'Blue', description: 'cool' },
            ],
          },
          {
            question: 'Pick a size',
            options: [{ label: 'Small' }, { label: 'Large', description: '' }],
          },
        ],
      }),
    ).toBe(
      '[1] Pick a color\n- Red: warm\n- Blue: cool\n\n' +
        '[2] Pick a size\n- Small\n- Large',
    );
  });

  it('trims whitespace and keeps questions without options', () => {
    expect(
      formatAskUserQuestions({
        questions: [{ question: '  Why?  ' }],
      }),
    ).toBe('[1] Why?');
  });

  it('marks multi-select questions and only when the flag is true', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          { question: 'Pick any', multiSelect: true },
          { question: 'Pick one', multiSelect: false },
          { question: 'Default' },
          { question: 'Loose typing', multiSelect: 'yes' },
        ],
      }),
    ).toBe(
      '[1] Pick any [multiSelect]\n\n[2] Pick one\n\n[3] Default\n\n[4] Loose typing',
    );
  });

  it('marks recommended options only when recommended is strictly true', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          {
            question: 'Database?',
            options: [
              {
                label: 'PostgreSQL',
                description: 'Relational',
                recommended: true,
              },
              { label: 'SQLite', description: 'Embedded', recommended: false },
              { label: 'MySQL', recommended: 'yes' },
            ],
          },
        ],
      }),
    ).toBe(
      '[1] Database?\n- PostgreSQL [recommended]: Relational\n- SQLite: Embedded\n- MySQL',
    );
  });

  it('strips legacy markers so the snapshot carries the tag only once', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          {
            question: 'Database?',
            options: [
              {
                label: 'MySQL (Recommended)',
                description: 'Embedded',
                recommended: true,
              },
              {
                label: 'PostgreSQL (Recommended) ',
                description: 'Relational',
                recommended: true,
              },
              {
                label: 'MariaDB (Recommended)!',
                description: 'Fork',
                recommended: true,
              },
              {
                label: '(Recommended)',
                description: 'Marker only',
                recommended: true,
              },
              {
                label: '（推荐）',
                recommended: true,
              },
              {
                label: 'SQLite (Recommended)',
                description: 'Not flagged',
                recommended: false,
              },
            ],
          },
        ],
      }),
    ).toBe(
      '[1] Database?\n' +
        '- MySQL [recommended]: Embedded\n' +
        '- PostgreSQL [recommended]: Relational\n' +
        '- MariaDB [recommended]: Fork\n' +
        '- [recommended]: Marker only\n' +
        '- [recommended]\n' +
        '- SQLite (Recommended): Not flagged',
    );
  });

  it('skips malformed entries and renumbers the survivors', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          null,
          'nope',
          { question: '   ' },
          { options: [{ label: 'orphan' }] },
          {
            question: 'Real question',
            options: [null, { label: '' }, { label: 'Keep', description: 3 }],
          },
        ],
      }),
    ).toBe('[1] Real question\n- Keep');
  });

  it('returns an empty string without a questions array', () => {
    expect(formatAskUserQuestions(undefined)).toBe('');
    expect(formatAskUserQuestions({})).toBe('');
    expect(formatAskUserQuestions({ questions: 'nope' })).toBe('');
    expect(formatAskUserQuestions({ questions: [] })).toBe('');
    // A non-array object must not reach the iterator: dropping the
    // Array.isArray guard throws "questions is not iterable" here.
    expect(formatAskUserQuestions({ questions: { a: 1 } })).toBe('');
  });
});
