import { createDaemonRestRequest } from '../daemon/rest-request.js';
import {
  diagnoseRemoteConnection,
  isCorsOriginDenied,
  type RemoteConnectionFailure,
} from '../daemon/connection-diagnosis.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import AppStyles from '../App.module.css';
import {
  confirmDaemonTarget,
  getAllowedDaemonOrigin,
  getDaemonToken,
  isDaemonMixedContent,
  navigateToDaemon,
  persistDaemonToken,
} from '../config/daemon';
import {
  completeRemoteConnectionAdd,
  isRemoteConnectionAddActive,
  leaveRemoteConnectionAdd,
} from '../config/remote-connections';
import {
  isRemoteWorkspaceAddActive,
  leaveRemoteWorkspaceAdd,
} from '../config/remote-workspace-add';
import {
  openHostedWorkspace,
  useWorkspaceHosts,
} from '../config/workspace-hosts';
import type { WebShellLanguage } from '../i18n';
import { WebShellThemeId, type WebShellTheme } from '../themeContext';
import { readCareMode } from '../care-mode/care-mode';
import { resolvePreset, editStyle, type Appearance } from '../themes/presets';
import {
  buildOAuthLoginUrlForHref,
  parsePublicOAuthProviders,
  type PublicOAuthProvider,
} from '../utils/oauth-login-url.js';
import { LanguageSwitcher } from './LanguageSwitcher';
import { Button } from './ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Spinner } from './ui/spinner';
import {
  CopyPageOriginButton,
  DaemonConnectionHelp,
} from './DaemonConnectionHelp';

// A probe must give up well before the SDK's own 30s fetch timeout
// (DaemonClient DEFAULT_FETCH_TIMEOUT_MS) so the gate keeps retrying while the
// daemon cold-starts a runtime instead of hanging on one request.
const PROBE_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 2_000;
// Ceiling for a server-supplied Retry-After: a front proxy or rate limiter
// may ask for minutes, which would park the gate screen far past operator
// patience; re-probing at the ceiling is cheap and self-correcting.
const MAX_RETRY_DELAY_MS = 30_000;
// Config-class remote failures (origin/CORS policy) cannot heal from rapid
// re-probing, so they keep a slow fixed cadence that still reconnects once the
// target is fixed. Network/cert failures back off exponentially to the ceiling.
const REMOTE_CONFIG_RETRY_DELAY_MS = 15_000;
const REMOTE_BACKOFF_DELAYS_MS = [
  RETRY_DELAY_MS,
  4_000,
  8_000,
  15_000,
  MAX_RETRY_DELAY_MS,
] as const;

interface PublicOAuthConfig {
  enabled: boolean;
  allowBearer: boolean;
  providers: PublicOAuthProvider[];
}

interface AuthCopy {
  heading: string;
  connecting: string;
  starting: string;
  unreachable: string;
  notReady: string;
  startFailed: string;
  invalidToken: string;
  enterToken: string;
  policyBlocked: string;
  invalidAddress: string;
  mixedContent: string;
  addressChanged: string;
  confirmTarget: string;
  remoteHint: string;
  remoteOriginDenied: (origin: string) => string;
  remoteCrossOriginBlocked: (origin: string) => string;
  remoteNetworkOrCert: string;
  remoteAllowedProbeFailed: string;
  openTargetAddress: string;
  openTargetConnections: string;
  switchUnavailable: string;
  addressLabel: string;
  tokenLabel: string;
  connect: string;
  retry: string;
  hint: string;
  local: string;
  remoteAddCancel: string;
  connectionAddCancel: string;
  pairingFailed: string;
  oauthSignInPrompt: string;
  oauthSignInWith: (label: string) => string;
  oauthUseBearer: string;
  oauthHideBearer: string;
  oauthHint: string;
  oauthErrorAccessDenied: string;
  oauthErrorInvalidState: string;
  oauthErrorNotAuthorized: string;
  oauthErrorProviderError: string;
  oauthErrorSessionUnavailable: string;
}

