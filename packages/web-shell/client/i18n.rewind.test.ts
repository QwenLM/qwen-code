/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';

describe('rewind dialog catalog', () => {
  it.each([
    [
      'en',
      'Rewind to before this message',
      'This message has no rewind point.',
    ],
    ['zh-CN', '回退到这条消息之前', '这条消息没有可回退的节点。'],
    ['zh-TW', '回退到這則訊息之前', '這則訊息沒有可回退的節點。'],
    [
      'ru',
      'Откатить к моменту перед этим сообщением',
      'У этого сообщения нет точки отката.',
    ],
    ['ar', 'الإرجاع إلى ما قبل هذه الرسالة', 'لا تملك هذه الرسالة نقطة إرجاع.'],
  ] as const)(
    'translates the rewind-to-here button and toast in %s',
    (language, toHere, targetUnavailable) => {
      const t = getTranslator(language);
      expect(t('rewind.toHere')).toBe(toHere);
      expect(t('rewind.targetUnavailable')).toBe(targetUnavailable);
    },
  );

  it.each([
    [
      'en',
      'Revert file changes',
      'No file changes since this point',
      '1 file changed since this point (+4 −0)',
      'Rewound the conversation, but these files could not be restored: a.ts',
      'The conversation is rewound. Files are not changed unless “Revert file changes” is checked.',
    ],
    [
      'zh-CN',
      '回退文件改动',
      '此后没有文件改动',
      '此后改动了 1 个文件（+4 −0）',
      '会话已回退，但以下文件未能恢复：a.ts',
      '回退会话。除非勾选「回退文件改动」，否则不改动文件。',
    ],
    [
      'zh-TW',
      '回退檔案變更',
      '此後沒有檔案變更',
      '此後變更了 1 個檔案（+4 −0）',
      '會話已回退，但以下檔案未能還原：a.ts',
      '回退會話。除非勾選「回退檔案變更」，否則不變更檔案。',
    ],
    [
      'ru',
      'Откатить изменения файлов',
      'После этой точки файлы не менялись',
      'Файлов изменено после этой точки: 1 (+4 −0)',
      'Сессия откачена, но эти файлы не удалось восстановить: a.ts',
      'Диалог откатывается. Файлы не изменяются, если не отмечено «Откатить изменения файлов».',
    ],
    [
      'ar',
      'إرجاع تغييرات الملفات',
      'لا توجد تغييرات في الملفات منذ هذه النقطة',
      'الملفات المتغيرة منذ هذه النقطة: 1 (+4 −0)',
      'تم إرجاع المحادثة، لكن تعذّرت استعادة هذه الملفات: a.ts',
      'يتم إرجاع المحادثة. لا تتغير الملفات ما لم يتم تحديد «إرجاع تغييرات الملفات».',
    ],
  ] as const)(
    'translates the rewind file-revert option in %s',
    (language, label, none, stats, failed, subtitle) => {
      const t = getTranslator(language);
      expect(t('rewind.revertFiles')).toBe(label);
      expect(t('rewind.revertFilesNone')).toBe(none);
      expect(
        t('rewind.revertFilesStats', { files: 1, insertions: 4, deletions: 0 }),
      ).toBe(stats);
      expect(t('rewind.revertFilesFailed', { files: 'a.ts' })).toBe(failed);
      expect(t('rewind.subtitle')).toBe(subtitle);
    },
  );
});
