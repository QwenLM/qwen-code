/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type BrowserNotificationMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const BROWSER_NOTIFICATION_MESSAGES_EN: Record<
  string,
  BrowserNotificationMessage
> = {
  'browserNotifications.label': 'Task notifications',
  'browserNotifications.description':
    'Notify when the current chat or a split-view chat finishes, fails, needs approval or waits for your answer while this page is in the background or unfocused. Completed turns show prompt and reply excerpts; action reminders show the session title and waiting status. Saved for this browser site only; the page must remain open.',
  'browserNotifications.prompt': (v) => `Prompt: ${v?.text ?? ''}`,
  'browserNotifications.reply': (v) => `Reply: ${v?.text ?? ''}`,
  'browserNotifications.completed': 'This turn has completed.',
  'browserNotifications.failed':
    'This turn failed. Return to view the details.',
  'browserNotifications.ended':
    'This turn has ended. Return to check the result.',
  'browserNotifications.approval':
    'This session needs your approval. Return to review the request.',
  'browserNotifications.question':
    'This session is waiting for your answer. Return to respond.',
  'browserNotifications.allow': 'Allow notifications',
  'browserNotifications.enable': 'Enable notifications',
  'browserNotifications.helpEnabled': 'Enabled for this site.',
  'browserNotifications.helpWaiting': 'Notifications are not authorized yet.',
  'browserNotifications.helpWhen':
    'While this page is in the background or you switch to another tab, get reminders when the current chat needs approval, waits for your answer, finishes or fails. Clicking a notification returns to its chat without approving or answering.',
  'browserNotifications.helpSystem':
    'If no reminders appear, follow the steps below to check system notifications.',
  'browserNotifications.helpIos':
    'On iPhone and iPad, add this app to your Home Screen and open it from there to receive web push notifications.',
  'browserNotifications.helpMac':
    'Open System Settings → Notifications. Select your browser (for Chrome, also check Google Chrome Helper (Alerts) if listed), enable notifications and desktop banners/alerts. Check Focus and whether notifications are allowed during screen sharing.',
  'browserNotifications.helpWindows':
    'Open Settings → System → Notifications (Windows 10: Notifications & actions). Enable notifications and your browser, including notification banners. Turn off Do not disturb / Focus assist, or allow your browser through its rules.',
  'browserNotifications.helpOther':
    'Your browser or operating system is not recognized. Check the browser site permission and the system notification settings for this device.',
  'browserNotifications.enabled': 'Enabled.',
  'browserNotifications.disabled': 'Disabled.',
  'browserNotifications.waiting': 'Waiting for browser permission.',
  'browserNotifications.denied':
    'Notifications are blocked. Allow them in your browser site settings.',
  'browserNotifications.unavailable':
    'Notifications are unavailable in this browser or page context.',
  'browserNotifications.requesting': 'Waiting for your permission…',
  'browserNotifications.error':
    'Unable to enable or show notifications. Check your browser and system settings.',
  'browserNotifications.temporary':
    'This setting is saved for the current page only.',
};
export const BROWSER_NOTIFICATION_MESSAGES_JA: Record<
  string,
  BrowserNotificationMessage
