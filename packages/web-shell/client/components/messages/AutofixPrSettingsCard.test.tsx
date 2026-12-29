// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  AutofixPrSettingsCard,
  type AutofixPrSettingsCardProps,
} from './AutofixPrSettingsCard';
import {
  AUTOFIX_PR_SETTING_KEY,
  SERVE_AUTOFIX_PR_SETTING_KEY,
} from './autofix-pr-settings-model';
import {
  boolSetting,
  cleanupMounted,
  makeState,
  renderPanel,
} from '../../test/settingsMessageHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
      client: { requestRest: vi.fn(() => new Promise<Response>(() => {})) },
    }),
  };
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const item = mounted.pop()!;
    act(() => item.root.unmount());
    item.container.remove();
  }
  cleanupMounted();
  vi.restoreAllMocks();
});

function makeSettings(
  serveValue: Record<string, unknown> = {},
  roundValue: Record<string, unknown> = {},
): DaemonSettingDescriptor[] {
  return [
    {
      key: SERVE_AUTOFIX_PR_SETTING_KEY,
      type: 'object',
      label: 'Autofix PR Orchestration',
      category: 'Daemon',
      requiresRestart: true,
      scopePolicy: 'user-only',
      writableScopes: ['user'],
      default: {},
      values: { effective: serveValue, user: serveValue },
    },
    {
      key: AUTOFIX_PR_SETTING_KEY,
      type: 'object',
      label: 'Autofix PR Watch Profile',
      category: 'Advanced',
      requiresRestart: false,
      scopePolicy: 'user-only',
      writableScopes: ['user'],
      default: {},
      values: { effective: roundValue, user: roundValue },
    },
  ];
}

function renderCard(
  props: AutofixPrSettingsCardProps,
  language: WebShellLanguage = 'zh-CN',
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <AutofixPrSettingsCard {...props} />
      </I18nProvider>,
    );
  });
  return container;
}

function findControlByLabel<T extends HTMLElement>(
  container: HTMLElement,
  labelSubstring: string,
): T {
  const label = Array.from(
    container.querySelectorAll<HTMLLabelElement>('label'),
  ).find((l) => l.textContent?.includes(labelSubstring));
  if (!label?.htmlFor) {
    throw new Error(`Label containing "${labelSubstring}" not found`);
  }
  const control = document.getElementById(label.htmlFor) as T | null;
  if (!control) {
    throw new Error(`Control for label "${labelSubstring}" not found`);
  }
  return control;
}

function seedFallbackNotice(
  container: HTMLElement,
  labelSubstring: string,
): void {
  const input = findControlByLabel<HTMLInputElement>(container, labelSubstring);
  setTextInput(input, 'bad\u0007id');
  act(() =>
    input.parentElement!.querySelector<HTMLButtonElement>('button')!.click(),
  );
}

function renderCardWithUpdater(
  initialProps: AutofixPrSettingsCardProps,
  language: WebShellLanguage = 'en',
): {
  container: HTMLElement;
  update: (props: AutofixPrSettingsCardProps) => void;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const update = (props: AutofixPrSettingsCardProps) => {
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <AutofixPrSettingsCard {...props} />
        </I18nProvider>,
      );
    });
  };
  update(initialProps);
  return { container, update };
}

