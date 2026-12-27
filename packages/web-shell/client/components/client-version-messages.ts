/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../i18n-language';

export interface ClientVersionMessages {
  updated: (daemonVersion: string, pageVersion: string) => string;
  reload: string;
  reopenHint: string;
  dismiss: string;
}

const en: ClientVersionMessages = {
  updated: (daemonVersion, pageVersion) =>
    `Daemon version changed to ${daemonVersion} (page is ${pageVersion}).`,
  reload: 'Reload',
  reopenHint: 'Reopen with your access link to load the new version.',
  dismiss: 'Dismiss reload notice',
};
const ja: ClientVersionMessages = {
  updated: (daemonVersion, pageVersion) =>
    `デーモンのバージョンが変更されました: ${daemonVersion} (ページは ${pageVersion}).`,
  reload: '再読み込み',
  reopenHint:
    'アクセスリンクから再度開いて、新しいバージョンを読み込んでください。',
  dismiss: '再読み込み通知を閉じる',
};

export const clientVersionMessages = {
  en,
  'zh-CN': {
    updated: (daemonVersion, pageVersion) =>
      `服务端版本已变为 ${daemonVersion}（当前页面为 ${pageVersion}）。`,
    reload: '刷新页面',
    reopenHint: '请通过访问链接重新打开以加载新版。',
    dismiss: '关闭刷新提示',
  },
  'zh-TW': {
    updated: (daemonVersion, pageVersion) =>
      `服務端版本已變為 ${daemonVersion}（目前頁面為 ${pageVersion}）。`,
    reload: '重新整理',
    reopenHint: '請透過存取連結重新開啟以載入新版。',
    dismiss: '關閉重新整理提示',
  },
  ru: {
    updated: (daemonVersion, pageVersion) =>
      `Версия службы изменилась на ${daemonVersion} (страница — ${pageVersion}).`,
    reload: 'Обновить',
    reopenHint:
      'Откройте страницу снова по ссылке доступа, чтобы загрузить новую версию.',
    dismiss: 'Скрыть уведомление об обновлении',
  },
  ar: {
    updated: (daemonVersion, pageVersion) =>
      `تغيّر إصدار الخدمة إلى ${daemonVersion} (الصفحة الحالية ${pageVersion}).`,
    reload: 'إعادة التحميل',
    reopenHint: 'أعد الفتح عبر رابط الوصول لتحميل الإصدار الجديد.',
    dismiss: 'إغلاق إشعار إعادة التحميل',
  },

  ja,
} satisfies Record<WebShellLanguage, ClientVersionMessages>;