> = {
  'browserNotifications.label': 'タスク通知',
  'browserNotifications.description':
    'このページがバックグラウンドにあるかフォーカスが外れているときに、現在のチャットや分割表示のチャットが完了・失敗・承認待ち・回答待ちになったら通知します。完了したターンではプロンプトと返信の抜粋を表示し、対応が必要なリマインダーではセッションのタイトルと待機状態を表示します。設定はこのブラウザーのこのサイトにのみ保存されます。ページは開いたままにしてください。',
  'browserNotifications.prompt': (v) => `プロンプト: ${v?.text ?? ''}`,
  'browserNotifications.reply': (v) => `返信: ${v?.text ?? ''}`,
  'browserNotifications.completed': 'このターンは完了しました。',
  'browserNotifications.failed':
    'このターンは失敗しました。戻って詳細を確認してください。',
  'browserNotifications.ended':
    'このターンは終了しました。戻って結果を確認してください。',
  'browserNotifications.approval':
    'このセッションにはあなたの承認が必要です。戻ってリクエストを確認してください。',
  'browserNotifications.question':
    'このセッションはあなたの回答を待っています。戻って回答してください。',
  'browserNotifications.allow': '通知を許可',
  'browserNotifications.enable': '通知を有効化',
  'browserNotifications.helpEnabled': 'このサイトで有効です。',
  'browserNotifications.helpWaiting': '通知はまだ許可されていません。',
  'browserNotifications.helpWhen':
    'このページがバックグラウンドにあるときや別のタブに切り替えたときに、現在のチャットが承認を必要としている、回答を待っている、完了した、または失敗したことを通知します。通知をクリックすると、承認や回答を行わずにそのチャットに戻ります。',
  'browserNotifications.helpSystem':
    'リマインダーが表示されない場合は、以下の手順でシステム通知を確認してください。',
  'browserNotifications.helpMac':
    'システム設定 → 通知を開きます。お使いのブラウザを選択し（Chrome の場合は、リストに Google Chrome Helper（Alerts）があればそれも確認してください）、通知とデスクトップのバナー/アラートを有効にします。「集中モード」の設定と、画面共有中に通知が許可されているかを確認してください。',
  'browserNotifications.helpWindows':
    '設定 → システム → 通知（Windows 10: 通知とアクション）を開きます。通知とお使いのブラウザを有効にし、通知バナーも有効にします。「応答不可」/「フォーカス アシスト」をオフにするか、そのルールでブラウザを許可してください。',
  'browserNotifications.enabled': '有効になりました。',
  'browserNotifications.disabled': '無効化しました。',
  'browserNotifications.waiting': 'ブラウザの許可を待っています。',
  'browserNotifications.denied':
    '通知がブロックされています。ブラウザーのサイト設定で許可してください。',
  'browserNotifications.unavailable':
    'このブラウザーまたはページのコンテキストでは通知を利用できません。',
  'browserNotifications.requesting': 'あなたの許可を待っています…',
  'browserNotifications.error':
    '通知を有効化または表示できません。ブラウザとシステムの設定を確認してください。',
  'browserNotifications.temporary':
    'この設定は現在のページにのみ保存されます。',
};

export const BROWSER_NOTIFICATION_MESSAGES_ZH: Record<
  string,
  BrowserNotificationMessage
> = {
  'browserNotifications.label': '任务通知',
  'browserNotifications.description':
    '页面在后台或窗口失焦时，提醒当前聊天和分屏聊天的回合结束、失败、需要审批或等待回答。回合结束通知包含提问和回复摘录；待处理提醒只显示会话标题和等待状态。仅保存在此浏览器站点；网页需保持打开。',
  'browserNotifications.prompt': (v) => `提问：${v?.text ?? ''}`,
  'browserNotifications.reply': (v) => `回复：${v?.text ?? ''}`,
  'browserNotifications.completed': '本轮已完成。',
  'browserNotifications.failed': '本轮执行失败，请返回查看。',
  'browserNotifications.ended': '本轮已结束，请返回查看结果。',
  'browserNotifications.approval': '此会话需要你的审批，请返回查看请求。',
  'browserNotifications.question': '此会话正在等待你的回答，请返回处理。',
  'browserNotifications.allow': '允许通知',
  'browserNotifications.enable': '开启通知',
  'browserNotifications.helpEnabled': '已为此站点开启通知。',
  'browserNotifications.helpWaiting': '尚未获得浏览器通知授权。',
  'browserNotifications.helpWhen':
    '页面在后台或者切换到其他页签时，当前聊天需要审批、等待回答、回合结束或失败会发送提醒，点击通知返回对应聊天，不会自动审批或回答。',
  'browserNotifications.helpSystem':
    '如果没有收到提醒，请按下方指引检查系统通知',
  'browserNotifications.helpIos':
    '在 iPhone 和 iPad 上，请将此应用添加到主屏幕并从主屏幕打开，才能接收网页推送通知。',
  'browserNotifications.helpMac':
    '打开“系统设置 → 通知”，选择浏览器（Chrome 如列有 Google Chrome Helper (Alerts)，也需检查），开启允许通知及桌面横幅／提醒。检查专注模式，以及屏幕共享时是否允许通知。',
  'browserNotifications.helpWindows':
    '打开“设置 → 系统 → 通知”（Windows 10 为“通知和操作”），开启通知及浏览器通知，并允许显示通知横幅。关闭“请勿打扰／专注助手”，或在其规则中允许浏览器通知。',
  'browserNotifications.helpOther':
    '无法识别你的浏览器或操作系统。请检查浏览器网站权限，以及此设备的系统通知设置。',
  'browserNotifications.enabled': '已开启。',
  'browserNotifications.disabled': '未开启。',
  'browserNotifications.waiting': '等待浏览器授权。',
  'browserNotifications.denied': '浏览器已阻止通知，请在浏览器站点设置中允许。',
  'browserNotifications.unavailable': '当前浏览器或页面环境无法使用通知。',
  'browserNotifications.requesting': '等待你的授权…',
  'browserNotifications.error': '无法启用或显示通知，请检查浏览器及系统设置。',
  'browserNotifications.temporary': '设置仅在当前页面有效。',
};

