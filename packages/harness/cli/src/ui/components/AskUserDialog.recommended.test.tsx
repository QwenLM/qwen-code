/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import {
  cleanup,
  renderWithProviders,
  writeKey,
} from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { AskUserDialog, formatRecommendedLabel } from './AskUserDialog.js';
import { NOTES_ONLY_ANSWER, type Question } from '@qwen-code/core';

const cacheQuestion = (): Question => ({
  question: 'Pick a cache?',
  header: 'Cache',
  options: [
    { label: 'Redis', description: 'In-memory' },
    { label: 'Memcached', description: 'Simple' },
  ],
  multiSelect: false,
});

const databaseQuestions = (): Question[] => [
  {
    question: 'Pick a database?',
    header: 'DB',
    options: [
      { label: 'PostgreSQL', description: 'Relational', recommended: true },
      { label: 'SQLite', description: 'Embedded' },
    ],
    multiSelect: false,
  },
  cacheQuestion(),
];

describe('AskUserDialog recommended label', () => {
  it('leaves labels untouched unless recommended is strictly true', () => {
    expect(formatRecommendedLabel('SQLite')).toBe('SQLite');
    expect(formatRecommendedLabel('SQLite', false)).toBe('SQLite');
    expect(formatRecommendedLabel('SQLite (Recommended)', false)).toBe(
      'SQLite (Recommended)',
    );
    expect(
      formatRecommendedLabel('SQLite', 'yes' as unknown as boolean),
    ).toBe('SQLite');
  });

  it('appends one marker to a clean label', () => {
    expect(formatRecommendedLabel('PostgreSQL', true)).toBe(
      'PostgreSQL (Recommended)',
    );
  });

  it.each([
    ['MySQL (Recommended)', 'MySQL (Recommended)'],
    ['MySQL (Recommended) ', 'MySQL (Recommended)'],
    ['MySQL (Recommended).', 'MySQL (Recommended)'],
    ['MySQL (Recommended)!', 'MySQL (Recommended)'],
    ['MySQL (Recommended)，', 'MySQL (Recommended)'],
    ['MySQL (Recommended) (推荐)', 'MySQL (Recommended)'],
    ['MySQL（推荐）。', 'MySQL (Recommended)'],
    ['(Recommended)', '(Recommended)'],
    ['（推荐）', '(Recommended)'],
  ])('dedupes the legacy marker %s', (label, expected) => {
    expect(formatRecommendedLabel(label, true)).toBe(expected);
  });

  it('does not strip a negated or mid-label marker', () => {
    expect(formatRecommendedLabel('Nicht empfohlen', true)).toBe(
      'Nicht empfohlen (Recommended)',
    );
    expect(formatRecommendedLabel('Use (Recommended) mode', true)).toBe(
      'Use (Recommended) mode (Recommended)',
    );
  });

  it('stays linear on long labels with many legacy markers', () => {
    const label = `A${' (Recommended)'.repeat(3000)}`;
    const started = performance.now();
    const out = formatRecommendedLabel(label, true);
    const elapsed = performance.now() - started;
    expect(out.endsWith('(Recommended)')).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });
});

