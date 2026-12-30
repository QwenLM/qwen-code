/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  cleanupMounted,
  makeState,
  renderPanel,
} from '../../test/settingsMessageHarness';

const key = 'permissions.autoMode.hints.allow';
const category = 'Auto approval';
const setting = {
  key,
  category,
  label: 'Allow',
  description: 'Hints',
  type: 'array',
  requiresRestart: true,
  default: undefined,
  writableScopes: ['workspace', 'user'] as const,
  values: {
    user: ['global'],
    workspace: ['local'],
    effective: ['global', 'local'],
  },
};
afterEach(cleanupMounted);

async function edit(input: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

it('edits only local hints, rolls back rejected writes and resets empty drafts', async () => {
  const set = vi.fn().mockRejectedValue(new Error('Not writable'));
  const unset = vi.fn().mockResolvedValue({ requiresRestart: true });
  const state = makeState([setting], set, undefined, unset);
  const panel = renderPanel(state, { initialCategory: category });
  const input = panel.querySelector('textarea')!;
  expect(input.value).toBe('local');
  await edit(input, ' a,b \n\n c');
  expect(set).toHaveBeenCalledWith('workspace', key, ['a,b', 'c']);
  expect(panel.textContent).toContain('Not writable');
  expect(input.value).toBe('local');
  await edit(input, '');
  expect(unset).toHaveBeenCalledWith('workspace', key);
  expect(state.reload).toHaveBeenCalledOnce();
});

it('does not offer locked hints', () => {
  const panel = renderPanel(
    makeState([{ ...setting, writableScopes: [] }], vi.fn()),
    { initialCategory: category },
  );
  expect(panel.querySelector('textarea')).toBeNull();
});
