export const MANAGED_LIFECYCLE_MESSAGES_EN = {
  'managed.sessionActions': 'Session actions',
  'managed.historyFilter': 'Session history filter',
  'managed.history.unarchived': 'Sessions',
  'managed.history.archived': 'Archived',
  'managed.exportHtml': 'Export HTML',
  'managed.exportMarkdown': 'Export Markdown',
  'managed.exportHtmlDescription':
    'Offline reading; scripts and remote images are blocked.',
  'managed.exportMarkdownDescription':
    'Original source may contain HTML and remote image links. Use a viewer that blocks scripts and remote requests.',
  'managed.exportFailed':
    'Could not export this conversation. Check access and connection, then retry.',
  'managed.exporting': 'Preparing export…',
  'managed.exportNotReady':
    'Conversation history is still syncing. Please retry shortly.',
  'managed.exportTooLarge':
    'This conversation exceeds the 32 MiB export limit.',
  'managed.result.downloadTooLarge': (v?: Record<string, string | number>) =>
    `Outputs larger than ${v?.limit ?? ''} require a browser or host that supports streaming downloads.`,
  'managed.exportChanged':
    'The export snapshot is no longer available. Please start a new export.',
  'managed.sessionState.active': 'Active',
  'managed.sessionState.closing': 'Closing',
  'managed.sessionState.close_failed': 'Close failed',
  'managed.sessionState.closed': 'Closed · read only',
  'managed.sessionState.archiving': 'Archiving',
  'managed.sessionState.archived': 'Archived · read only',
  'managed.sessionState.deleting': 'Deleting',
  'managed.sessionState.delete_failed': 'Delete failed',
  'managed.sessionState.deleted': 'Deleted',
  'managed.lifecycle.close': 'Close session',
  'managed.lifecycle.close_archive': 'Close and archive',
  'managed.lifecycle.archive': 'Archive',
  'managed.lifecycle.unarchive': 'Restore from archive',
  'managed.lifecycle.delete': 'Delete session',
  'managed.lifecycle.submitting': 'Submitting operation',
  'managed.lifecycle.pending': 'Operation accepted',
  'managed.lifecycle.running': 'Processing',
  'managed.lifecycle.recovery_blocked': 'Waiting for recovery',
  'managed.lifecycle.failed': 'Operation failed',
  'managed.lifecycle.unconfirmed': 'Outcome unconfirmed',
  'managed.lifecycle.retry': 'Retry operation',
  'managed.lifecycle.confirm': 'Check operation',
  'managed.lifecycle.deleteDescription':
    'Delete this session permanently? Shared Workspace files and other sessions are retained.',
  'managed.lifecycle.closeDescription':
    'This session will become read only. You can view and export its history, but cannot continue the conversation. Shared Workspace files are retained.',
  'managed.lifecycle.archiveIncomplete':
    'The session is closed; archiving has not completed.',
  'managed.lifecycle.openTask': 'Open task',
  'managed.lifecycle.stopFirst': 'Stop the running task first, then try again.',
  'managed.lifecycle.storageUnavailable':
    'Browser storage is unavailable. The operation could not be safely saved.',
  'managed.lifecycle.closingInProgress':
    'Closing this session… New messages are disabled until closing is confirmed.',
  'managed.lifecycle.deletingInProgress':
    'Deleting this session… New messages are disabled until deletion is confirmed.',
  'managed.lifecycle.closeFailed':
    'Closing this session failed. The session is not closed yet.',
  'managed.lifecycle.deleteFailed':
    'Deleting this session failed. The session has not been deleted yet.',
  'managed.lifecycle.workspaceBusy':
    'The workspace is still busy. Wait for active work to finish, then retry.',
};
export const MANAGED_LIFECYCLE_MESSAGES_JA = {
  'managed.sessionActions': 'セッションアクション',
  'managed.historyFilter': 'セッション履歴フィルター',
  'managed.history.unarchived': 'セッション',
  'managed.history.archived': 'アーカイブ済み',
  'managed.exportHtml': 'HTML をエクスポート',
  'managed.exportMarkdown': 'Markdown をエクスポート',
  'managed.exportHtmlDescription':
    'オフライン閲覧中です。スクリプトとリモート画像はブロックされています。',
  'managed.exportMarkdownDescription':
    '元のソースには HTML やリモート画像のリンクが含まれる場合があります。スクリプトとリモートリクエストをブロックするビューアーを使用してください。',
  'managed.exportFailed':
    'この会話をエクスポートできませんでした。アクセス権と接続を確認して、再試行してください。',
  'managed.exporting': 'エクスポートを準備中…',
  'managed.exportNotReady':
    '会話履歴をまだ同期中です。しばらくしてから再試行してください。',
  'managed.exportTooLarge':
    'この会話はエクスポートの上限である 32 MiB を超えています。',
  'managed.result.downloadTooLarge': (v?: Record<string, string | number>) =>
    `次のサイズを超える出力 ${v?.limit ?? ''} には、ストリーミングダウンロードに対応したブラウザまたはホストが必要です。`,
  'managed.exportChanged':
    'エクスポートのスナップショットは利用できなくなりました。新しいエクスポートを開始してください。',
  'managed.sessionState.active': 'アクティブ',
  'managed.sessionState.closing': 'クローズ中',
  'managed.sessionState.close_failed': 'クローズ失敗',
  'managed.sessionState.closed': 'クローズ済み · 読み取り専用',
  'managed.sessionState.archiving': 'アーカイブ中',
  'managed.sessionState.archived': 'アーカイブ済み · 読み取り専用',
  'managed.sessionState.deleting': '削除中',
  'managed.sessionState.delete_failed': '削除失敗',
  'managed.sessionState.deleted': '削除済み',
  'managed.lifecycle.close': 'セッションを閉じる',
  'managed.lifecycle.close_archive': '閉じてアーカイブ',
  'managed.lifecycle.archive': 'アーカイブ',
  'managed.lifecycle.unarchive': 'アーカイブから復元',
  'managed.lifecycle.delete': 'セッションを削除',
  'managed.lifecycle.submitting': '操作を送信中',
  'managed.lifecycle.pending': '操作を受け付けました',
  'managed.lifecycle.running': '処理中',
  'managed.lifecycle.recovery_blocked': '復旧を待機中',
  'managed.lifecycle.failed': '操作に失敗しました',
  'managed.lifecycle.unconfirmed': '結果は未確認',
  'managed.lifecycle.retry': '操作を再試行',
  'managed.lifecycle.confirm': '動作を確認',
  'managed.lifecycle.deleteDescription':
    'このセッションを完全に削除しますか? 共有ワークスペースのファイルと他のセッションは保持されます。',
  'managed.lifecycle.closeDescription':
    'このセッションは読み取り専用になります。履歴の表示とエクスポートはできますが、会話を続けることはできません。共有 Workspace のファイルは保持されます。',
  'managed.lifecycle.archiveIncomplete':
    'セッションは閉じられていますが、アーカイブは完了していません。',
  'managed.lifecycle.openTask': 'タスクを開く',
  'managed.lifecycle.stopFirst':
    '先に実行中のタスクを停止してから、もう一度お試しください。',
  'managed.lifecycle.storageUnavailable':
    'ブラウザのストレージが利用できません。操作を安全に保存できませんでした。',
  'managed.lifecycle.closingInProgress':
    'このセッションをクローズしています… 完了が確認されるまで新しいメッセージは送信できません。',
  'managed.lifecycle.deletingInProgress':
    'このセッションを削除しています… 完了が確認されるまで新しいメッセージは送信できません。',
  'managed.lifecycle.closeFailed':
    'このセッションのクローズに失敗しました。セッションはまだクローズされていません。',
  'managed.lifecycle.deleteFailed':
    'このセッションの削除に失敗しました。セッションはまだ削除されていません。',
  'managed.lifecycle.workspaceBusy':
    'ワークスペースはまだ使用中です。進行中の処理が終わってから再試行してください。',
  'managed.gitChanges.title': 'セッション変更',
  'managed.gitChanges.download': 'パッチをダウンロード',
  'managed.gitChanges.preparing': 'パッチを準備中…',
  'managed.gitChanges.summary': (v?: Record<string, string | number>) =>
    `${v?.base} からの差分 · ${v?.count} 件のファイル`,
  'managed.gitChanges.empty': '差分はありません',
  'managed.gitChanges.tooLarge':
    '結果が大きすぎます。変更を減らして更新してください。',
  'managed.gitChanges.binary':
    'バイナリ変更が含まれているためパッチをダウンロードできません。',
  'managed.gitChanges.error':
    'セッション変更を取得できませんでした。更新して再試行してください。',
  'managed.gitChanges.exportError':
    'パッチをダウンロードできませんでした。更新して再試行してください。',
};

