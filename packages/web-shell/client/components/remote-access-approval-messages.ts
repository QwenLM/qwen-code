/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageValue =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const REMOTE_ACCESS_APPROVAL_MESSAGES_EN: Record<string, MessageValue> =
  {
    'remoteAccess.dismissOrigin': 'Dismiss',
    'remoteAccess.rejectedOriginsExternalHint':
      'Allowing an origin takes effect immediately and is saved to user settings without restarting or disconnecting active sessions.',
    'remoteAccess.externalOriginsHint':
      'Changes take effect immediately and are saved to user settings (serve.allowedOrigins) across daemon restarts without disconnecting active sessions.',
    'remoteAccess.staticOrigins':
      'Allowed by startup flags or policy (read-only)',
    'remoteAccess.externalFallbackHint':
      'To allow another Web Shell page across origins, sign in on this daemon or pass --allow-origin <origin> when starting qwen serve.',
  };
export const REMOTE_ACCESS_APPROVAL_MESSAGES_JA: Record<string, MessageValue> =
  {
    'remoteAccess.dismissOrigin': '閉じる',
    'remoteAccess.rejectedOriginsExternalHint':
      'オリジンの許可はすぐに反映され、再起動やアクティブなセッションの切断なしにユーザー設定に保存されます。',
    'remoteAccess.externalOriginsHint':
      '変更はすぐに有効になり、アクティブなセッションを切断せずにユーザー設定 (serve.allowedOrigins) に保存され、デーモンの再起動後も維持されます。',
    'remoteAccess.staticOrigins':
      '起動フラグまたはポリシーにより許可（読み取り専用）',
    'remoteAccess.externalFallbackHint':
      '別のオリジンにある Web Shell ページを許可するには、このデーモンにサインインするか、qwen serve の起動時に --allow-origin <origin> を指定してください。',
  };

export const REMOTE_ACCESS_APPROVAL_MESSAGES_ZH: Record<string, MessageValue> =
  {
    'remoteAccess.dismissOrigin': '忽略',
    'remoteAccess.rejectedOriginsExternalHint':
      '允许后立即生效并保存到用户配置，无需重启或断开现有会话。',
    'remoteAccess.externalOriginsHint':
      '保存后立即生效并持久化到用户配置（serve.allowedOrigins），重启后依然有效，且不会断开现有会话。',
    'remoteAccess.staticOrigins': '启动参数或策略已允许的来源（只读）',
    'remoteAccess.externalFallbackHint':
      '如需允许其他页面跨源连接，请登录此 daemon 后在此管理，或在启动 qwen serve 时传入 --allow-origin <页面来源>。',
  };

export const REMOTE_ACCESS_APPROVAL_MESSAGES_ZH_TW: Record<
  string,
  MessageValue
> = {
  'remoteAccess.rejectedOrigins': '被拒絕的頁面來源',
  'remoteAccess.rejectedOriginsHint':
    '允許來源會套用新的來源白名單，現有遠端連線將斷開。',
  'remoteAccess.rejectedOriginCount': (v) => `已攔截 ${v?.count ?? 0} 次`,
  'remoteAccess.allowOrigin': '允許',
  'remoteAccess.dismissOrigin': '忽略',
  'remoteAccess.rejectedOriginsExternalHint':
    '允許後立即生效並儲存到使用者設定，無需重啟或斷開現有工作階段。',
  'remoteAccess.externalOriginsHint':
    '儲存後立即生效並持久化到使用者設定（serve.allowedOrigins），重啟後依然有效，且不會斷開現有工作階段。',
  'remoteAccess.staticOrigins': '啟動參數或策略已允許的來源（唯讀）',
  'remoteAccess.externalFallbackHint':
    '如需允許其他頁面跨來源連線，請登入此 daemon 後在此管理，或在啟動 qwen serve 時傳入 --allow-origin <頁面來源>。',
};

export const REMOTE_ACCESS_APPROVAL_MESSAGES_RU: Record<string, MessageValue> =
  {
    'remoteAccess.rejectedOrigins': 'Заблокированные источники страниц',
    'remoteAccess.rejectedOriginsHint':
      'Разрешение источника применяет новый список разрешённых источников и разрывает текущие удалённые подключения.',
    'remoteAccess.rejectedOriginCount': (v) =>
      `Заблокировано попыток: ${v?.count ?? 0}`,
    'remoteAccess.allowOrigin': 'Разрешить',
    'remoteAccess.dismissOrigin': 'Скрыть',
    'remoteAccess.rejectedOriginsExternalHint':
      'Разрешение источника вступает в силу сразу и сохраняется в пользовательских настройках без перезапуска и разрыва активных сессий.',
    'remoteAccess.externalOriginsHint':
      'Изменения вступают в силу сразу и сохраняются в пользовательских настройках (serve.allowedOrigins) между перезапусками без разрыва активных сессий.',
    'remoteAccess.staticOrigins':
      'Разрешено параметрами запуска или политикой (только чтение)',
    'remoteAccess.externalFallbackHint':
      'Чтобы разрешить другой странице Web Shell кросс-доменное подключение, войдите на этом daemon или передайте --allow-origin <origin> при запуске qwen serve.',
  };

export const REMOTE_ACCESS_APPROVAL_MESSAGES_AR: Record<string, MessageValue> =
  {
    'remoteAccess.rejectedOrigins': 'مصادر الصفحات المحظورة',
    'remoteAccess.rejectedOriginsHint':
      'يؤدي السماح بالمصدر إلى تطبيق قائمة المصادر الجديدة وفصل الاتصالات البعيدة الحالية.',
    'remoteAccess.rejectedOriginCount': (v) =>
      `المحاولات المحظورة: ${v?.count ?? 0}`,
    'remoteAccess.allowOrigin': 'سماح',
    'remoteAccess.dismissOrigin': 'تجاهل',
    'remoteAccess.rejectedOriginsExternalHint':
      'يسري السماح بالمصدر فورًا ويُحفظ في إعدادات المستخدم دون إعادة التشغيل أو قطع الجلسات النشطة.',
    'remoteAccess.externalOriginsHint':
      'تسري التغييرات فورًا وتُحفظ في إعدادات المستخدم (serve.allowedOrigins) عبر عمليات إعادة التشغيل دون قطع الجلسات النشطة.',
    'remoteAccess.staticOrigins':
      'مسموح به عبر خيارات بدء التشغيل أو السياسة (للقراءة فقط)',
    'remoteAccess.externalFallbackHint':
      'للسماح لصفحة Web Shell أخرى بالاتصال عبر المصادر، سجّل الدخول على هذه الخدمة الخلفية أو مرّر --allow-origin <origin> عند تشغيل qwen serve.',
  };
