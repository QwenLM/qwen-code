/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRightIcon, MonitorIcon } from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import {
  DESKTOP_RELAY_INSTALL_COMMAND,
  connectDesktopRelay,
  disconnectDesktopRelay,
  probeDesktopRelay,
  type DesktopRelayProbe,
} from '../desktop-relay/desktop-relay-client';
import { resolveLocalFilesWorkspaceRoute } from './LocalFilesControl';
import { isDesktopMacPlatform } from '../utils/platform';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { Spinner } from './ui/spinner';
import { cn } from '@/lib/utils';

export type DesktopRelayPhase =
  | 'unavailable'
  | 'needs-session'
  | 'checking'
  | 'permission-required'
  | 'missing'
  | 'unknown'
  | 'idle'
  | 'awaiting-approval'
  | 'connecting'
  | 'connected'
  | 'other-session'
  | 'failed';

export type DesktopRelayBlocker =
  | 'unsupported-platform'
  | 'insecure-context'
  | 'unsupported-daemon'
  | 'workspace-ineligible'
  | 'workspace-resolving';

const EN_COPY = {
  'desktopRelay.title': 'This computer',
  'desktopRelay.trigger': 'Use this computer',
  'desktopRelay.hint':
    'Lets this session run code on this computer and see and control its screen, for Computer Use. You approve each connection in a dialog on this computer.',
  'desktopRelay.connect': 'Connect this computer',
  'desktopRelay.disconnect': 'Disconnect',
  'desktopRelay.checkAgain': 'Check again',
  'desktopRelay.copy': 'Copy command',
  'desktopRelay.copied': 'Copied',
  'desktopRelay.setupHint':
    'If not installed, run this once in a terminal on this computer, then check again. If already installed, check browser connection errors. It registers a macOS launchd socket; nothing keeps running in the background.',
  'desktopRelay.approveHint':
    'Approve the request in the dialog that opened on this computer.',
  'desktopRelay.otherSessionHint':
    'This computer is connected to another session. Connecting here replaces that connection.',
  'desktopRelay.needsSessionHint':
    'Start a session first. The connection binds to exactly one session.',
  'desktopRelay.status.checking': 'Checking…',
  'desktopRelay.status.permissionRequired': 'Browser permission required',
  'desktopRelay.status.missing': 'Relay not detected',
  'desktopRelay.status.unknown': 'Connection status unknown',
  'desktopRelay.unknownHint':
    'If previously connected, that session may still control this computer. To request a local disconnect without the browser or network, run the installed relay in a terminal on this computer (for a custom installation, adjust the executable path and add --home <dir>):',
  'desktopRelay.status.idle': 'Not connected',
  'desktopRelay.status.awaitingApproval': 'Waiting for approval',
  'desktopRelay.status.connecting': 'Connecting…',
  'desktopRelay.status.connected': 'Connected',
  'desktopRelay.status.otherSession': 'In use by another session',
  'desktopRelay.status.failed': 'Failed',
  'desktopRelay.status.unavailable': 'Unavailable here',
  'desktopRelay.status.needsSession': 'Waiting for a session',
  'desktopRelay.blocker.insecureContext':
    'Browsers only let a secure page reach this computer. Open the Web Shell over https, or forward the daemon port with SSH and open http://localhost:<port>.',
  'desktopRelay.blocker.unsupportedDaemon':
    'This daemon does not advertise the reverse tool channel (client_mcp_over_ws). Start it with QWEN_SERVE_CLIENT_MCP_OVER_WS=1.',
  'desktopRelay.blocker.workspaceIneligible':
    "This conversation's workspace cannot use this computer (untrusted or live workspace).",
  'desktopRelay.blocker.workspaceResolving':
    'Which workspace this conversation belongs to is not known yet.',
  'desktopRelay.blocker.unsupportedPlatform':
    'The desktop relay only runs on a macOS desktop. Use a Mac to connect this computer.',
  'desktopRelay.permissionHint':
    'Allow local network access for this site in the browser prompt or site settings, then check again.',
  'desktopRelay.error.denied': 'The request was declined on this computer.',
  'desktopRelay.error.unreachable':
    'Could not reach the desktop relay on this computer.',
} as const;
const JA_COPY = {
  'desktopRelay.title': 'このコンピュータ',
  'desktopRelay.trigger': 'このコンピューターを使用',
  'desktopRelay.hint':
    'Computer Use のために、このセッションがこのコンピューターでコードを実行し、画面を表示・操作できるようにします。接続ごとに、このコンピューターのダイアログで承認します。',
  'desktopRelay.connect': 'このコンピューターを接続',
  'desktopRelay.disconnect': '切断',
  'desktopRelay.checkAgain': '再確認',
  'desktopRelay.copy': 'コマンドをコピー',
  'desktopRelay.copied': 'コピーしました',
  'desktopRelay.setupHint':
    '未インストールの場合は、このコンピューターのターミナルで一度実行してから、再度確認してください。すでにインストール済みの場合は、ブラウザの接続エラーを確認してください。macOS の launchd ソケットを登録するだけで、バックグラウンドで常駐するものはありません。',
  'desktopRelay.approveHint':
    'このコンピューターで開いたダイアログでリクエストを承認してください。',
  'desktopRelay.otherSessionHint':
    'このコンピュータは別のセッションに接続されています。ここで接続すると、その接続は置き換えられます。',
  'desktopRelay.needsSessionHint':
    '先にセッションを開始してください。接続は 1 つのセッションにのみ紐づきます。',
  'desktopRelay.status.checking': '確認中…',
  'desktopRelay.status.permissionRequired': 'ブラウザの許可が必要です',
  'desktopRelay.status.missing': 'リレーが検出されません',
  'desktopRelay.status.unknown': '接続状態は不明',
  'desktopRelay.unknownHint':
    '以前に接続していた場合、そのセッションがまだこのコンピューターを制御している可能性があります。ブラウザやネットワークを使わずにローカルで切断を要求するには、このコンピューターのターミナルでインストール済みのリレーを実行してください (カスタムインストールの場合は、実行ファイルのパスを調整し、--home <dir> を追加してください):',
  'desktopRelay.status.idle': '未接続',
  'desktopRelay.status.awaitingApproval': '承認を待機中',
  'desktopRelay.status.connecting': '接続中…',
  'desktopRelay.status.connected': '接続済み',
  'desktopRelay.status.otherSession': '別のセッションが使用中',
  'desktopRelay.status.failed': '失敗',
  'desktopRelay.status.unavailable': 'ここでは利用できません',
  'desktopRelay.status.needsSession': 'セッションを待機中',
  'desktopRelay.blocker.insecureContext':
    'ブラウザはセキュアなページからのみこのコンピューターへのアクセスを許可します。Web Shell を https で開くか、SSH でデーモンのポートを転送して http://localhost:<port> を開いてください。',
  'desktopRelay.blocker.unsupportedDaemon':
    'このデーモンはリバースツールチャネル（client_mcp_over_ws）を公開していません。QWEN_SERVE_CLIENT_MCP_OVER_WS=1 を指定して起動してください。',
  'desktopRelay.blocker.workspaceIneligible':
    'この会話のワークスペースではこのコンピュータを使用できません（信頼されていないワークスペースまたはライブワークスペース）。',
  'desktopRelay.blocker.workspaceResolving':
    'この会話がどのワークスペースに属しているかは、まだ不明です。',
  'desktopRelay.blocker.unsupportedPlatform':
    'デスクトップリレーは macOS デスクトップでのみ動作します。このコンピューターを接続するには Mac を使用してください。',
  'desktopRelay.permissionHint':
    'ブラウザの確認ダイアログまたはサイト設定でこのサイトのローカルネットワークアクセスを許可してから、再度確認してください。',
  'desktopRelay.error.denied':
    'リクエストはこのコンピューターで拒否されました。',
  'desktopRelay.error.unreachable':
    'このコンピューターのデスクトップリレーに接続できませんでした。',
};

