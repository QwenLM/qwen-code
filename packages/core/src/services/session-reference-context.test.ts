/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  projectSessionReferenceHistory,
  registerReadSessionAuthorization,
  renderSessionReferences,
} from './session-reference-context.js';

const id = '550e8400-e29b-41d4-a716-446655440000';

it.each([false, true])(
  'keeps read instructions only for the current authorized request (code mode: %s)',
  (codeModeOnly) => {
    const reference = {
      text: renderSessionReferences([{ session_id: id }], codeModeOnly),
    };
    const tool = {};
    const getTool = vi.fn().mockReturnValue(tool);
    const config = {
      getToolRegistry: () => ({ getTool }),
    } as unknown as Config;
    registerReadSessionAuthorization(
      tool,
      (referencedId, promptId) =>
        referencedId === id && promptId === 'owning-turn',
    );
    const prompt = { text: 'Summarize the referenced session' };
    const result = {
      role: 'user',
      parts: [{ functionResponse: { name: 'read_session' } }],
    };
    const history: Content[] = [
      { role: 'user', parts: [prompt, reference] },
      result,
    ];

    expect(projectSessionReferenceHistory(history, config, 'owning-turn')).toBe(
      history,
    );
    const after = projectSessionReferenceHistory(
      history,
      config,
      'another-turn',
    );
    expect(after[0]?.parts?.[0]).toBe(prompt);
    expect(after[0]?.parts?.[1]?.text).toContain(
      'These session references expired.',
    );
    expect(after[0]?.parts?.[1]?.text).toContain(id);
    expect(after[1]).toBe(result);
    expect(
      projectSessionReferenceHistory(history, undefined, 'owning-turn'),
    ).toEqual(after);

    getTool.mockReturnValue({});
    expect(
      projectSessionReferenceHistory(history, config, 'owning-turn'),
    ).toEqual(after);
    expect(history[0]?.parts?.[1]).toBe(reference);
    expect(reference.text).toContain('Use ');
  },
);

it('keeps the direct-bridge hint inside the block and expires it with the reference', () => {
  const reference = {
    text: renderSessionReferences([{ session_id: id }], false, true),
  };
  expect(reference.text).toContain('Use read_session');
  expect(reference.text).toContain('tool_search');
  expect(reference.text.split('\n')).toHaveLength(4);
  const tool = {};
  const config = {
    getToolRegistry: () => ({ getTool: vi.fn().mockReturnValue(tool) }),
  } as unknown as Config;
  registerReadSessionAuthorization(
    tool,
    (referencedId, promptId) =>
      referencedId === id && promptId === 'owning-turn',
  );
  const history: Content[] = [{ role: 'user', parts: [reference] }];

  expect(projectSessionReferenceHistory(history, config, 'owning-turn')).toBe(
    history,
  );
  const expired = projectSessionReferenceHistory(history, config, 'next-turn');
  expect(expired[0]?.parts?.[0]?.text).toContain(
    'These session references expired.',
  );
  expect(expired[0]?.parts?.[0]?.text).not.toContain('tool_search');
  expect(history[0]?.parts?.[0]).toBe(reference);
});

it.each(['read_session', 'tools.read_session via exec'])(
  'expires restored legacy instructions for %s without rewriting quoted text',
  (tool) => {
    const block = [
      '<qwen:session-references>',
      `These references are session identifiers. Use ${tool} with the session_id when you need the history.`,
      JSON.stringify([{ session_id: id, title: 'Earlier session' }]),
      '</qwen:session-references>',
    ].join('\n');
    const quoted = { text: `Quoting a reference:\n${block}` };
    const history: Content[] = [
      { role: 'user', parts: [{ text: block }, quoted] },
    ];

    const replay = projectSessionReferenceHistory(
      history,
      undefined,
      'resumed-turn',
    );
    expect(replay[0]?.parts?.[0]?.text).toContain(
      'These session references expired.',
    );
    expect(replay[0]?.parts?.[0]?.text).toContain(id);
    expect(replay[0]?.parts?.[1]).toBe(quoted);
  },
);