export const BROWSER_NOTIFICATION_MESSAGES_RU: Record<
  string,
  BrowserNotificationMessage
> = {
  'browserNotifications.label': 'Уведомления о задачах',
  'browserNotifications.description':
    'Уведомлять, когда текущий чат или чат в разделённом виде завершается, завершается с ошибкой, требует подтверждения или ждёт вашего ответа, пока эта страница в фоне или без фокуса. Завершённые ходы показывают фрагменты запроса и ответа; напоминания о действии показывают название сессии и статус ожидания. Сохраняется только для этого сайта в браузере; страница должна оставаться открытой.',
  'browserNotifications.prompt': (v) => `Запрос: ${v?.text ?? ''}`,
  'browserNotifications.reply': (v) => `Ответ: ${v?.text ?? ''}`,
  'browserNotifications.completed': 'Этот ход завершён.',
  'browserNotifications.failed':
    'Этот ход завершился с ошибкой. Вернитесь, чтобы посмотреть подробности.',
  'browserNotifications.ended':
    'Этот ход закончился. Вернитесь, чтобы проверить результат.',
  'browserNotifications.approval':
    'Этой сессии нужно ваше подтверждение. Вернитесь, чтобы просмотреть запрос.',
  'browserNotifications.question':
    'Эта сессия ждёт вашего ответа. Вернитесь, чтобы ответить.',
  'browserNotifications.allow': 'Разрешить уведомления',
  'browserNotifications.enable': 'Включить уведомления',
  'browserNotifications.helpEnabled': 'Включено для этого сайта.',
  'browserNotifications.helpWaiting': 'Уведомления ещё не разрешены.',
  'browserNotifications.helpWhen':
    'Пока эта страница в фоне или вы переключились на другую вкладку, приходят напоминания, когда текущий чат требует подтверждения, ждёт ответа, завершается или завершается с ошибкой. Нажатие уведомления возвращает к чату, не подтверждая и не отвечая.',
  'browserNotifications.helpSystem':
    'Если напоминания не появляются, выполните шаги ниже, чтобы проверить системные уведомления.',
  'browserNotifications.helpMac':
    'Откройте «Системные настройки → Уведомления». Выберите браузер (для Chrome также проверьте Google Chrome Helper (Alerts), если он есть), включите уведомления и баннеры/оповещения на рабочем столе. Проверьте Фокусирование и разрешены ли уведомления при демонстрации экрана.',
  'browserNotifications.helpWindows':
    'Откройте «Параметры → Система → Уведомления» (Windows 10: «Уведомления и действия»). Включите уведомления и браузер, включая баннеры. Отключите «Не беспокоить / Фокусировку внимания» или разрешите браузер в её правилах.',
  'browserNotifications.enabled': 'Включено.',
  'browserNotifications.disabled': 'Выключено.',
  'browserNotifications.waiting': 'Ожидание разрешения браузера.',
  'browserNotifications.denied':
    'Уведомления заблокированы. Разрешите их в настройках сайта браузера.',
  'browserNotifications.unavailable':
    'Уведомления недоступны в этом браузере или контексте страницы.',
  'browserNotifications.requesting': 'Ожидание вашего разрешения…',
  'browserNotifications.error':
    'Не удалось включить или показать уведомления. Проверьте настройки браузера и системы.',
  'browserNotifications.temporary':
    'Этот параметр сохраняется только для текущей страницы.',
};