const COPY = {
  en: EN_COPY,
  'zh-TW': {
    'desktopRelay.title': '這臺電腦',
    'desktopRelay.trigger': '使用這臺電腦',
    'desktopRelay.hint':
      '讓當前會話在這臺電腦上執行程式碼、檢視並操作螢幕，用於 Computer Use。每次連線都要在這臺電腦彈出的對話方塊裡確認。',
    'desktopRelay.connect': '連線這臺電腦',
    'desktopRelay.disconnect': '斷開',
    'desktopRelay.checkAgain': '重新檢測',
    'desktopRelay.copy': '複製命令',
    'desktopRelay.copied': '已複製',
    'desktopRelay.setupHint':
      '若尚未安裝，請在這臺電腦的終端裡執行下面的命令，然後重新檢測；若已安裝，請檢查瀏覽器的連線錯誤。它註冊一個 macOS launchd socket，平時沒有程序在後臺執行。',
    'desktopRelay.approveHint': '請在這臺電腦彈出的對話方塊裡確認。',
    'desktopRelay.otherSessionHint':
      '這臺電腦已連線到另一個會話。在這裡連線會替換那個連線。',
    'desktopRelay.needsSessionHint': '請先建立一個會話。連線只繫結一個會話。',
    'desktopRelay.status.checking': '檢測中…',
    'desktopRelay.status.permissionRequired': '需要瀏覽器權限',
    'desktopRelay.status.missing': '未檢測到中繼',
    'desktopRelay.status.unknown': '連線狀態未知',
    'desktopRelay.unknownHint':
      '如果此前連線過，該會話可能仍能操作這臺電腦。可在這臺電腦的終端執行已安裝的中繼，請求本地斷開，無需瀏覽器或網路（自定義安裝路徑請替換命令路徑並新增 --home <目錄>）：',
    'desktopRelay.status.idle': '未連線',
    'desktopRelay.status.awaitingApproval': '等待確認',
    'desktopRelay.status.connecting': '連線中…',
    'desktopRelay.status.connected': '已連線',
    'desktopRelay.status.otherSession': '被其他會話使用中',
    'desktopRelay.status.failed': '連線失敗',
    'desktopRelay.status.unavailable': '當前環境不可用',
    'desktopRelay.status.needsSession': '等待會話',
    'desktopRelay.blocker.insecureContext':
      '瀏覽器只允許安全頁面訪問這臺電腦。請透過 https 訪問 Web Shell，或用 SSH 轉發 daemon 埠後開啟 http://localhost:<port>。',
    'desktopRelay.blocker.unsupportedDaemon':
      '該 daemon 未啟用反向工具通道（client_mcp_over_ws）。請以 QWEN_SERVE_CLIENT_MCP_OVER_WS=1 啟動它。',
    'desktopRelay.blocker.workspaceIneligible':
      '該會話的工作區不能使用這臺電腦（不受信任或 live 工作區）。',
    'desktopRelay.blocker.workspaceResolving': '尚不能確定該會話所屬的工作區。',
    'desktopRelay.blocker.unsupportedPlatform':
      '桌面中繼只能在 macOS 桌面上執行。請使用 Mac 連線這臺電腦。',
    'desktopRelay.permissionHint':
      '請在瀏覽器提示或網站設定中允許本地網路訪問，然後重新檢測。',
    'desktopRelay.error.denied': '請求在這臺電腦上被拒絕。',
    'desktopRelay.error.unreachable': '無法連線到這臺電腦上的桌面中繼。',
  },
  'zh-CN': {
    'desktopRelay.title': '这台电脑',
    'desktopRelay.trigger': '使用这台电脑',
    'desktopRelay.hint':
      '让当前会话在这台电脑上运行代码、查看并操作屏幕，用于 Computer Use。每次连接都要在这台电脑弹出的对话框里确认。',
    'desktopRelay.connect': '连接这台电脑',
    'desktopRelay.disconnect': '断开',
    'desktopRelay.checkAgain': '重新检测',
    'desktopRelay.copy': '复制命令',
    'desktopRelay.copied': '已复制',
    'desktopRelay.setupHint':
      '若尚未安装，请在这台电脑的终端里运行下面的命令，然后重新检测；若已安装，请检查浏览器的连接错误。它注册一个 macOS launchd socket，平时没有进程在后台运行。',
    'desktopRelay.approveHint': '请在这台电脑弹出的对话框里确认。',
    'desktopRelay.otherSessionHint':
      '这台电脑已连接到另一个会话。在这里连接会替换那个连接。',
    'desktopRelay.needsSessionHint': '请先创建一个会话。连接只绑定一个会话。',
    'desktopRelay.status.checking': '检测中…',
    'desktopRelay.status.permissionRequired': '需要浏览器权限',
    'desktopRelay.status.missing': '未检测到中继',
    'desktopRelay.status.unknown': '连接状态未知',
    'desktopRelay.unknownHint':
      '如果此前连接过，该会话可能仍能操作这台电脑。可在这台电脑的终端运行已安装的中继，请求本地断开，无需浏览器或网络（自定义安装路径请替换命令路径并添加 --home <目录>）：',
    'desktopRelay.status.idle': '未连接',
    'desktopRelay.status.awaitingApproval': '等待确认',
    'desktopRelay.status.connecting': '连接中…',
    'desktopRelay.status.connected': '已连接',
    'desktopRelay.status.otherSession': '被其他会话使用中',
    'desktopRelay.status.failed': '连接失败',
    'desktopRelay.status.unavailable': '当前环境不可用',
    'desktopRelay.status.needsSession': '等待会话',
    'desktopRelay.blocker.insecureContext':
      '浏览器只允许安全页面访问这台电脑。请通过 https 访问 Web Shell，或用 SSH 转发 daemon 端口后打开 http://localhost:<port>。',
    'desktopRelay.blocker.unsupportedDaemon':
      '该 daemon 未启用反向工具通道（client_mcp_over_ws）。请以 QWEN_SERVE_CLIENT_MCP_OVER_WS=1 启动它。',
    'desktopRelay.blocker.workspaceIneligible':
      '该会话的工作区不能使用这台电脑（不受信任或 live 工作区）。',
    'desktopRelay.blocker.workspaceResolving': '尚不能确定该会话所属的工作区。',
    'desktopRelay.blocker.unsupportedPlatform':
      '桌面中继只能在 macOS 桌面上运行。请使用 Mac 连接这台电脑。',
    'desktopRelay.permissionHint':
      '请在浏览器提示或网站设置中允许本地网络访问，然后重新检测。',
    'desktopRelay.error.denied': '请求在这台电脑上被拒绝。',
    'desktopRelay.error.unreachable': '无法连接到这台电脑上的桌面中继。',
  },
  ru: {
    'desktopRelay.title': 'Этот компьютер',
    'desktopRelay.trigger': 'Использовать этот компьютер',
    'desktopRelay.hint':
      'Позволяет этой сессии выполнять код на этом компьютере, видеть и управлять его экраном — для Computer Use. Каждое подключение вы подтверждаете в диалоге на этом компьютере.',
    'desktopRelay.connect': 'Подключить этот компьютер',
    'desktopRelay.disconnect': 'Отключить',
    'desktopRelay.checkAgain': 'Проверить снова',
    'desktopRelay.copy': 'Скопировать команду',
    'desktopRelay.copied': 'Скопировано',
    'desktopRelay.setupHint':
      'Если не установлено, один раз выполните это в терминале на этом компьютере, затем проверьте снова. Если уже установлено, проверьте ошибки подключения браузера. Регистрируется macOS launchd socket; в фоне ничего не остаётся работать.',
    'desktopRelay.approveHint':
      'Подтвердите запрос в диалоге, который открылся на этом компьютере.',
    'desktopRelay.otherSessionHint':
      'Этот компьютер подключён к другой сессии. Подключение здесь заменит то соединение.',
    'desktopRelay.needsSessionHint':
      'Сначала запустите сессию. Подключение привязывается ровно к одной сессии.',
    'desktopRelay.status.checking': 'Проверка…',
    'desktopRelay.status.permissionRequired': 'Требуется разрешение браузера',
    'desktopRelay.status.missing': 'Реле не обнаружено',
    'desktopRelay.status.unknown': 'Статус подключения неизвестен',
    'desktopRelay.unknownHint':
      'Если ранее было подключение, та сессия всё ещё может управлять этим компьютером. Чтобы запросить локальное отключение без браузера или сети, запустите установленное реле в терминале на этом компьютере (для своей установки скорректируйте путь к исполняемому файлу и добавьте --home <dir>):',
    'desktopRelay.status.idle': 'Не подключено',
    'desktopRelay.status.awaitingApproval': 'Ожидание подтверждения',
    'desktopRelay.status.connecting': 'Подключение…',
    'desktopRelay.status.connected': 'Подключено',
    'desktopRelay.status.otherSession': 'Используется другой сессией',
    'desktopRelay.status.failed': 'Ошибка',
    'desktopRelay.status.unavailable': 'Здесь недоступно',
    'desktopRelay.status.needsSession': 'Ожидание сессии',
    'desktopRelay.blocker.insecureContext':
      'Браузеры разрешают доступ к этому компьютеру только с защищённой страницы. Откройте Web Shell по https или перенаправьте порт демона через SSH и откройте http://localhost:<port>.',
    'desktopRelay.blocker.unsupportedDaemon':
      'Этот демон не объявляет обратный канал инструментов (client_mcp_over_ws). Запустите его с QWEN_SERVE_CLIENT_MCP_OVER_WS=1.',
    'desktopRelay.blocker.workspaceIneligible':
      'Рабочая область этого разговора не может использовать этот компьютер (недоверенная или live-область).',
    'desktopRelay.blocker.workspaceResolving':
      'Пока неизвестно, к какой рабочей области относится этот разговор.',
    'desktopRelay.blocker.unsupportedPlatform':
      'Настольное реле работает только на macOS. Подключите этот компьютер с Mac.',
    'desktopRelay.permissionHint':
      'Разрешите доступ к локальной сети для этого сайта в запросе браузера или в настройках сайта, затем проверьте снова.',
    'desktopRelay.error.denied': 'Запрос был отклонён на этом компьютере.',
    'desktopRelay.error.unreachable':
      'Не удалось связаться с настольным реле на этом компьютере.',
  },
  ar: {
    'desktopRelay.title': 'هذا الحاسوب',
    'desktopRelay.trigger': 'استخدام هذا الحاسوب',
    'desktopRelay.hint':
      'يتيح لهذه الجلسة تشغيل الكود ورؤية الشاشة والتحكم بها على هذا الحاسوب لاستخدام Computer Use. يتطلب كل اتصال موافقة في مربع الحوار الذي يظهر على هذا الحاسوب.',
    'desktopRelay.connect': 'ربط هذا الحاسوب',
    'desktopRelay.disconnect': 'قطع الاتصال',
    'desktopRelay.checkAgain': 'إعادة الفحص',
    'desktopRelay.copy': 'نسخ الأمر',
    'desktopRelay.copied': 'تم النسخ',
    'desktopRelay.setupHint':
      'إذا لم يكن مثبّتاً، شغّل هذا الأمر مرة واحدة في طرفية على هذا الحاسوب ثم افحص مجدداً. وإذا كان مثبّتاً بالفعل، تحقق من أخطاء اتصال المتصفح. يسجّل مقبس launchd على macOS ولا يبقي أي عملية تعمل في الخلفية.',
    'desktopRelay.approveHint':
      'وافق على الطلب في مربع الحوار الذي فُتح على هذا الحاسوب.',
    'desktopRelay.otherSessionHint':
      'هذا الحاسوب متصل بجلسة أخرى. سيحل الاتصال هنا محل ذلك الاتصال.',
    'desktopRelay.needsSessionHint':
      'ابدأ جلسة أولاً. يرتبط الاتصال بجلسة واحدة فقط.',
    'desktopRelay.status.checking': 'جارٍ الفحص…',
    'desktopRelay.status.permissionRequired': 'مطلوب إذن المتصفح',
    'desktopRelay.status.missing': 'لم يُكتشف المرحّل',
    'desktopRelay.status.unknown': 'حالة الاتصال غير معروفة',
    'desktopRelay.unknownHint':
      'إذا كان متصلاً مسبقاً، فقد تتحكم تلك الجلسة بهذا الحاسوب ما دامت مفتوحة. لطلب فصل محلي دون المتصفح أو الشبكة، شغّل المرحّل المثبّت في طرفية على هذا الحاسوب (في التثبيتات المخصصة عدّل مسار الملف التنفيذي وأضف ‎--home <dir>):',
    'desktopRelay.status.idle': 'غير متصل',
    'desktopRelay.status.awaitingApproval': 'بانتظار الموافقة',
    'desktopRelay.status.connecting': 'جارٍ الاتصال…',
    'desktopRelay.status.connected': 'متصل',
    'desktopRelay.status.otherSession': 'قيد الاستخدام في جلسة أخرى',
    'desktopRelay.status.failed': 'فشل',
    'desktopRelay.status.unavailable': 'غير متاح هنا',
    'desktopRelay.status.needsSession': 'في انتظار جلسة',
    'desktopRelay.blocker.insecureContext':
      'يسمح المتصفح فقط للصفحة الآمنة بالوصول إلى هذا الحاسوب. افتح Web Shell عبر https، أو مرّر منفذ الخادم الخفي عبر SSH وافتح http://localhost:<port>.',
    'desktopRelay.blocker.unsupportedDaemon':
      'لا يعلن هذا الخادم الخفي عن قناة الأدوات العكسية (client_mcp_over_ws). شغّله مع QWEN_SERVE_CLIENT_MCP_OVER_WS=1.',
    'desktopRelay.blocker.workspaceIneligible':
      'لا يمكن لمساحة عمل هذه المحادثة استخدام هذا الحاسوب (مساحة عمل غير موثوقة أو live).',
    'desktopRelay.blocker.workspaceResolving':
      'لم يُعرف بعد أي مساحة عمل تنتمي إليها هذه المحادثة.',
    'desktopRelay.blocker.unsupportedPlatform':
      'يعمل مرحّل سطح المكتب على macOS فقط. استخدم حاسوب Mac لربط هذا الحاسوب.',
    'desktopRelay.permissionHint':
      'اسمح بالوصول إلى الشبكة المحلية لهذا الموقع في نافذة المتصفح أو إعدادات الموقع، ثم افحص مجدداً.',
    'desktopRelay.error.denied': 'تم رفض الطلب على هذا الحاسوب.',
    'desktopRelay.error.unreachable':
      'تعذر الوصول إلى مرحّل سطح المكتب على هذا الحاسوب.',
  },
  ja: JA_COPY,
} as const;

