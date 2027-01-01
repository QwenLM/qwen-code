/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN: Record<
  string,
  MessageEntry
> = {
  'workspaceArtifactLibrary.title': 'Artifacts',
  'workspaceArtifactLibrary.description':
    'Artifacts produced across this workspace’s sessions.',
  'workspaceArtifactLibrary.type': 'Artifact type',
  'workspaceArtifactLibrary.allTypes': 'All types',
  'workspaceArtifactLibrary.web': 'Web pages',
  'workspaceArtifactLibrary.document': 'Documents',
  'workspaceArtifactLibrary.image': 'Images',
  'workspaceArtifactLibrary.table': 'Spreadsheets',
  'workspaceArtifactLibrary.media': 'Audio & video',
  'workspaceArtifactLibrary.other': 'Other',
  'workspaceArtifactLibrary.source': 'Source session',
  'workspaceArtifactLibrary.allSessions': 'All sessions',
  'workspaceArtifactLibrary.state': 'Session status',
  'workspaceArtifactLibrary.allStates': 'All statuses',
  'workspaceArtifactLibrary.sort': 'Sort by',
  'workspaceArtifactLibrary.time': 'Newest first',
  'workspaceArtifactLibrary.name': 'Name (A–Z)',
  'workspaceArtifactLibrary.size': 'Largest first',
  'workspaceArtifactLibrary.results': 'Results',
  'workspaceArtifactLibrary.filterPlaceholder': 'Filter artifacts or sessions…',
  'workspaceArtifactLibrary.scanning': 'Scanning sessions…',
  'workspaceArtifactLibrary.enumerationComplete': 'Enumeration finished',
  'workspaceArtifactLibrary.finishedWithErrors':
    'Scan finished with per-session failures',
  'workspaceArtifactLibrary.partialBanner':
    'Scan ended before completion; showing partial results.',
  'workspaceArtifactLibrary.empty':
    'No artifacts have been produced in this workspace yet.',
  'workspaceArtifactLibrary.emptyInWorkspace': (v) =>
    `No artifacts have been produced in ${v?.workspace ?? ''} yet.`,
  'workspaceArtifactLibrary.managedFallbackNotice': (v) =>
    `Managed artifacts are unavailable for ${v?.managedWorkspace ?? ''}; showing local daemon artifacts for ${v?.daemonWorkspace ?? ''}.`,
  'workspaceArtifactLibrary.managedUnboundNotice': (v) =>
    `The active Managed conversation has no bound workspace; showing local daemon artifacts for ${v?.daemonWorkspace ?? ''}.`,
  'workspaceArtifactLibrary.filterEmpty':
    'No artifacts match the current filter.',
  'workspaceArtifactLibrary.persistenceUnavailable':
    'Artifact persistence is disabled on this daemon.',
  'workspaceArtifactLibrary.runtimeUnavailable':
    'The workspace runtime is unavailable.',
  'workspaceArtifactLibrary.loadFailed': 'Could not load the artifact library:',
  'workspaceArtifactLibrary.sessionErrorsTitle': 'Per-session scan failures',
  'workspaceArtifactLibrary.sessionFallback': 'Session',
  'workspaceArtifactLibrary.archivedBadge': 'Archived',
  'workspaceArtifactLibrary.activeBadge': 'Active',
  'workspaceArtifactLibrary.openSession': 'Open session',
  'workspaceArtifactLibrary.jumpToPreview': 'Open session to preview',
  'workspaceArtifactLibrary.selectPrompt':
    'Select an artifact to preview it here.',
  'workspaceArtifactLibrary.loadMore': 'Show more',
  'workspaceArtifactLibrary.refresh': 'Refresh',
  'workspaceArtifactLibrary.retry': 'Retry',
};
export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_JA: Record<
  string,
  MessageEntry
