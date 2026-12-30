/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  recordDiagnostic,
  repairDraft,
  type DiagnosticRounds,
} from './preview-diagnostics';

const proxy = 'http://localhost:3010';
const event = {
  id: 'ignored',
  kind: 'console-error' as const,
  message: 'boom',
};

it('groups nonconsecutive duplicates independently of id and keeps the newest stack', () => {
  let state = recordDiagnostic({ current: [] }, event, proxy);
  state = recordDiagnostic(state, { ...event, kind: 'console-warn' }, proxy);
  state = recordDiagnostic(
    state,
    { ...event, id: 'other', stack: 'at main' },
    proxy,
  );
  expect(state.current).toMatchObject([
    { kind: 'console-error', count: 2, stack: 'at main' },
    { kind: 'console-warn', count: 1 },
  ]);
});

it('recognizes inline Error arguments across proxy rotations without copying the stack into the summary', () => {
  const capture = (origin: string) => {
    const stack = `Error: boom\n at ${origin}/app.js:1`;
    return recordDiagnostic(
      { current: [] },
      { ...event, message: `render ${stack}`, stack },
      origin,
    ).current[0];
  };
  expect(capture(proxy)).toEqual(capture('http://localhost:3020'));
  expect(capture(proxy)?.message).toBe('render Error: boom');
});

it('removes credentials, parameters and bridge ids before retaining or exporting text', () => {
  const state = recordDiagnostic(
    { current: [] },
    {
      ...event,
      id: 'PRIVATE',
      message:
        'https://user:PRIVATE@example.org/path?x=PRIVATE#PRIVATE\n{"apiKey":"PRIVATE"}\nBearer PRIVATE',
      stack:
        'Cookie: sid=PRIVATE; next=PRIVATE\nAuthorization: Basic PRIVATE\n/app.js?x=PRIVATE\npassword=PRIVATE',
    },
    proxy,
  );
  expect(JSON.stringify(state)).not.toContain('PRIVATE');
  expect(repairDraft(state.current, 'Current', 'Fix')).not.toContain('PRIVATE');
});

it('evicts least recent groups, bounds drafts and leaves the previous round unchanged', () => {
  const previous = recordDiagnostic({ current: [] }, event, proxy).current;
  let state: DiagnosticRounds = { current: [], previous };
  for (let i = 0; i < 55; i++)
    state = recordDiagnostic(
      state,
      {
        ...event,
        message: `group-${i}:` + 'x'.repeat(3000),
        stack: 'y'.repeat(4000),
      },
      proxy,
    );
  expect(state.current).toHaveLength(50);
  expect(state.current.at(-1)?.message).toMatch(/^group-5:/);
  expect(state.previous).toBe(previous);
  const draft = repairDraft(state.current, 'Current', 'Fix');
  expect(draft.length).toBeLessThanOrEqual(12000);
  expect(draft).toContain('group-54:');
  expect(draft).toContain('group-40:');
  expect(draft).not.toContain('group-39:');
});