export const MANAGED_LIFECYCLE_MESSAGES_ZH = {
  'managed.sessionActions': '会话操作',
  'managed.historyFilter': '会话历史筛选',
  'managed.history.unarchived': '会话',
  'managed.history.archived': '已归档',
  'managed.exportHtml': '导出 HTML',
  'managed.exportMarkdown': '导出 Markdown',
  'managed.exportHtmlDescription': '离线阅读；不执行脚本，不加载远程图片。',
  'managed.exportMarkdownDescription':
    '原始文本保留 HTML 和远程图片链接，请使用禁用脚本和远程请求的阅读器。',
  'managed.exportFailed': '无法导出此会话，请检查访问权限和网络后重试。',
  'managed.exporting': '正在准备导出…',
  'managed.exportNotReady': '会话历史仍在同步，请稍后重试。',
  'managed.exportTooLarge': '此会话超出 32 MiB 导出限制。',
  'managed.result.downloadTooLarge': (v?: Record<string, string | number>) =>
    `超过 ${v?.limit ?? ''} 的输出需要支持流式下载的浏览器或宿主环境。`,
  'managed.exportChanged': '导出快照已不可用，请重新发起导出。',
  'managed.sessionState.active': '活动',
  'managed.sessionState.closing': '关闭中',
  'managed.sessionState.close_failed': '关闭失败',
  'managed.sessionState.closed': '已关闭 · 只读',
  'managed.sessionState.archiving': '归档中',
  'managed.sessionState.archived': '已归档 · 只读',
  'managed.sessionState.deleting': '删除中',
  'managed.sessionState.delete_failed': '删除失败',
  'managed.sessionState.deleted': '已删除',
  'managed.lifecycle.close': '关闭会话',
  'managed.lifecycle.close_archive': '关闭并归档',
  'managed.lifecycle.archive': '归档',
  'managed.lifecycle.unarchive': '恢复归档',
  'managed.lifecycle.delete': '删除会话',
  'managed.lifecycle.submitting': '正在提交操作',
  'managed.lifecycle.pending': '操作已受理',
  'managed.lifecycle.running': '处理中',
  'managed.lifecycle.recovery_blocked': '等待恢复',
  'managed.lifecycle.failed': '操作失败',
  'managed.lifecycle.unconfirmed': '结果待确认',
  'managed.lifecycle.retry': '重试操作',
  'managed.lifecycle.confirm': '确认操作状态',
  'managed.lifecycle.deleteDescription':
    '永久删除此会话？共享 Workspace 文件和其他会话将保留。',
  'managed.lifecycle.closeDescription':
    '此会话将变为只读。你可以查看和导出历史，但不能继续对话。共享 Workspace 文件将保留。',
  'managed.lifecycle.archiveIncomplete': '会话已关闭，归档尚未完成。',
  'managed.lifecycle.openTask': '查看任务',
  'managed.lifecycle.stopFirst': '请先停止正在运行的任务，再重试。',
  'managed.lifecycle.storageUnavailable':
    '浏览器存储不可用，无法可靠保存本次操作。',
  'managed.lifecycle.closingInProgress':
    '正在关闭此会话… 在确认关闭完成前暂不可发送新消息。',
  'managed.lifecycle.deletingInProgress':
    '正在删除此会话… 在确认删除完成前暂不可发送新消息。',
  'managed.lifecycle.closeFailed': '关闭此会话失败，会话尚未关闭。',
  'managed.lifecycle.deleteFailed': '删除此会话失败，会话尚未删除。',
  'managed.lifecycle.workspaceBusy':
    '工作空间仍处于忙碌状态，请等待进行中的操作结束后重试。',
};