> = {
  'workspaceArtifactLibrary.title': 'アーティファクト',
  'workspaceArtifactLibrary.description':
    'このワークスペースの各セッションで生成されたアーティファクトです。',
  'workspaceArtifactLibrary.type': '成果物の種類',
  'workspaceArtifactLibrary.allTypes': 'すべての種類',
  'workspaceArtifactLibrary.web': 'ウェブページ',
  'workspaceArtifactLibrary.document': '文書',
  'workspaceArtifactLibrary.image': '画像',
  'workspaceArtifactLibrary.table': '表計算',
  'workspaceArtifactLibrary.media': '音声・動画',
  'workspaceArtifactLibrary.other': 'その他',
  'workspaceArtifactLibrary.source': '作成元のセッション',
  'workspaceArtifactLibrary.allSessions': 'すべてのセッション',
  'workspaceArtifactLibrary.state': 'セッションの状態',
  'workspaceArtifactLibrary.allStates': 'すべての状態',
  'workspaceArtifactLibrary.sort': '並べ替え',
  'workspaceArtifactLibrary.time': '新しい順',
  'workspaceArtifactLibrary.name': '名前順',
  'workspaceArtifactLibrary.size': 'サイズの大きい順',
  'workspaceArtifactLibrary.results': '結果',
  'workspaceArtifactLibrary.filterPlaceholder':
    '成果物またはセッションをフィルター…',
  'workspaceArtifactLibrary.scanning': 'セッションをスキャン中…',
  'workspaceArtifactLibrary.enumerationComplete': '列挙が完了しました',
  'workspaceArtifactLibrary.finishedWithErrors':
    '一部のセッションで失敗したままスキャンが終了しました',
  'workspaceArtifactLibrary.partialBanner':
    'スキャンが完了前に終了しました。部分的な結果を表示しています。',
  'workspaceArtifactLibrary.empty':
    'このワークスペースではまだ成果物が生成されていません。',
  'workspaceArtifactLibrary.emptyInWorkspace': (v) =>
    `${v?.workspace ?? ''} ではまだ成果物が生成されていません。`,
  'workspaceArtifactLibrary.managedFallbackNotice': (v) =>
    `${v?.managedWorkspace ?? ''} では Managed 成果物ライブラリを利用できないため、ローカルデーモン（${v?.daemonWorkspace ?? ''}）の成果物を表示しています。`,
  'workspaceArtifactLibrary.managedUnboundNotice': (v) =>
    `現在の Managed 会話にはバインドされたワークスペースがないため、ローカルデーモン（${v?.daemonWorkspace ?? ''}）の成果物を表示しています。`,
  'workspaceArtifactLibrary.filterEmpty':
    '現在のフィルターに一致する成果物はありません。',
  'workspaceArtifactLibrary.persistenceUnavailable':
    'このデーモンではアーティファクトの永続化が無効になっています。',
  'workspaceArtifactLibrary.runtimeUnavailable':
    'ワークスペースのランタイムを利用できません。',
  'workspaceArtifactLibrary.loadFailed':
    'アーティファクトライブラリを読み込めませんでした:',
  'workspaceArtifactLibrary.sessionErrorsTitle': 'セッションごとのスキャン失敗',
  'workspaceArtifactLibrary.sessionFallback': 'セッション',
  'workspaceArtifactLibrary.archivedBadge': 'アーカイブ済み',
  'workspaceArtifactLibrary.activeBadge': 'アクティブ',
  'workspaceArtifactLibrary.openSession': 'セッションを開く',
  'workspaceArtifactLibrary.jumpToPreview': 'セッションを開いてプレビュー',
  'workspaceArtifactLibrary.selectPrompt':
    'アーティファクトを選択すると、ここにプレビューが表示されます。',
  'workspaceArtifactLibrary.loadMore': 'もっと見る',
  'workspaceArtifactLibrary.refresh': '更新',
  'workspaceArtifactLibrary.retry': '再試行',
};

export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH: Record<
  string,
  MessageEntry
