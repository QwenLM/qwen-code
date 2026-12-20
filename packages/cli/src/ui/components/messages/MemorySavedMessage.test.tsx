/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { render } from 'ink-testing-library';
import { MemorySavedMessage } from './MemorySavedMessage.js';
import { projectMemorySaved } from '../../opentui/item-projection.js';

describe('MemorySavedMessage', () => {
  it('renders singular memory notification with advisory disclosure', () => {
    const { lastFrame } = render(
      <MemorySavedMessage item={{ type: 'memory_saved', writtenCount: 1 }} />,
    );

    const expected =
      'Saved 1 memory (advisory context only; use /permissions for enforced rules)';
    expect(lastFrame()).toContain(expected);
    expect(projectMemorySaved(1)).toBe(expected);
  });

  it('renders plural memory notification with custom verb and OpenTUI parity', () => {
    const { lastFrame } = render(
      <MemorySavedMessage
        item={{
          type: 'memory_saved',
          writtenCount: 3,
          verb: 'Updated',
        }}
      />,
    );

    const expected =
      'Updated 3 memories (advisory context only; use /permissions for enforced rules)';
    expect(lastFrame()).toContain(expected);
    expect(projectMemorySaved(3, 'Updated')).toBe(expected);
  });

  it('falls back to Saved when a projected record carries a null verb', () => {
    expect(projectMemorySaved(1, null)).toBe(
      'Saved 1 memory (advisory context only; use /permissions for enforced rules)',
    );
  });
});