// This gate renders before the app (and therefore before its I18nProvider), so
// it carries its own copy table instead of calling useI18n.
const EN_COPY: AuthCopy = {
  pairingFailed:
    'Pairing failed or the QR code expired. Scan a fresh QR code, or enter the daemon token.',
  heading: 'Connect to Qwen Code',
  connecting: 'Connecting…',
  starting: 'Daemon is starting…',
  unreachable: 'Cannot reach the daemon. Retrying…',
  remoteOriginDenied: (origin) =>
    `The target daemon refused this page’s origin: ${origin} (CORS). Open “Settings → Connections” on the target daemon and click Allow under blocked page origins (or add it under “Advanced connection settings → Additional page origins”), then retry.`,
  remoteCrossOriginBlocked: (origin) =>
    `The target daemon is reachable, but the cross-origin request was blocked (CORS/preflight). This usually means the target daemon does not allow this page’s origin ${origin}, or the target is an older version. Open “Settings → Connections” on the target daemon and allow this origin; if it is already allowed and still fails, upgrade the target daemon.`,
  remoteNetworkOrCert:
    'Cannot connect: the network is unreachable, or the target certificate is not trusted by this browser. Open the target address in a new tab to confirm any certificate prompt, check the network, then retry.',
  remoteAllowedProbeFailed:
    'The target daemon is reachable and this page’s origin is allowed, but the connection probe failed. Check proxy settings or the target daemon version, then retry.',
  openTargetAddress: 'Open target in new tab',
  openTargetConnections: 'Open target connection settings',
  notReady: 'Daemon is not ready. Retrying…',
  startFailed: 'Daemon failed to start.',
  invalidToken:
    'Invalid or expired token. Copy the current token from the server’s remote connection settings or startup output.',
  enterToken:
    'Enter the bearer token from the server’s remote connection settings or startup output.',
  policyBlocked:
    'The server or proxy refused the request (HTTP 403). Check its access rules, Host policy, and allowed page origins in remote connection settings.',
  invalidAddress: 'Invalid daemon address. Enter an HTTP or HTTPS origin.',
  mixedContent:
    'This HTTPS page cannot connect to a remote HTTP daemon. Use an HTTPS address for the remote service.',
  addressChanged:
    'Connection paused. Select Connect to use the entered address.',
  confirmTarget:
    'This page points to a daemon this browser has not connected to before. Connect only if you trust it.',
  remoteHint:
    'The token is sent to the address shown above. Enter only a token issued by that daemon.',
  switchUnavailable:
    'Browser storage is unavailable, so the token could not be carried to that daemon.',
  addressLabel: 'Daemon address',
  tokenLabel: 'Bearer token (optional)',
  connect: 'Connect',
  local: 'Return to local workspaces',
  remoteAddCancel: 'Cancel adding workspace',
  connectionAddCancel: 'Cancel adding connection',
  retry: 'Retry',
  hint: 'This token grants full access to the daemon. Only enter it on a page you opened from the daemon terminal or its QR code.',
  oauthSignInPrompt: 'Sign in with a configured OAuth provider to continue.',
  oauthSignInWith: (label) => `Sign in with ${label}`,
  oauthUseBearer: 'Use bearer token instead',
  oauthHideBearer: 'Hide bearer token form',
  oauthHint:
    'OAuth login issues an HttpOnly browser session cookie bound to this daemon origin.',
  oauthErrorAccessDenied: 'OAuth sign-in was cancelled or denied.',
  oauthErrorInvalidState:
    'OAuth sign-in expired or could not be verified. Try signing in again.',
  oauthErrorNotAuthorized:
    'Your account is not in this daemon’s OAuth allowlist.',
  oauthErrorProviderError:
    'OAuth sign-in failed while contacting the identity provider. Try again.',
  oauthErrorSessionUnavailable:
    'OAuth session could not be created. Try signing in again.',
};
const JA_COPY: AuthCopy = {
  pairingFailed:
    'ペアリングに失敗したか、QR コードの有効期限が切れました。新しい QR コードをスキャンするか、デーモントークンを入力してください。',
  heading: 'Qwen Code に接続',
  connecting: '接続中…',
  starting: 'デーモンを起動中…',
  unreachable: 'デーモンに接続できません。再試行中…',
  remoteOriginDenied: (origin) =>
    `対象のデーモンがこのページのオリジンを拒否しました: ${origin} (CORS)。対象の Daemon で“設定 → 接続”を開き、ブロックされたページオリジンの項目で“許可”をクリックしてください（または“詳細な接続設定 → 追加のページオリジン”に追加）。その後、再試行してください。`,
  remoteCrossOriginBlocked: (origin) =>
    `対象のデーモンには到達できますが、クロスオリジンリクエストがブロックされました（CORS/プリフライト）。通常、これは対象のデーモンがこのページのオリジンを許可していないことを意味します ${origin}、または接続先が古いバージョンです。接続先のデーモンで“設定 → 接続”を開き、このオリジンを許可してください。すでに許可されているのに失敗する場合は、接続先のデーモンをアップグレードしてください。`,
  remoteNetworkOrCert:
    '接続できません: ネットワークに到達できないか、対象の証明書がこのブラウザーで信頼されていません。新しいタブで対象のアドレスを開いて証明書の確認プロンプトを確認し、ネットワークを点検してから再試行してください。',
  remoteAllowedProbeFailed:
    '対象のデーモンには到達でき、このページのオリジンも許可されていますが、接続の確認に失敗しました。プロキシ設定または対象デーモンのバージョンを確認して、再試行してください。',
  openTargetAddress: 'ターゲットを新しいタブで開く',
  openTargetConnections: 'ターゲットの接続設定を開く',
  notReady: 'デーモンの準備ができていません。再試行中…',
  startFailed: 'デーモンの起動に失敗しました。',
  invalidToken:
    'トークンが無効か期限切れです。サーバーのリモート接続設定または起動時の出力から現在のトークンをコピーしてください。',
  enterToken:
    'サーバーのリモート接続設定または起動時の出力に表示されるベアラートークンを入力してください。',
  policyBlocked:
    'サーバーまたはプロキシがリクエストを拒否しました (HTTP 403)。アクセスルール、Host ポリシー、リモート接続設定で許可されているページオリジンを確認してください。',
  invalidAddress:
    'デーモンのアドレスが不正です。HTTP または HTTPS のオリジンを入力してください。',
  mixedContent:
    'このHTTPSページはリモートのHTTPデーモンに接続できません。リモートサービスにはHTTPSアドレスを使用してください。',
  addressChanged:
    '接続は一時停止中です。入力したアドレスを使用するには「接続」を選択してください。',
  confirmTarget:
    'このページは、このブラウザがこれまで接続したことのないデーモンを指しています。信頼できる場合のみ接続してください。',
  remoteHint:
    'トークンは上記のアドレスに送信されます。そのデーモンが発行したトークンのみを入力してください。',
  switchUnavailable:
    'ブラウザのストレージが利用できないため、トークンをそのデーモンに引き継げませんでした。',
  addressLabel: 'デーモンのアドレス',
  tokenLabel: 'Bearer トークン (任意)',
  connect: '接続',
  local: 'ローカルワークスペースに戻る',
  remoteAddCancel: 'ワークスペースの追加をキャンセル',
  connectionAddCancel: '接続の追加をキャンセル',
  retry: '再試行',
  hint: 'このトークンはデーモンへの完全なアクセスを許可します。デーモンのターミナルまたはその QR コードから開いたページでのみ入力してください。',
  oauthSignInPrompt:
    '続行するには、設定済みの OAuth プロバイダーでサインインしてください。',
  oauthSignInWith: (label) => `サインイン方法: ${label}`,
  oauthUseBearer: '代わりにベアラートークンを使用',
  oauthHideBearer: 'ベアラートークン入力フォームを非表示',
  oauthHint:
    'OAuth ログインでは、このデーモンのオリジンに紐づく HttpOnly のブラウザーセッション Cookie を発行します。',
  oauthErrorAccessDenied: 'OAuth サインインがキャンセルまたは拒否されました。',
  oauthErrorInvalidState:
    'OAuth サインインの有効期限が切れたか、検証できませんでした。もう一度サインインしてください。',
  oauthErrorNotAuthorized:
    'お使いのアカウントはこのデーモンの OAuth 許可リストに含まれていません。',
  oauthErrorProviderError:
    'ID プロバイダーへの接続中に OAuth サインインが失敗しました。もう一度お試しください。',
  oauthErrorSessionUnavailable:
    'OAuth セッションを作成できませんでした。もう一度サインインしてください。',
};

