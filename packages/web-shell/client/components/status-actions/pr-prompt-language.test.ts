// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { statusMessages } from './messages';
import {
  normalizePromptLanguageValue,
  resolvePrPromptLanguage,
  type PromptLanguageSettingsInput,
} from './pr-prompt-language';
import { useStatusTail } from './StatusTail';

describe('normalizePromptLanguageValue', () => {
  it('maps Simplified Chinese designations and locale tags to zh-CN', () => {
    for (const value of [
      '中文',
      '  中文  ',
      'Chinese',
      'chinese',
      'Simplified Chinese',
      'Simplified   Chinese',
      '简体中文',
      '簡體中文',
      'zh',
      'ZH',
      'zh-CN',
      'zh_CN',
      'zh-Hans',
      'zh-Hans-CN',
      'zh-Hans-TW',
      'zh-SG',
      'zh-CN.UTF-8',
      'zh_CN.UTF-8',
      'zh_CN@euro',
      'Chinese (Simplified)',
      '中文 (Chinese)',
    ]) {
      expect(normalizePromptLanguageValue(value)).toBe('zh-CN');
    }
  });

  it('maps Traditional Chinese designations and locale tags to zh-TW', () => {
    for (const value of [
      '繁體中文',
      '繁体中文',
      'Traditional Chinese',
      'zh-TW',
      'zh_TW',
      'zh-Hant',
      'zh-Hant-TW',
      'zh-Hant-CN',
      'zh-HK',
      'zh-MO',
      'zh-TW.UTF-8',
      'Chinese (Traditional)',
    ]) {
      expect(normalizePromptLanguageValue(value)).toBe('zh-TW');
    }
  });

  it('maps English, Russian, Arabic, and Japanese designations and locale tags', () => {
    for (const value of [
      'English',
      'english',
      'en',
      'en-US',
      'en_GB',
      'en-US.UTF-8',
    ]) {
      expect(normalizePromptLanguageValue(value)).toBe('en');
    }
    for (const value of [
      'Русский',
      'Russian',
      'ru',
      'ru-RU',
      'ru_UA',
      'ru_RU.UTF-8',
    ]) {
      expect(normalizePromptLanguageValue(value)).toBe('ru');
    }
    for (const value of [
      'العربية',
      'Arabic',
      'ar',
      'ar-SA',
      'ar_EG',
      'ar_SA.UTF-8',
    ]) {
      expect(normalizePromptLanguageValue(value)).toBe('ar');
    }
    for (const value of [
      '日本語',
      'Japanese',
      'ja',
      'ja-JP',
      'ja_JP',
      'ja_JP.UTF-8',
    ]) {
      expect(normalizePromptLanguageValue(value)).toBe('ja');
    }
  });

  it('returns undefined for auto, empty, non-string, and unsupported values', () => {
    for (const value of [
      undefined,
      null,
      42,
      true,
      '',
      '   ',
      'auto',
      'AUTO',
      'French',
      'Klingon',
      'rum',
    ]) {
      expect(normalizePromptLanguageValue(value)).toBeUndefined();
    }
  });
});