> = {
  'workspaceArtifactLibrary.title': '产物',
  'workspaceArtifactLibrary.description': '此工作区各会话产出的产物。',
  'workspaceArtifactLibrary.type': '产物类型',
  'workspaceArtifactLibrary.allTypes': '全部类型',
  'workspaceArtifactLibrary.web': '网页',
  'workspaceArtifactLibrary.document': '文档',
  'workspaceArtifactLibrary.image': '图片',
  'workspaceArtifactLibrary.table': '表格',
  'workspaceArtifactLibrary.media': '音视频',
  'workspaceArtifactLibrary.other': '其他',
  'workspaceArtifactLibrary.source': '来源会话',
  'workspaceArtifactLibrary.allSessions': '全部会话',
  'workspaceArtifactLibrary.state': '会话状态',
  'workspaceArtifactLibrary.allStates': '全部状态',
  'workspaceArtifactLibrary.sort': '排序方式',
  'workspaceArtifactLibrary.time': '时间（最新优先）',
  'workspaceArtifactLibrary.name': '名称（升序）',
  'workspaceArtifactLibrary.size': '大小（最大优先）',
  'workspaceArtifactLibrary.results': '结果',
  'workspaceArtifactLibrary.filterPlaceholder': '过滤产物或会话…',
  'workspaceArtifactLibrary.scanning': '正在扫描会话…',
  'workspaceArtifactLibrary.enumerationComplete': '枚举完成',
  'workspaceArtifactLibrary.finishedWithErrors': '扫描结束，但有逐会话失败',
  'workspaceArtifactLibrary.partialBanner':
    '扫描在完成前结束；当前显示部分结果。',
  'workspaceArtifactLibrary.empty': '此工作区还没有产出产物。',
  'workspaceArtifactLibrary.emptyInWorkspace': (v) =>
    `${v?.workspace ?? ''} 还没有产出产物。`,
  'workspaceArtifactLibrary.managedFallbackNotice': (v) =>
    `Managed 工作区 ${v?.managedWorkspace ?? ''} 暂不支持产物库，当前显示本地 daemon 工作区 ${v?.daemonWorkspace ?? ''} 的产物。`,
  'workspaceArtifactLibrary.managedUnboundNotice': (v) =>
    `当前 Managed 会话未绑定工作区，当前显示本地 daemon 工作区 ${v?.daemonWorkspace ?? ''} 的产物。`,
  'workspaceArtifactLibrary.filterEmpty': '没有匹配当前过滤条件的产物。',
  'workspaceArtifactLibrary.persistenceUnavailable':
    '此 daemon 未开启产物持久化。',
  'workspaceArtifactLibrary.runtimeUnavailable': '工作区 runtime 不可用。',
  'workspaceArtifactLibrary.loadFailed': '无法加载产物库：',
  'workspaceArtifactLibrary.sessionErrorsTitle': '逐会话扫描失败',
  'workspaceArtifactLibrary.sessionFallback': '会话',
  'workspaceArtifactLibrary.archivedBadge': '已归档',
  'workspaceArtifactLibrary.activeBadge': '活跃',
  'workspaceArtifactLibrary.openSession': '打开会话',
  'workspaceArtifactLibrary.jumpToPreview': '打开会话以预览',
  'workspaceArtifactLibrary.selectPrompt': '选择一个产物在此预览。',
  'workspaceArtifactLibrary.loadMore': '显示更多',
  'workspaceArtifactLibrary.refresh': '刷新',
  'workspaceArtifactLibrary.retry': '重试',
};

export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU: Record<
  string,
  MessageEntry
