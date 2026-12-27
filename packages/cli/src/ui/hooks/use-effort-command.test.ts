/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { useEffortCommand } from './use-effort-command.js';

describe('useEffortCommand', () => {
  let setReasoningEffort: ReturnType<typeof vi.fn>;
  let getReasoningEffort: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let config: Config;
  let settings: LoadedSettings;

  beforeEach(() => {
    setReasoningEffort = vi.fn();
    getReasoningEffort = vi.fn();
    setValue = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      getReasoningEffort,
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
    } as unknown as LoadedSettings;
  });

  it('opens and closes the dialog', () => {
    const { result } = renderHook(() => useEffortCommand(settings, config));
    expect(result.current.isEffortDialogOpen).toBe(false);

    act(() => result.current.openEffortDialog());
    expect(result.current.isEffortDialogOpen).toBe(true);
  });

  it('applies and persists the selected tier, then closes', () => {
    const { result } = renderHook(() => useEffortCommand(settings, config));
    act(() => result.current.openEffortDialog());

    act(() => result.current.handleEffortSelect('xhigh'));

    expect(setReasoningEffort).toHaveBeenCalledWith('xhigh');
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'xhigh',
    );
    expect(result.current.isEffortDialogOpen).toBe(false);
  });

  it('cancels without mutating config or settings on undefined', () => {
    const { result } = renderHook(() => useEffortCommand(settings, config));
    act(() => result.current.openEffortDialog());

    act(() => result.current.handleEffortSelect(undefined));

    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result.current.isEffortDialogOpen).toBe(false);
  });

  it('reports save errors and closes the dialog', () => {
    const addItem = vi.fn();
    setValue.mockImplementation(() => {
      throw new Error('Could not write settings');
    });
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );
    act(() => result.current.openEffortDialog());
    act(() => result.current.handleEffortSelect('high'));

    expect(addItem).toHaveBeenCalledWith(
      { type: 'error', text: 'Could not write settings' },
      expect.any(Number),
    );
    expect(result.current.isEffortDialogOpen).toBe(false);
  });

  it('confirms the requested tier in-chat on success', () => {
    const addItem = vi.fn();
    const recordSlashCommand = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      getReasoningEffort: vi.fn().mockReturnValue('xhigh'),
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
      getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
    } as unknown as Config;
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );

    act(() => result.current.handleEffortSelect('xhigh'));

    expect(addItem).toHaveBeenCalledTimes(1);
    const [item] = addItem.mock.calls[0];
    expect(item.type).toBe('info');
    expect(item.text).toContain('xhigh');
    expect(item.text).toContain('requested');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/effort',
      outputHistoryItems: [item],
    });
  });

  it('warns in-chat when thinking is disabled (tier did not take effect)', () => {
    const addItem = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      // Thinking disabled: setReasoningEffort is a no-op, so the read-back
      // returns something other than the requested tier.
      getReasoningEffort: vi.fn().mockReturnValue(undefined),
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );

    act(() => result.current.handleEffortSelect('high'));

    expect(addItem).toHaveBeenCalledTimes(1);
    const [item] = addItem.mock.calls[0];
    expect(item.type).toBe('info');
    expect(item.text).toContain('thinking is currently disabled');
  });

  it('reports thinking remains off when policy disables reasoning', () => {
    const addItem = vi.fn();
    const route = 'openai/model.v2';
    const noopSetReasoningEffort = vi.fn();
    const policySettings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: false } } },
          },
        },
      },
    } as unknown as LoadedSettings;
    config = {
      setReasoningEffort: noopSetReasoningEffort,
      getModelPreferenceKey: () => route,
      getReasoningEffort: vi.fn().mockReturnValue(undefined),
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    const { result } = renderHook(() =>
      useEffortCommand(policySettings, config, addItem),
    );

    act(() => result.current.handleEffortSelect('high'));

    expect(noopSetReasoningEffort).toHaveBeenCalledWith('high');
    expect(setValue).not.toHaveBeenCalled();
    const [item] = addItem.mock.calls[0];
    expect(item.type).toBe('info');
    expect(item.text).toContain('Thinking is still off');
    expect(item.text).not.toContain('policy prevents saving it');
  });

  it('warns in-chat when a static thinking knob overrides the tier', () => {
    const addItem = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      getReasoningEffort: vi.fn().mockReturnValue('max'),
      getReasoningEffortOverride: vi.fn().mockReturnValue({
        source: 'samplingParams',
        field: 'thinking_budget',
      }),
    } as unknown as Config;
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );

    act(() => result.current.handleEffortSelect('max'));

    const [item] = addItem.mock.calls[0];
    expect(item.text).toContain('samplingParams.thinking_budget');
    expect(item.text).toContain('will remain effective');
  });
});