export const MANAGED_LIFECYCLE_MESSAGES_RU = {
  'managed.sessionActions': 'Действия сессии',
  'managed.historyFilter': 'Фильтр истории сессий',
  'managed.history.unarchived': 'Сессии',
  'managed.history.archived': 'Архив',
  'managed.exportHtml': 'Экспорт HTML',
  'managed.exportMarkdown': 'Экспорт Markdown',
  'managed.exportHtmlDescription':
    'Офлайн-чтение; скрипты и удалённые изображения блокируются.',
  'managed.exportMarkdownDescription':
    'Исходный текст может содержать HTML и ссылки на удалённые изображения. Используйте просмотрщик, который блокирует скрипты и удалённые запросы.',
  'managed.exportFailed':
    'Не удалось экспортировать этот разговор. Проверьте доступ и соединение, затем повторите.',
  'managed.exporting': 'Подготовка экспорта…',
  'managed.exportNotReady':
    'История разговора ещё синхронизируется. Повторите чуть позже.',
  'managed.exportTooLarge': 'Этот разговор превышает лимит экспорта 32 MiB.',
  'managed.result.downloadTooLarge': (v?: Record<string, string | number>) =>
    `Для загрузки вывода размером более ${v?.limit ?? ''} требуется браузер или хост с поддержкой потокового сохранения.`,
  'managed.exportChanged':
    'Снимок экспорта больше недоступен. Начните новый экспорт.',
  'managed.sessionState.active': 'Активна',
  'managed.sessionState.closing': 'Закрывается',
  'managed.sessionState.close_failed': 'Ошибка закрытия',
  'managed.sessionState.closed': 'Закрыта · только чтение',
  'managed.sessionState.archiving': 'Архивируется',
  'managed.sessionState.archived': 'В архиве · только чтение',
  'managed.sessionState.deleting': 'Удаляется',
  'managed.sessionState.delete_failed': 'Ошибка удаления',
  'managed.sessionState.deleted': 'Удалена',
  'managed.lifecycle.close': 'Закрыть сессию',
  'managed.lifecycle.close_archive': 'Закрыть и архивировать',
  'managed.lifecycle.archive': 'Архивировать',
  'managed.lifecycle.unarchive': 'Восстановить из архива',
  'managed.lifecycle.delete': 'Удалить сессию',
  'managed.lifecycle.submitting': 'Отправка операции',
  'managed.lifecycle.pending': 'Операция принята',
  'managed.lifecycle.running': 'Обработка',
  'managed.lifecycle.recovery_blocked': 'Ожидание восстановления',
  'managed.lifecycle.failed': 'Операция не удалась',
  'managed.lifecycle.unconfirmed': 'Результат не подтверждён',
  'managed.lifecycle.retry': 'Повторить операцию',
  'managed.lifecycle.confirm': 'Проверить операцию',
  'managed.lifecycle.deleteDescription':
    'Удалить эту сессию безвозвратно? Общие файлы Workspace и другие сессии сохраняются.',
  'managed.lifecycle.closeDescription':
    'Сессия станет только для чтения. Можно просматривать и экспортировать историю, но нельзя продолжить разговор. Общие файлы Workspace сохраняются.',
  'managed.lifecycle.archiveIncomplete':
    'Сессия закрыта; архивирование не завершено.',
  'managed.lifecycle.openTask': 'Открыть задачу',
  'managed.lifecycle.stopFirst':
    'Сначала остановите выполняющуюся задачу, затем повторите.',
  'managed.lifecycle.storageUnavailable':
    'Хранилище браузера недоступно. Операцию нельзя было безопасно сохранить.',
  'managed.lifecycle.closingInProgress':
    'Закрытие сессии… Новые сообщения отключены до подтверждения закрытия.',
  'managed.lifecycle.deletingInProgress':
    'Удаление сессии… Новые сообщения отключены до подтверждения удаления.',
  'managed.lifecycle.closeFailed':
    'Не удалось закрыть сессию. Сессия ещё не закрыта.',
  'managed.lifecycle.deleteFailed':
    'Не удалось удалить сессию. Сессия ещё не удалена.',
  'managed.lifecycle.workspaceBusy':
    'Рабочая область всё ещё занята. Дождитесь завершения активной работы и повторите попытку.',
  'managed.gitChanges.title': 'Изменения сессии',
  'managed.gitChanges.download': 'Скачать патч',
  'managed.gitChanges.preparing': 'Подготовка патча…',
  'managed.gitChanges.summary': (v?: Record<string, string | number>) =>
    `Чистые изменения с ${v?.base} · файлов: ${v?.count}`,
  'managed.gitChanges.empty': 'Нет чистых изменений',
  'managed.gitChanges.tooLarge':
    'Результат слишком большой. Уменьшите изменения и обновите.',
  'managed.gitChanges.binary': 'Патч недоступен для бинарных изменений.',
  'managed.gitChanges.error':
    'Изменения сессии недоступны. Обновите и повторите.',
  'managed.gitChanges.exportError':
    'Не удалось скачать патч. Обновите и повторите.',
};