describe('AskUserDialog ReviewView recommended badge (mounted)', () => {
  let mockTime: number;
  beforeEach(() => {
    mockTime = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (mockTime += 50));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the recommended badge on the Review tab for a selected recommended option', async () => {
    const questions = databaseQuestions();
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1: select first option (PostgreSQL, recommended) → advances to Q2
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    // Q2: select first option (Redis) → advances to Review tab
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    // The recommended option must show the badge in the review row
    expect(frame).toContain('PostgreSQL (Recommended)');
    // Non-recommended option must NOT show a badge
    expect(frame).toContain('Redis');
    expect(frame).not.toContain('Redis (Recommended)');

    // Submit and verify raw labels are preserved
    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        'Pick a database?': 'PostgreSQL',
        'Pick a cache?': 'Redis',
      }),
    );
  });

  it('does not show a badge for a non-recommended selected option', async () => {
    const questions = databaseQuestions();
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1: move down to SQLite (non-recommended) then select
    writeKey(result.stdin, '\x1b[B');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    // Q2: select Redis
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('SQLite');
    expect(frame).not.toContain('SQLite (Recommended)');
    expect(frame).not.toContain('PostgreSQL (Recommended)');
  });

  it('keeps the badge on a recommended option inside a multi-select answer', async () => {
    const questions: Question[] = [
      {
        question: 'Pick databases?',
        header: 'DB',
        options: [
          {
            label: 'PostgreSQL',
            description: 'Relational',
            recommended: true,
          },
          { label: 'SQLite', description: 'Embedded' },
        ],
        multiSelect: true,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1 multi-select: Enter toggles; walk past the custom row to the Done row
    writeKey(result.stdin, '\r'); // toggle PostgreSQL (recommended)
    await result.waitUntilReady();
    writeKey(result.stdin, '\x1b[B');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r'); // toggle SQLite
    await result.waitUntilReady();
    writeKey(result.stdin, '\x1b[B'); // custom response row
    await result.waitUntilReady();
    writeKey(result.stdin, '\x1b[B'); // Done row
    await result.waitUntilReady();
    writeKey(result.stdin, '\r'); // Done → Q2
    await result.waitUntilReady();
    // Q2 single-select: Redis
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('PostgreSQL (Recommended), SQLite');

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        'Pick databases?': 'PostgreSQL, SQLite',
        'Pick a cache?': 'Redis',
      }),
    );
  });

  it('keeps the badge when a selected label itself contains the join separator', async () => {
    const questions: Question[] = [
      {
        question: 'Pick protocols?',
        header: 'Protocol',
        options: [
          { label: 'API, v2', description: 'Versioned', recommended: true },
          { label: 'gRPC', description: 'RPC' },
        ],
        multiSelect: true,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    writeKey(result.stdin, '\r'); // toggle "API, v2" (recommended)
    await result.waitUntilReady();
    writeKey(result.stdin, '\x1b[B');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r'); // toggle gRPC
    await result.waitUntilReady();
    writeKey(result.stdin, '\x1b[B'); // custom response row
    await result.waitUntilReady();
    writeKey(result.stdin, '\x1b[B'); // Done row
    await result.waitUntilReady();
    writeKey(result.stdin, '\r'); // Done → Q2
    await result.waitUntilReady();
    writeKey(result.stdin, '\r'); // Q2: Redis
    await result.waitUntilReady();

    // The badge must survive the join: projecting from selection indices keeps
    // "API, v2" intact, where splitting the answer on ', ' would lose it.
    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('API, v2 (Recommended), gRPC');

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        'Pick protocols?': 'API, v2, gRPC',
        'Pick a cache?': 'Redis',
      }),
    );
  });

  it('never decorates typed custom text that equals a recommended label', async () => {
    const questions = databaseQuestions();
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1: walk to the custom response row (index === options.length) and type
    // the recommended option's exact label.
    writeKey(result.stdin, '\x1b[B');
    await result.waitUntilReady();
    writeKey(result.stdin, '\x1b[B');
    await result.waitUntilReady();
    writeKey(result.stdin, 'PostgreSQL');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    // Q2: Redis
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).not.toContain('PostgreSQL (Recommended)');

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        'Pick a database?': 'PostgreSQL',
        'Pick a cache?': 'Redis',
      }),
    );
  });

  it('keeps the badge for a preview question, which never dispatches choice state', async () => {
    const questions: Question[] = [
      {
        question: 'Pick a layout?',
        header: 'Layout',
        options: [
          {
            label: 'Compact',
            description: 'Dense rows',
            preview: 'compact preview',
            recommended: true,
          },
          {
            label: 'Roomy',
            description: 'Spaced rows',
            preview: 'roomy preview',
          },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1 is a preview question: Enter picks the highlighted recommended option.
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    // Q2 is an ordinary choice question.
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('Compact (Recommended)');

    // The submitted payload must stay the raw label; the preview travels in the
    // separate annotations argument, never inside the answer string.
    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        {
          'Pick a layout?': 'Compact',
          'Pick a cache?': 'Redis',
        },
        { 'Pick a layout?': { preview: 'compact preview' } },
      ),
    );
  });

  it('never decorates a notes-only preview answer, even when an option carries that label', async () => {
    const questions: Question[] = [
      {
        question: 'Pick a layout?',
        header: 'Layout',
        options: [
          {
            label: NOTES_ONLY_ANSWER,
            description: 'Collides with the notes-only sentinel',
            preview: 'sentinel preview',
            recommended: true,
          },
          {
            label: 'Roomy',
            description: 'Spaced rows',
            preview: 'roomy preview',
          },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Q1 is a preview question: add notes without picking an option, so the
    // answer is the notes-only sentinel rather than a picked option label.
    writeKey(result.stdin, 'n');
    await result.waitUntilReady();
    writeKey(result.stdin, 'looks fine');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    // Q2 is an ordinary choice question.
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain(NOTES_ONLY_ANSWER);
    expect(frame).not.toContain(`${NOTES_ONLY_ANSWER} (Recommended)`);

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        {
          'Pick a layout?': NOTES_ONLY_ANSWER,
          'Pick a cache?': 'Redis',
        },
        { 'Pick a layout?': { notes: 'looks fine' } },
      ),
    );
  });

  it('renders the Review tab when a question text collides with an Object.prototype key', async () => {
    // Question text is model-supplied and only checked for uniqueness, so it can
    // be "constructor". A preview question never dispatches choice state, so the
    // review row must not read a prototype member off the plain state object.
    const questions: Question[] = [
      {
        question: 'constructor',
        header: 'Layout',
        options: [
          {
            label: 'Compact',
            description: 'Dense rows',
            preview: 'compact preview',
            recommended: true,
          },
          {
            label: 'Roomy',
            description: 'Spaced rows',
            preview: 'roomy preview',
          },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    writeKey(result.stdin, '\r'); // Q1 preview: pick the recommended option
    await result.waitUntilReady();
    writeKey(result.stdin, '\r'); // Q2: Redis
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('Compact (Recommended)');

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        { constructor: 'Compact', 'Pick a cache?': 'Redis' },
        { constructor: { preview: 'compact preview' } },
      ),
    );
  });

  it('renders a choice question whose text collides with an Object.prototype key', async () => {
    // Same prototype-key hazard on the choice path: the view's state prop must
    // not receive Object.prototype.constructor when no state was dispatched.
    const questions: Question[] = [
      {
        question: 'constructor',
        header: 'DB',
        options: [
          { label: 'PostgreSQL', description: 'Relational', recommended: true },
          { label: 'SQLite', description: 'Embedded' },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();
    expect(result.lastFrame() ?? '').toContain('PostgreSQL');

    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    expect(result.lastFrame() ?? '').toContain('Pick a cache?');

    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('PostgreSQL (Recommended)');

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        constructor: 'PostgreSQL',
        'Pick a cache?': 'Redis',
      }),
    );
  });

  it('treats an unanswered prototype-key question as unanswered on Review', async () => {
    const questions: Question[] = [
      {
        question: 'constructor',
        header: 'DB',
        options: [
          { label: 'PostgreSQL', description: 'Relational' },
          { label: 'SQLite', description: 'Embedded' },
        ],
        multiSelect: false,
      },
      {
        question: 'Pick a cache?',
        header: 'Cache',
        options: [{ label: 'Redis', description: 'In-memory' }],
        multiSelect: false,
      },
    ];
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Answer only Q2, then jump to Submit without answering Q1.
    writeKey(result.stdin, '\t');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    writeKey(result.stdin, '\t');
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('You have not answered all questions');
    expect(frame).not.toContain('constructor');
    // The tab marker reads the same record: an unanswered question must stay ☐.
    expect(frame).toContain('☐ DB');
  });

  it('stores an answer for a question named __proto__', async () => {
    // Plain assignment goes through the __proto__ setter, which drops
    // primitives, so the answer would never become an own key.
    const questions: Question[] = [
      {
        question: '__proto__',
        header: 'DB',
        options: [
          { label: 'PostgreSQL', description: 'Relational', recommended: true },
          { label: 'SQLite', description: 'Embedded' },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    writeKey(result.stdin, '\r'); // Q1: PostgreSQL
    await result.waitUntilReady();
    writeKey(result.stdin, '\r'); // Q2: Redis
    await result.waitUntilReady();

    const frame = result.lastFrame() ?? '';
    expect(frame).toContain('Review your answers:');
    expect(frame).toContain('PostgreSQL (Recommended)');
    expect(frame).not.toContain('You have not answered all questions');

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        ['__proto__']: 'PostgreSQL',
        'Pick a cache?': 'Redis',
      }),
    );
  });

  it('stores a preview annotation for a question named __proto__', async () => {
    // The annotation write assigns an object, which the __proto__ setter uses
    // to reparent the record instead of storing an own key.
    const questions: Question[] = [
      {
        question: '__proto__',
        header: 'Layout',
        options: [
          {
            label: 'Compact',
            description: 'Dense rows',
            preview: 'compact preview',
            recommended: true,
          },
          {
            label: 'Roomy',
            description: 'Spaced rows',
            preview: 'roomy preview',
          },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    expect(result.lastFrame() ?? '').toContain('Compact (Recommended)');

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        { ['__proto__']: 'Compact', 'Pick a cache?': 'Redis' },
        { ['__proto__']: { preview: 'compact preview' } },
      ),
    );
  });

  it('stores notes for a question named __proto__', async () => {
    // SET_NOTES is the fourth write path into the annotations record.
    const questions: Question[] = [
      {
        question: '__proto__',
        header: 'Layout',
        options: [
          {
            label: 'Compact',
            description: 'Dense rows',
            preview: 'compact preview',
          },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onSubmit = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    writeKey(result.stdin, 'n');
    await result.waitUntilReady();
    writeKey(result.stdin, 'looks fine');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();
    writeKey(result.stdin, '\r');
    await result.waitUntilReady();

    writeKey(result.stdin, '\r');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        { ['__proto__']: NOTES_ONLY_ANSWER, 'Pick a cache?': 'Redis' },
        { ['__proto__']: { notes: 'looks fine' } },
      ),
    );
  });

  it('reports an unanswered prototype-key question as unanswered in the chat context', async () => {
    // The chat context reads the same record; a bare read would interpolate
    // Object.prototype.constructor instead of "No answer provided.".
    const questions: Question[] = [
      {
        question: 'constructor',
        header: 'DB',
        options: [
          { label: 'PostgreSQL', description: 'Relational' },
          { label: 'SQLite', description: 'Embedded' },
        ],
        multiSelect: false,
      },
      cacheQuestion(),
    ];
    const onCancel = vi.fn();
    const result = await renderWithProviders(
      <AskUserDialog
        questions={questions}
        onSubmit={vi.fn()}
        onCancel={onCancel}
        width={100}
      />,
      { width: 100 },
    );
    await result.waitUntilReady();

    // Walk past both options and the custom row to "Chat about this".
    for (const key of ['\x1b[B', '\x1b[B', '\x1b[B', '\r']) {
      writeKey(result.stdin, key);
      await result.waitUntilReady();
    }

    await waitFor(() => expect(onCancel).toHaveBeenCalled());
    const context = String(onCancel.mock.calls[0][0]);
    expect(context).toContain('Question: constructor');
    expect(context).toContain('No answer provided.');
    expect(context).not.toContain('function Object()');
  });
});
