/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from './i18n-language.js';

export const followupRecapMessages = {
  en: {
    enabled:
      'Suggest next steps after Daemon replies in the selected scope, independently of recap. Normal send submits only your draft.',
    count:
      '1 (default): inline suggestion. 2–3: list below the reply. Select a suggestion to add it to your draft without sending. A turn can override these settings.',
    inline: 'Next step in composer',
    list: 'Next steps below reply',
    managed:
      'Managed sessions do not offer automatic follow-up suggestions. You can type your next message in the composer.',
  },
  'zh-CN': {
    enabled:
      '在所选范围内，Daemon 回复后可提供下一步建议，与会话回顾独立。普通发送只提交草稿。',
    count:
      '1 条（默认）：输入框内提示。2–3 条：回复下方列表。点击建议填入草稿，不会自动发送。单轮指定的设置优先。',
    inline: '下一步见输入框',
    list: '下一步见回复下方',
    managed: 'Managed 会话不提供自动后续建议，可在输入框中手动追问。',
  },
  'zh-TW': {
    enabled:
      '在所選範圍內，Daemon 回覆後可提供下一步建議，與工作階段回顧獨立。一般傳送只送出草稿。',
    count:
      '1 條（預設）：輸入框內提示。2–3 條：回覆下方清單。點選建議填入草稿，不會自動傳送。單輪指定的設定優先。',
    inline: '下一步見輸入框',
    list: '下一步見回覆下方',
    managed: 'Managed 工作階段不提供自動後續建議，可在輸入框中手動追問。',
  },
  ru: {
    enabled:
      'Предлагать следующие шаги после ответов Daemon в выбранной области независимо от обзора. Обычная отправка передаёт только черновик.',
    count:
      '1 (по умолчанию) — подсказка в поле ввода. 2–3 — список под ответом. Нажмите подсказку, чтобы добавить её в черновик без отправки. Настройки отдельного хода имеют приоритет.',
    inline: 'Следующий шаг в поле ввода',
    list: 'Следующие шаги под ответом',
    managed:
      'В сеансах Managed нет автоматических предложений. Введите следующий вопрос вручную.',
  },
  ar: {
    enabled:
      'اقتراح خطوات بعد ردود Daemon في النطاق المحدد بشكل مستقل عن الملخص. الإرسال العادي يرسل المسودة فقط.',
    count:
      '1 (افتراضي): اقتراح في حقل الإدخال. 2–3: قائمة أسفل الرد. اضغط على الاقتراح لإضافته إلى المسودة دون إرساله. لإعدادات الجولة الواحدة الأولوية.',
    inline: 'الخطوة التالية في حقل الإدخال',
    list: 'الخطوات التالية أسفل الرد',
    managed:
      'لا تتوفر اقتراحات متابعة تلقائية في جلسات Managed. اكتب سؤالك التالي في حقل الإدخال.',
  },
  ja: {
    enabled:
      'recap とは独立して、選択したスコープで Daemon が返信した後に次のステップを提案します。通常の送信では下書きのみを送信します。',
    count:
      '1 (デフォルト): インラインで提案。2–3: 返信の下にリスト表示。提案を選択すると、送信せずに下書きに追加されます。ターンごとにこの設定を上書きできます。',
    inline: 'コンポーザー内の次のステップ',
    list: '返信の下に次のステップ',
    managed:
      'マネージドセッションでは自動のフォローアップ提案は表示されません。次のメッセージは入力欄に入力できます。',
  },
} satisfies Record<
  WebShellLanguage,
  Record<'enabled' | 'count' | 'inline' | 'list' | 'managed', string>
>;