type CopyKey = keyof (typeof COPY)['en'];

function useDesktopRelayCopy(): (key: CopyKey) => string {
  const { language } = useI18n();
  // The provider is typed to the shipped languages, but the runtime value is
  // not checked: a locale without a dictionary must fall back to English
  // instead of crashing the whole shell on the first lookup.
  const copy = COPY[language] ?? COPY.en;
  return useCallback((key: CopyKey) => copy[key], [copy]);
}

export interface DesktopRelayStatus {
  phase: DesktopRelayPhase;
  blocker?: DesktopRelayBlocker;
  message?: string;
  canDisconnect?: boolean;
}

const STATUS_KEY: Record<DesktopRelayPhase, CopyKey> = {
  unavailable: 'desktopRelay.status.unavailable',
  'needs-session': 'desktopRelay.status.needsSession',
  checking: 'desktopRelay.status.checking',
  'permission-required': 'desktopRelay.status.permissionRequired',
  missing: 'desktopRelay.status.missing',
  unknown: 'desktopRelay.status.unknown',
  idle: 'desktopRelay.status.idle',
  'awaiting-approval': 'desktopRelay.status.awaitingApproval',
  connecting: 'desktopRelay.status.connecting',
  connected: 'desktopRelay.status.connected',
  'other-session': 'desktopRelay.status.otherSession',
  failed: 'desktopRelay.status.failed',
};