const COPY: Record<WebShellLanguage, AuthCopy> = {
  en: EN_COPY,
  'zh-TW': {
    pairingFailed:
      '配對失敗或二維碼已過期。請掃描新的二維碼，或輸入 daemon 令牌。',
    heading: '連線到 Qwen Code',
    connecting: '正在連線…',
    starting: '守護程序正在啟動…',
    unreachable: '無法訪問守護程序，正在重試…',
    remoteOriginDenied: (origin) =>
      `目標 daemon 拒絕了目前頁面來源：${origin}（CORS）。請開啟目標 daemon 的「設定 → 連線」，在被拒絕的頁面來源中點擊「允許」（或在「高階連線設定 → 額外頁面來源」加入這一行）後重試。`,
    remoteCrossOriginBlocked: (origin) =>
      `目標 daemon 可抵達，但跨來源請求被拒（CORS/預檢）。通常是目標 daemon 未允許目前頁面來源 ${origin}，或目標版本較舊。請開啟目標「設定 → 連線」允許該來源；若已允許仍失敗，請升級目標 daemon。`,
    remoteNetworkOrCert:
      '無法建立連線：網路不可達，或目標憑證不被本瀏覽器信任。可在新分頁開啟目標位址確認憑證提示，並檢查網路後重試。',
    remoteAllowedProbeFailed:
      '目標 daemon 可抵達且頁面來源已被允許，但連線探測未通過。請檢查代理設定或目標 daemon 版本後重試。',
    openTargetAddress: '在新分頁開啟目標位址',
    openTargetConnections: '開啟目標連線設定',
    notReady: '守護程序尚未就緒，正在重試…',
    startFailed: '守護程序啟動失敗。',
    invalidToken:
      '令牌無效或已過期，請從伺服器遠端連線設定或啟動輸出複製當前 token。',
    enterToken: '請輸入伺服器遠端連線設定或啟動輸出中的 bearer token。',
    policyBlocked:
      '服務或代理拒絕了請求（HTTP 403），請檢查訪問規則、Host 策略，以及遠端連線設定是否允許當前頁面來源。',
    invalidAddress: 'Daemon 地址無效。請輸入 HTTP 或 HTTPS origin。',
    mixedContent:
      '當前 HTTPS 頁面無法連線遠端 HTTP 服務，請使用遠端服務的 HTTPS 地址。',
    addressChanged: '連線已暫停。點選“連線”以使用填寫的地址。',
    confirmTarget:
      '此頁面指向一個本瀏覽器從未連線過的守護程序。僅在你信任它時再連線。',
    remoteHint: '令牌會傳送到上方顯示的地址。請只輸入該守護程序簽發的令牌。',
    switchUnavailable: '瀏覽器儲存不可用，因此無法把 token 帶到該 daemon。',
    addressLabel: 'Daemon 地址',
    tokenLabel: 'Bearer token（可選）',
    connect: '連線',
    local: '返回本地工作區',
    remoteAddCancel: '取消新增工作區',
    connectionAddCancel: '取消新增連線',
    retry: '重試',
    hint: '該令牌擁有守護程序的完整訪問權限。請僅在從守護程序終端或其二維碼開啟的頁面中輸入。',
    oauthSignInPrompt: '請使用已設定的 OAuth 身分提供者登入以繼續。',
    oauthSignInWith: (label) => `使用 ${label} 登入`,
    oauthUseBearer: '改用 Bearer token 連線',
    oauthHideBearer: '收起 Bearer token 表單',
    oauthHint:
      'OAuth 登入會簽發綁定至此守護程序來源的 HttpOnly 瀏覽器會話 Cookie。',
    oauthErrorAccessDenied: 'OAuth 登入已取消或被拒絕。',
    oauthErrorInvalidState: 'OAuth 登入狀態已過期或驗證失敗，請重新登入。',
    oauthErrorNotAuthorized: '你的帳號不在此守護程序的 OAuth 允許名單中。',
    oauthErrorProviderError: '連線至身分提供者時發生 OAuth 錯誤，請重試。',
    oauthErrorSessionUnavailable: '無法建立 OAuth 會話，請重新登入。',
  },
  'zh-CN': {
    pairingFailed:
      '配对失败或二维码已过期。请扫描新的二维码，或输入 daemon 令牌。',
    heading: '连接到 Qwen Code',
    connecting: '正在连接…',
    starting: '守护进程正在启动…',
    unreachable: '无法访问守护进程，正在重试…',
    remoteOriginDenied: (origin) =>
      `目标 daemon 拒绝了当前页面来源：${origin}（CORS）。请打开目标 daemon 的「设置 → 连接」，在被拒绝的页面来源中点击「允许」（或在「高级连接设置 → 额外页面来源」加入这一行）后重试。`,
    remoteCrossOriginBlocked: (origin) =>
      `目标 daemon 可达，但跨源请求被拒（CORS/预检）。通常是目标 daemon 未允许当前页面来源 ${origin}，或目标版本较旧。请打开目标「设置 → 连接」允许该来源；若已允许仍失败，请升级目标 daemon。`,
    remoteNetworkOrCert:
      '无法建立连接：网络不可达，或目标证书不被本浏览器信任。可在新标签页打开目标地址确认证书提示，并检查网络后重试。',
    remoteAllowedProbeFailed:
      '目标 daemon 可达且页面来源已被允许，但连接探测未通过。请检查代理设置或目标 daemon 版本后重试。',
    openTargetAddress: '在新标签页打开目标地址',
    openTargetConnections: '打开目标连接设置',
    notReady: '守护进程尚未就绪，正在重试…',
    startFailed: '守护进程启动失败。',
    invalidToken:
      '令牌无效或已过期，请从服务器远程连接设置或启动输出复制当前 token。',
    enterToken: '请输入服务器远程连接设置或启动输出中的 bearer token。',
    policyBlocked:
      '服务或代理拒绝了请求（HTTP 403），请检查访问规则、Host 策略，以及远程连接设置是否允许当前页面来源。',
    invalidAddress: 'Daemon 地址无效。请输入 HTTP 或 HTTPS origin。',
    mixedContent:
      '当前 HTTPS 页面无法连接远端 HTTP 服务，请使用远端服务的 HTTPS 地址。',
    addressChanged: '连接已暂停。点击“连接”以使用填写的地址。',
    confirmTarget:
      '此页面指向一个本浏览器从未连接过的守护进程。仅在你信任它时再连接。',
    remoteHint: '令牌会发送到上方显示的地址。请只输入该守护进程签发的令牌。',
    switchUnavailable: '浏览器存储不可用，因此无法把 token 带到该 daemon。',
    addressLabel: 'Daemon 地址',
    tokenLabel: 'Bearer token（可选）',
    connect: '连接',
    local: '返回本地工作区',
    remoteAddCancel: '取消添加工作区',
    connectionAddCancel: '取消添加连接',
    retry: '重试',
    hint: '该令牌拥有守护进程的完整访问权限。请仅在从守护进程终端或其二维码打开的页面中输入。',
    oauthSignInPrompt: '请使用已配置的 OAuth 身份提供商登录以继续。',
    oauthSignInWith: (label) => `使用 ${label} 登录`,
    oauthUseBearer: '改用 Bearer token 连接',
    oauthHideBearer: '收起 Bearer token 表单',
    oauthHint:
      'OAuth 登录会签发绑定到当前守护进程来源的 HttpOnly 浏览器会话 Cookie。',
    oauthErrorAccessDenied: 'OAuth 登录已取消或被拒绝。',
    oauthErrorInvalidState: 'OAuth 登录状态已过期或校验失败，请重新登录。',
    oauthErrorNotAuthorized: '你的账号不在当前守护进程的 OAuth 白名单中。',
    oauthErrorProviderError: '联系身份提供商时发生 OAuth 错误，请重试。',
    oauthErrorSessionUnavailable: '无法创建 OAuth 会话，请重新登录。',
  },
  ru: {
    pairingFailed:
      'Сопряжение не удалось или QR-код истёк. Отсканируйте новый QR-код или введите токен демона.',
    heading: 'Подключение к Qwen Code',
    connecting: 'Подключение…',
    starting: 'Демон запускается…',
    unreachable: 'Не удаётся связаться с демоном. Повторная попытка…',
    remoteOriginDenied: (origin) =>
      `Целевой демон отклонил источник этой страницы: ${origin} (CORS). Откройте «Настройки → Подключения» на целевом демоне и нажмите «Разрешить» в списке заблокированных источников (или добавьте его в разделе «Расширенные настройки подключения → Дополнительные источники страниц»), затем повторите попытку.`,
    remoteCrossOriginBlocked: (origin) =>
      `Целевой демон доступен, но кросс-доменный запрос заблокирован (CORS/предварительный запрос). Обычно это означает, что целевой демон не разрешает источник этой страницы ${origin} или работает более старая версия. Откройте «Настройки → Подключения» на целевом демоне и разрешите этот источник; если он уже разрешён и ошибка сохраняется, обновите целевой демон.`,
    remoteNetworkOrCert:
      'Не удалось подключиться: сеть недоступна или браузер не доверяет сертификату целевого демона. Откройте целевой адрес в новой вкладке, чтобы проверить предупреждение о сертификате, проверьте сеть и повторите попытку.',
    remoteAllowedProbeFailed:
      'Целевой демон доступен, а источник страницы разрешён, но проверка подключения не прошла. Проверьте настройки прокси или версию целевого демона и повторите попытку.',
    openTargetAddress: 'Открыть целевой адрес в новой вкладке',
    openTargetConnections: 'Открыть настройки подключений цели',
    notReady: 'Демон ещё не готов. Повторная попытка…',
    startFailed: 'Демону не удалось запуститься.',
    invalidToken:
      'Недействительный или истёкший токен. Скопируйте текущий токен из настроек удалённого подключения сервера или из вывода при запуске.',
    enterToken:
      'Введите bearer-токен из настроек удалённого подключения сервера или из вывода при запуске.',
    policyBlocked:
      'Сервер или прокси отклонил запрос (HTTP 403). Проверьте правила доступа, политику Host и разрешённые источники страниц в настройках удалённого подключения.',
    invalidAddress:
      'Недействительный адрес демона. Введите origin HTTP или HTTPS.',
    mixedContent:
      'Эта страница HTTPS не может подключиться к удалённому HTTP-демону. Используйте HTTPS-адрес удалённого сервиса.',
    addressChanged:
      'Подключение приостановлено. Нажмите «Подключить», чтобы использовать введённый адрес.',
    confirmTarget:
      'Эта страница указывает на демон, к которому этот браузер ещё не подключался. Подключайтесь, только если вы ему доверяете.',
    remoteHint:
      'Токен отправляется на адрес, указанный выше. Вводите только токен, выданный этим демоном.',
    switchUnavailable:
      'Хранилище браузера недоступно, поэтому токен не удалось перенести к этому демону.',
    addressLabel: 'Адрес демона',
    tokenLabel: 'Bearer-токен (необязательно)',
    connect: 'Подключить',
    local: 'Вернуться к локальным рабочим областям',
    remoteAddCancel: 'Отменить добавление рабочей области',
    connectionAddCancel: 'Отменить добавление подключения',
    retry: 'Повторить',
    hint: 'Этот токен даёт полный доступ к демону. Вводите его только на странице, которую вы открыли из терминала демона или по его QR-коду.',
    oauthSignInPrompt:
      'Войдите через настроенного провайдера OAuth, чтобы продолжить.',
    oauthSignInWith: (label) => `Войти через ${label}`,
    oauthUseBearer: 'Использовать bearer-токен',
    oauthHideBearer: 'Скрыть форму bearer-токена',
    oauthHint:
      'Вход через OAuth выдаёт HttpOnly cookie сессии браузера, привязанный к источнику этого демона.',
    oauthErrorAccessDenied: 'Вход через OAuth отменён или отклонён.',
    oauthErrorInvalidState:
      'Состояние входа OAuth истекло или не прошло проверку. Попробуйте войти снова.',
    oauthErrorNotAuthorized:
      'Ваша учётная запись отсутствует в списке разрешённых OAuth для этого демона.',
    oauthErrorProviderError:
      'Ошибка OAuth при обращении к провайдеру учётных записей. Повторите попытку.',
    oauthErrorSessionUnavailable:
      'Не удалось создать OAuth-сессию. Попробуйте войти снова.',
  },
  ar: {
    pairingFailed:
      'فشل الاقتران أو انتهت صلاحية رمز QR. امسح رمز QR جديداً، أو أدخل رمز الخادم الخفي.',
    heading: 'الاتصال بـ Qwen Code',
    connecting: 'جارٍ الاتصال…',
    starting: 'الخادم الخفي قيد التشغيل…',
    unreachable: 'تعذر الوصول إلى الخادم الخفي. جارٍ إعادة المحاولة…',
    remoteOriginDenied: (origin) =>
      `رفض الخادم الخفي الهدف أصل هذه الصفحة: ${origin} (CORS). افتح «الإعدادات → الاتصالات» على الخادم الخفي الهدف واضغط «سماح» ضمن مصادر الصفحات المحظورة (أو أضفه ضمن «إعدادات الاتصال المتقدمة → أصول صفحات إضافية»)، ثم أعد المحاولة.`,
    remoteCrossOriginBlocked: (origin) =>
      `الخادم الخفي الهدف متاح، لكن الطلب عبر المصادر مرفوض (CORS/الطلب التمهيدي). يعني ذلك عادةً أن الخادم الخفي الهدف لا يسمح بأصل هذه الصفحة ${origin}، أو أن إصداره أقدم. افتح «الإعدادات → الاتصالات» على الهدف واسمح بهذا الأصل؛ إذا كان مسموحاً به بالفعل وما زال يفشل، فحدّث الخادم الخفي الهدف.`,
    remoteNetworkOrCert:
      'تعذر الاتصال: الشبكة غير متاحة، أو شهادة الهدف غير موثوقة في هذا المتصفح. افتح عنوان الهدف في علامة تبويب جديدة لتأكيد أي تحذير للشهادة، وتحقق من الشبكة ثم أعد المحاولة.',
    remoteAllowedProbeFailed:
      'الخادم الخفي الهدف متاح وأصل الصفحة مسموح به، لكن فحص الاتصال لم ينجح. تحقق من إعدادات الوكيل أو إصدار الخادم الخفي الهدف ثم أعد المحاولة.',
    openTargetAddress: 'فتح عنوان الهدف في علامة تبويب جديدة',
    openTargetConnections: 'فتح إعدادات الاتصال للهدف',
    notReady: 'الخادم الخفي غير جاهز بعد. جارٍ إعادة المحاولة…',
    startFailed: 'فشل بدء تشغيل الخادم الخفي.',
    invalidToken:
      'الرمز غير صالح أو منتهي الصلاحية. انسخ الرمز الحالي من إعدادات الاتصال البعيد للخادم أو مخرجات البدء.',
    enterToken:
      'أدخل bearer token من إعدادات الاتصال البعيد للخادم أو مخرجات البدء.',
    policyBlocked:
      'رفض الخادم أو الوكيل الطلب (HTTP 403). تحقق من قواعد الوصول وسياسة Host وأصول الصفحات المسموح بها في إعدادات الاتصال البعيد.',
    invalidAddress: 'عنوان الخادم الخفي غير صالح. أدخل أصل HTTP أو HTTPS.',
    mixedContent:
      'لا يمكن لهذه الصفحة الآمنة HTTPS الاتصال بخادم خفي بعيد عبر HTTP. استخدم عنوان HTTPS للخدمة البعيدة.',
    addressChanged:
      'تم إيقاف الاتصال مؤقتاً. اختر اتصال لاستخدام العنوان المُدخل.',
    confirmTarget:
      'تشير هذه الصفحة إلى خادم خفي لم يتصل به هذا المتصفح من قبل. اتصل فقط إذا كنت تثق به.',
    remoteHint:
      'يُرسل الرمز إلى العنوان المعروض أعلاه. أدخل فقط رمزاً صادراً عن ذلك الخادم الخفي.',
    switchUnavailable:
      'تخزين المتصفح غير متاح، لذا تعذر نقل الرمز إلى ذلك الخادم الخفي.',
    addressLabel: 'عنوان الخادم الخفي',
    tokenLabel: 'Bearer token (اختياري)',
    connect: 'اتصال',
    local: 'العودة إلى مساحات العمل المحلية',
    remoteAddCancel: 'إلغاء إضافة مساحة العمل',
    connectionAddCancel: 'إلغاء إضافة الاتصال',
    retry: 'إعادة المحاولة',
    hint: 'يمنح هذا الرمز صلاحية الوصول الكاملة للخادم الخفي. أدخله فقط في صفحة فتحتها من طرفية الخادم الخفي أو رمز QR الخاص به.',
    oauthSignInPrompt: 'سجّل الدخول عبر مزوّد OAuth مُعدّ للمتابعة.',
    oauthSignInWith: (label) => `تسجيل الدخول عبر ${label}`,
    oauthUseBearer: 'استخدام bearer token بدلاً من ذلك',
    oauthHideBearer: 'إخفاء نموذج bearer token',
    oauthHint:
      'يصدر تسجيل الدخول عبر OAuth ملف تعريف ارتباط HttpOnly لجلسة المتصفح مرتبطاً بأصل هذا الخادم الخفي.',
    oauthErrorAccessDenied: 'تم إلغاء تسجيل الدخول عبر OAuth أو رفضه.',
    oauthErrorInvalidState:
      'انتهت صلاحية حالة تسجيل الدخول عبر OAuth أو تعذر التحقق منها. حاول مجدداً.',
    oauthErrorNotAuthorized:
      'حسابك غير مدرج في قائمة السماح الخاصة بـ OAuth لهذا الخادم الخفي.',
    oauthErrorProviderError:
      'فشل تسجيل الدخول عبر OAuth أثناء الاتصال بمزوّد الهوية. حاول مجدداً.',
    oauthErrorSessionUnavailable:
      'تعذر إنشاء جلسة OAuth. حاول تسجيل الدخول مجدداً.',
  },
  ja: JA_COPY,
};

