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

import { isSettingVisibleInScope } from './settings-search';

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

it('only shows a writable scope and displays the effective user model', () => {
  const model = {
    ...setting,
    key: 'permissions.autoMode.classifier.stage1Model',
    type: 'string',
    values: { effective: 'workspace', userEffective: 'fallback' },
    writableScopes: ['user'] as const,
  };
  const state = makeState([model], vi.fn());
  const panel = renderPanel(state, {
    initialScope: 'user',
    initialCategory: category,
  });
  expect(
    panel.querySelector<HTMLInputElement>(`input[name="${model.key}"]`)?.value,
  ).toBe('fallback');
  expect(isSettingVisibleInScope(model, 'workspace', true)).toBe(false);
  expect(isSettingVisibleInScope(setting, 'workspace', false)).toBe(false);
  expect(isSettingVisibleInScope(model, 'user', false)).toBe(true);
  expect(
    isSettingVisibleInScope(
      { ...model, writableScopes: undefined },
      'user',
      true,
    ),
  ).toBe(false);
});

it('does not reset an invalid number but resets a genuinely empty timeout', async () => {
  const timeout = {
    ...setting,
    key: 'permissions.autoMode.classifier.timeouts.stage1Ms',
    type: 'integer',
    minimum: 1000,
    values: { workspace: 3000, effective: 3000 },
  };
  const set = vi.fn();
  const unset = vi.fn().mockResolvedValue({ requiresRestart: true });
  const panel = renderPanel(makeState([timeout], set, undefined, unset), {
    initialCategory: category,
  });
  const input = panel.querySelector<HTMLInputElement>('input[type=number]')!;
  await edit(input, '999');
  expect(panel.textContent).toContain('1000');
  const bad = vi.spyOn(input.validity, 'badInput', 'get').mockReturnValue(true);
  await edit(input, '');
  expect(input.value).toBe('3000');
  expect(set).not.toHaveBeenCalled();
  expect(unset).not.toHaveBeenCalled();
  bad.mockRestore();
  await edit(input, '');
  expect(unset).toHaveBeenCalledWith('workspace', timeout.key);
});

async function edit(
  input: HTMLTextAreaElement | HTMLInputElement,
  value: string,
) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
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
