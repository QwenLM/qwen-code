type Message = string | ((vars?: Record<string, string | number>) => string);

export const ACTIVITY_MESSAGES_EN: Record<string, Message> = {
  'activity.title': 'Activity',
  'activity.open': 'View activity',
  'activity.close': 'Close activity view',
  'activity.options': 'Activity options',
  'activity.display': 'Display',
  'activity.priority': 'Priority',
  'activity.priorityOption': 'Priority section',
  'activity.pinned': 'Pinned',
  'activity.scheduled': 'Scheduled tasks',
  'activity.reset': 'Reset display options',
  'activity.clearRead': 'Clear read chats',
  'activity.markRead': 'Mark all as read',
  'activity.archive': 'Archive chats',
  'activity.archiveTitle': 'Archive conversations?',
  'activity.archiveDescription': (v) =>
    `Archive ${v?.count ?? 0} priority conversations. Recent and separately pinned conversations are not included.`,
  'activity.archiveRunning':
    'Running work in these conversations will stop. Undo restores conversations but does not restart work.',
  'activity.confirmArchive': 'Archive',
  'activity.confirmStopArchive': 'Stop and archive',
  'activity.archiveSkippedDetached': (v) =>
    `Skipped — detached background work is still running: ${v?.names ?? ''}.`,
  'activity.archiveAllGone':
    'The selected conversations are no longer in the list; they may have been archived or deleted elsewhere.',
  'activity.cancel': 'Cancel',
  'activity.undo': 'Undo',
  'activity.result': (v) =>
    `${v?.succeeded ?? 0} succeeded · ${v?.failed ?? 0} failed`,
  'activity.actionFailed':
    'The action failed. Your conversations remain available; please retry.',
  'activity.readDone': 'Priority conversations marked as read.',
  'activity.loading': 'Checking conversations…',
  'activity.unavailable': 'Some conversations are unavailable.',
  'activity.retry': 'Retry',
  'activity.empty': 'No conversations need attention.',
  'activity.recentEmpty': 'No recent conversations.',
  'activity.more': 'Show more',
  'activity.previewFailed': 'Preview unavailable',
  'activity.previewRetry': 'Retry preview',
  'activity.previewTooLarge': 'Preview unavailable: transcript too large',
  'activity.today': 'Today',
  'activity.yesterday': 'Yesterday',
};

export const ACTIVITY_MESSAGES_ZH: Record<string, Message> = {
  'activity.title': '活动',
  'activity.open': '查看活动',
  'activity.close': '关闭活动视图',
  'activity.options': '活动选项',
  'activity.display': '显示',
  'activity.priority': '优先处理',
  'activity.priorityOption': '优先处理分区',
  'activity.pinned': '置顶',
  'activity.scheduled': '包含定时任务',
  'activity.reset': '恢复默认显示选项',
  'activity.clearRead': '清除已读聊天',
  'activity.markRead': '将优先处理聊天标为已读',
  'activity.archive': '归档优先处理聊天',
  'activity.archiveTitle': '归档聊天？',
  'activity.archiveDescription': (v) =>
    `归档 ${v?.count ?? 0} 个优先处理聊天。最近聊天和单独置顶的聊天不包含在内。`,
  'activity.archiveRunning':
    '这些聊天中正在进行的工作将停止。撤销仅恢复聊天，不会重新启动工作。',
  'activity.confirmArchive': '归档',
  'activity.confirmStopArchive': '停止并归档',
  'activity.archiveSkippedDetached': (v) =>
    `已跳过仍有分离的后台任务在运行的聊天：${v?.names ?? ''}。`,
  'activity.archiveAllGone': '所选聊天已不在列表中，可能已在别处被归档或删除。',
  'activity.cancel': '取消',
  'activity.undo': '撤销归档',
  'activity.result': (v) =>
    `${v?.succeeded ?? 0} 个成功 · ${v?.failed ?? 0} 个失败`,
  'activity.actionFailed': '操作失败，聊天仍然保留，请重试。',
  'activity.readDone': '已将优先处理聊天标为已读。',
  'activity.loading': '正在检查聊天…',
  'activity.unavailable': '部分聊天暂时不可用。',
  'activity.retry': '重试',
  'activity.empty': '暂无需要关注的聊天。',
  'activity.recentEmpty': '暂无最近聊天。',
  'activity.more': '展开显示',
  'activity.previewFailed': '预览暂时不可用',
  'activity.previewRetry': '重试预览',
  'activity.previewTooLarge': '预览不可用：会话记录过大',
  'activity.today': '今天',
  'activity.yesterday': '昨天',
};

export const ACTIVITY_MESSAGES_RU: Record<string, Message> = {
  'activity.title': 'Активность',
  'activity.open': 'Показать активность',
  'activity.close': 'Закрыть вид активности',
  'activity.options': 'Параметры активности',
  'activity.display': 'Отображение',
  'activity.priority': 'Приоритет',
  'activity.priorityOption': 'Раздел приоритета',
  'activity.pinned': 'Закреплённые',
  'activity.scheduled': 'Запланированные задачи',
  'activity.reset': 'Сбросить параметры отображения',
  'activity.clearRead': 'Очистить прочитанные чаты',
  'activity.markRead': 'Отметить все как прочитанные',
  'activity.archive': 'Архивировать чаты',
  'activity.archiveTitle': 'Архивировать разговоры?',
  'activity.archiveDescription': (v) =>
    `Архивировать ${v?.count ?? 0} приоритетных разговоров. Недавние и отдельно закреплённые разговоры не входят.`,
  'activity.archiveRunning':
    'Идущая работа в этих разговорах остановится. Отмена восстанавливает разговоры, но не перезапускает работу.',
  'activity.confirmArchive': 'Архивировать',
  'activity.confirmStopArchive': 'Остановить и архивировать',
  'activity.archiveSkippedDetached': (v) =>
    `Пропущены разговоры, чья фоновая задача всё ещё выполняется отдельно: ${v?.names ?? ''}.`,
  'activity.archiveAllGone':
    'Выбранные разговоры больше не в списке; возможно, они были заархивированы или удалены в другом месте.',
  'activity.cancel': 'Отмена',
  'activity.undo': 'Отменить',
  'activity.result': (v) =>
    `${v?.succeeded ?? 0} успешно · ${v?.failed ?? 0} с ошибкой`,
  'activity.actionFailed':
    'Действие не удалось. Разговоры остаются доступны; повторите попытку.',
  'activity.readDone': 'Приоритетные разговоры отмечены как прочитанные.',
  'activity.loading': 'Проверка разговоров…',
  'activity.unavailable': 'Некоторые разговоры недоступны.',
  'activity.retry': 'Повторить',
  'activity.empty': 'Нет разговоров, требующих внимания.',
  'activity.recentEmpty': 'Нет недавних разговоров.',
  'activity.more': 'Показать ещё',
  'activity.previewFailed': 'Предпросмотр недоступен',
  'activity.previewRetry': 'Повторить предпросмотр',
  'activity.previewTooLarge':
    'Предпросмотр недоступен: журнал сеанса слишком велик',
  'activity.today': 'Сегодня',
  'activity.yesterday': 'Вчера',
};