function isOriginBlockFailure(failure: RemoteConnectionFailure): boolean {
  return failure === 'origin-denied' || failure === 'cross-origin-blocked';
}

function targetActionUrl(
  baseUrl: string,
  failure: RemoteConnectionFailure,
): string {
  if (!isOriginBlockFailure(failure)) return baseUrl;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return baseUrl;
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = `${basePath}/settings`;
    url.search = '?category=Connections';
    url.hash = '';
    return url.toString();
  } catch {
    return baseUrl;
  }
}

function remoteFailureMessage(
  copy: AuthCopy,
  failure: RemoteConnectionFailure,
  origin: string,
): string {
  switch (failure) {
    case 'origin-denied':
      return copy.remoteOriginDenied(origin);
    case 'cross-origin-blocked':
      return copy.remoteCrossOriginBlocked(origin);
    case 'network-or-cert':
      return copy.remoteNetworkOrCert;
    case 'allowed-probe-failed':
      return copy.remoteAllowedProbeFailed;
  }
}

function nextRemoteFailureRetry(
  failure: RemoteConnectionFailure,
  step: number,
): { delayMs: number; step: number } {
  switch (failure) {
    case 'origin-denied':
    case 'cross-origin-blocked':
      return { delayMs: REMOTE_CONFIG_RETRY_DELAY_MS, step };
    case 'network-or-cert':
    case 'allowed-probe-failed': {
      const index = Math.min(step, REMOTE_BACKOFF_DELAYS_MS.length - 1);
      return {
        delayMs: REMOTE_BACKOFF_DELAYS_MS[index],
        step: Math.min(index + 1, REMOTE_BACKOFF_DELAYS_MS.length - 1),
      };
    }
  }
}