const BLOCKER_KEY: Record<DesktopRelayBlocker, CopyKey> = {
  'unsupported-platform': 'desktopRelay.blocker.unsupportedPlatform',
  'insecure-context': 'desktopRelay.blocker.insecureContext',
  'unsupported-daemon': 'desktopRelay.blocker.unsupportedDaemon',
  'workspace-ineligible': 'desktopRelay.blocker.workspaceIneligible',
  'workspace-resolving': 'desktopRelay.blocker.workspaceResolving',
};

const BUSY: readonly DesktopRelayPhase[] = [
  'checking',
  'awaiting-approval',
  'connecting',
];
const CAN_CONNECT: readonly DesktopRelayPhase[] = [
  'idle',
  'failed',
  'other-session',
];
const CAN_DISCONNECT: readonly DesktopRelayPhase[] = [
  'unknown',
  'connecting',
  'connected',
  'other-session',
];

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).toString() === new URL(b).toString();
  } catch {
    return a === b;
  }
}

type DesktopRelayObservation = DesktopRelayProbe | { kind: 'unknown' };

function isLiveProbe(probe: DesktopRelayObservation | undefined): boolean {
  const phase = probe?.kind === 'ready' ? probe.active?.phase : undefined;
  return (
    phase === 'connecting' || phase === 'registering' || phase === 'connected'
  );
}

