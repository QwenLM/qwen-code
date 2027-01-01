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
    'Artifacts produced across this workspace’s sessions, newest first.',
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
    'このワークスペースの各セッションで生成されたアーティファクトを新しい順に表示します。',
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
  'workspaceArtifactLibrary.description':
    '此工作区各会话产出的产物，按最新优先排列。',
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
    'Артефакты, созданные в сессиях этого Workspace, новые сверху.',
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
