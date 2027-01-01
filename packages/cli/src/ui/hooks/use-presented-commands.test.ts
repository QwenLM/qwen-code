/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { effortCommand } from '../commands/effort-command.js';
import { usePresentedCommands } from './use-presented-commands.js';

vi.mock('./use-subscription-command-visibility.js', () => ({
  useSubscriptionCommandVisibility: (commands: unknown) => commands,
}));

it('updates the built-in hint on model changes and same-model catalog refreshes', () => {
  let model = 'qwen4-max';
  let reasoning: unknown;
  let notify = () => {};
  const unsubscribe = vi.fn();
  const config = {
    getModel: () => model,
    getAuthType: () => 'qwen-subscription',
    getResolvedModelConfig: () => ({ capabilities: { reasoning } }),
    onModelChange: (listener: () => void) => {
      notify = listener;
      return unsubscribe;
    },
  } as unknown as Config;
  const custom = {
    ...effortCommand,
    action: vi.fn(),
    argumentHint: '[custom]',
  };
  const commands = [{ ...effortCommand }, custom];
  const { result, unmount } = renderHook(() =>
    usePresentedCommands(commands, config),
  );
  expect(result.current[0].argumentHint).toBe('[low|high|xhigh]');
  expect(result.current[0].description).not.toContain('medium');
  expect(result.current[0].completion).toBeUndefined();
  expect(result.current[1]).toBe(custom);

  reasoning = {
    thinking: true,
    efforts: ['high', 'low'],
    disableField: 'enable_thinking',
  };
  act(notify);
  expect(result.current[0].argumentHint).toBe('[high|low]');

  reasoning = undefined;
  model = 'qwen3.6-plus';
  act(notify);
  expect(result.current[0].argumentHint).toBeUndefined();
  expect(result.current[0].description).toContain('does not expose');

  model = 'unknown-model';
  act(notify);
  expect(result.current[0].argumentHint).toBe('[low|medium|high|xhigh|max]');
  expect(result.current[0].description).toBe(effortCommand.description);
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
