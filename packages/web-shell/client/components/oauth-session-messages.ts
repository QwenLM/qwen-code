/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * Interactive-only strings for OAuth surfaces (session management card and
 * the connection banner's session-expired re-login action).
 * Replaced with `oauth-session-messages.transcript-stub.ts` during
 * `--mode transcript` builds so `/export html` avoids shipping interactive
 * OAuth text in the read-only renderer.
 */
export const OAUTH_SESSION_MESSAGES_EN: Record<string, MessageEntry> = {
  'oauthSession.title': 'OAuth login sessions',
  'oauthSession.description':
    'Signed-in browser sessions issued through third-party OAuth.',
  'oauthSession.signedInAs': 'Signed in as',
  'oauthSession.viaBearer':
    'This tab is authenticated with a bearer token. Active OAuth browser sessions are listed below.',
  'oauthSession.currentDevice': 'Current session',
  'oauthSession.signOut': 'Sign out',
  'oauthSession.signOutOthers': 'Sign out other sessions',
  'oauthSession.revoke': 'Revoke',
  'oauthSession.noSessions': 'No active OAuth browser sessions.',
  'oauthSession.actionFailed': 'Could not update OAuth sessions.',
  'oauthSession.provider': 'Provider',
  'oauthSession.signedInAt': 'Signed in',
  'oauthSession.lastSeenAt': 'Last active',
  'oauthSession.expiresAt': 'Expires',
  'oauthSession.alertsSummary': (v) =>
    v?.['count'] === 1
      ? '1 OAuth security alert'
      : `${v?.['count'] ?? 0} OAuth security alerts`,
  'oauthSession.acknowledgeAlert': 'Acknowledge',
  'oauthSession.acknowledging': 'Acknowledging…',
  'oauthSession.ackFailed': 'Could not acknowledge alert.',
  'oauthSession.ackRequiresPrimary':
    'Use the primary daemon connection to acknowledge alerts.',
  'daemon.connection.oauthSessionExpired':
    'Your sign-in session expired or was revoked. Sign in again to continue.',
  'daemon.connection.relogin': 'Sign in again',
};
export const OAUTH_SESSION_MESSAGES_JA: Record<string, MessageEntry> = {
  'oauthSession.title': 'OAuth ログインセッション',
  'oauthSession.description':
    'サードパーティの OAuth を通じて発行された、サインイン済みのブラウザセッション。',
  'oauthSession.signedInAs': 'サインイン中のアカウント',
  'oauthSession.viaBearer':
    'このタブはベアラートークンで認証されています。アクティブな OAuth ブラウザセッションを以下に示します。',
  'oauthSession.currentDevice': '現在のセッション',
  'oauthSession.signOut': 'サインアウト',
  'oauthSession.signOutOthers': '他のセッションからサインアウト',
  'oauthSession.revoke': '取り消し',
  'oauthSession.noSessions':
    'アクティブな OAuth ブラウザセッションはありません。',
  'oauthSession.actionFailed': 'OAuth セッションを更新できませんでした。',
  'oauthSession.provider': 'プロバイダー',
  'oauthSession.signedInAt': 'サインイン時刻',
  'oauthSession.lastSeenAt': '最終アクティブ',
  'oauthSession.expiresAt': '有効期限',
  'oauthSession.alertsSummary': (v) =>
    `OAuth セキュリティ警告 ${v?.['count'] ?? 0} 件`,
  'oauthSession.acknowledgeAlert': '確認済みにする',
  'oauthSession.acknowledging': '確認中…',
  'oauthSession.ackFailed': '警告の確認に失敗しました。',
  'oauthSession.ackRequiresPrimary':
    '警告を確認済みにするには、デーモンのプライマリ接続を使用してください。',
  'daemon.connection.oauthSessionExpired':
    'サインインセッションの有効期限が切れたか、取り消されました。続行するには再度サインインしてください。',
  'daemon.connection.relogin': '再度サインイン',
};

export const OAUTH_SESSION_MESSAGES_ZH: Record<string, MessageEntry> = {
  'oauthSession.title': 'OAuth 登录会话',
  'oauthSession.description': '通过第三方 OAuth 签发的浏览器登录会话。',
  'oauthSession.signedInAs': '当前登录身份',
  'oauthSession.viaBearer':
    '当前标签页通过 Bearer Token 认证，下方列出活跃的 OAuth 浏览器会话。',
  'oauthSession.currentDevice': '当前会话',
  'oauthSession.signOut': '退出登录',
  'oauthSession.signOutOthers': '退出其他会话',
  'oauthSession.revoke': '撤销',
  'oauthSession.noSessions': '当前没有活跃的 OAuth 浏览器会话。',
  'oauthSession.actionFailed': '无法更新 OAuth 会话。',
  'oauthSession.provider': '身份提供商',
  'oauthSession.signedInAt': '登录时间',
  'oauthSession.lastSeenAt': '最近活跃',
  'oauthSession.expiresAt': '过期时间',
  'oauthSession.alertsSummary': (v) => `${v?.['count'] ?? 0} 条 OAuth 安全告警`,
  'oauthSession.acknowledgeAlert': '确认已知晓',
  'oauthSession.acknowledging': '确认中…',
  'oauthSession.ackFailed': '确认告警失败，请稍后重试。',
  'oauthSession.ackRequiresPrimary': '请通过 Daemon 主连接确认告警。',
  'daemon.connection.oauthSessionExpired':
    '登录会话已过期或已被吊销，请重新登录以继续。',
  'daemon.connection.relogin': '重新登录',
};

export const OAUTH_SESSION_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'oauthSession.title': 'OAuth 登入會話',
  'oauthSession.description': '透過第三方 OAuth 簽發的瀏覽器登入會話。',
  'oauthSession.signedInAs': '目前登入身分',
  'oauthSession.viaBearer':
    '目前分頁透過 Bearer Token 認證，下方列出活躍的 OAuth 瀏覽器會話。',
  'oauthSession.currentDevice': '目前會話',
  'oauthSession.signOut': '登出',
  'oauthSession.signOutOthers': '登出其他會話',
  'oauthSession.revoke': '撤銷',
  'oauthSession.noSessions': '目前沒有活躍的 OAuth 瀏覽器會話。',
  'oauthSession.actionFailed': '無法更新 OAuth 會話。',
  'oauthSession.provider': '身分提供者',
  'oauthSession.signedInAt': '登入時間',
  'oauthSession.lastSeenAt': '最近活動',
  'oauthSession.expiresAt': '過期時間',
  'oauthSession.alertsSummary': (v) => `${v?.['count'] ?? 0} 筆 OAuth 安全警示`,
  'oauthSession.acknowledgeAlert': '確認已知悉',
  'oauthSession.acknowledging': '確認中…',
  'oauthSession.ackFailed': '確認警示失敗，請稍後再試。',
  'oauthSession.ackRequiresPrimary': '請透過 Daemon 主連線確認警示。',
  'daemon.connection.oauthSessionExpired':
    '登入工作階段已過期或已被撤銷，請重新登入以繼續。',
  'daemon.connection.relogin': '重新登入',
};

