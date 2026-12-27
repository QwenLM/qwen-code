/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES, getTranslator } from './i18n';

const SCHEDULED_TASK_UI_KEYS = [
  'scheduledTasks.list.search',
  'scheduledTasks.list.filters',
  'scheduledTasks.list.clear',
  'scheduledTasks.list.empty',
  'scheduledTasks.list.all',
  'scheduledTasks.list.enabled',
  'scheduledTasks.list.paused',
  'scheduledTasks.list.attention',
  'scheduledTasks.list.mode',
  'scheduledTasks.list.feature',
  'scheduledTasks.list.gate',
  'scheduledTasks.list.webhook',
  'scheduledTasks.list.watch',
  'scheduledTasks.list.created',
  'scheduledTasks.list.next',
  'scheduledTasks.list.recent',
  'scheduledTasks.list.first',
  'scheduledTasks.more',
  'scheduledTasks.triggered',
  'scheduledTasks.noTrigger',
  'scheduledTasks.dispatchFailed',
  'scheduledTasks.fallback',
  'scheduledTasks.quiet',
  'scheduledTasks.delivered',
  'scheduledTasks.runDiag.withheld',
  'scheduledTasks.runDiag.gateFailed',
  'scheduledTasks.runDiag.gateBlocked',
  'scheduledTasks.runKind.catchUp',
  'scheduledTasks.runKind.manual',
  'scheduledTasks.runKind.withheld',
  'scheduledTasks.runKind.gateFailed',
  'scheduledTasks.runKind.gateBlocked',
  'scheduledTasks.runKind.sessionDispatchFailed',
  'scheduledTasks.runKind.sessionDispatchFallback',
  'scheduledTasks.summary',
  'scheduledTasks.advanced',
  'scheduledTasks.sessionModel',
  'scheduledTasks.confirmOneShot',
  'scheduledTasks.nextRunLocal',
  'scheduledTasks.dailyTriggers',
  'scheduledTasks.gateTip',
];

describe('scheduled tasks UI translations', () => {
  it('exists and renders non-empty strings for every language', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      for (const key of SCHEDULED_TASK_UI_KEYS) {
        const value = String(
          t(key, { name: 'Task', when: 'Today', count: 24 }),
        );
        expect(value, `${language} ${key}`).not.toBe(key);
        expect(value.trim(), `${language} ${key}`).not.toBe('');
      }
    }
  });

  it('keeps established zh-CN and zh-TW terminology', () => {
    expect(getTranslator('zh-CN')('scheduledTasks.list.watch')).toBe('PR 监视');
    expect(getTranslator('zh-TW')('scheduledTasks.list.watch')).toBe('PR 監視');
    expect(getTranslator('zh-CN')('scheduledTasks.quiet')).toContain('安静');
    expect(getTranslator('zh-TW')('scheduledTasks.quiet')).toContain('安靜');
    expect(getTranslator('zh-TW')('scheduledTasks.dispatchFailed')).toContain(
      '會話',
    );
    expect(
      getTranslator('zh-TW')('scheduledTasks.confirmOneShot', { name: 'Task' }),
    ).toContain('任務');
  });
});