describe('resolvePrPromptLanguage', () => {
  it('reads general.outputLanguage from daemon settings entries', () => {
    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'en',
        settings: {
          settings: [
            { key: 'general.outputLanguage', values: { effective: '中文' } },
          ],
        },
      }),
    ).toBe('zh-CN');

    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'zh-CN',
        settings: {
          settings: [
            {
              key: 'general.outputLanguage',
              values: { effective: 'English' },
            },
          ],
        },
      }),
    ).toBe('en');
  });

  it('resolves locale suffixes and falls back to uiLanguage for unknown or auto values', () => {
    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'en',
        settings: {
          settings: [
            {
              key: 'general.outputLanguage',
              values: { effective: 'zh-CN.UTF-8' },
            },
          ],
        },
      }),
    ).toBe('zh-CN');

    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'en',
        settings: {
          settings: [
            { key: 'general.outputLanguage', values: { effective: 'French' } },
          ],
        },
      }),
    ).toBe('en');

    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'ru',
        settings: {
          settings: [
            { key: 'general.outputLanguage', values: { effective: 'auto' } },
          ],
        },
      }),
    ).toBe('ru');

    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'ru',
        settings: undefined,
      }),
    ).toBe('ru');
  });

  it('keeps StatusTail button labels in uiLanguage while inserting prompts in resolved promptLanguage', () => {
    const now = Date.parse('2026-12-22T08:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const editor = { getText: vi.fn(() => ''), insertText: vi.fn() };
    let capturedPromptLanguage: string | undefined;

    function Probe({
      primary,
      workspaceSettingsState,
      qualifiedWorkspaceSettings,
    }: Pick<
      Parameters<typeof useStatusTail>[0],
      'primary' | 'workspaceSettingsState' | 'qualifiedWorkspaceSettings'
    >) {
      const result = useStatusTail({
        language: 'en',
        workspaceCwd: '/repo',
        connection: { sessionId: 's1', workspaceCwd: '/repo' },
        primary,
        idle: true,
        showTasks: true,
        workspaceSettingsState,
        qualifiedWorkspaceSettings,
        leading: null,
        sessionKey: 's1',
        blocked: false,
        empty: true,
        editorRef: { current: editor },
        expand: vi.fn(),
        onGit: vi.fn(),
        tasks: [
          {
            kind: 'session',
            id: 't1',
            sessionId: 'child-1',
            workspaceCwd: '/repo',
            label: 'Child task',
            status: 'completed',
            startTime: now - 1000,
            endTime: now,
            runtimeMs: 1000,
            byPerson: false,
          },
        ],
      });
      capturedPromptLanguage = result.promptLanguage;
      return createElement(
        I18nProvider,
        { language: 'en' },
        result.leadingTail,
      );
    }

    try {
      act(() =>
        root.render(
          createElement(Probe, {
            primary: true,
            workspaceSettingsState: {
              status: {
                settings: [
                  {
                    key: 'general.outputLanguage',
                    values: { effective: '中文' },
                  },
                ],
              },
            },
          }),
        ),
      );
      expect(capturedPromptLanguage).toBe('zh-CN');
      const draftButton = host.querySelector<HTMLButtonElement>('button')!;
      expect(draftButton.textContent).toBe(statusMessages.en.draft);

      act(() => draftButton.click());
      expect(editor.insertText).toHaveBeenCalledWith(
        statusMessages['zh-CN'].prompt,
      );

      // Secondary workspace reads qualifiedWorkspaceSettings.
      act(() =>
        root.render(
          createElement(Probe, {
            primary: false,
            workspaceSettingsState: {
              status: {
                settings: [
                  {
                    key: 'general.outputLanguage',
                    values: { effective: '中文' },
                  },
                ],
              },
            },
            qualifiedWorkspaceSettings: {
              settings: [
                {
                  key: 'general.outputLanguage',
                  values: { effective: 'Русский' },
                },
              ],
            },
          }),
        ),
      );
      expect(capturedPromptLanguage).toBe('ru');

      // Settings error falls back cleanly to uiLanguage.
      act(() =>
        root.render(
          createElement(Probe, {
            primary: true,
            workspaceSettingsState: { error: new Error('offline') },
          }),
        ),
      );
      expect(capturedPromptLanguage).toBe('en');
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it('feeds resolved output language into PR bar prompts when prOptions omit promptLanguage', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const fill = vi.fn(() => true);
    const observedAt = new Date().toISOString();
    const summary: DaemonSessionSummary = {
      sessionId: 's-pr',
      workspaceCwd: '/repo',
      prs: [
        {
          number: 21894,
          url: 'https://github.com/QwenLM/qwen-code/pull/21894',
          state: 'open',
          headRefName: 'feat/x',
          baseRefName: 'main',
          activity: {
            observedAt,
            headSha: 'a'.repeat(40),
            mergeable: 'conflicting',
          },
        },
      ],
    };
    function Probe() {
      const result = useStatusTail({
        language: 'en',
        workspaceCwd: '/repo',
        connection: { sessionId: 's-pr', workspaceCwd: '/repo' },
        primary: true,
        idle: true,
        showTasks: false,
        workspaceSettingsState: {
          status: {
            settings: [
              {
                key: 'general.outputLanguage',
                values: { effective: '中文' },
              },
            ],
          },
        },
        leading: null,
        sessionKey: 's-pr',
        blocked: false,
        empty: false,
        summary,
        prOptions: {
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
        },
        editorRef: { current: { getText: () => '', insertText: vi.fn() } },
        expand: vi.fn(),
        onGit: vi.fn(),
      });
      return createElement(
        I18nProvider,
        { language: 'en' },
        result.prBar ?? null,
      );
    }
    try {
      act(() => root.render(createElement(Probe)));
      const button = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="conflict"]',
      );
      expect(button).not.toBeNull();
      act(() => button!.click());
      expect(fill).toHaveBeenCalledTimes(1);
      expect(String(fill.mock.calls[0]?.[0])).toContain(
        '核实以下 PR 的当前状态和源分支',
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('resolvePrPromptLanguage malformed settings', () => {
  it('ignores non-array and null entries instead of throwing', () => {
    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'en',
        settings: { settings: {} } as unknown as PromptLanguageSettingsInput,
      }),
    ).toBe('en');
    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'en',
        settings: {
          settings: [null],
        } as unknown as PromptLanguageSettingsInput,
      }),
    ).toBe('en');
    expect(
      resolvePrPromptLanguage({
        uiLanguage: 'zh-CN',
        settings: {
          settings: [
            null,
            { key: 'general.outputLanguage', values: { effective: 'English' } },
          ],
        } as unknown as PromptLanguageSettingsInput,
      }),
    ).toBe('en');
  });
});
