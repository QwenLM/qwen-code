/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { WEB_SHELL_LANGUAGES } from './i18n-language';

describe('managed fleet plural forms', () => {
  it('uses all six Arabic CLDR forms around the established task-kind vocabulary', () => {
    const t = getTranslator('ar');
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 0 })).toBe(
      '0 وكلاء فرعيون',
    );
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 1 })).toBe(
      'وكيل فرعي واحد',
    );
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 2 })).toBe(
      'وكيلان فرعيان',
    );
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 3 })).toBe(
      '3 وكلاء فرعيون',
    );
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 11 })).toBe(
      '11 وكيلاً فرعياً',
    );
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 100 })).toBe(
      '100 وكيل فرعي',
    );
    expect(
      t('sessionsOverview.fleet.tasks.backgroundShells', { count: 2 }),
    ).toBe('صدفتان في الخلفية');
    expect(
      t('sessionsOverview.fleet.tasks.backgroundShells', { count: 3 }),
    ).toBe('3 صدفات في الخلفية');
    expect(t('sessionsOverview.fleet.sharedGitDirty', { count: 1 })).toBe(
      'تغيير واحد غير مودَع',
    );
    expect(t('sessionsOverview.fleet.sharedGitDirty', { count: 2 })).toBe(
      'تغييران غير مودَعين',
    );
    expect(t('sessionsOverview.fleet.sharedGitDirty', { count: 3 })).toBe(
      '3 تغييرات غير مودَعة',
    );
  });

  it('uses ruPlural and established managed task-kind labels in Russian', () => {
    const t = getTranslator('ru');
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 1 })).toBe(
      '1 Дочерний Agent',
    );
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 2 })).toBe(
      '2 Дочерних Agent',
    );
    expect(t('sessionsOverview.fleet.tasks.childAgents', { count: 5 })).toBe(
      '5 Дочерних Agent',
    );
    expect(
      t('sessionsOverview.fleet.tasks.backgroundShells', { count: 3 }),
    ).toBe('3 Фоновых Shell');
    expect(t('sessionsOverview.fleet.tasks.failed', { count: 2 })).toBe(
      '2 ошибки',
    );
    expect(t('sessionsOverview.fleet.pendingQueueTitle', { count: 2 })).toBe(
      'Управляемые одобрения и вопросы (2)',
    );
    expect(
      t('sessionsOverview.fleet.pendingQueueTitle', { count: 2 }),
    ).not.toContain('запросы');
  });
});

describe('delegation counts', () => {
  it('counts delegations in every language', () => {
    expect(
      Object.fromEntries(
        WEB_SHELL_LANGUAGES.map((language) => [
          language,
          [1, 2, 5].map((count) =>
            getTranslator(language)(
              'sessionsOverview.fleet.tasks.delegations',
              {
                count,
              },
            ),
          ),
        ]),
      ),
    ).toEqual({
      en: ['1 Delegation', '2 Delegations', '5 Delegations'],
      'zh-CN': ['1 个委派', '2 个委派', '5 个委派'],
      'zh-TW': ['1 個委派', '2 個委派', '5 個委派'],
      ja: ['1 件の委任', '2 件の委任', '5 件の委任'],
      ru: ['1 Делегирование', '2 Делегирования', '5 Делегирований'],
      ar: ['تفويض واحد', 'تفويضان', '5 تفويضات'],
    });
  });
});

describe('managed task kind labels', () => {
  it('names a delegation to another Workspace in every language', () => {
    expect(
      Object.fromEntries(
        WEB_SHELL_LANGUAGES.map((language) => [
          language,
          getTranslator(language)('managed.tasks.kind.session_delegation'),
        ]),
      ),
    ).toEqual({
      en: 'Workspace delegation',
      'zh-CN': '跨工作区委派',
      'zh-TW': '跨工作區委派',
      ja: 'ワークスペースへの委任',
      ru: 'Делегирование в Workspace',
      ar: 'تفويض إلى مساحة عمل',
    });
  });
});