> = {
  'workspaceArtifactLibrary.title': 'Артефакты',
  'workspaceArtifactLibrary.description':
    'Артефакты, созданные в сессиях этого Workspace.',
  'workspaceArtifactLibrary.type': 'Тип артефакта',
  'workspaceArtifactLibrary.allTypes': 'Все типы',
  'workspaceArtifactLibrary.web': 'Веб-страницы',
  'workspaceArtifactLibrary.document': 'Документы',
  'workspaceArtifactLibrary.image': 'Изображения',
  'workspaceArtifactLibrary.table': 'Таблицы',
  'workspaceArtifactLibrary.media': 'Аудио и видео',
  'workspaceArtifactLibrary.other': 'Другое',
  'workspaceArtifactLibrary.source': 'Исходная сессия',
  'workspaceArtifactLibrary.allSessions': 'Все сессии',
  'workspaceArtifactLibrary.state': 'Статус сессии',
  'workspaceArtifactLibrary.allStates': 'Все статусы',
  'workspaceArtifactLibrary.sort': 'Сортировка',
  'workspaceArtifactLibrary.time': 'Сначала новые',
  'workspaceArtifactLibrary.name': 'По имени',
  'workspaceArtifactLibrary.size': 'Сначала крупные',
  'workspaceArtifactLibrary.results': 'Результаты',
  'workspaceArtifactLibrary.filterPlaceholder':
    'Фильтр по артефактам или сессиям…',
  'workspaceArtifactLibrary.scanning': 'Сканирование сессий…',
  'workspaceArtifactLibrary.enumerationComplete': 'Перечисление завершено',
  'workspaceArtifactLibrary.finishedWithErrors':
    'Сканирование завершено с ошибками отдельных сессий',
  'workspaceArtifactLibrary.partialBanner':
    'Сканирование прервано до завершения; показаны частичные результаты.',
  'workspaceArtifactLibrary.empty': 'В этом Workspace ещё нет артефактов.',
  'workspaceArtifactLibrary.emptyInWorkspace': (v) =>
    `В ${v?.workspace ?? ''} ещё нет артефактов.`,
  'workspaceArtifactLibrary.managedFallbackNotice': (v) =>
    `Библиотека артефактов Managed недоступна для ${v?.managedWorkspace ?? ''}; показаны артефакты локального демона для ${v?.daemonWorkspace ?? ''}.`,
  'workspaceArtifactLibrary.managedUnboundNotice': (v) =>
    `Активный диалог Managed не привязан к Workspace; показаны артефакты локального демона для ${v?.daemonWorkspace ?? ''}.`,
  'workspaceArtifactLibrary.filterEmpty':
    'Нет артефактов, соответствующих фильтру.',
  'workspaceArtifactLibrary.persistenceUnavailable':
    'Сохранение артефактов отключено на этом демоне.',
  'workspaceArtifactLibrary.runtimeUnavailable':
    'Среда выполнения Workspace недоступна.',
  'workspaceArtifactLibrary.loadFailed':
    'Не удалось загрузить библиотеку артефактов:',
  'workspaceArtifactLibrary.sessionErrorsTitle':
    'Ошибки сканирования по сессиям',
  'workspaceArtifactLibrary.sessionFallback': 'Сессия',
  'workspaceArtifactLibrary.archivedBadge': 'Архив',
  'workspaceArtifactLibrary.activeBadge': 'Активна',
  'workspaceArtifactLibrary.openSession': 'Открыть сессию',
  'workspaceArtifactLibrary.jumpToPreview': 'Открыть сессию для просмотра',
  'workspaceArtifactLibrary.selectPrompt':
    'Выберите артефакт, чтобы посмотреть его здесь.',
  'workspaceArtifactLibrary.loadMore': 'Показать ещё',
  'workspaceArtifactLibrary.refresh': 'Обновить',
  'workspaceArtifactLibrary.retry': 'Повторить',
};
export const WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_AR: Record<
  string,
  MessageEntry
