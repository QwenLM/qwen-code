// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import {
  cleanupMounted,
  clickUserTab,
  makeState,
  renderPanel,
} from '../../test/settingsMessageHarness';

afterEach(cleanupMounted);

const model: DaemonSettingDescriptor = {
  key: 'voiceModel',
  label: 'Model',
  type: 'string',
  description: 'Model',
  category: 'Model',
  requiresRestart: false,
  default: '',
  values: { effective: '' },
};
const enabled: DaemonSettingDescriptor = {
  ...model,
  key: 'general.voice.enabled',
  type: 'boolean',
  default: false,
  values: { effective: false },
};
const language: DaemonSettingDescriptor = {
  ...model,
  key: 'general.voice.language',
};
const mode: DaemonSettingDescriptor = {
  ...model,
  key: 'general.voice.mode',
  type: 'enum',
  default: 'hold',
  options: [
    { value: 'hold', label: 'hold' },
    { value: 'tap', label: 'tap' },
  ],
  values: { effective: 'hold' },
};
const toggle = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>(
    '[role="switch"][aria-label="Voice dictation"]',
  )!;

describe('dictation in Model settings', () => {
  it('guides first use through the existing picker without writing settings', () => {
    const setValue = vi.fn();
    const onSubDialog = vi.fn();
    const container = renderPanel(
      makeState([model, enabled, mode, language], setValue),
      { initialCategory: 'Model', onSubDialog },
    );
    expect(toggle(container).disabled).toBe(true);
    expect(container.textContent).toContain('Select a Voice Model');
    expect(container.textContent).toContain('HTTPS or localhost');
    expect(container.textContent).toContain('microphone');
    expect(container.textContent).toContain('Hold to talk');
    expect(
      container.querySelector<HTMLInputElement>(
        '[name="general.voice.language"]',
      )?.placeholder,
    ).toBe('Automatic');
    const picker = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Disabled',
    );
    act(() => picker!.click());
    expect(onSubDialog).toHaveBeenCalledWith('voiceModel', 'workspace');
    expect(setValue).not.toHaveBeenCalled();
  });

  it('separates user values from workspace overrides and resets only the workspace', async () => {
    const unset = vi.fn().mockResolvedValue({ requiresRestart: false });
    const container = renderPanel(
      makeState(
        [
          {
            ...model,
            values: {
              effective: 'local',
              workspace: 'local',
              userEffective: '',
            },
          },
          {
            ...enabled,
            values: { effective: true, workspace: true, userEffective: false },
          },
          {
            ...language,
            values: {
              workspace: '',
              user: 'zh',
              effective: '',
              userEffective: 'zh',
            },
          },
        ],
        vi.fn(),
        undefined,
        unset,
      ),
      { initialCategory: 'Model' },
    );
    expect(toggle(container).getAttribute('aria-checked')).toBe('true');
    const input = () =>
      container.querySelector<HTMLInputElement>(
        '[name="general.voice.language"]',
      )!;
    expect(input().value).toBe('');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-reset-setting="general.voice.language"]',
        )!
        .click(),
    );
    expect(unset).toHaveBeenCalledWith('workspace', language.key);
    clickUserTab(container);
    await act(async () => {});
    expect(input().value).toBe('zh');
    expect(toggle(container).getAttribute('aria-checked')).toBe('false');
    expect(toggle(container).disabled).toBe(true);
  });

  it('allows shutdown even if a model was removed and shows a failed save without changing state', async () => {
    const setValue = vi.fn().mockRejectedValue(new Error('write rejected'));
    const container = renderPanel(
      makeState(
        [model, { ...enabled, values: { user: true, effective: true } }],
        setValue,
      ),
      { initialCategory: 'Model' },
    );
    await act(async () => toggle(container).click());
    expect(setValue).toHaveBeenCalledWith('workspace', enabled.key, false);
    expect(container.textContent).toContain('write rejected');
    expect(toggle(container).getAttribute('aria-checked')).toBe('true');
  });

  it('writes the enabled flag, tap mode and an empty automatic override independently', async () => {
    const setValue = vi.fn().mockResolvedValue({ requiresRestart: false });
    const container = renderPanel(
      makeState(
        [
          { ...model, values: { user: 'asr', effective: 'asr' } },
          enabled,
          mode,
          { ...language, values: { user: 'zh', effective: 'zh' } },
        ],
        setValue,
      ),
      { initialCategory: 'Model' },
    );
    await act(async () => toggle(container).click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[role="combobox"]')!.click(),
    );
    const tap = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((el) => el.textContent === 'Tap to toggle');
    await act(async () => tap!.click());
    const input = container.querySelector<HTMLInputElement>(
      '[name="general.voice.language"]',
    )!;
    act(() => {
      input.focus();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '  ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.blur());
    expect(setValue.mock.calls).toEqual([
      ['workspace', enabled.key, true],
      ['workspace', mode.key, 'tap'],
      ['workspace', language.key, ''],
    ]);
  });

  it('shows an inherited switch only on the writable workspace tab of a qualified target', async () => {
    const container = renderPanel(
      makeState(
        [
          model,
          {
            ...enabled,
            writableScopes: ['workspace'],
            values: { user: true, effective: true },
          },
        ],
        vi.fn(),
      ),
      { initialCategory: 'Model' },
    );
    expect(toggle(container).getAttribute('aria-checked')).toBe('true');
    expect(
      container.querySelector('[data-reset-setting="general.voice.enabled"]'),
    ).toBeNull();
    clickUserTab(container);
    await act(async () => {});
    expect(toggle(container)).toBeNull();
  });

  it('does not invent fields on an older daemon', () => {
    const container = renderPanel(makeState([model], vi.fn()), {
      initialCategory: 'Model',
    });
    expect(toggle(container)).toBeNull();
    expect(container.textContent).toContain('Voice Model');
  });
});