function setTextInput(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('AutofixPrSettingsCard', () => {
  it('enforces read-only guard in workspace scope and exposes a switch-to-user action', () => {
    const onSaveSetting = vi.fn();
    const onSwitchToUserScope = vi.fn();
    const container = renderCard(
      {
        settings: makeSettings({ centralDriver: true }),
        scope: 'workspace',
        onSaveSetting,
        onSwitchToUserScope,
      },
      'zh-CN',
    );

    const guard = container.querySelector(
      '[data-testid="autofix-pr-scope-guard"]',
    );
    expect(guard?.textContent).toContain(
      'PR 自动化为操作员级配置，请切换到用户设置（User）修改',
    );

    const inputs = Array.from(container.querySelectorAll('input, textarea'));
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      expect((input as HTMLInputElement).disabled).toBe(true);
    }
    const switches = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    );
    expect(switches.length).toBeGreaterThan(0);
    for (const sw of switches) {
      expect(sw.disabled).toBe(true);
    }

    const switchBtn = Array.from(
      guard!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('切换到用户设置'));
    expect(switchBtn).toBeTruthy();
    act(() => switchBtn!.click());
    expect(onSwitchToUserScope).toHaveBeenCalledTimes(1);
    expect(onSaveSetting).not.toHaveBeenCalled();
  });

  it('fills the 3-step preset, saves hot-reloaded round settings only, and avoids touching serve.autofixPr', async () => {
    const onSaveSetting = vi.fn().mockResolvedValue({ requiresRestart: false });
    const container = renderCard(
      {
        settings: makeSettings(),
        scope: 'user',
        onSaveSetting,
      },
      'zh-CN',
    );

    expect(
      container.querySelector('[data-testid="autofix-pr-scope-guard"]'),
    ).toBeNull();

    const presetBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('填入三段式预设'));
    expect(presetBtn).toBeTruthy();
    act(() => presetBtn!.click());

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea.value).toContain('评审评论');
    expect(textarea.value).toContain('对抗审计');
    expect(textarea.value).toContain('真实环境');

    const autoCompressSwitch = findControlByLabel<HTMLButtonElement>(
      container,
      '轮次边界自动预压缩',
    );
    act(() => autoCompressSwitch.click());

    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('保存配置'))!;
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.click();
    });

    expect(onSaveSetting).toHaveBeenCalledTimes(1);
    expect(onSaveSetting).toHaveBeenCalledWith(
      AUTOFIX_PR_SETTING_KEY,
      expect.objectContaining({
        defaultInstructions: textarea.value,
        autoCompressBeforeRound: true,
        autoCompressContextRatio: 0.65,
      }),
    );
    // Committed local save must not snap back to stale props before parent reload.
    expect(textarea.value).toContain('评审评论');
    expect(container.textContent).toContain('已保存并即时热生效');
    expect(saveBtn.disabled).toBe(true);
  });

  it('discards unsaved local edits cleanly back to baseline', () => {
    const container = renderCard(
      {
        settings: makeSettings({}, { maxPushes: 20 }),
        scope: 'user',
        onSaveSetting: vi.fn(),
      },
      'en',
    );

    const maxPushesInput = findControlByLabel<HTMLInputElement>(
      container,
      'Max Auto Pushes',
    );
    setTextInput(maxPushesInput, '45');
    expect(maxPushesInput.value).toBe('45');

    const discardBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Discard'))!;
    expect(discardBtn.disabled).toBe(false);
    act(() => discardBtn.click());

    expect(maxPushesInput.value).toBe('20');
    expect(discardBtn.disabled).toBe(true);
  });

  it('clears the fallback editor pending input and notice on discard', () => {
    const container = renderCard(
      {
        settings: makeSettings(),
        scope: 'user',
        onSaveSetting: vi.fn(),
      },
      'en',
    );
    const discardBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Discard'))!;

    // Pending text plus a dirty field so Discard becomes available.
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models'),
      'pending-model(p)',
    );
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '45',
    );
    act(() => discardBtn.click());
    const resetInput = findControlByLabel<HTMLInputElement>(
      container,
      'Repair Failover Models',
    );
    expect(resetInput.value).toBe('');

    // Second pass: the notice stays visible until Discard is actually clicked.
    seedFallbackNotice(container, 'Repair Failover Models');
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '46',
    );
    expect(container.textContent).toContain('Skipped empty entries');
    act(() => discardBtn.click());
    expect(container.textContent).not.toContain('Skipped empty entries');
  });

  it('clears both fallback editors when a clean card receives a new server snapshot', () => {
    const onSaveSetting = vi.fn();
    const { container, update } = renderCardWithUpdater({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });

    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models'),
      'pending-repair(p)',
    );
    seedFallbackNotice(container, 'Audit Failover Models');
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('pending-repair(p)');
    expect(container.textContent).toContain('Skipped empty entries');

    // A fresh settings array with unchanged values must not reset the editors.
    update({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('pending-repair(p)');
    expect(container.textContent).toContain('Skipped empty entries');

    // A clean card (no local edits) mirrors the new server snapshot.
    update({
      settings: makeSettings(
        { repair: { fallbackModelServiceIds: ['server-model(p)'] } },
        { maxPushes: 33 },
      ),
      scope: 'user',
      onSaveSetting,
    });

    expect(container.textContent).toContain('server-model(p)');
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('');
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Audit Failover Models')
        .value,
    ).toBe('');
    expect(container.textContent).not.toContain('Skipped empty entries');
  });

  it('defers a server snapshot update while dirty without resetting the editors', () => {
    const onSaveSetting = vi.fn();
    const { container, update } = renderCardWithUpdater({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });

    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '45',
    );
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models'),
      'pending-repair(p)',
    );

    update({
      settings: makeSettings(
        { repair: { fallbackModelServiceIds: ['server-model(p)'] } },
        { maxPushes: 33 },
      ),
      scope: 'user',
      onSaveSetting,
    });

    // Dirty local edits win until an explicit discard.
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes').value,
    ).toBe('45');
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('pending-repair(p)');
    expect(container.textContent).not.toContain('server-model(p)');

    const discardBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Discard'))!;
    act(() => discardBtn.click());

    expect(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes').value,
    ).toBe('33');
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('');
    expect(container.textContent).toContain('server-model(p)');
  });

  it('reconciles a server snapshot that arrives while a save is in flight', async () => {
    let resolveSave!: (res: { requiresRestart: boolean }) => void;
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { container, update } = renderCardWithUpdater({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });

    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '45',
    );
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models'),
      'pending-repair(p)',
    );
    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    act(() => saveBtn.click());

    // The reloaded snapshot lands while the save promise is still pending.
    update({
      settings: makeSettings(undefined, { maxPushes: 45 }),
      scope: 'user',
      onSaveSetting,
    });
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('pending-repair(p)');

    await act(async () => {
      resolveSave({ requiresRestart: false });
    });

    expect(onSaveSetting).toHaveBeenCalledTimes(1);
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('');
    // Re-delivering the same snapshot after the save settled must not revive
    // the cleared editor-local state.
    update({
      settings: makeSettings(undefined, { maxPushes: 45 }),
      scope: 'user',
      onSaveSetting,
    });
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('');
  });

  it('keeps saved values when the in-flight snapshot predates the save', async () => {
    let resolveSave!: (res: { requiresRestart: boolean }) => void;
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { container, update } = renderCardWithUpdater({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });

    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '45',
    );
    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    act(() => saveBtn.click());

    // The snapshot carries another client's serve change but still the old
    // round value; the Save's round write must win after it resolves.
    update({
      settings: makeSettings({ centralDriver: true }, { maxPushes: 20 }),
      scope: 'user',
      onSaveSetting,
    });

    await act(async () => {
      resolveSave({ requiresRestart: false });
    });

    expect(onSaveSetting).toHaveBeenCalledTimes(1);
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes').value,
    ).toBe('45');
    expect(
      findControlByLabel<HTMLButtonElement>(
        container,
        'Central Autofix Driver',
      ).getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('keeps a section committed by an earlier failed attempt when a retried Save succeeds', async () => {
    const resolvers: Array<{
      resolve: (res: { requiresRestart: boolean }) => void;
      reject: (error: Error) => void;
    }> = [];
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((resolve, reject) => {
          resolvers.push({ resolve, reject });
        }),
    );
    const { container, update } = renderCardWithUpdater({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });

    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '45',
    );
    act(() =>
      findControlByLabel<HTMLButtonElement>(
        container,
        'Central Autofix Driver',
      ).click(),
    );
    const saveBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('Save changes'),
      )!;

    act(() => saveBtn().click());
    expect(onSaveSetting).toHaveBeenCalledTimes(1);
    expect(onSaveSetting.mock.calls[0]![0]).toBe(AUTOFIX_PR_SETTING_KEY);
    await act(async () => {
      resolvers[0]!.resolve({ requiresRestart: false });
      await Promise.resolve();
    });
    expect(onSaveSetting).toHaveBeenCalledTimes(2);
    expect(onSaveSetting.mock.calls[1]![0]).toBe(SERVE_AUTOFIX_PR_SETTING_KEY);
    await act(async () => {
      resolvers[1]!.reject(new Error('serve write failed'));
    });
    expect(container.textContent).toContain('serve write failed');

    // A stale snapshot lands after the round section committed while the
    // serve write had already failed; then the user retries the Save.
    update({
      settings: makeSettings(
        { centralDriver: false, maxConcurrentRounds: 5 },
        { maxPushes: 20 },
      ),
      scope: 'user',
      onSaveSetting,
    });
    act(() => saveBtn().click());
    expect(onSaveSetting).toHaveBeenCalledTimes(3);
    expect(onSaveSetting.mock.calls[2]![0]).toBe(SERVE_AUTOFIX_PR_SETTING_KEY);
    await act(async () => {
      resolvers[2]!.resolve({ requiresRestart: true });
    });

    expect(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes').value,
    ).toBe('45');
    expect(
      findControlByLabel<HTMLButtonElement>(
        container,
        'Central Autofix Driver',
      ).getAttribute('aria-checked'),
    ).toBe('true');
    expect(container.textContent).not.toContain('serve write failed');
  });

  it('adopts an unsaved round section from an in-flight snapshot when only serve was saved', async () => {
    let resolveSave!: (res: { requiresRestart: boolean }) => void;
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { container, update } = renderCardWithUpdater({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });

    act(() =>
      findControlByLabel<HTMLButtonElement>(
        container,
        'Central Autofix Driver',
      ).click(),
    );
    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    act(() => saveBtn.click());

    // The snapshot still carries the old serve value plus another client's
    // unsaved round change.
    update({
      settings: makeSettings({ centralDriver: false }, { maxPushes: 33 }),
      scope: 'user',
      onSaveSetting,
    });

    await act(async () => {
      resolveSave({ requiresRestart: true });
    });

    expect(onSaveSetting).toHaveBeenCalledTimes(1);
    expect(onSaveSetting.mock.calls[0]![0]).toBe(SERVE_AUTOFIX_PR_SETTING_KEY);
    expect(
      findControlByLabel<HTMLButtonElement>(
        container,
        'Central Autofix Driver',
      ).getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes').value,
    ).toBe('33');
  });

  it('clears the audit fallback editor pending input and notice on discard', () => {
    const container = renderCard(
      {
        settings: makeSettings(),
        scope: 'user',
        onSaveSetting: vi.fn(),
      },
      'en',
    );

    seedFallbackNotice(container, 'Audit Failover Models');
    expect(container.textContent).toContain('Skipped empty entries');

    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Audit Failover Models'),
      'pending-audit(p)',
    );
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '45',
    );
    const discardBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Discard'))!;
    act(() => discardBtn.click());
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Audit Failover Models')
        .value,
    ).toBe('');

    seedFallbackNotice(container, 'Audit Failover Models');
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '46',
    );
    expect(container.textContent).toContain('Skipped empty entries');
    act(() => discardBtn.click());
    expect(container.textContent).not.toContain('Skipped empty entries');
  });

  it('clears both fallback editors when the card switches to read-only workspace scope', () => {
    const onSaveSetting = vi.fn();
    const { container, update } = renderCardWithUpdater({
      settings: makeSettings(),
      scope: 'user',
      onSaveSetting,
    });

    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models'),
      'pending-repair(p)',
    );
    seedFallbackNotice(container, 'Audit Failover Models');
    expect(container.textContent).toContain('Skipped empty entries');

    update({
      settings: makeSettings(),
      scope: 'workspace',
      onSaveSetting,
    });

    expect(
      container.querySelector('[data-testid="autofix-pr-scope-guard"]'),
    ).toBeTruthy();
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Repair Failover Models')
        .value,
    ).toBe('');
    expect(
      findControlByLabel<HTMLInputElement>(container, 'Audit Failover Models')
        .value,
    ).toBe('');
    expect(container.textContent).not.toContain('Skipped empty entries');
  });

  it('disables deleteMergedBranch unless onMerged is safe_closeout', () => {
    const notifyContainer = renderCard(
      {
        settings: makeSettings({ onMerged: 'notify_only' }),
        scope: 'user',
        onSaveSetting: vi.fn(),
      },
      'en',
    );
    const disabledSwitch = findControlByLabel<HTMLButtonElement>(
      notifyContainer,
      'Delete Merged Local Branch',
    );
    expect(disabledSwitch.disabled).toBe(true);
    expect(disabledSwitch.getAttribute('aria-checked')).toBe('false');

    const closeoutContainer = renderCard(
      {
        settings: makeSettings({
          onMerged: 'safe_closeout',
          deleteMergedBranch: true,
        }),
        scope: 'user',
        onSaveSetting: vi.fn(),
      },
      'en',
    );
    const enabledSwitch = findControlByLabel<HTMLButtonElement>(
      closeoutContainer,
      'Delete Merged Local Branch',
    );
    expect(enabledSwitch.disabled).toBe(false);
    expect(enabledSwitch.getAttribute('aria-checked')).toBe('true');
  });

  it('supports adding, reordering, and saving repair failover models and flags daemon restart required', async () => {
    const onSaveSetting = vi.fn().mockResolvedValue({ requiresRestart: true });
    const container = renderCard(
      {
        settings: makeSettings(),
        scope: 'user',
        onSaveSetting,
        modelSuggestions: {
          configurations: [
            {
              key: 'idealab:deepseek-v4.1-flash',
              authType: 'idealab',
              modelId: 'deepseek-v4.1-flash',
              name: 'DeepSeek Flash',
              source: 'user',
            },
          ],
        },
      },
      'en',
    );

    const datalistOptions = Array.from(
      container.querySelectorAll('datalist option'),
    ).map((el) => el.getAttribute('value'));
    expect(datalistOptions).toContain('deepseek-v4.1-flash(idealab)');

    const fallbackInput = findControlByLabel<HTMLInputElement>(
      container,
      'Repair Failover Models',
    );
    setTextInput(fallbackInput, 'flash-a(p1), flash-b(p2)');

    const addBtn =
      fallbackInput.parentElement!.querySelector<HTMLButtonElement>('button')!;
    act(() => addBtn.click());

    const moveUpBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Move flash-b(p2) up"]',
    )!;
    expect(moveUpBtn).toBeTruthy();
    act(() => moveUpBtn.click());

    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    await act(async () => {
      saveBtn.click();
    });

    expect(onSaveSetting).toHaveBeenCalledTimes(1);
    expect(onSaveSetting).toHaveBeenCalledWith(
      SERVE_AUTOFIX_PR_SETTING_KEY,
      expect.objectContaining({
        repair: expect.objectContaining({
          fallbackModelServiceIds: ['flash-b(p2)', 'flash-a(p1)'],
        }),
      }),
    );
    expect(container.textContent).toContain('Restart the daemon');
  });

  it('disables save on invalid numeric input and surfaces backend save errors cleanly', async () => {
    const onSaveSetting = vi
      .fn()
      .mockRejectedValue(new Error('network timeout'));
    const container = renderCard(
      {
        settings: makeSettings(),
        scope: 'user',
        onSaveSetting,
      },
      'en',
    );

    const maxPushesInput = findControlByLabel<HTMLInputElement>(
      container,
      'Max Auto Pushes',
    );
    setTextInput(maxPushesInput, '999');

    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    expect(saveBtn.disabled).toBe(true);
    expect(container.textContent).toContain('between 1 and 100');

    setTextInput(maxPushesInput, '25');
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.click();
    });
    expect(container.textContent).toContain('network timeout');
  });

  it('does not apply in-flight save completion or errors after scope switches to workspace', async () => {
    let resolveSave!: (res: { requiresRestart: boolean }) => void;
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const render = (scope: 'user' | 'workspace') => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <AutofixPrSettingsCard
              settings={makeSettings()}
              scope={scope}
              onSaveSetting={onSaveSetting}
            />
          </I18nProvider>,
        );
      });
    };

    render('user');
    const maxPushesInput = findControlByLabel<HTMLInputElement>(
      container,
      'Max Auto Pushes',
    );
    setTextInput(maxPushesInput, '35');
    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;

    act(() => saveBtn.click());
    expect(onSaveSetting).toHaveBeenCalledTimes(1);

    render('workspace');
    expect(
      container.querySelector('[data-testid="autofix-pr-scope-guard"]'),
    ).toBeTruthy();

    await act(async () => {
      resolveSave({ requiresRestart: false });
    });

    expect(container.textContent).not.toContain(
      'Saved and applied immediately',
    );
    expect(container.textContent).not.toContain('Restart the daemon');
    expect(container.textContent).not.toContain('Failed to save');
    expect(maxPushesInput.value).toBe('20');
    expect(maxPushesInput.disabled).toBe(true);
  });

  it('still issues the serve write when scope switches during a combined save', async () => {
    const resolvers: Array<(res: { requiresRestart: boolean }) => void> = [];
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const render = (scope: 'user' | 'workspace') => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <AutofixPrSettingsCard
              settings={makeSettings()}
              scope={scope}
              onSaveSetting={onSaveSetting}
            />
          </I18nProvider>,
        );
      });
    };

    render('user');
    // Edit one round field and one serve field so the save spans both sections.
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '35',
    );
    act(() =>
      findControlByLabel<HTMLButtonElement>(
        container,
        'Central Autofix Driver',
      ).click(),
    );
    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;

    act(() => saveBtn.click());
    expect(onSaveSetting).toHaveBeenCalledTimes(1);
    expect(onSaveSetting.mock.calls[0]![0]).toBe(AUTOFIX_PR_SETTING_KEY);

    // Scope flips while the first POST is still in flight.
    render('workspace');
    await act(async () => {
      resolvers[0]!({ requiresRestart: false });
    });

    // The explicit Save must not be truncated to half: serve write still runs.
    expect(onSaveSetting).toHaveBeenCalledTimes(2);
    expect(onSaveSetting.mock.calls[1]![0]).toBe(SERVE_AUTOFIX_PR_SETTING_KEY);
    expect(onSaveSetting.mock.calls[1]![1]).toMatchObject({
      centralDriver: true,
    });

    await act(async () => {
      resolvers[1]!({ requiresRestart: true });
    });
    expect(container.textContent).not.toContain('Restart the daemon');
    expect(container.textContent).not.toContain(
      'Saved and applied immediately',
    );
  });

  it('discards a serve-only save completion after scope switches to workspace', async () => {
    let resolveSave!: (res: { requiresRestart: boolean }) => void;
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const render = (scope: 'user' | 'workspace') => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <AutofixPrSettingsCard
              settings={makeSettings()}
              scope={scope}
              onSaveSetting={onSaveSetting}
            />
          </I18nProvider>,
        );
      });
    };

    render('user');
    const driverSwitch = findControlByLabel<HTMLButtonElement>(
      container,
      'Central Autofix Driver',
    );
    act(() => driverSwitch.click());
    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    act(() => saveBtn.click());
    expect(onSaveSetting.mock.calls[0]![0]).toBe(SERVE_AUTOFIX_PR_SETTING_KEY);

    render('workspace');
    await act(async () => {
      resolveSave({ requiresRestart: true });
    });

    expect(container.textContent).not.toContain('Restart the daemon');
    expect(driverSwitch.getAttribute('aria-checked')).toBe('false');
    expect(driverSwitch.disabled).toBe(true);

    // A stale completion must not poison the baseline either: back on User the
    // card has to read as clean, not as carrying unsaved edits.
    render('user');
    expect(container.textContent).not.toContain('Unsaved changes');
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('Save changes'),
      )!.disabled,
    ).toBe(true);
  });

  it('discards a save rejection after scope switches to workspace', async () => {
    let rejectSave!: (err: Error) => void;
    const onSaveSetting = vi.fn(
      () =>
        new Promise<{ requiresRestart: boolean }>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const render = (scope: 'user' | 'workspace') => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <AutofixPrSettingsCard
              settings={makeSettings()}
              scope={scope}
              onSaveSetting={onSaveSetting}
            />
          </I18nProvider>,
        );
      });
    };

    render('user');
    setTextInput(
      findControlByLabel<HTMLInputElement>(container, 'Max Auto Pushes'),
      '35',
    );
    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    act(() => saveBtn.click());

    render('workspace');
    await act(async () => {
      rejectSave(new Error('network timeout'));
    });

    expect(container.textContent).not.toContain('network timeout');
    expect(container.textContent).not.toContain('Failed to save');
  });

  it('mounts inside SettingsMessage Daemon category with workspace read-only guard and saves under user scope', async () => {
    const setValue = vi.fn().mockResolvedValue({ requiresRestart: false });
    const container = renderPanel(
      makeState([boolSetting(), ...makeSettings()], setValue),
      { initialCategory: 'Daemon' },
    );

    const card = container.querySelector(
      '[data-testid="autofix-pr-settings-card"]',
    );
    expect(card).toBeTruthy();
    // Workspace tab defaults active: read-only scope guard is shown.
    const guard = card!.querySelector('[data-testid="autofix-pr-scope-guard"]');
    expect(guard).toBeTruthy();

    const switchBtn = guard!.querySelector<HTMLButtonElement>('button')!;
    act(() => switchBtn.click());

    // After switching to User scope, the guard disappears and controls unlock.
    expect(
      card!.querySelector('[data-testid="autofix-pr-scope-guard"]'),
    ).toBeNull();
    const autoCompressSwitch = findControlByLabel<HTMLButtonElement>(
      card as HTMLElement,
      'Auto-Compress Before Round',
    );
    expect(autoCompressSwitch.disabled).toBe(false);
    act(() => autoCompressSwitch.click());

    const saveBtn = Array.from(
      card!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Save changes'))!;
    await act(async () => {
      saveBtn.click();
    });

    expect(setValue).toHaveBeenCalledWith(
      'user',
      AUTOFIX_PR_SETTING_KEY,
      expect.objectContaining({ autoCompressBeforeRound: true }),
    );
  });
});