type HelpContext =
  | { kind: 'remote-failure'; failure: RemoteConnectionFailure }
  | { kind: 'policy-blocked' }
  | { kind: 'mixed-content' };

function consumeOAuthErrorFromUrl(): string | undefined {
  try {
    const url = new URL(window.location.href);
    const code = url.searchParams.get('oauth_error');
    if (!code) return undefined;
    url.searchParams.delete('oauth_error');
    window.history.replaceState(window.history.state, '', url);
    return code;
  } catch {
    return undefined;
  }
}

type AuthStatus =
  | { failure: RemoteConnectionFailure }
  | { detail: string }
  | {
      [K in keyof AuthCopy]: AuthCopy[K] extends string ? K : never;
    }[keyof AuthCopy];

function resolveOAuthErrorKey(code: string): AuthStatus {
  switch (code) {
    case 'access_denied':
      return 'oauthErrorAccessDenied';
    case 'invalid_state':
      return 'oauthErrorInvalidState';
    case 'not_authorized':
      return 'oauthErrorNotAuthorized';
    case 'session_unavailable':
      return 'oauthErrorSessionUnavailable';
    default:
      return 'oauthErrorProviderError';
  }
}

function statusMessage(copy: AuthCopy, status: AuthStatus): string {
  if (typeof status === 'string') return copy[status];
  if ('detail' in status) return `${copy.startFailed} ${status.detail}`;
  return remoteFailureMessage(copy, status.failure, window.location.origin);
}

function buildOAuthLoginUrl(baseUrl: string, providerId: string): string {
  const href = typeof window === 'undefined' ? '' : window.location.href;
  return buildOAuthLoginUrlForHref(baseUrl, providerId, href);
}

/** `Retry-After` in milliseconds (delta-seconds or HTTP-date), or undefined. */
function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  if (!raw) return undefined;
  const seconds = Number.parseInt(raw, 10);
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.min(Math.max(seconds, 1) * 1000, MAX_RETRY_DELAY_MS);
  const date = Date.parse(raw);
  if (!Number.isFinite(date)) return undefined;
  return Math.min(Math.max(date - Date.now(), 1000), MAX_RETRY_DELAY_MS);
}