/**
 * Consecutive inconclusive probes a retained live observation may survive.
 * Retention keeps the revoke control across a transient probe failure, but the
 * observation then becomes unknown, not proof that the relay has stopped.
 */
const MAX_INCONCLUSIVE_PROBES = 3;

export function retainLiveDesktopRelayProbe(
  previous: DesktopRelayObservation | undefined,
  next: DesktopRelayProbe,
  inconclusiveProbes = 0,
): DesktopRelayObservation {
  if (
    next.kind !== 'ready' &&
    previous &&
    (isLiveProbe(previous) || previous.kind === 'unknown')
  ) {
    return inconclusiveProbes < MAX_INCONCLUSIVE_PROBES
      ? previous
      : { kind: 'unknown' };
  }
  return next;
}

/** Maps what the relay reports onto what this session can do next. */
export function deriveDesktopRelayStatus(input: {
  blocker: DesktopRelayBlocker | undefined;
  sessionId: string | undefined;
  daemonUrl: string | undefined;
  probe: DesktopRelayObservation | undefined;
  awaitingApproval: boolean;
  error: string | undefined;
}): DesktopRelayStatus {
  const active = input.probe?.kind === 'ready' ? input.probe.active : undefined;
  const live =
    active !== undefined &&
    (active.phase === 'connecting' ||
      active.phase === 'registering' ||
      active.phase === 'connected');
  if (input.probe?.kind === 'unknown')
    return { phase: 'unknown', canDisconnect: true };
  if (input.blocker !== undefined) {
    return {
      phase: 'unavailable',
      blocker: input.blocker,
      ...(live ? { canDisconnect: true } : {}),
    };
  }
  if (!input.sessionId || !input.daemonUrl)
    return { phase: 'needs-session', ...(live ? { canDisconnect: true } : {}) };
  if (input.awaitingApproval) return { phase: 'awaiting-approval' };
  if (input.error !== undefined)
    return {
      phase: 'failed',
      message: input.error,
      ...(live ? { canDisconnect: true } : {}),
    };
  if (input.probe === undefined) return { phase: 'checking' };
  if (input.probe.kind === 'permission-required') {
    return { phase: 'permission-required' };
  }
  if (input.probe.kind === 'missing') return { phase: 'missing' };
  if (
    active !== undefined &&
    active.sessionId === input.sessionId &&
    sameUrl(active.daemonUrl, input.daemonUrl)
  ) {
    if (active.phase === 'connected') return { phase: 'connected' };
    if (live) return { phase: 'connecting' };
    if (active.phase === 'failed') {
      return { phase: 'failed', message: active.message };
    }
  } else if (live) {
    return { phase: 'other-session' };
  }
  return { phase: 'idle' };
}

