/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { sameSessionId } from './session-id.js';

const id = 'a5aa07cb-19b0-4d66-aa05-3153ce68066b';

it('matches UUIDs case-insensitively without folding internal or legacy IDs', () => {
  expect(sameSessionId(id.toUpperCase(), id)).toBe(true);
  expect(sameSessionId(id, id.toUpperCase())).toBe(true);
  expect(sameSessionId(undefined, id)).toBe(false);
  expect(sameSessionId(id, undefined)).toBe(false);
  expect(sameSessionId('', '')).toBe(false);
  expect(sameSessionId('legacy', 'legacy')).toBe(true);
  expect(sameSessionId('Legacy', 'legacy')).toBe(false);
  expect(sameSessionId(id + '-agent-A', id + '-agent-a')).toBe(false);
});
