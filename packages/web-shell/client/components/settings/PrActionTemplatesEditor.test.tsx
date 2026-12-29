// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, WEB_SHELL_LANGUAGES } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  cleanupMounted,
  mounted,
  render,
  renderPanel,
} from '../../test/settingsMessageHarness';
import { PR_WATCH_ACTIONS_SETTING_KEY } from '../../settings';
import { PR_ACTION_TEMPLATE_MAX_CODE_POINTS } from '../status-actions/pr-prompt-templates';
import { PrActionTemplatesEditor } from './PrActionTemplatesEditor';
import { prActionTemplatesMessages } from './pr-action-templates-messages';

afterEach(cleanupMounted);

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function prActionsSetting(
  user?: Record<string, string>,
): DaemonSettingDescriptor {
  return {
    key: PR_WATCH_ACTIONS_SETTING_KEY,
    type: 'object',
    label: 'PR Watch Actions',
    category: 'Advanced',
    requiresRestart: false,
    scopePolicy: 'user-only',
    writableScopes: ['user'],
    default: {},
    values: {
      effective: user ?? {},
      userEffective: user ?? {},
      ...(user !== undefined ? { user } : {}),
    },
  };
}

describe('PrActionTemplatesEditor in SettingsMessage', () => {
  it('renders under User -> Advanced and stays hidden under Workspace scope', () => {
    const userContainer = renderPanel(
      { settings: [prActionsSetting({ 'fix:ci_failure': 'Fix CI first.' })] },
      { initialScope: 'user', initialCategory: 'Advanced' },
    );
    expect(
      userContainer.querySelector('[data-pr-action-templates-editor]'),
    ).not.toBeNull();
    expect(
      userContainer.querySelector(
        '[data-pr-action-template-row="fix:ci_failure"]',
      ),
    ).not.toBeNull();
    const workspaceContainer = renderPanel(
      { settings: [prActionsSetting({ 'fix:ci_failure': 'Fix CI first.' })] },
      { initialScope: 'workspace', initialCategory: 'Advanced' },
    );
    expect(
      workspaceContainer.querySelector('[data-pr-action-templates-editor]'),
    ).toBeNull();
  });
  it('commits trimmed edits, additions, and two-step removals through SettingsMessage', async () => {
    const setValue = vi.fn().mockResolvedValue({
      key: PR_WATCH_ACTIONS_SETTING_KEY,
      scope: 'user' as const,
      requiresRestart: false,
    });
    const container = renderPanel(
      {
        settings: [prActionsSetting({ 'fix:ci_failure': 'Old CI prompt' })],
        setValue,
      },
      { initialScope: 'user', initialCategory: 'Advanced' },
    );
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-pr-action-template-input="fix:ci_failure"]',
    )!;
    act(() => {
      setTextareaValue(textarea, '  Reproduce %repo% #%pr% locally.  ');
    });
    const saveBtn = container.querySelector<HTMLButtonElement>(
      '[data-pr-action-template-save="fix:ci_failure"]',
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(setValue).toHaveBeenCalledWith(
      'user',
      PR_WATCH_ACTIONS_SETTING_KEY,
      {
        'fix:ci_failure': 'Reproduce %repo% #%pr% locally.',
      },
    );
    // Two-step delete: first click arms confirmation, second click commits removal.
    const removeBtn = container.querySelector<HTMLButtonElement>(
      '[data-pr-action-template-remove="fix:ci_failure"]',
    )!;
    act(() => {
      removeBtn.click();
    });
    expect(setValue).toHaveBeenCalledTimes(1);
    await act(async () => {
      removeBtn.click();
    });
    expect(setValue).toHaveBeenLastCalledWith(
      'user',
      PR_WATCH_ACTIONS_SETTING_KEY,
      {},
    );
  });
  it('restores unconfigured state when removing the last template and confirms the first template mode switch', async () => {
    const setValue = vi.fn().mockResolvedValue({
      key: PR_WATCH_ACTIONS_SETTING_KEY,
      scope: 'user' as const,
      requiresRestart: false,
    });
    const unsetValue = vi.fn().mockResolvedValue({
      key: PR_WATCH_ACTIONS_SETTING_KEY,
      scope: 'user' as const,
      requiresRestart: false,
    });
    const container = renderPanel(
      {
        settings: [prActionsSetting({ 'fix:ci_failure': 'Old CI prompt' })],
        setValue,
        unsetValue,
      },
      { initialScope: 'user', initialCategory: 'Advanced' },
    );
    const removeBtn = container.querySelector<HTMLButtonElement>(
      '[data-pr-action-template-remove="fix:ci_failure"]',
    )!;
    act(() => removeBtn.click());
    await act(async () => {
      removeBtn.click();
      await Promise.resolve();
    });
    expect(unsetValue).toHaveBeenCalledWith(
      'user',
      PR_WATCH_ACTIONS_SETTING_KEY,
    );
    expect(setValue).not.toHaveBeenCalled();

    const firstSetValue = vi.fn().mockResolvedValue({
      key: PR_WATCH_ACTIONS_SETTING_KEY,
      scope: 'user' as const,
      requiresRestart: false,
    });
    const firstContainer = renderPanel(
      {
        settings: [prActionsSetting(undefined)],
        setValue: firstSetValue,
        unsetValue,
      },
      { initialScope: 'user', initialCategory: 'Advanced' },
    );
    act(() =>
      firstContainer
        .querySelector<HTMLButtonElement>('[data-pr-action-template-add]')!
        .click(),
    );
    const newInput = firstContainer.querySelector<HTMLTextAreaElement>(
      '[data-pr-action-template-new-input]',
    )!;
    act(() => setTextareaValue(newInput, 'Fix CI for %repo% #%pr%'));
    act(() =>
      firstContainer
        .querySelector<HTMLButtonElement>('[data-pr-action-template-new-save]')!
        .click(),
    );
    expect(firstSetValue).not.toHaveBeenCalled();
    expect(
      firstContainer.querySelector('[data-pr-action-template-mode-confirm]'),
    ).not.toBeNull();
    await act(async () => {
      firstContainer
        .querySelector<HTMLButtonElement>(
          '[data-pr-action-template-new-confirm]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(firstSetValue).toHaveBeenCalledWith(
      'user',
      PR_WATCH_ACTIONS_SETTING_KEY,
      { default: 'Fix CI for %repo% #%pr%' },
    );
  });
});

describe('PrActionTemplatesEditor standalone behavior', () => {
  it('keeps unsaved drafts in other rows when editing another row', () => {
    const container = render(
      <I18nProvider language="en">
        <PrActionTemplatesEditor
          value={{ 'fix:ci_failure': 'Old CI', default: 'Old default' }}
          onCommit={vi.fn()}
        />
      </I18nProvider>,
    );
    const [ci, def] = container.querySelectorAll<HTMLTextAreaElement>(
      '[data-pr-action-template-input]',
    );
    act(() => {
      setTextareaValue(ci, 'Edited CI');
      setTextareaValue(def, 'Edited default');
    });
    expect(ci.value).toBe('Edited CI');
    act(() => {
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <PrActionTemplatesEditor
            value={{ 'fix:ci_failure': 'Saved CI', default: 'Old default' }}
            onCommit={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(ci.value).toBe('Edited CI');
    expect(def.value).toBe('Edited default');
  });
  it('keeps the edited draft and surfaces a commit failure so retry can succeed', async () => {
    const onCommit = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce(true);
    const container = render(
      <I18nProvider language="en">
        <PrActionTemplatesEditor
          value={{ 'fix:ci_failure': 'Old CI' }}
          onCommit={onCommit}
        />
      </I18nProvider>,
    );
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-pr-action-template-input="fix:ci_failure"]',
    )!;
    act(() => setTextareaValue(input, 'Edited CI draft'));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-pr-action-template-save="fix:ci_failure"]',
        )!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-pr-action-template-input="fix:ci_failure"]',
      )?.value,
    ).toBe('Edited CI draft');
    expect(
      container.querySelector('[data-pr-action-templates-error]')?.textContent,
    ).toBe('Network down');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-pr-action-template-save="fix:ci_failure"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(onCommit).toHaveBeenLastCalledWith({
      'fix:ci_failure': 'Edited CI draft',
    });
    expect(
      container.querySelector('[data-pr-action-templates-error]'),
    ).toBeNull();
  });
  it('adds a new template, prevents double submission while in flight, and blocks over-limit text', async () => {
    let resolveCommit!: (ok: boolean) => void;
    const onCommit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCommit = resolve;
        }),
    );
    const container = render(
      <I18nProvider language="en">
        <PrActionTemplatesEditor value={{}} onCommit={onCommit} />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-pr-action-templates-empty]'),
    ).not.toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-pr-action-template-add]')!
        .click();
    });
    const newInput = container.querySelector<HTMLTextAreaElement>(
      '[data-pr-action-template-new-input]',
    )!;
    act(() => {
      setTextareaValue(
        newInput,
        'a'.repeat(PR_ACTION_TEMPLATE_MAX_CODE_POINTS + 1),
      );
    });
    const newSave = container.querySelector<HTMLButtonElement>(
      '[data-pr-action-template-new-save]',
    )!;
    expect(newSave.disabled).toBe(true);
    act(() => {
      setTextareaValue(newInput, '  Check %repo% #%pr%  ');
    });
    expect(newSave.disabled).toBe(false);
    act(() => {
      newSave.click();
      newSave.click();
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ default: 'Check %repo% #%pr%' });
    await act(async () => {
      resolveCommit(true);
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-pr-action-template-add-form]'),
    ).toBeNull();
  });
  it('ships complete copy for every Web Shell language with valid Traditional Chinese glyphs in zh-TW', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const pack = prActionTemplatesMessages[language];
      for (const [key, value] of Object.entries(pack)) {
        expect(value.trim(), `${language}.${key}`).not.toBe('');
      }
    }
    for (const [key, value] of Object.entries(
      prActionTemplatesMessages['zh-TW'],
    )) {
      expect(`zh-TW.${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });
});
