/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

const en = {
  saved: 'Saved',
  start: 'Start this channel on its card when ready.',
  refresh: 'Refresh to check the runtime status.',
  inspect: 'Check the channel settings and logs.',
  message: 'Send a new message from the platform to check reception.',
  destination:
    'Check the destination after the next send. Not all platforms log sends.',
  received: 'New message accepted since saving.',
  sent: 'Successful send recorded since saving.',
  unavailable: 'Activity records unavailable.',
};

export const saveCheckMessages = {
  en,
  'zh-CN': {
    saved: '已保存',
    start: '准备好后，请在下方卡片中启动该渠道。',
    refresh: '请刷新以查看运行状态。',
    inspect: '请检查渠道设置和日志。',
    message: '请从平台发送一条新消息，检查渠道能否接收。',
    destination: '下次发送后，请在目标端核对。部分平台不记录发送结果。',
    received: '保存后已接收新消息。',
    sent: '保存后有成功发送记录。',
    unavailable: '暂时无法读取活动记录。',
  },
  'zh-TW': {
    saved: '已儲存',
    start: '準備好後，請在下方卡片中啟動此頻道。',
    refresh: '請重新整理以查看執行狀態。',
    inspect: '請檢查頻道設定和記錄。',
    message: '請從平台傳送一則新訊息，檢查頻道能否接收。',
    destination: '下次傳送後，請在目的地核對。部分平台不記錄傳送結果。',
    received: '儲存後已接收新訊息。',
    sent: '儲存後有成功傳送的記錄。',
    unavailable: '目前無法讀取活動記錄。',
  },
  ja: {
    saved: '保存済み',
    start: '準備ができたらカードからチャネルを起動してください。',
    refresh: '更新して稼働状態を確認してください。',
    inspect: 'チャネルの設定とログを確認してください。',
    message:
      'プラットフォームから新しいメッセージを送って受信を確認してください。',
    destination:
      '次回の送信後に送信先で確認してください。送信を記録しないサービスもあります。',
    received: '保存後に新しいメッセージを受信しました。',
    sent: '保存後に送信成功の記録があります。',
    unavailable: '現在、活動記録を取得できません。',
  },
  ru: {
    saved: 'Сохранено',
    start: 'Когда будете готовы, запустите канал в его карточке.',
    refresh: 'Обновите данные, чтобы проверить состояние канала.',
    inspect: 'Проверьте настройки и журналы канала.',
    message: 'Отправьте новое сообщение с платформы для проверки приёма.',
    destination:
      'После следующей отправки проверьте результат у получателя. Не все платформы регистрируют отправку.',
    received: 'После сохранения принято новое сообщение.',
    sent: 'После сохранения зарегистрирована успешная отправка.',
    unavailable: 'Записи об активности недоступны.',
  },
  ar: {
    saved: 'تم الحفظ',
    start: 'عندما تكون مستعدًا، شغّل القناة من بطاقتها.',
    refresh: 'حدّث الصفحة للتحقق من حالة التشغيل.',
    inspect: 'راجع إعدادات القناة وسجلاتها.',
    message: 'أرسل رسالة جديدة من المنصة للتحقق من الاستقبال.',
    destination:
      'تحقق من الوجهة بعد الإرسال التالي. بعض المنصات لا تسجل عمليات الإرسال.',
    received: 'تم قبول رسالة جديدة بعد الحفظ.',
    sent: 'سُجل إرسال ناجح بعد الحفظ.',
    unavailable: 'سجلات النشاط غير متاحة.',
  },
} satisfies Record<WebShellLanguage, typeof en>;
