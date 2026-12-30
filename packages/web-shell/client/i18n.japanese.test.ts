/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  getTranslator,
  languageDirection,
  languageSettingToWebShellLanguage,
  normalizeLanguage,
} from './i18n';

describe('Japanese Web Shell language tags', () => {
  it('normalizes Japanese locale tags and settings', () => {
    for (const value of ['ja', 'JA', 'ja-JP', 'ja_jp', 'japanese', '日本語']) {
      expect(normalizeLanguage(value)).toBe('ja');
      expect(languageSettingToWebShellLanguage(value)).toBe('ja');
    }
    expect(normalizeLanguage('jv')).toBe('en');
    expect(languageSettingToWebShellLanguage('jv')).toBeUndefined();
    expect(languageDirection('ja')).toBe('ltr');
  });

  it('localizes workspace interruptions in restart recovery', () => {
    const t = getTranslator('ja');
    expect(t('restartRecovery.workspaceRemoved')).toBe(
      'ワークスペースが削除されました',
    );
    expect(t('restartRecovery.trustReconfigured')).toBe(
      'ワークスペースの信頼設定が変更されました',
    );
  });

  it('localizes the mobile brand name setting', () => {
    const t = getTranslator('ja');
    expect(t('appearance.mobileBrandName')).toBe('モバイルでブランド名を表示');
    expect(t('appearance.mobileBrandNameHint')).toBe(
      'サイドバーのロゴの横に名前を表示します。',
    );
  });

  it('localizes linked artifact download labels', () => {
    const t = getTranslator('ja');
    expect(t('turnOutputs.downloadCurrentSource')).toBe(
      '現在のソースをダウンロード',
    );
    expect(
      t('turnOutputs.downloadSourceChanged', { name: 'report.html' }),
    ).toBe(
      'report.htmlをダウンロード（ワークスペースのファイルは公開後に変更されています）',
    );
    expect(
      t('turnOutputs.downloadSourceMissing', { path: 'reports/report.html' }),
    ).toBe(
      'ワークスペースにソースファイルが見つかりません: reports/report.html',
    );
  });

  it('localizes settings schema labels', () => {
    const t = getTranslator('ja');
    expect(t('settings.category.General')).toBe('一般');
    expect(t('settings.label.general.language')).toBe('言語: UI');
    expect(t('settings.option.general.displayLanguage.ru')).toBe('ロシア語');
    expect(t('settings.label.ui.showToolCallDetails')).toBe(
      'ツール呼び出しの詳細を表示',
    );
    expect(t('settings.description.ui.enableFollowupSuggestions')).toBe(
      'recap とは独立して、選択したスコープで Daemon が返信した後に次のステップを提案します。通常の送信では下書きのみを送信します。',
    );
  });
});