export interface DesktopRelayPanelProps {
  status: DesktopRelayStatus;
  installCommand: string;
  copied: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onCheckAgain: () => void;
  onCopyCommand: () => void;
}

/** The popover body, prop-driven so every phase is testable without a daemon. */
export function DesktopRelayPanel({
  status,
  installCommand,
  copied,
  onConnect,
  onDisconnect,
  onCheckAgain,
  onCopyCommand,
}: DesktopRelayPanelProps) {
  const t = useDesktopRelayCopy();
  const { phase } = status;
  const canDisconnect = status.canDisconnect || CAN_DISCONNECT.includes(phase);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        {BUSY.includes(phase) ? <Spinner /> : null}
        <h2 className="text-sm font-medium">{t('desktopRelay.title')}</h2>
        <span className="ms-auto text-xs text-muted-foreground">
          {t(STATUS_KEY[phase])}
        </span>
      </div>

      <p className="text-xs text-muted-foreground">{t('desktopRelay.hint')}</p>

      {phase === 'unavailable' && status.blocker ? (
        <p className="text-xs text-muted-foreground">
          {t(BLOCKER_KEY[status.blocker])}
        </p>
      ) : null}

      {phase === 'needs-session' ? (
        <p className="text-xs text-muted-foreground">
          {t('desktopRelay.needsSessionHint')}
        </p>
      ) : null}

      {phase === 'unknown' || phase === 'missing' ? (
        <div className="flex flex-col gap-2" role="alert">
          <p className="text-xs text-muted-foreground">
            {t('desktopRelay.unknownHint')}
          </p>
          <code
            dir="ltr"
            className="block break-all rounded bg-muted px-2 py-1 font-mono text-xs"
          >
            ~/.qwen/desktop-relay/node_modules/.bin/node-repl-mcp desktop-relay
            disconnect
          </code>
          {phase === 'unknown' ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCheckAgain}
            >
              {t('desktopRelay.checkAgain')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {phase === 'missing' ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {t('desktopRelay.setupHint')}
          </p>
          <code
            dir="ltr"
            className="block break-all rounded bg-muted px-2 py-1 font-mono text-xs"
          >
            {installCommand}
          </code>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCopyCommand}
            >
              {copied ? t('desktopRelay.copied') : t('desktopRelay.copy')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCheckAgain}
            >
              {t('desktopRelay.checkAgain')}
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'permission-required' ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-xs text-muted-foreground">
            {t('desktopRelay.permissionHint')}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCheckAgain}
          >
            {t('desktopRelay.checkAgain')}
          </Button>
        </div>
      ) : null}

      {phase === 'awaiting-approval' ? (
        <p className="text-xs text-muted-foreground">
          {t('desktopRelay.approveHint')}
        </p>
      ) : null}

      {phase === 'other-session' ? (
        <p className="text-xs text-muted-foreground">
          {t('desktopRelay.otherSessionHint')}
        </p>
      ) : null}

      {phase === 'failed' ? (
        <p className="text-xs text-destructive" role="alert">
          {status.message ?? t('desktopRelay.error.unreachable')}
        </p>
      ) : null}

      {CAN_CONNECT.includes(phase) || canDisconnect ? (
        <div className="flex gap-2">
          {CAN_CONNECT.includes(phase) ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onConnect}
            >
              {t('desktopRelay.connect')}
            </Button>
          ) : null}
          {canDisconnect ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDisconnect}
            >
              {t('desktopRelay.disconnect')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface DesktopRelayControlProps {
  /** Class for the trigger, supplied by the sidebar so it matches its neighbours. */
  triggerClassName: string;
  portalContainer?: HTMLElement | null;
  menuItem?: boolean;
  showChevron?: boolean;
  workspaces?: readonly DaemonWorkspaceCapability[];
  showWhenIdle?: boolean;
}

/**
 * "Use this computer": asks the relay on the viewer's computer to lend its
 * node_repl to this session over the daemon's reverse tool channel.
 */
export function DesktopRelayControl({
  triggerClassName,
  portalContainer,
  menuItem = false,
  showChevron = false,
  workspaces,
  showWhenIdle = true,
}: DesktopRelayControlProps) {
  const { isRtl } = useI18n();
  const t = useDesktopRelayCopy();
  const { baseUrl, token, capabilities } = useWorkspace();
  const { sessionId, workspaceCwd } = useConnection();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (portalContainer === null) setOpen(false);
  }, [portalContainer]);
  const [probe, setProbe] = useState<DesktopRelayObservation | undefined>(
    undefined,
  );
  const [awaitingApproval, setAwaitingApproval] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [copied, setCopied] = useState(false);

  // Same routing and withholding rules as the local-files bridge, which uses
  // the same reverse channel.
  const route = useMemo(
    () =>
      resolveLocalFilesWorkspaceRoute({
        capabilities,
        workspaces,
        workspaceCwd: workspaceCwd ?? undefined,
        sessionId: sessionId ?? undefined,
      }),
    [capabilities, workspaces, workspaceCwd, sessionId],
  );
  const desktopMac = useMemo(() => isDesktopMacPlatform(), []);
  // The relay installer is macOS-only, so a non-mac platform cannot host it at
  // all — more fundamental than the secure-context or daemon-feature checks.
  // Browsers only let a secure page reach a loopback address.
  const insecureContext =
    typeof window !== 'undefined' && !window.isSecureContext;
  const blocker: DesktopRelayBlocker | undefined = !desktopMac
    ? 'unsupported-platform'
    : insecureContext
      ? 'insecure-context'
      : capabilities !== undefined &&
          !capabilities.features?.includes('client_mcp_over_ws')
        ? 'unsupported-daemon'
        : route.kind === 'none'
          ? 'workspace-ineligible'
          : route.kind === 'pending'
            ? 'workspace-resolving'
            : undefined;
  const daemonUrl = useMemo(() => {
    try {
      return new URL(baseUrl || '/', window.location.href).toString();
    } catch {
      return undefined;
    }
  }, [baseUrl]);

  // Connect-flow state belongs to the session and daemon it was raised against;
  // without this, switching either one shows the previous session's pending
  // dialog or its stale error.
  const pendingConnect = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setAwaitingApproval(false);
    setError(undefined);
    return () => pendingConnect.current?.abort();
  }, [sessionId, daemonUrl]);

  const status = deriveDesktopRelayStatus({
    blocker,
    sessionId: sessionId ?? undefined,
    daemonUrl,
    probe,
    awaitingApproval,
    error,
  });

  // A ref rather than state: `refresh` is memoized with no dependencies, and
  // counting in state would reset the poll interval on every probe.
  const inconclusiveProbes = useRef(0);

  const refresh = useCallback(async () => {
    const next = await probeDesktopRelay();
    const failures = inconclusiveProbes.current;
    setProbe((previous) =>
      retainLiveDesktopRelayProbe(previous, next, failures),
    );
    inconclusiveProbes.current =
      next.kind === 'ready' ? 0 : inconclusiveProbes.current + 1;
  }, []);

  // Probe only when someone looks, or while a connection is live: an
  // unprompted request to a loopback port can raise the browser's
  // local-network permission prompt. Every probe starts a short process on
  // the computer, so a steady connection is checked rarely.
  const watching =
    status.canDisconnect || CAN_DISCONNECT.includes(status.phase);
  const interval =
    blocker === 'unsupported-platform'
      ? 0
      : !showWhenIdle && !watching
        ? 0
        : open || status.phase === 'connecting'
          ? 3_000
          : watching
            ? 30_000
            : 0;
  useEffect(() => {
    if (interval === 0) return;
    void refresh();
    const timer = setInterval(() => void refresh(), interval);
    return () => clearInterval(timer);
  }, [interval, refresh]);

  const connect = useCallback(async () => {
    if (!sessionId || !daemonUrl) return;
    setError(undefined);
    setAwaitingApproval(true);
    pendingConnect.current?.abort();
    const controller = new AbortController();
    pendingConnect.current = controller;
    const result = await connectDesktopRelay(
      {
        daemonUrl,
        sessionId,
        ...(token ? { token } : {}),
        ...(route.kind === 'qualified' ? { workspace: route.selector } : {}),
      },
      undefined,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    setAwaitingApproval(false);
    if (!result.ok) {
      setError(
        result.code === 'denied'
          ? t('desktopRelay.error.denied')
          : result.code === 'unreachable'
            ? t('desktopRelay.error.unreachable')
            : (result.message ?? result.code),
      );
    }
    await refresh();
  }, [daemonUrl, refresh, route, sessionId, t, token]);

  const disconnect = useCallback(async () => {
    setError(undefined);
    const revoked = await disconnectDesktopRelay();
    // Drop the last observation only once the relay confirms the revocation:
    // clearing it on failure would report a revoke that never arrived and leave
    // no way to retry.
    if (revoked) setProbe(undefined);
    else setError(t('desktopRelay.error.unreachable'));
    await refresh();
  }, [refresh, t]);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(DESKTOP_RELAY_INSTALL_COMMAND);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      // The command stays on screen to copy by hand.
    }
  }, []);

  if (!showWhenIdle && !watching) return null;

  const control = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn('relative', triggerClassName)}
          aria-label={t('desktopRelay.trigger')}
          title={t('desktopRelay.trigger')}
        >
          <MonitorIcon
            size={16}
            strokeWidth={1.2}
            aria-hidden="true"
            className="shrink-0"
          />
          {menuItem ? (
            <span data-web-shell-more-label>{t('desktopRelay.trigger')}</span>
          ) : null}
          {menuItem ? (
            watching || showChevron ? (
              <span
                aria-hidden="true"
                className="ms-auto inline-flex shrink-0 items-center gap-1.5"
              >
                {watching ? (
                  <span
                    data-web-shell-desktop-relay-dot
                    className={cn(
                      'h-2 w-2 rounded-full',
                      status.phase === 'connected'
                        ? 'bg-primary'
                        : 'bg-muted-foreground',
                    )}
                  />
                ) : null}
                {showChevron ? (
                  <ChevronRightIcon
                    size={14}
                    strokeWidth={1.5}
                    className="text-muted-foreground rtl:rotate-180"
                  />
                ) : null}
              </span>
            ) : null
          ) : watching ? (
            <span
              aria-hidden="true"
              className={cn(
                'absolute end-1 bottom-1 h-1.5 w-1.5 rounded-full',
                status.phase === 'connected'
                  ? 'bg-primary'
                  : 'bg-muted-foreground',
              )}
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={showChevron ? (isRtl ? 'left' : 'right') : undefined}
        align="end"
        sideOffset={showChevron ? 14 : undefined}
        className="w-80"
        data-web-shell-desktop-relay-panel
      >
        <DesktopRelayPanel
          status={status}
          installCommand={DESKTOP_RELAY_INSTALL_COMMAND}
          copied={copied}
          onConnect={() => void connect()}
          onDisconnect={() => void disconnect()}
          onCheckAgain={() => {
            setError(undefined);
            void refresh();
          }}
          onCopyCommand={() => void copy()}
        />
      </PopoverContent>
    </Popover>
  );
  return portalContainer === undefined
    ? control
    : portalContainer
      ? createPortal(control, portalContainer)
      : null;
}