export function StandaloneAuth({
  baseUrl,
  initialToken,
  initialAddress = baseUrl,
  language = 'en',
  onLanguageChange,
  theme = WebShellThemeId.Dark,
  appearance,
  invalidTarget = false,
  unconfirmedTarget = false,
  pairingFailed = false,
  onChangeTarget = navigateToDaemon,
  onStartOAuth = (loginUrl) => {
    window.location.assign(loginUrl);
  },
  children,
}: {
  baseUrl: string;
  initialToken?: string;
  initialAddress?: string;
  /** Selects the gate copy. Defaults to English when omitted. */
  language?: WebShellLanguage;
  onLanguageChange?: (language: WebShellLanguage) => void;
  /** Selects the theme palette the app root will apply after mount. */
  theme?: WebShellTheme;
  appearance?: Appearance;
  invalidTarget?: boolean;
  /** The daemon came from a link to an origin this browser has not used. */
  unconfirmedTarget?: boolean;
  pairingFailed?: boolean;
  onChangeTarget?: (
    daemonOrigin: string,
    token?: string,
    options?: {
      continueFlow?: 'workspace' | 'connection';
    },
  ) => boolean | void;
  onStartOAuth?: (loginUrl: string) => void;
  children: (token: string | undefined) => ReactNode;
}) {
  const copy = COPY[language] ?? COPY.en;
  const remoteWorkspaceAddActive = isRemoteWorkspaceAddActive();
  const remoteConnectionAddActive = isRemoteConnectionAddActive();
  const hosts = useWorkspaceHosts();
  const [address, setAddress] = useState(initialAddress);
  const [token, setToken] = useState(initialToken ?? '');
  const [accepted, setAccepted] = useState<{ token?: string }>();
  const [oauthErrorCode] = useState<string | undefined>(() =>
    baseUrl === window.location.origin ? consumeOAuthErrorFromUrl() : undefined,
  );
  const [oauthConfig, setOauthConfig] = useState<PublicOAuthConfig>();
  const [showBearerOverride, setShowBearerOverride] = useState(false);
  // Nothing is sent to an unconfirmed target until the user presses Connect.
  const [confirming, setConfirming] = useState(
    unconfirmedTarget && !invalidTarget,
  );
  // A failed pairing exchange parks the gate on the rescan copy only when
  // there is no credential left to try; with one (a stored device token) the
  // boot probe still runs, and the rescan copy surfaces if the daemon rejects
  // it. Session storage outlives a daemon restart, so "a credential exists"
  // is not "a credential worked".
  const awaitingPairing = pairingFailed && !initialToken;
  const awaitingOAuthRetry = Boolean(oauthErrorCode) && !initialToken;
  const [status, setStatus] = useState<AuthStatus>(
    invalidTarget
      ? 'invalidAddress'
      : confirming
        ? 'confirmTarget'
        : awaitingOAuthRetry && oauthErrorCode
          ? resolveOAuthErrorKey(oauthErrorCode)
          : awaitingPairing
            ? 'pairingFailed'
            : 'connecting',
  );
  const [busy, setBusy] = useState(
    !awaitingPairing && !awaitingOAuthRetry && !invalidTarget && !confirming,
  );
  const [helpContext, setHelpContext] = useState<HelpContext | null>(null);
  // Focus the token field only when entering a token is the pending step: an
  // invalid or unconfirmed target asks for the address (or a trust decision)
  // first, and the token input's later autoFocus would otherwise win focus.
  const [needsToken, setNeedsToken] = useState(
    awaitingPairing && !invalidTarget && !confirming,
  );
  const oauthConfigRequestedRef = useRef(false);
  const oauthConfigAbortRef = useRef<AbortController | null>(null);

  const loadOAuthConfig = useCallback(
    async (updateIdleStatus: boolean) => {
      if (
        oauthConfigRequestedRef.current ||
        invalidTarget ||
        confirming ||
        baseUrl !== window.location.origin
      ) {
        return;
      }
      oauthConfigRequestedRef.current = true;
      const controller = new AbortController();
      oauthConfigAbortRef.current = controller;
      try {
        const res = await createDaemonRestRequest(
          baseUrl,
          undefined,
          undefined,
          true,
        )('/auth/oauth/config', {
          method: 'GET',
          signal: controller.signal,
        });
        if (!res.ok) {
          if (res.status === 429 || res.status >= 500) {
            oauthConfigRequestedRef.current = false;
          }
          return;
        }
        const body = (await res.json()) as Partial<PublicOAuthConfig>;
        if (body.enabled !== true) return;
        const providers = parsePublicOAuthProviders(body.providers);
        if (providers.length === 0) return;
        setOauthConfig({
          enabled: true,
          allowBearer: body.allowBearer !== false,
          providers,
        });
        if (updateIdleStatus) {
          setStatus((current) =>
            current === 'enterToken' ? 'oauthSignInPrompt' : current,
          );
        }
      } catch {
        // Older or non-OAuth daemons do not expose /auth/oauth/config; allow
        // retrying on a subsequent 401 after transient startup failures.
        oauthConfigRequestedRef.current = false;
      }
    },
    [baseUrl, confirming, invalidTarget],
  );
  // Every probe — the first one, a manual retry, and each auto-retry — is one
  // bump of this counter, so exactly one effect run owns the in-flight request
  // and aborts its predecessor on cleanup.
  const [attempt, setAttempt] = useState(0);
  const candidateRef = useRef(initialToken ?? '');
  // Distinguish an operator-initiated probe from an automatic retry: only
  // the operator's probe may reset the button and the live region. Every
  // cold-start cycle otherwise flips a possibly-focused control and
  // re-announces two strings once per retry for the whole window.
  const operatorProbeRef = useRef(true);
  // Remember the credential the gate started with so a 401 against it can be
  // told apart from a 401 against something the operator just typed.
  const initialCandidateRef = useRef(initialToken ?? '');
  const controllerRef = useRef<AbortController | null>(null);
  const diagnosisControllerRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remoteFailureStepRef = useRef(0);
  const remoteFailureCacheRef = useRef<{
    failure: RemoteConnectionFailure;
  } | null>(null);
  const retryBaseUrlRef = useRef(baseUrl);

  // Stop the probe loop synchronously. Clearing the controller alone is not
  // enough: `retryIn`'s ownership check runs only when a response lands, so an
  // already-armed timer would still bump `attempt` and relaunch the probe
  // through the effect.
  const retireProbe = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    diagnosisControllerRef.current?.abort();
    diagnosisControllerRef.current = null;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const connect = useCallback(
    async (candidate: string) => {
      if (retryBaseUrlRef.current !== baseUrl) {
        retryBaseUrlRef.current = baseUrl;
        remoteFailureStepRef.current = 0;
        remoteFailureCacheRef.current = null;
      }
      if (isDaemonMixedContent(baseUrl)) {
        setBusy(false);
        setNeedsToken(false);
        setHelpContext({ kind: 'mixed-content' });
        setStatus('mixedContent');
        return;
      }
      const operatorProbe = operatorProbeRef.current;
      const controller = new AbortController();
      controllerRef.current = controller;
      if (operatorProbe) {
        operatorProbeRef.current = false;
        remoteFailureStepRef.current = 0;
        setBusy(true);
        // Reset the live region too: keeping the previous outcome (e.g.
        // "Invalid or expired token…") on screen for the whole in-flight
        // probe leaves a screen-reader user without any announcement that
        // the submit landed. retryIn overwrites this once the outcome is
        // known. The automatic retry leaves both alone, so the transient
        // copy and an enabled button survive the whole cold start.
        setStatus('connecting');
        setHelpContext(null);
      }
      const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      // Transient failures re-probe on their own and leave the button enabled,
      // so a manual retry can always jump the queue.
      const retryIn = (delayMs: number, message: AuthStatus): void => {
        if (controllerRef.current !== controller) return;
        setBusy(false);
        setStatus(message);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setAttempt((n) => n + 1), delayMs);
      };
      try {
        const response = await createDaemonRestRequest(
          baseUrl,
          candidate,
          undefined,
          true,
        )('/capabilities', {
          headers: candidate ? { Authorization: `Bearer ${candidate}` } : {},
          signal: controller.signal,
        });
        if (controllerRef.current !== controller) return;
        if (response.ok) {
          persistDaemonToken(candidate, baseUrl);
          confirmDaemonTarget(baseUrl);
          if (
            remoteConnectionAddActive &&
            completeRemoteConnectionAdd(baseUrl)
          ) {
            return;
          }
          setAccepted({ token: candidate || undefined });
        } else if (response.status === 401) {
          setBusy(false);
          setNeedsToken(true);
          setHelpContext(null);
          void loadOAuthConfig(!candidate && !pairingFailed);
          // A rejected stored/fragment credential must not stay pre-filled in
          // the masked input or persisted in sessionStorage: recovery replaces
          // the value, not appends to it, and an OAuth callback reload must not
          // keep sending the stale bearer ahead of the new session cookie.
          // Only that credential is dropped. The field stays editable while an
          // automatic retry is outstanding, so a value typed during that window
          // is not what this 401 rejected and must survive it.
          if (candidate && candidate === initialCandidateRef.current) {
            persistDaemonToken('', baseUrl);
            setToken((current) => (current === candidate ? '' : current));
          }
          // A boot credential rejected after a failed pairing exchange points
          // at the rescan recovery, not the terminal-token copy a phone user
          // cannot act on; a rejected hand-typed token keeps the token copy.
          // An empty submit on the rescan screen keeps the rescan copy too:
          // "enter the daemon token" would drop the one instruction the phone
          // user can act on, and no later state change would restore it.
          setStatus(
            candidate
              ? pairingFailed && candidate === initialCandidateRef.current
                ? 'pairingFailed'
                : 'invalidToken'
              : pairingFailed
                ? 'pairingFailed'
                : 'enterToken',
          );
        } else if (response.status === 403) {
          const body: unknown = await response.json().catch(() => undefined);
          if (controllerRef.current !== controller) return;
          if (isCorsOriginDenied(body)) {
            const retry = nextRemoteFailureRetry(
              'origin-denied',
              remoteFailureStepRef.current,
            );
            remoteFailureStepRef.current = retry.step;
            remoteFailureCacheRef.current = { failure: 'origin-denied' };
            setNeedsToken(false);
            setHelpContext({
              kind: 'remote-failure',
              failure: 'origin-denied',
            });
            retryIn(retry.delayMs, { failure: 'origin-denied' });
          } else {
            setBusy(false);
            setNeedsToken(false);
            setHelpContext({ kind: 'policy-blocked' });
            setStatus('policyBlocked');
          }
        } else {
          // The daemon discriminates permanent startup failure by body.code,
          // not by the absence of Retry-After: front proxies and the rate
          // limiter also emit bare 503/429, which are transient here.
          const body: unknown = await response.json().catch(() => undefined);
          if (controllerRef.current !== controller) return;
          setHelpContext(null);
          const code =
            typeof body === 'object' && body !== null
              ? (body as { code?: unknown }).code
              : undefined;
          if (code === 'daemon_runtime_failed') {
            const detail =
              typeof (body as { error?: unknown }).error === 'string'
                ? (body as { error: string }).error
                : undefined;
            setBusy(false);
            setStatus(detail ? { detail } : 'startFailed');
          } else {
            const retryAfter = retryAfterMs(response);
            retryIn(
              retryAfter ?? RETRY_DELAY_MS,
              response.status === 503 ? 'starting' : 'notReady',
            );
          }
        }
      } catch {
        clearTimeout(timeout);
        // Network error, or our own timeout abort. An abort from a manual
        // retry or from unmount has already lost ownership.
        if (controllerRef.current !== controller) return;
        if (baseUrl === window.location.origin) {
          setHelpContext(null);
          retryIn(RETRY_DELAY_MS, 'unreachable');
          return;
        }
        let failure: RemoteConnectionFailure;
        const cachedFailure = remoteFailureCacheRef.current?.failure;
        if (!operatorProbe && cachedFailure) {
          failure = cachedFailure;
        } else {
          const diagnosisController = new AbortController();
          diagnosisControllerRef.current = diagnosisController;
          try {
            failure = await diagnoseRemoteConnection(
              baseUrl,
              diagnosisController.signal,
            );
          } catch {
            return;
          } finally {
            if (diagnosisControllerRef.current === diagnosisController) {
              diagnosisControllerRef.current = null;
            }
          }
          if (controllerRef.current !== controller) return;
          remoteFailureCacheRef.current = { failure };
        }
        if (controllerRef.current !== controller) return;
        const retry = nextRemoteFailureRetry(
          failure,
          remoteFailureStepRef.current,
        );
        remoteFailureStepRef.current = retry.step;
        setHelpContext({ kind: 'remote-failure', failure });
        retryIn(retry.delayMs, { failure });
      } finally {
        clearTimeout(timeout);
      }
    },
    [baseUrl, loadOAuthConfig, pairingFailed, remoteConnectionAddActive],
  );

  useEffect(() => {
    if (awaitingOAuthRetry) {
      void loadOAuthConfig(false);
    }
    return () => {
      oauthConfigAbortRef.current?.abort();
    };
  }, [awaitingOAuthRetry, loadOAuthConfig]);

  useEffect(() => {
    if (
      invalidTarget ||
      confirming ||
      ((awaitingPairing || awaitingOAuthRetry) && attempt === 0)
    )
      return undefined;
    void connect(candidateRef.current);
    return retireProbe;
  }, [
    connect,
    attempt,
    invalidTarget,
    confirming,
    awaitingPairing,
    awaitingOAuthRetry,
    retireProbe,
  ]);

  if (accepted) return children(accepted.token);
  // A credential supplied at boot (the desktop `#token=` URL, `serve --open`,
  // or a per-tab stored token) almost always authenticates on the first
  // probe. Painting the credential form during that round trip flashes a login
  // screen at startup, so hold it back until the probe asks for input.
  const verifyingBootCredential =
    busy &&
    attempt === 0 &&
    !invalidTarget &&
    !confirming &&
    !awaitingPairing &&
    Boolean(initialToken);
  const presetId = resolvePreset(theme, appearance?.[theme]);
  const careMode = readCareMode();
  const gateStyle = editStyle(
    presetId,
    appearance?.overrides?.[presetId],
    careMode,
  );
  const languageSwitcher = onLanguageChange && (
    <LanguageSwitcher
      language={language}
      onChange={onLanguageChange}
      className="relative grid size-10 shrink-0 place-items-center"
    />
  );
  if (verifyingBootCredential) {
    return (
      <div
        data-web-shell-root
        data-web-shell-shadcn
        data-web-shell-gate
        data-web-shell-preset={presetId}
        data-web-shell-care-mode={careMode || undefined}
        data-web-shell-ui-font={appearance?.overrides?.[presetId]?.font}
        style={gateStyle}
        lang={language}
        dir={language === 'ar' ? 'rtl' : 'ltr'}
        className={`flex min-h-screen items-center justify-center bg-background p-6 text-foreground ${
          theme === WebShellThemeId.Light
            ? AppStyles.themeLight
            : `${AppStyles.themeDark} dark`
        }`}
      >
        <div
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Spinner aria-hidden="true" />
          <span>{copy.connecting}</span>
        </div>
        {languageSwitcher}
      </div>
    );
  }
  const normalizedAddress = getAllowedDaemonOrigin(address.trim());
  const changingTarget = invalidTarget || normalizedAddress !== baseUrl;
  const oauthEnabledOnSameOrigin = Boolean(
    oauthConfig?.enabled &&
      oauthConfig.providers.length > 0 &&
      !changingTarget &&
      normalizedAddress === window.location.origin,
  );
  const showCredentialsForm =
    !oauthEnabledOnSameOrigin ||
    (oauthConfig?.allowBearer !== false && showBearerOverride);
  return (
    <div
      // The generated Tailwind utilities and shadcn tokens are scoped to the
      // Web Shell root; the gate renders before App mounts, so it opts into
      // the same scope and theme palette the app root uses (App.tsx).
      data-web-shell-root
      data-web-shell-shadcn
      data-web-shell-gate
      data-web-shell-preset={presetId}
      data-web-shell-care-mode={careMode || undefined}
      data-web-shell-ui-font={appearance?.overrides?.[presetId]?.font}
      style={gateStyle}
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      className={`flex min-h-screen items-center justify-center bg-background p-6 text-foreground ${
        theme === WebShellThemeId.Light
          ? AppStyles.themeLight
          : `${AppStyles.themeDark} dark`
      }`}
    >
      <Card className="w-full max-w-md">
        <CardHeader className="items-center text-center">
          <div className="flex items-center justify-center gap-2">
            <CardTitle className="text-2xl">{copy.heading}</CardTitle>
            {languageSwitcher}
          </div>
          {normalizedAddress && (
            <CardDescription className="font-mono text-xs break-all" dir="ltr">
              {normalizedAddress}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <p
            role="status"
            className="text-center text-sm text-muted-foreground"
          >
            {statusMessage(copy, status)}
          </p>
          {oauthEnabledOnSameOrigin && oauthConfig && (
            <div className="flex flex-col gap-2.5">
              {oauthConfig.providers.map((provider) => (
                <Button
                  key={provider.id}
                  type="button"
                  size="lg"
                  className="h-11 w-full text-base"
                  onClick={() => {
                    retireProbe();
                    onStartOAuth(buildOAuthLoginUrl(baseUrl, provider.id));
                  }}
                >
                  {copy.oauthSignInWith(provider.label)}
                </Button>
              ))}
              {oauthConfig.allowBearer && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full text-xs text-muted-foreground"
                  onClick={() => setShowBearerOverride((open) => !open)}
                >
                  {showBearerOverride
                    ? copy.oauthHideBearer
                    : copy.oauthUseBearer}
                </Button>
              )}
            </div>
          )}
          {/* The address field is `type="url"`, so native constraint validation
              would block submit — and this handler's localized invalid-address
              copy — for the likeliest malformed input, a bare `IP:port`. The
              app-level check below is the stricter one: it also rejects
              non-http(s) schemes, credentials, paths, queries and hashes. */}
          {showCredentialsForm && (
            <form
              className="flex flex-col gap-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (!normalizedAddress) {
                  setBusy(false);
                  setHelpContext(null);
                  setStatus('invalidAddress');
                  return;
                }
                if (isDaemonMixedContent(normalizedAddress)) {
                  retireProbe();
                  setBusy(false);
                  setHelpContext({ kind: 'mixed-content' });
                  setStatus('mixedContent');
                  return;
                }
                if (changingTarget) {
                  const candidate =
                    token.trim() || getDaemonToken(normalizedAddress);
                  const switched = remoteWorkspaceAddActive
                    ? onChangeTarget(normalizedAddress, candidate, {
                        continueFlow: 'workspace',
                      })
                    : remoteConnectionAddActive
                      ? onChangeTarget(normalizedAddress, candidate, {
                          continueFlow: 'connection',
                        })
                      : onChangeTarget(normalizedAddress, candidate);
                  if (switched === false) {
                    setBusy(false);
                    setHelpContext(null);
                    setStatus('switchUnavailable');
                  }
                  return;
                }
                // Confirming an unfamiliar target starts its first probe.
                if (confirming) setConfirming(false);
                operatorProbeRef.current = true;
                candidateRef.current = token.trim();
                setAttempt((n) => n + 1);
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="daemon-address">{copy.addressLabel}</Label>
                <Input
                  id="daemon-address"
                  dir="ltr"
                  type="url"
                  inputMode="url"
                  autoComplete="url"
                  autoFocus={invalidTarget}
                  placeholder="https://daemon.example.com:4170"
                  className="h-11 font-mono"
                  value={address}
                  onChange={(event) => {
                    retireProbe();
                    setConfirming(true);
                    setBusy(false);
                    setHelpContext(null);
                    setStatus('addressChanged');
                    setAddress(event.target.value);
                    setToken('');
                  }}
                />
              </div>
              {/* No placeholder: it would repeat the label above and pick up the
                masked value's wide tracking. */}
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="daemon-bearer-token">{copy.tokenLabel}</Label>
                <Input
                  id="daemon-bearer-token"
                  dir="ltr"
                  type="password"
                  autoComplete="off"
                  autoFocus={needsToken}
                  className="h-11 font-mono text-base tracking-[0.18em]"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                />
              </div>
              <Button
                type="submit"
                size="lg"
                className="h-11 w-full text-base"
                disabled={busy && !changingTarget}
              >
                {changingTarget || confirming
                  ? copy.connect
                  : busy
                    ? copy.connecting
                    : needsToken
                      ? copy.connect
                      : copy.retry}
              </Button>
            </form>
          )}
          {helpContext?.kind === 'remote-failure' && (
            <div className="flex flex-wrap items-center gap-2">
              <CopyPageOriginButton language={language} />
              <Button variant="outline" size="sm" asChild>
                <a
                  href={targetActionUrl(baseUrl, helpContext.failure)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {isOriginBlockFailure(helpContext.failure)
                    ? copy.openTargetConnections
                    : copy.openTargetAddress}
                </a>
              </Button>
            </div>
          )}
          {normalizedAddress &&
            normalizedAddress !== window.location.origin && (
              <DaemonConnectionHelp
                language={language}
                expanded={helpContext !== null}
                failure={
                  helpContext?.kind === 'remote-failure'
                    ? helpContext.failure
                    : undefined
                }
              />
            )}
          {(remoteWorkspaceAddActive ||
            remoteConnectionAddActive ||
            invalidTarget ||
            baseUrl !== window.location.origin) && (
            <Button
              variant="outline"
              onClick={() => {
                // Retiring the target has to retire its probe loop first:
                // assigning a new URL does not stop the JS event loop, and the
                // document stays live until the navigation commits — long
                // enough, on a cold-starting local daemon, for a queued retry to
                // re-probe the daemon being left with its stored bearer token
                // and mount the app on it.
                retireProbe();
                setConfirming(true);
                if (remoteWorkspaceAddActive && leaveRemoteWorkspaceAdd()) {
                  return;
                }
                if (remoteConnectionAddActive && leaveRemoteConnectionAdd()) {
                  return;
                }
                onChangeTarget(window.location.origin);
              }}
            >
              {remoteWorkspaceAddActive
                ? copy.remoteAddCancel
                : remoteConnectionAddActive
                  ? copy.connectionAddCancel
                  : copy.local}
            </Button>
          )}
          {hosts
            .filter(
              (host) =>
                host.origin !== baseUrl &&
                host.origin !== window.location.origin,
            )
            .map((host) => (
              <Button
                key={host.origin}
                variant="outline"
                onClick={() => {
                  // See the local-return button: leaving a target must retire
                  // its probe loop before navigation is committed.
                  retireProbe();
                  openHostedWorkspace(host.origin);
                }}
              >
                {host.origin}
              </Button>
            ))}
        </CardContent>
        <CardFooter className="justify-center">
          <p className="text-center text-xs text-muted-foreground">
            {oauthEnabledOnSameOrigin && !showBearerOverride
              ? copy.oauthHint
              : copy.hint}
            {normalizedAddress &&
              normalizedAddress !== window.location.origin &&
              ` ${copy.remoteHint}`}
          </p>
        </CardFooter>
      </Card>
    </div>
  );
}