export const BROWSER_NOTIFICATION_MESSAGES_AR: Record<
  string,
  BrowserNotificationMessage
> = {
  'browserNotifications.label': 'إشعارات المهام',
  'browserNotifications.description':
    'إرسال تنبيه عندما تنتهي المحادثة الحالية أو محادثة العرض المقسم أو تفشل أو تحتاج إلى موافقة أو تنتظر إجابتك أثناء وجود الصفحة في الخلفية أو خارج التركيز. تعرض الأدوار المكتملة مقتطفاً من الموجه والرد؛ وتعرض تذكيرات الإجراء عنوان الجلسة وحالة الانتظار. يُحفظ لهذا الموقع في المتصفح فقط؛ ويجب أن تبقى الصفحة مفتوحة.',
  'browserNotifications.prompt': (v) => `الموجه: ${v?.text ?? ''}`,
  'browserNotifications.reply': (v) => `الرد: ${v?.text ?? ''}`,
  'browserNotifications.completed': 'اكتمل هذا الدور.',
  'browserNotifications.failed': 'فشل هذا الدور. ارجع لعرض التفاصيل.',
  'browserNotifications.ended': 'انتهى هذا الدور. ارجع للتحقق من النتيجة.',
  'browserNotifications.approval':
    'تحتاج هذه الجلسة إلى موافقتك. ارجع لمراجعة الطلب.',
  'browserNotifications.question': 'تنتظر هذه الجلسة إجابتك. ارجع للرد.',
  'browserNotifications.allow': 'السماح بالإشعارات',
  'browserNotifications.enable': 'تفعيل الإشعارات',
  'browserNotifications.helpEnabled': 'مفعّلة لهذا الموقع.',
  'browserNotifications.helpWaiting': 'لم يُمنح إذن الإشعارات بعد.',
  'browserNotifications.helpWhen':
    'عند وجود الصفحة في الخلفية أو انتقالك إلى تبويب آخر، احصل على تذكيرات عندما تحتاج المحادثة الحالية إلى موافقة أو تنتظر إجابتك أو تنتهي أو تفشل. النقر على الإشعار يعيدك إلى المحادثة دون موافقة أو إجابة تلقائية.',
  'browserNotifications.helpSystem':
    'إذا لم تظهر التذكيرات، اتبع الخطوات أدناه لفحص إشعارات النظام.',
  'browserNotifications.helpMac':
    'افتح إعدادات النظام ← الإشعارات. اختر متصفحك (بالنسبة لـ Chrome تحقق أيضاً من Google Chrome Helper (Alerts) إن وُجد)، وفعّل الإشعارات وشعارات/تنبيهات سطح المكتب. تحقق من وضع التركيز وما إذا كانت الإشعارات مسموحة أثناء مشاركة الشاشة.',
  'browserNotifications.helpWindows':
    'افتح الإعدادات ← النظام ← الإشعارات (في Windows 10: الإشعارات والإجراءات). فعّل الإشعارات ومتصفحك بما في ذلك لافتات الإشعارات. أوقف عدم الإزعاج / مساعد التركيز، أو اسمح لمتصفحك ضمن قواعده.',
  'browserNotifications.enabled': 'مفعّلة.',
  'browserNotifications.disabled': 'معطّلة.',
  'browserNotifications.waiting': 'في انتظار إذن المتصفح.',
  'browserNotifications.denied':
    'الإشعارات محظورة. اسمح بها في إعدادات الموقع بالمتصفح.',
  'browserNotifications.unavailable':
    'الإشعارات غير متوفرة في هذا المتصفح أو سياق الصفحة.',
  'browserNotifications.requesting': 'في انتظار إذنك…',
  'browserNotifications.error':
    'تعذر تفعيل الإشعارات أو عرضها. تحقق من إعدادات المتصفح والنظام.',
  'browserNotifications.temporary': 'تم حفظ هذا الإعداد للصفحة الحالية فقط.',
};