export const MANAGED_LIFECYCLE_MESSAGES_AR = {
  'managed.sessionActions': 'إجراءات الجلسة',
  'managed.historyFilter': 'تصفية سجل الجلسات',
  'managed.history.unarchived': 'الجلسات',
  'managed.history.archived': 'المؤرشفة',
  'managed.exportHtml': 'تصدير HTML',
  'managed.exportMarkdown': 'تصدير Markdown',
  'managed.exportHtmlDescription':
    'قراءة دون اتصال؛ يتم حظر السكربتات والصور البعيدة.',
  'managed.exportMarkdownDescription':
    'قد يحتوي المصدر الأصلي على HTML وروابط صور بعيدة. استخدم عارضاً يحظر السكربتات والطلبات البعيدة.',
  'managed.exportFailed':
    'تعذر تصدير هذه المحادثة. تحقق من الصلاحيات والاتصال ثم أعد المحاولة.',
  'managed.exporting': 'جارٍ تحضير التصدير…',
  'managed.exportNotReady':
    'لا يزال سجل المحادثة قيد المزامنة. أعد المحاولة بعد قليل.',
  'managed.exportTooLarge': 'تتجاوز هذه المحادثة حد التصدير البالغ 32 MiB.',
  'managed.result.downloadTooLarge': (v?: Record<string, string | number>) =>
    `تتطلب المخرجات الأكبر من ${v?.['limit'] ?? ''} متصفحًا أو مضيفًا يدعم التنزيل المتدفق.`,
  'managed.exportChanged': 'لم تعد لقطة التصدير متاحة. ابدأ تصديراً جديداً.',
  'managed.sessionState.active': 'نشطة',
  'managed.sessionState.closing': 'قيد الإغلاق',
  'managed.sessionState.close_failed': 'فشل الإغلاق',
  'managed.sessionState.closed': 'مغلقة · للقراءة فقط',
  'managed.sessionState.archiving': 'قيد الأرشفة',
  'managed.sessionState.archived': 'مؤرشفة · للقراءة فقط',
  'managed.sessionState.deleting': 'قيد الحذف',
  'managed.sessionState.delete_failed': 'فشل الحذف',
  'managed.sessionState.deleted': 'محذوفة',
  'managed.lifecycle.close': 'إغلاق الجلسة',
  'managed.lifecycle.close_archive': 'إغلاق وأرشفة',
  'managed.lifecycle.archive': 'أرشفة',
  'managed.lifecycle.unarchive': 'استعادة من الأرشيف',
  'managed.lifecycle.delete': 'حذف الجلسة',
  'managed.lifecycle.submitting': 'جارٍ إرسال العملية',
  'managed.lifecycle.pending': 'تم قبول العملية',
  'managed.lifecycle.running': 'قيد المعالجة',
  'managed.lifecycle.recovery_blocked': 'في انتظار الاسترداد',
  'managed.lifecycle.failed': 'فشلت العملية',
  'managed.lifecycle.unconfirmed': 'النتيجة غير مؤكدة',
  'managed.lifecycle.retry': 'إعادة محاولة العملية',
  'managed.lifecycle.confirm': 'التحقق من العملية',
  'managed.lifecycle.deleteDescription':
    'هل تريد حذف هذه الجلسة نهائياً؟ يتم الاحتفاظ بملفات مساحة العمل المشتركة والجلسات الأخرى.',
  'managed.lifecycle.closeDescription':
    'ستصبح هذه الجلسة للقراءة فقط. يمكنك عرض سجلها وتصديره، لكن لا يمكنك متابعة المحادثة. ويتم الاحتفاظ بملفات مساحة العمل المشتركة.',
  'managed.lifecycle.archiveIncomplete': 'الجلسة مغلقة؛ ولم تكتمل الأرشفة بعد.',
  'managed.lifecycle.openTask': 'فتح المهمة',
  'managed.lifecycle.stopFirst':
    'أوقف المهمة قيد التشغيل أولاً، ثم حاول مجدداً.',
  'managed.lifecycle.storageUnavailable':
    'تخزين المتصفح غير متاح. تعذر حفظ العملية بأمان.',
  'managed.lifecycle.closingInProgress':
    'جارٍ إغلاق هذه الجلسة… تم تعطيل الرسائل الجديدة حتى يتم تأكيد الإغلاق.',
  'managed.lifecycle.deletingInProgress':
    'جارٍ حذف هذه الجلسة… تم تعطيل الرسائل الجديدة حتى يتم تأكيد الحذف.',
  'managed.lifecycle.closeFailed': 'فشل إغلاق هذه الجلسة. لم تُغلق الجلسة بعد.',
  'managed.lifecycle.deleteFailed': 'فشل حذف هذه الجلسة. لم تُحذف الجلسة بعد.',
  'managed.lifecycle.workspaceBusy':
    'مساحة العمل لا تزال مشغولة. انتظر انتهاء العمل النشط ثم أعد المحاولة.',
  'managed.gitChanges.title': 'تغييرات الجلسة',
  'managed.gitChanges.download': 'تنزيل التصحيح',
  'managed.gitChanges.preparing': 'جارٍ تحضير التصحيح…',
  'managed.gitChanges.summary': (v?: Record<string, string | number>) =>
    `عدد الملفات المتغيرة: ${v?.count} · منذ ${v?.base}`,
  'managed.gitChanges.empty': 'لا توجد تغييرات صافية',
  'managed.gitChanges.tooLarge':
    'النتيجة كبيرة جداً. قلّل التغييرات وحدّث الصفحة.',
  'managed.gitChanges.binary': 'التصحيح غير متاح للتغييرات الثنائية.',
  'managed.gitChanges.error':
    'تعذر تحميل تغييرات الجلسة. حدّث الصفحة للمحاولة مرة أخرى.',
  'managed.gitChanges.exportError':
    'تعذر تنزيل التصحيح. حدّث الصفحة للمحاولة مرة أخرى.',
};
