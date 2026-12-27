// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  cleanupMounted,
  makeState,
  renderPanel,
} from '../../test/settingsMessageHarness';

afterEach(() => {
  cleanupMounted();
});

describe('SettingsMessage numeric bounds', () => {
  function setInputValueAndBlur(input: HTMLInputElement, value: string): void {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
  }

  it('enforces daemon-served bounds for the numeric settings that previously had none', async () => {
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) =>
        ({
          key,
          scope,
          value,
          requiresRestart: false,
        }) as DaemonSettingUpdateResult,
    );
    const cases = [
      {
        key: 'review.reverseAuditRounds',
        label: 'Reverse-audit round ceiling: review',
        category: 'General',
        minimum: 0,
        maximum: undefined,
        defaultValue: 0,
        invalid: -1,
        valid: 5,
      },
      {
        key: 'review.approachRounds',
        label: 'Approach-signal round threshold: review',
        category: 'General',
        minimum: 0,
        maximum: undefined,
        defaultValue: 0,
        invalid: -1,
        valid: 5,
      },
      {
        key: 'ui.shellOutputMaxLines',
        label: 'Shell Output Max Lines',
        category: 'UI',
        minimum: 0,
        maximum: undefined,
        defaultValue: 5,
        invalid: -1,
        valid: 12,
      },
      {
        key: 'tools.toolSearch.threshold',
        label: 'Deferred Tool Preload Threshold (%)',
        category: 'Tools',
        minimum: 0,
        maximum: 100,
        defaultValue: 25,
        invalid: 101,
        valid: 100,
      },
    ] as const;

    for (const entry of cases) {
      setValue.mockClear();
      const setting: DaemonSettingDescriptor = {
        key: entry.key,
        type: 'number',
        label: entry.label,
        category: entry.category,
        requiresRestart: false,
        minimum: entry.minimum,
        ...(entry.maximum !== undefined ? { maximum: entry.maximum } : {}),
        default: entry.defaultValue,
        values: {
          effective: entry.defaultValue,
          workspace: entry.defaultValue,
        },
      };
      const container = renderPanel(makeState([setting], setValue), {
        initialCategory: entry.category,
      });
      const input = container.querySelector<HTMLInputElement>(
        `input[name="${entry.key}"]`,
      )!;
      expect(input.min).toBe(String(entry.minimum));
      expect(input.max).toBe(
        entry.maximum === undefined ? '' : String(entry.maximum),
      );

      setInputValueAndBlur(input, String(entry.invalid));
      expect(setValue).not.toHaveBeenCalled();
      expect(input.value).toBe(String(entry.defaultValue));
      expect(
        input.closest('[data-slot="field"]')!.querySelector('[role="alert"]')
          ?.textContent,
      ).toBe(
        entry.maximum === undefined
          ? `Value must be at least ${entry.minimum}.`
          : `Value must be between ${entry.minimum} and ${entry.maximum}.`,
      );

      setInputValueAndBlur(input, String(entry.valid));
      await act(async () => {
        await Promise.resolve();
      });
      expect(setValue).toHaveBeenCalledWith(
        'workspace',
        entry.key,
        entry.valid,
      );
    }
  });
});