> = {
  'workspaceArtifactLibrary.title': 'المخرجات',
  'workspaceArtifactLibrary.description':
    'المخرجات التي أُنشئت في جلسات مساحة العمل هذه.',
  'workspaceArtifactLibrary.type': 'نوع المخرج',
  'workspaceArtifactLibrary.allTypes': 'كل الأنواع',
  'workspaceArtifactLibrary.web': 'صفحات الويب',
  'workspaceArtifactLibrary.document': 'المستندات',
  'workspaceArtifactLibrary.image': 'الصور',
  'workspaceArtifactLibrary.table': 'جداول البيانات',
  'workspaceArtifactLibrary.media': 'الصوت والفيديو',
  'workspaceArtifactLibrary.other': 'أخرى',
  'workspaceArtifactLibrary.source': 'الجلسة المصدر',
  'workspaceArtifactLibrary.allSessions': 'كل الجلسات',
  'workspaceArtifactLibrary.state': 'حالة الجلسة',
  'workspaceArtifactLibrary.allStates': 'كل الحالات',
  'workspaceArtifactLibrary.sort': 'ترتيب حسب',
  'workspaceArtifactLibrary.time': 'الأحدث أولًا',
  'workspaceArtifactLibrary.name': 'الاسم (أبجديًا)',
  'workspaceArtifactLibrary.size': 'الأكبر أولًا',
  'workspaceArtifactLibrary.results': 'النتائج',
  'workspaceArtifactLibrary.filterPlaceholder': 'تصفية المخرجات أو الجلسات…',
  'workspaceArtifactLibrary.scanning': 'جارٍ فحص الجلسات…',
  'workspaceArtifactLibrary.enumerationComplete': 'اكتمل فحص الجلسات',
  'workspaceArtifactLibrary.finishedWithErrors':
    'انتهى الفحص مع تعذر فحص بعض الجلسات',
  'workspaceArtifactLibrary.partialBanner':
    'توقف الفحص قبل اكتماله. تُعرض نتائج جزئية.',
  'workspaceArtifactLibrary.empty':
    'لم تُنشأ أي مخرجات في مساحة العمل هذه بعد.',
  'workspaceArtifactLibrary.emptyInWorkspace': (v) =>
    `لم تُنشأ أي مخرجات في ${v?.workspace ?? ''} بعد.`,
  'workspaceArtifactLibrary.managedFallbackNotice': (v) =>
    `مخرجات Managed غير متاحة في ${v?.managedWorkspace ?? ''}. تُعرض مخرجات الخدمة المحلية في ${v?.daemonWorkspace ?? ''}.`,
  'workspaceArtifactLibrary.managedUnboundNotice': (v) =>
    `محادثة Managed النشطة غير مرتبطة بمساحة عمل. تُعرض مخرجات الخدمة المحلية في ${v?.daemonWorkspace ?? ''}.`,
  'workspaceArtifactLibrary.filterEmpty':
    'لا توجد مخرجات تطابق عوامل التصفية الحالية.',
  'workspaceArtifactLibrary.persistenceUnavailable':
    'حفظ المخرجات معطّل في هذه الخدمة الخلفية.',
  'workspaceArtifactLibrary.runtimeUnavailable':
    'بيئة تشغيل مساحة العمل غير متاحة.',
  'workspaceArtifactLibrary.loadFailed': 'تعذر تحميل مكتبة المخرجات:',
  'workspaceArtifactLibrary.sessionErrorsTitle': 'أخطاء الفحص حسب الجلسة',
  'workspaceArtifactLibrary.sessionFallback': 'جلسة',
  'workspaceArtifactLibrary.archivedBadge': 'مؤرشفة',
  'workspaceArtifactLibrary.activeBadge': 'نشطة',
  'workspaceArtifactLibrary.openSession': 'فتح الجلسة',
  'workspaceArtifactLibrary.jumpToPreview': 'فتح الجلسة للمعاينة',
  'workspaceArtifactLibrary.selectPrompt': 'اختر مخرجًا لمعاينته هنا.',
  'workspaceArtifactLibrary.loadMore': 'عرض المزيد',
  'workspaceArtifactLibrary.refresh': 'تحديث',
  'workspaceArtifactLibrary.retry': 'إعادة المحاولة',
};
