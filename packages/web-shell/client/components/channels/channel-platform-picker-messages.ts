/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

const en = {
  search: 'Search platforms or connections',
  clear: 'Clear search',
  empty: 'No matching platforms',
  communication: 'Messaging and email',
  repositories: 'Code repositories',
  integrations: 'Webhooks',
  dingtalk:
    'Enable Stream mode and prepare the app’s Client ID and Client Secret.',
  feishu:
    'Enable the bot, message permissions and a Long Connection message event subscription. Prepare the App ID and App Secret.',
  wecom: 'Use the Bot ID and Bot Secret of an API-mode bot.',
  webhook:
    'Copy the group webhook URL and, if signing is enabled, the signing secret.',
  push: 'Copy the Message Push webhook URL from an internal group.',
};

export const pickerMessages = {
  en,
  'zh-CN': {
    search: '搜索平台或连接方式',
    clear: '清除搜索',
    empty: '没有匹配的平台',
    communication: '通信与邮件',
    repositories: '代码仓库',
    integrations: 'Webhook 集成',
    dingtalk: '开启 Stream 模式，准备应用的 Client ID 和 Client Secret。',
    feishu:
      '开启机器人、消息权限并使用长连接订阅消息事件，准备 App ID 和 App Secret。',
    wecom: '准备 API 模式智能机器人的 Bot ID 和 Bot Secret。',
    webhook: '复制群机器人的 Webhook URL；若已开启加签，还需加签密钥。',
    push: '从内部群的「消息推送」复制 Webhook URL。',
  },
  'zh-TW': {
    search: '搜尋平臺或連線方式',
    clear: '清除搜尋',
    empty: '沒有符合的平臺',
    communication: '通訊與郵件',
    repositories: '程式碼儲存庫',
    integrations: 'Webhook 整合',
    dingtalk: '開啟 Stream 模式，準備應用程式的 Client ID 和 Client Secret。',
    feishu:
      '開啟機器人、訊息權限並使用長連線訂閱訊息事件，準備 App ID 和 App Secret。',
    wecom: '準備 API 模式智慧機器人的 Bot ID 和 Bot Secret。',
    webhook: '複製群組機器人的 Webhook URL；若已開啟加簽，還需加簽金鑰。',
    push: '從內部群組的「訊息推送」複製 Webhook URL。',
  },
  ja: {
    search: 'プラットフォームや接続方法を検索',
    clear: '検索をクリア',
    empty: '一致するプラットフォームはありません',
    communication: 'メッセージとメール',
    repositories: 'コードリポジトリ',
    integrations: 'Webhook 連携',
    dingtalk:
      'Stream モードを有効にし、アプリのクライアント ID とクライアントシークレットを用意します。',
    feishu:
      'ボット、メッセージ権限を有効にし、Long Connection でメッセージイベントを購読します。アプリ ID とアプリシークレットを用意します。',
    wecom: 'API モードのボットの Bot ID と Bot シークレットを用意します。',
    webhook:
      'グループの Webhook URL と、署名が有効な場合は署名シークレットをコピーします。',
    push: '内部グループのメッセージプッシュの Webhook URL をコピーします。',
  },
  ru: {
    search: 'Поиск платформ и подключений',
    clear: 'Очистить поиск',
    empty: 'Платформы не найдены',
    communication: 'Сообщения и почта',
    repositories: 'Репозитории кода',
    integrations: 'Вебхуки',
    dingtalk:
      'Включите режим Stream и подготовьте Client ID и Client Secret приложения.',
    feishu:
      'Включите бота, разрешения на сообщения и подписку на события сообщений через Long Connection. Подготовьте App ID и App Secret.',
    wecom: 'Подготовьте Bot ID и Bot Secret бота в режиме API.',
    webhook:
      'Скопируйте URL вебхука группы и секрет подписи, если подпись включена.',
    push: 'Скопируйте URL вебхука Message Push внутренней группы.',
  },
  ar: {
    search: 'البحث عن منصة أو طريقة اتصال',
    clear: 'مسح البحث',
    empty: 'لا توجد منصات مطابقة',
    communication: 'المراسلة والبريد',
    repositories: 'مستودعات التعليمات البرمجية',
    integrations: 'خطافات الويب',
    dingtalk: 'فعّل وضع Stream وجهّز Client ID وClient Secret للتطبيق.',
    feishu:
      'فعّل الروبوت وأذونات الرسائل والاشتراك في أحداث الرسائل عبر Long Connection. جهّز App ID وApp Secret.',
    wecom: 'جهّز Bot ID وBot Secret للروبوت في وضع API.',
    webhook: 'انسخ رابط Webhook للمجموعة وسر التوقيع إذا كان التوقيع مفعّلًا.',
    push: 'انسخ رابط Webhook من Message Push لمجموعة داخلية.',
  },
} satisfies Record<WebShellLanguage, typeof en>;
