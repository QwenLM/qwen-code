/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const SESSION_STACK_MESSAGES_EN: Record<string, MessageEntry> = {
  'sidebar.sessionStackPosition': (v) =>
    `Stack ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sidebar.worktreeSleep.asleep': 'Worktree asleep',
  'sidebar.worktreeSleep.blocked': 'Worktree: restore blocked',
  'sidebar.worktreeSleep.unknown': 'Worktree: restore status unknown',
  'sidebar.worktreeSleep.overview': 'Restore via overview',
  'sidebar.sessionStackCurrent': 'current',
  'sidebar.sessionStackMember': (v) =>
    `Open stacked session: ${v?.['name'] ?? ''}`,
  'chatHeader.openStackUpstream': (v) =>
    `Open upstream session: ${v?.['name'] ?? ''}`,
  'chatHeader.chooseStackUpstream': 'Choose an upstream session',
  'sidebar.stackSync.retarget': 'Upstream merged',
  'sidebar.stackSync.retargetTo': (v) => `Retarget to ${v?.['branch'] ?? ''}`,
  'sidebar.stackSync.stale': 'Base differs',
  'sidebar.stackSync.blocked': 'Upstream blocked',
  'sidebar.stackSync.action': 'Sync with upstream',
  'sidebar.stackSync.target': (v) => `Downstream session: ${v?.['name'] ?? ''}`,
  'sidebar.stackSync.summaryMerged': (v) =>
    `PR #${v?.['number'] ?? ''} merged. The downstream branch needs a new base and a retargeted PR.`,
  'sidebar.stackSync.summaryStale': (v) =>
    `Upstream head ${v?.['sha'] ?? ''} differs from the recorded creation base; verify ancestry before rebasing.`,
  'sidebar.stackSync.summaryBlocked':
    'The upstream is blocked. Resolve it before syncing the downstream.',
  'sidebar.stackSync.summaryDependencyBlocked':
    'The upstream session is blocked. Resolve it before continuing.',
  'sidebar.stackSync.confirm': 'Send sync request',
  'sidebar.stackSync.cancel': 'Cancel',
  'sidebar.stackSync.sending': 'Sending…',
  'sidebar.stackSync.sent': 'Sync request sent',
  'sidebar.stackSync.running': 'Retarget in progress',
  'sidebar.stackSync.waiting': 'Session waiting for input',
  'sidebar.stackSync.pending': 'Base unconfirmed',
  'sidebar.stackSync.uncertain': 'Delivery and base unconfirmed',
  'sidebar.stackSync.stopped': 'Request failed or cancelled',
  'sidebar.stackSync.confirmed': 'Remote base confirmed',
  'sidebar.stackSync.check': 'Check base',
  'sidebar.stackSync.retry': 'Review retry',
  'sidebar.stackSync.failed': (v) => `Send failed: ${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': 'not accepted; retry in a moment',
  'sidebar.stackSync.queueBlocked':
    'This session cannot queue messages while a submit hook is active.',
  'sidebar.stackSync.close': 'Close',
};
export const SESSION_STACK_MESSAGES_JA: Record<string, MessageEntry> = {
  'sidebar.sessionStackPosition': (v) =>
    `スタック ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sidebar.worktreeSleep.asleep': '作業ツリーは休眠中',
  'sidebar.worktreeSleep.blocked': '作業ツリーの復元は現在不可',
  'sidebar.worktreeSleep.unknown': '作業ツリーの復元可否は不明',
  'sidebar.worktreeSleep.overview': '概要から復元',
  'sidebar.sessionStackCurrent': '現在',
  'sidebar.sessionStackMember': (v) =>
    `スタックされたセッションを開く: ${v?.['name'] ?? ''}`,
  'chatHeader.openStackUpstream': (v) =>
    `アップストリームセッションを開く: ${v?.['name'] ?? ''}`,
  'chatHeader.chooseStackUpstream': 'アップストリームセッションを選択',
  'sidebar.stackSync.retarget': 'アップストリームにマージ済み',
  'sidebar.stackSync.retargetTo': (v) => `対象を ${v?.['branch'] ?? ''} に変更`,
  'sidebar.stackSync.stale': 'ベースが異なる',
  'sidebar.stackSync.blocked': 'アップストリームがブロック中',
  'sidebar.stackSync.action': 'アップストリームと同期',
  'sidebar.stackSync.target': (v) => `下流セッション: ${v?.['name'] ?? ''}`,
  'sidebar.stackSync.summaryMerged': (v) =>
    `PR #${v?.['number'] ?? ''} マージされました。下流のブランチには新しいベースと PR のターゲット変更が必要です。`,
  'sidebar.stackSync.summaryStale': (v) =>
    `アップストリーム HEAD ${v?.['sha'] ?? ''} は記録された作成ベースと異なります。リベース前に祖先関係を確認してください。`,
  'sidebar.stackSync.summaryBlocked':
    'アップストリームがブロックされています。ダウンストリームを同期する前に解決してください。',
  'sidebar.stackSync.summaryDependencyBlocked':
    'アップストリームセッションがブロックされています。続行する前に解決してください。',
  'sidebar.stackSync.confirm': '同期リクエストを送信',
  'sidebar.stackSync.cancel': 'キャンセル',
  'sidebar.stackSync.sending': '送信中…',
  'sidebar.stackSync.sent': '同期リクエストを送信しました',
  'sidebar.stackSync.running': 'Retarget 実行中',
  'sidebar.stackSync.waiting': 'セッションは入力待ちです',
  'sidebar.stackSync.pending': 'ベース未確認',
  'sidebar.stackSync.uncertain': '送信結果とベースは未確認です',
  'sidebar.stackSync.stopped': 'リクエスト失敗またはキャンセル',
  'sidebar.stackSync.confirmed': 'リモートのベースを確認しました',
  'sidebar.stackSync.check': 'ベースを確認',
  'sidebar.stackSync.retry': '再試行を確認',
  'sidebar.stackSync.failed': (v) =>
    `送信に失敗しました: ${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused':
    '受理されませんでした。しばらくしてから再試行してください',
  'sidebar.stackSync.queueBlocked':
    '送信フックが有効なため、このセッションではメッセージをキューに追加できません。',
  'sidebar.stackSync.close': '閉じる',
};

export const SESSION_STACK_MESSAGES_ZH: Record<string, MessageEntry> = {
  'sidebar.sessionStackPosition': (v) =>
    `堆叠 ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sidebar.worktreeSleep.asleep': '工作树已休眠',
  'sidebar.worktreeSleep.blocked': '工作树恢复受阻',
  'sidebar.worktreeSleep.unknown': '工作树能否恢复尚不明确',
  'sidebar.worktreeSleep.overview': '前往总览恢复',
  'sidebar.sessionStackCurrent': '当前',
  'sidebar.sessionStackMember': (v) => `打开堆叠会话：${v?.['name'] ?? ''}`,
  'chatHeader.openStackUpstream': (v) => `打开上游会话：${v?.['name'] ?? ''}`,
  'chatHeader.chooseStackUpstream': '选择上游会话',
  'sidebar.stackSync.retarget': '上游已合入',
  'sidebar.stackSync.retargetTo': (v) =>
    `将目标分支改为 ${v?.['branch'] ?? ''}`,
  'sidebar.stackSync.stale': '基线不同',
  'sidebar.stackSync.blocked': '上游阻塞',
  'sidebar.stackSync.action': '同步上游',
  'sidebar.stackSync.target': (v) => `下游会话：${v?.['name'] ?? ''}`,
  'sidebar.stackSync.summaryMerged': (v) =>
    `PR #${v?.['number'] ?? ''} 已合入。下游分支需要换基线，并把 PR 的目标分支改过去。`,
  'sidebar.stackSync.summaryStale': (v) =>
    `上游 head ${v?.['sha'] ?? ''} 与记录的创建基线不同，请先验证祖先关系再 rebase。`,
  'sidebar.stackSync.summaryBlocked':
    '上游处于阻塞状态，请先解除后再同步下游。',
  'sidebar.stackSync.summaryDependencyBlocked':
    '上游会话处于阻塞状态，请先解除后再继续。',
  'sidebar.stackSync.confirm': '发送同步请求',
  'sidebar.stackSync.cancel': '取消',
  'sidebar.stackSync.sending': '发送中…',
  'sidebar.stackSync.sent': '同步请求已发送',
  'sidebar.stackSync.running': '正在执行 Retarget',
  'sidebar.stackSync.waiting': '会话等待人工处理',
  'sidebar.stackSync.pending': '目标分支待确认',
  'sidebar.stackSync.uncertain': '派发结果与目标分支待确认',
  'sidebar.stackSync.stopped': '请求失败或已取消',
  'sidebar.stackSync.confirmed': '已确认远端目标分支',
  'sidebar.stackSync.check': '核对目标分支',
  'sidebar.stackSync.retry': '查看并重试',
  'sidebar.stackSync.failed': (v) => `发送失败：${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': '未被接受，请稍后重试',
  'sidebar.stackSync.queueBlocked':
    '此会话的提交钩子处于启用状态，无法将消息加入队列。',
  'sidebar.stackSync.close': '关闭',
};

export const SESSION_STACK_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'sidebar.sessionStackPosition': (v) =>
    `堆疊 ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sidebar.worktreeSleep.asleep': '工作樹已休眠',
  'sidebar.worktreeSleep.blocked': '工作樹復原受阻',
  'sidebar.worktreeSleep.unknown': '工作樹能否復原尚不明確',
  'sidebar.worktreeSleep.overview': '前往總覽復原',
  'sidebar.sessionStackCurrent': '目前',
  'sidebar.sessionStackMember': (v) => `開啟堆疊會話：${v?.['name'] ?? ''}`,
  'chatHeader.openStackUpstream': (v) => `開啟上游會話：${v?.['name'] ?? ''}`,
  'chatHeader.chooseStackUpstream': '選擇上游會話',
  'sidebar.stackSync.retarget': '上游已合併',
  'sidebar.stackSync.retargetTo': (v) => `改以 ${v?.['branch'] ?? ''} 為目標`,
  'sidebar.stackSync.stale': '基線不同',
  'sidebar.stackSync.blocked': '上游阻塞',
  'sidebar.stackSync.action': '同步上游',
  'sidebar.stackSync.target': (v) => `下游工作階段：${v?.['name'] ?? ''}`,
  'sidebar.stackSync.summaryMerged': (v) =>
    `PR #${v?.['number'] ?? ''} 已合併。下游分支需要換基線，並把 PR 的目標分支改過去。`,
  'sidebar.stackSync.summaryStale': (v) =>
    `上游 head ${v?.['sha'] ?? ''} 與記錄的建立基線不同，請先驗證祖先關係再 rebase。`,
  'sidebar.stackSync.summaryBlocked':
    '上游處於阻塞狀態，請先解除後再同步下游。',
  'sidebar.stackSync.summaryDependencyBlocked':
    '上游工作階段處於阻塞狀態，請先解除後再繼續。',
  'sidebar.stackSync.confirm': '傳送同步請求',
  'sidebar.stackSync.cancel': '取消',
  'sidebar.stackSync.sending': '傳送中…',
  'sidebar.stackSync.sent': '同步請求已傳送',
  'sidebar.stackSync.running': '正在執行 Retarget',
  'sidebar.stackSync.waiting': '工作階段等待人工處理',
  'sidebar.stackSync.pending': '目標分支待確認',
  'sidebar.stackSync.uncertain': '傳送結果與目標分支待確認',
  'sidebar.stackSync.stopped': '請求失敗或已取消',
  'sidebar.stackSync.confirmed': '已確認遠端目標分支',
  'sidebar.stackSync.check': '核對目標分支',
  'sidebar.stackSync.retry': '查看並重試',
  'sidebar.stackSync.failed': (v) => `傳送失敗：${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': '未被接受，請稍後重試',
  'sidebar.stackSync.queueBlocked':
    '此工作階段的提交鉤子啟用中，無法將訊息加入佇列。',
  'sidebar.stackSync.close': '關閉',
};

export const SESSION_STACK_MESSAGES_RU: Record<string, MessageEntry> = {
  'sidebar.sessionStackPosition': (v) =>
    `Стек ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sidebar.worktreeSleep.asleep': 'Рабочее дерево спит',
  'sidebar.worktreeSleep.blocked': 'Восстановление дерева заблокировано',
  'sidebar.worktreeSleep.unknown': 'Неизвестно, можно ли восстановить дерево',
  'sidebar.worktreeSleep.overview': 'Восстановить через обзор',
  'sidebar.sessionStackCurrent': 'текущая',
  'sidebar.sessionStackMember': (v) =>
    `Открыть сессию стека: ${v?.['name'] ?? ''}`,
  'chatHeader.openStackUpstream': (v) =>
    `Открыть вышестоящую сессию: ${v?.['name'] ?? ''}`,
  'chatHeader.chooseStackUpstream': 'Выбрать вышестоящую сессию',
  'sidebar.stackSync.retarget': 'Верхний PR слит',
  'sidebar.stackSync.retargetTo': (v) =>
    `Сменить базу на ${v?.['branch'] ?? ''}`,
  'sidebar.stackSync.stale': 'База отличается',
  'sidebar.stackSync.blocked': 'Верхний заблокирован',
  'sidebar.stackSync.action': 'Синхронизировать с верхним',
  'sidebar.stackSync.target': (v) => `Нижняя сессия: ${v?.['name'] ?? ''}`,
  'sidebar.stackSync.summaryMerged': (v) =>
    `PR №${v?.['number'] ?? ''} слит. Нижней ветке нужна новая база и новая цель PR.`,
  'sidebar.stackSync.summaryStale': (v) =>
    `Head верхнего ${v?.['sha'] ?? ''} отличается от сохранённой базы создания; перед rebase проверьте родство коммитов.`,
  'sidebar.stackSync.summaryBlocked':
    'Верхний заблокирован. Устраните это до синхронизации нижнего.',
  'sidebar.stackSync.summaryDependencyBlocked':
    'Вышестоящая сессия заблокирована. Устраните это перед продолжением.',
  'sidebar.stackSync.confirm': 'Отправить запрос',
  'sidebar.stackSync.cancel': 'Отмена',
  'sidebar.stackSync.sending': 'Отправка…',
  'sidebar.stackSync.sent': 'Запрос отправлен',
  'sidebar.stackSync.running': 'Смена базы выполняется',
  'sidebar.stackSync.waiting': 'Сеанс ожидает ввода',
  'sidebar.stackSync.pending': 'База не подтверждена',
  'sidebar.stackSync.uncertain': 'Отправка и база не подтверждены',
  'sidebar.stackSync.stopped': 'Запрос завершился ошибкой или отменён',
  'sidebar.stackSync.confirmed': 'Удалённая база подтверждена',
  'sidebar.stackSync.check': 'Проверить базу',
  'sidebar.stackSync.retry': 'Проверить и повторить',
  'sidebar.stackSync.failed': (v) => `Ошибка отправки: ${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': 'не принято; повторите через мгновение',
  'sidebar.stackSync.queueBlocked':
    'В этом сеансе нельзя поставить сообщение в очередь, пока активен хук отправки.',
  'sidebar.stackSync.close': 'Закрыть',
};

export const SESSION_STACK_MESSAGES_AR: Record<string, MessageEntry> = {
  'sidebar.sessionStackPosition': (v) =>
    `المكدس ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sidebar.worktreeSleep.asleep': 'شجرة العمل في وضع السكون',
  'sidebar.worktreeSleep.blocked': 'استعادة شجرة العمل متعذرة حاليًا',
  'sidebar.worktreeSleep.unknown': 'إمكانية استعادة شجرة العمل غير معروفة',
  'sidebar.worktreeSleep.overview': 'الاستعادة من النظرة العامة',
  'sidebar.sessionStackCurrent': 'الحالية',
  'sidebar.sessionStackMember': (v) => `فتح جلسة المكدس: ${v?.['name'] ?? ''}`,
  'chatHeader.openStackUpstream': (v) =>
    `فتح جلسة الأساس: ${v?.['name'] ?? ''}`,
  'chatHeader.chooseStackUpstream': 'اختيار جلسة الأساس',
  'sidebar.stackSync.retarget': 'تم دمج المنبع',
  'sidebar.stackSync.retargetTo': (v) =>
    `تغيير الهدف إلى ${v?.['branch'] ?? ''}`,
  'sidebar.stackSync.stale': 'القاعدة مختلفة',
  'sidebar.stackSync.blocked': 'المنبع محظور',
  'sidebar.stackSync.action': 'المزامنة مع المنبع',
  'sidebar.stackSync.target': (v) => `جلسة المصب: ${v?.['name'] ?? ''}`,
  'sidebar.stackSync.summaryMerged': (v) =>
    `تم دمج PR #${v?.['number'] ?? ''}. يحتاج فرع المصب إلى قاعدة جديدة وهدف PR جديد.`,
  'sidebar.stackSync.summaryStale': (v) =>
    `رأس المنبع ${v?.['sha'] ?? ''} يختلف عن قاعدة الإنشاء المسجلة؛ تحقق من السلف قبل إعادة الأساس.`,
  'sidebar.stackSync.summaryBlocked':
    'المنبع محظور. عالج ذلك قبل مزامنة المصب.',
  'sidebar.stackSync.summaryDependencyBlocked':
    'جلسة المنبع محظورة. عالج ذلك قبل المتابعة.',
  'sidebar.stackSync.confirm': 'إرسال طلب المزامنة',
  'sidebar.stackSync.cancel': 'إلغاء',
  'sidebar.stackSync.sending': 'جارٍ الإرسال…',
  'sidebar.stackSync.sent': 'تم إرسال طلب المزامنة',
  'sidebar.stackSync.running': 'جارٍ تغيير الفرع الهدف',
  'sidebar.stackSync.waiting': 'الجلسة بانتظار إدخال',
  'sidebar.stackSync.pending': 'الفرع الهدف غير مؤكد',
  'sidebar.stackSync.uncertain': 'الإرسال والفرع الهدف غير مؤكدين',
  'sidebar.stackSync.stopped': 'فشل الطلب أو أُلغي',
  'sidebar.stackSync.confirmed': 'تم تأكيد الفرع الهدف البعيد',
  'sidebar.stackSync.check': 'تحقق من الفرع الهدف',
  'sidebar.stackSync.retry': 'مراجعة إعادة المحاولة',
  'sidebar.stackSync.failed': (v) => `فشل الإرسال: ${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': 'غير مقبول؛ أعد المحاولة بعد قليل',
  'sidebar.stackSync.queueBlocked':
    'لا يمكن لهذه الجلسة وضع الرسائل في قائمة الانتظار أثناء تفعيل خطاف الإرسال.',
  'sidebar.stackSync.close': 'إغلاق',
};