export const OAUTH_SESSION_MESSAGES_RU: Record<string, MessageEntry> = {
  'oauthSession.title': 'Сессии входа OAuth',
  'oauthSession.description':
    'Браузерные сессии, выданные через сторонний OAuth.',
  'oauthSession.signedInAs': 'Выполнен вход как',
  'oauthSession.viaBearer':
    'Эта вкладка использует bearer-токен. Ниже показаны активные OAuth-сессии браузера.',
  'oauthSession.currentDevice': 'Текущая сессия',
  'oauthSession.signOut': 'Выйти',
  'oauthSession.signOutOthers': 'Завершить другие сессии',
  'oauthSession.revoke': 'Отозвать',
  'oauthSession.noSessions': 'Активных OAuth-сессий браузера нет.',
  'oauthSession.actionFailed': 'Не удалось обновить OAuth-сессии.',
  'oauthSession.provider': 'Провайдер',
  'oauthSession.signedInAt': 'Вход выполнен',
  'oauthSession.lastSeenAt': 'Последняя активность',
  'oauthSession.expiresAt': 'Истекает',
  'oauthSession.alertsSummary': (v) =>
    `Предупреждений безопасности OAuth: ${v?.['count'] ?? 0}`,
  'oauthSession.acknowledgeAlert': 'Подтвердить',
  'oauthSession.acknowledging': 'Подтверждение…',
  'oauthSession.ackFailed': 'Не удалось подтвердить предупреждение.',
  'oauthSession.ackRequiresPrimary':
    'Для подтверждения предупреждений используйте основное подключение к демону.',
  'daemon.connection.oauthSessionExpired':
    'Сессия входа истекла или была отозвана. Войдите снова, чтобы продолжить.',
  'daemon.connection.relogin': 'Войти снова',
};

export const OAUTH_SESSION_MESSAGES_AR: Record<string, MessageEntry> = {
  'oauthSession.title': 'جلسات تسجيل الدخول عبر OAuth',
  'oauthSession.description':
    'جلسات المتصفح المصادق عليها عبر مزوّد OAuth خارجي.',
  'oauthSession.signedInAs': 'مسجّل الدخول باسم',
  'oauthSession.viaBearer':
    'تستخدم علامة التبويب هذه bearer token. فيما يلي جلسات متصفح OAuth النشطة.',
  'oauthSession.currentDevice': 'الجلسة الحالية',
  'oauthSession.signOut': 'تسجيل الخروج',
  'oauthSession.signOutOthers': 'إنهاء الجلسات الأخرى',
  'oauthSession.revoke': 'إلغاء',
  'oauthSession.noSessions': 'لا توجد جلسات متصفح OAuth نشطة.',
  'oauthSession.actionFailed': 'تعذر تحديث جلسات OAuth.',
  'oauthSession.provider': 'المزوّد',
  'oauthSession.signedInAt': 'وقت تسجيل الدخول',
  'oauthSession.lastSeenAt': 'آخر نشاط',
  'oauthSession.expiresAt': 'تنتهي في',
  'oauthSession.alertsSummary': (v) =>
    `تنبيهات أمان OAuth: ${v?.['count'] ?? 0}`,
  'oauthSession.acknowledgeAlert': 'تأكيد الاطلاع',
  'oauthSession.acknowledging': 'جارٍ التأكيد…',
  'oauthSession.ackFailed': 'تعذر تأكيد التنبيه.',
  'oauthSession.ackRequiresPrimary':
    'استخدم الاتصال الرئيسي بالخدمة الخلفية لتأكيد التنبيهات.',
  'daemon.connection.oauthSessionExpired':
    'انتهت صلاحية جلسة تسجيل الدخول أو تم إبطالها. سجّل الدخول مجددًا للمتابعة.',
  'daemon.connection.relogin': 'تسجيل الدخول مجددًا',
};
