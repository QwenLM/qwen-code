// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { getTranslator } from '../../i18n';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  cleanupMounted,
  clickUserTab,
  makeState,
  mounted,
  renderPanel,
  settingsPanel,
} from '../../test/settingsMessageHarness';

afterEach(cleanupMounted);

function thresholdSetting(
  effective: number | undefined,
): DaemonSettingDescriptor {
  return {
    key: 'context.autoCompactThreshold',
    type: 'number',
    label: 'Auto-Compact Threshold',
    description: getTranslator('en')(
      'settings.description.context.autoCompactThreshold',
    ),
    category: 'Context',
    requiresRestart: true,
    default: 0.85,
    minimum: 0.01,
    maximum: 1,
    values: { effective },
  };
}

describe('SettingsMessage auto-compaction threshold', () => {
  function okSetValue() {
    return vi.fn((scope: 'workspace' | 'user', key: string, value: unknown) =>
      Promise.resolve({
        key,
        scope,
        value,
        requiresRestart: true,
      } as DaemonSettingUpdateResult),
    );
  }

  function thresholdInput(container: HTMLElement): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>(
      'input[name="context.autoCompactThreshold"]',
    );
    if (!input) throw new Error('threshold input not found');
    return input;
  }

  function typePercent(container: HTMLElement, text: string): void {
    const input = thresholdInput(container);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function blurThreshold(container: HTMLElement): Promise<void> {
    await act(async () => {
      thresholdInput(container).dispatchEvent(
        new FocusEvent('focusout', { bubbles: true }),
      );
    });
  }

  it('shows the unset default as 85 and commits a typed percent as a fraction', async () => {
    const setValue = okSetValue();
    const container = renderPanel(
      makeState([thresholdSetting(undefined)], setValue),
    );
    expect(thresholdInput(container).value).toBe('85');

    typePercent(container, '65%');
    await blurThreshold(container);

    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'context.autoCompactThreshold',
      0.65,
    );
  });

  it('shows the scoped override and the default in the same units', () => {
    const setting = thresholdSetting(0.65);
    const container = renderPanel(
      makeState(
        [{ ...setting, values: { effective: 0.65, workspace: 0.65 } }],
        okSetValue(),
      ),
    );
    expect(thresholdInput(container).value).toBe('65');
    expect(container.textContent).toContain('85% (0.85)');
    expect(container.textContent).toContain('Default: 85%');
    expect(container.textContent).not.toContain('Default: 0.85');
  });

  it('blurs and commits the focused input once on Enter', async () => {
    const setValue = okSetValue();
    const container = renderPanel(
      makeState([thresholdSetting(0.65)], setValue),
    );
    const input = thresholdInput(container);
    act(() => input.focus());
    typePercent(container, '71%');
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(document.activeElement).not.toBe(input);
    expect(setValue).toHaveBeenCalledOnce();
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'context.autoCompactThreshold',
      0.71,
    );
  });

  it('restores the saved percentage and reports a rejected write', async () => {
    const setValue = okSetValue().mockRejectedValueOnce(
      new Error('Write denied'),
    );
    const container = renderPanel(
      makeState([thresholdSetting(0.65)], setValue),
    );
    typePercent(container, '71%');
    await blurThreshold(container);
    expect(setValue).toHaveBeenCalledOnce();
    expect(thresholdInput(container).value).toBe('65');
    act(() => thresholdInput(container).focus());
    await blurThreshold(container);
    expect(container.textContent).toContain('Write denied');
    typePercent(container, '72');
    await blurThreshold(container);
    expect(setValue).toHaveBeenLastCalledWith(
      'workspace',
      'context.autoCompactThreshold',
      0.72,
    );
    expect(container.textContent).not.toContain('Write denied');
  });

  it.each(['19.999', '90.001'])(
    'validates %s against the descriptor before rounding',
    async (text) => {
      const setValue = okSetValue();
      const setting = { ...thresholdSetting(0.65), minimum: 0.2, maximum: 0.9 };
      const container = renderPanel(makeState([setting], setValue));
      typePercent(container, text);
      await blurThreshold(container);
      expect(setValue).not.toHaveBeenCalled();
      expect(thresholdInput(container).value).toBe('65');
      expect(container.textContent).toContain(
        'Enter a percentage between 20 and 90.',
      );
    },
  );

  it('shows the user threshold after switching from Workspace to User', async () => {
    const setting = {
      ...thresholdSetting(0.5),
      values: { effective: 0.5, workspace: 0.5, user: 0.65 },
    };
    const container = renderPanel(makeState([setting], okSetValue()));
    expect(thresholdInput(container).value).toBe('50');

    clickUserTab(container);
    await act(async () => thresholdInput(container).focus());

    expect(thresholdInput(container).value).toBe('65');
  });

  it('drops a pending edit when the stored threshold changes in place', async () => {
    const setValue = okSetValue();
    const container = renderPanel(makeState([thresholdSetting(0.5)], setValue));
    typePercent(container, '75');

    // The fallback for an invalid value is only saved after an explicit edit.
    const refreshed = makeState([thresholdSetting(0)], setValue);
    act(() => mounted[0]!.root.render(settingsPanel(refreshed)));

    expect(thresholdInput(container).value).toBe('85');
    await blurThreshold(container);
    expect(setValue).not.toHaveBeenCalled();
  });

  it.each(['65%', '065', '65.0'])(
    'normalizes %s without rewriting the same value',
    async (text) => {
      const setValue = okSetValue();
      const container = renderPanel(
        makeState([thresholdSetting(0.65)], setValue),
      );
      expect(thresholdInput(container).getAttribute('aria-label')).toBe(
        'Auto-Compact Threshold (%)',
      );
      typePercent(container, text);
      await blurThreshold(container);
      expect(thresholdInput(container).value).toBe('65');
      expect(setValue).not.toHaveBeenCalled();
    },
  );

  it.each(['85', '85%'])(
    'repairs an invalid override when the user types %s',
    async (text) => {
      const setValue = okSetValue();
      const container = renderPanel(makeState([thresholdSetting(0)], setValue));
      typePercent(container, text);
      await blurThreshold(container);
      expect(setValue).toHaveBeenCalledWith(
        'workspace',
        'context.autoCompactThreshold',
        0.85,
      );
      await blurThreshold(container);
      expect(setValue).toHaveBeenCalledTimes(1);
    },
  );

  it.each([0, -1, 50])(
    'shows the runtime fallback for invalid stored value %s',
    async (value) => {
      const setValue = okSetValue();
      const container = renderPanel(
        makeState([thresholdSetting(value)], setValue),
      );
      expect(thresholdInput(container).value).toBe('85');
      expect(container.textContent).toContain('Invalid number Default: 85%');
      await blurThreshold(container);
      expect(setValue).not.toHaveBeenCalled();
    },
  );

  it.each([0.005, 0.654321])(
    'does not validate or rewrite untouched %s on blur',
    async (value) => {
      const setValue = okSetValue();
      const container = renderPanel(
        makeState([thresholdSetting(value)], setValue),
      );
      if (value === 0.005) expect(thresholdInput(container).value).toBe('0.5');
      act(() => thresholdInput(container).focus());
      await blurThreshold(container);
      expect(setValue).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Enter a percentage');
    },
  );

  it.each(['1', '100'])('commits the inclusive limit %s', async (text) => {
    const setValue = okSetValue();
    const container = renderPanel(
      makeState([thresholdSetting(undefined)], setValue),
    );
    typePercent(container, text);
    await blurThreshold(container);
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'context.autoCompactThreshold',
      Number(text) / 100,
    );
  });

  it.each(['0', '101', 'abc'])(
    'rejects %s without saving and restores the current percent',
    async (text) => {
      const setValue = okSetValue();
      const container = renderPanel(
        makeState([thresholdSetting(0.65)], setValue),
      );
      expect(thresholdInput(container).value).toBe('65');

      typePercent(container, text);
      await blurThreshold(container);

      expect(setValue).not.toHaveBeenCalled();
      expect(thresholdInput(container).value).toBe('65');
      expect(container.textContent).toContain(
        'Enter a percentage between 1 and 100.',
      );
      act(() => thresholdInput(container).focus());
      await blurThreshold(container);
      expect(container.textContent).not.toContain('Enter a percentage');
      expect(setValue).not.toHaveBeenCalled();
      typePercent(container, '75');
      await blurThreshold(container);
      expect(container.textContent).not.toContain('Enter a percentage');
      expect(setValue).toHaveBeenCalledWith(
        'workspace',
        'context.autoCompactThreshold',
        0.75,
      );
    },
  );

  it.each(['20', 'abc'])(
    'cancels the draft %s on Escape without saving or reporting an error',
    async (text) => {
      const setValue = okSetValue();
      const container = renderPanel(
        makeState([thresholdSetting(0.85)], setValue),
      );
      const input = thresholdInput(container);
      act(() => input.focus());
      typePercent(container, text);
      await act(async () => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      expect(input.value).toBe('85');
      await blurThreshold(container);
      expect(setValue).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Enter a percentage');
    },
  );

  it('clears a workspace override even when it equals the default', async () => {
    const setValue = okSetValue();
    const unsetValue = vi
      .fn()
      .mockResolvedValue({ unset: true, requiresRestart: true });
    const container = renderPanel(
      makeState(
        [
          {
            ...thresholdSetting(0.85),
            values: { effective: 0.85, user: 0.65, workspace: 0.85 },
          },
        ],
        setValue,
        undefined,
        unsetValue,
      ),
    );
    const reset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="context.autoCompactThreshold"]',
    );
    expect(reset).not.toBeNull();
    await act(async () => reset!.click());
    expect(unsetValue).toHaveBeenCalledWith(
      'workspace',
      'context.autoCompactThreshold',
    );
    expect(setValue).not.toHaveBeenCalled();
  });

  it('hides workspace reset when the threshold comes from the user scope', () => {
    const container = renderPanel(
      makeState(
        [
          {
            ...thresholdSetting(0.65),
            values: { effective: 0.65, user: 0.65 },
          },
        ],
        okSetValue(),
        undefined,
        vi.fn(),
      ),
    );
    expect(thresholdInput(container).value).toBe('65');
    expect(
      container.querySelector(
        '[data-reset-setting="context.autoCompactThreshold"]',
      ),
    ).toBeNull();
  });
});
