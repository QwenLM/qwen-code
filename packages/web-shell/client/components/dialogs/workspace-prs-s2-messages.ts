/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKSPACE_PRS_S2_MESSAGES_EN: Record<string, MessageEntry> = {
  'workspacePrsS2.searchPlaceholder':
    'Search #number, title, branch, or author…',
  'workspacePrsS2.searchAriaLabel': 'Filter pull requests',
  'workspacePrsS2.clearSearch': 'Clear search',
  'workspacePrsS2.searchLocalOnlyHint':
    'Leading "-" filters the loaded list locally',
  'workspacePrsS2.stateGroupLabel': 'Pull request state',
  'workspacePrsS2.state.open': 'Open',
  'workspacePrsS2.state.merged': 'Merged',
  'workspacePrsS2.state.closed': 'Closed',
  'workspacePrsS2.filterGroupLabel': 'Quick filters',
  'workspacePrsS2.filter.all': 'All',
  'workspacePrsS2.filter.mine': 'My PRs',
  'workspacePrsS2.filter.attention': 'Needs attention',
  'workspacePrsS2.filter.ready_to_merge': 'Ready to merge',
  'workspacePrsS2.filter.draft': 'Draft',
  'workspacePrsS2.filter.watching': 'Watching',
  'workspacePrsS2.sortLabel': 'Sort order',
  'workspacePrsS2.sort.attentionFirst': 'Attention first',
  'workspacePrsS2.sort.updated': 'Recently updated',
  'workspacePrsS2.truncatedNotice': (v) =>
    `Showing the most recent ${v?.count ?? 0} PRs — list may be truncated`,
  'workspacePrsS2.truncatedAtCap': (v) =>
    `Showing the most recent ${v?.count ?? 0} PRs (maximum limit). Narrow with search or "My PRs".`,
  'workspacePrsS2.loadMore': (v) => `Load more (up to ${v?.limit ?? 60})`,
  'workspacePrsS2.loadingMore': 'Loading more…',
  'workspacePrsS2.subtitleFiltered': (v) =>
    `${v?.visible ?? 0} of ${v?.total ?? 0}`,
  'workspacePrsS2.subtitleStateCount': (v) =>
    `${v?.count ?? 0} ${v?.state ?? ''}`,
  'workspacePrsS2.emptyFiltered': 'No pull requests match the current filters',
  'workspacePrsS2.emptyState': (v) => `No ${v?.state ?? ''} pull requests`,
  'workspacePrsS2.resetFilters': 'Reset filters',
  'workspacePrsS2.badge.merged': 'Merged',
  'workspacePrsS2.badge.closed': 'Closed',
  'workspacePrsS2.stackedTargetTooltip': (v) => `Stacked on ${v?.base ?? ''}`,
  'workspacePrsS2.linkedSessionBadge': (v) => `Session: ${v?.label ?? ''}`,
  'workspacePrsS2.linkedSessionExtra': (v) => `+${v?.count ?? 0}`,
  'workspacePrsS2.linkedSessionTitle': (v) =>
    `Jump to linked session ${v?.label ?? ''}`,
  'workspacePrsS2.moreActions': (v) =>
    `More actions for PR #${v?.number ?? ''}`,
  'workspacePrsS2.action.jumpToSession': (v) =>
    `Jump to session: ${v?.label ?? ''}`,
  'workspacePrsS2.action.newWorktreeSession':
    'New worktree session for this PR',
  'workspacePrsS2.action.bindToCurrentSession': 'Bind to current session',
  'workspacePrsS2.action.boundToCurrentSession': 'Bound to current session',
  'workspacePrsS2.action.binding': 'Binding…',
  'workspacePrsS2.action.copyUrl': 'Copy PR URL',
  'workspacePrsS2.action.copyBranch': 'Copy branch name',
  'workspacePrsS2.action.openOnGitHub': 'Open on GitHub',
  'workspacePrsS2.feedback.copiedUrl': 'PR URL copied',
  'workspacePrsS2.feedback.copiedBranch': 'Branch name copied',
  'workspacePrsS2.feedback.copyFailed': 'Unable to copy to clipboard',
  'workspacePrsS2.feedback.boundSuccess': (v) =>
    `Bound #${v?.number ?? ''} to current session`,
  'workspacePrsS2.feedback.bindFailed': 'Failed to bind PR to current session',
  'workspacePrsS2.bindResolveTimeout': (v) =>
    `Timed out resolving PR #${v?.number ?? ''} with the GitHub CLI (gh). Check your connection or run \`gh auth status\`, or paste the full PR URL.`,
  'workspacePrsS2.bindResolveFailed': (v) =>
    `Could not resolve PR #${v?.number ?? ''} via the GitHub CLI (gh). Check \`gh auth status\` or paste the full PR URL.`,
};
export const WORKSPACE_PRS_S2_MESSAGES_JA: Record<string, MessageEntry> = {
  'workspacePrsS2.searchPlaceholder':
    '#番号、タイトル、ブランチ、作成者を検索…',
  'workspacePrsS2.searchAriaLabel': 'プルリクエストを絞り込む',
  'workspacePrsS2.clearSearch': '検索をクリア',
  'workspacePrsS2.searchLocalOnlyHint':
    '先頭に "-" を付けると、読み込み済みのリストをローカルで絞り込みます',
  'workspacePrsS2.stateGroupLabel': 'プルリクエストの状態',
  'workspacePrsS2.state.open': 'オープン',
  'workspacePrsS2.state.merged': 'マージ済み',
  'workspacePrsS2.state.closed': 'クローズ済み',
  'workspacePrsS2.filterGroupLabel': 'クイックフィルター',
  'workspacePrsS2.filter.all': 'すべて',
  'workspacePrsS2.filter.mine': '自分のPR',
  'workspacePrsS2.filter.attention': '対応が必要',
  'workspacePrsS2.filter.ready_to_merge': 'マージ可能',
  'workspacePrsS2.filter.draft': '下書き',
  'workspacePrsS2.filter.watching': '監視中',
  'workspacePrsS2.sortLabel': '並べ替え順',
  'workspacePrsS2.sort.attentionFirst': '注意を優先',
  'workspacePrsS2.sort.updated': '最近更新',
  'workspacePrsS2.truncatedNotice': (v) =>
    `最新の ${v?.count ?? 0} 件の PR — 一覧は省略されている場合があります`,
  'workspacePrsS2.truncatedAtCap': (v) =>
    `最新の ${v?.count ?? 0} 件の PR(上限)。検索または「My PRs」で絞り込んでください。`,
  'workspacePrsS2.loadMore': (v) => `さらに読み込む (最大 ${v?.limit ?? 60})`,
  'workspacePrsS2.loadingMore': 'さらに読み込み中…',
  'workspacePrsS2.subtitleFiltered': (v) =>
    `${v?.visible ?? 0} / ${v?.total ?? 0}`,
  'workspacePrsS2.subtitleStateCount': (v) =>
    `${v?.count ?? 0} 件 · ${v?.state ?? ''}`,
  'workspacePrsS2.emptyFiltered':
    '現在のフィルターに一致するプルリクエストはありません',
  'workspacePrsS2.emptyState': (v) =>
    `${v?.state ?? ''}のプルリクエストはありません`,
  'workspacePrsS2.resetFilters': 'フィルターをリセット',
  'workspacePrsS2.badge.merged': 'マージ済み',
  'workspacePrsS2.badge.closed': 'クローズ済み',
  'workspacePrsS2.stackedTargetTooltip': (v) => `スタック先 ${v?.base ?? ''}`,
  'workspacePrsS2.linkedSessionBadge': (v) => `セッション: ${v?.label ?? ''}`,
  'workspacePrsS2.linkedSessionExtra': (v) => `+${v?.count ?? 0}`,
  'workspacePrsS2.linkedSessionTitle': (v) =>
    `リンク先のセッションへ移動: ${v?.label ?? ''}`,
  'workspacePrsS2.moreActions': (v) => `その他の操作 PR #${v?.number ?? ''}`,
  'workspacePrsS2.action.jumpToSession': (v) =>
    `セッションへ移動: ${v?.label ?? ''}`,
  'workspacePrsS2.action.newWorktreeSession':
    'この PR 用の新しいワークツリーセッション',
  'workspacePrsS2.action.bindToCurrentSession': '現在のセッションにバインド',
  'workspacePrsS2.action.boundToCurrentSession': '現在のセッションに紐付け済み',
  'workspacePrsS2.action.binding': 'バインド中…',
  'workspacePrsS2.action.copyUrl': 'PR URL をコピー',
  'workspacePrsS2.action.copyBranch': 'ブランチ名をコピー',
  'workspacePrsS2.action.openOnGitHub': 'GitHub で開く',
  'workspacePrsS2.feedback.copiedUrl': 'PR URL をコピーしました',
  'workspacePrsS2.feedback.copiedBranch': 'ブランチ名をコピーしました',
  'workspacePrsS2.feedback.copyFailed': 'クリップボードにコピーできません',
  'workspacePrsS2.feedback.boundSuccess': (v) =>
    `紐付け済み #${v?.number ?? ''} 現在のセッションに`,
  'workspacePrsS2.feedback.bindFailed':
    '現在のセッションへの PR のバインドに失敗しました',
  'workspacePrsS2.bindResolveTimeout': (v) =>
    `タイムアウトしました: PR #${v?.number ?? ''} GitHub CLI (gh) 経由。接続を確認するか、\`gh auth status\` を実行するか、完全な PR URL を貼り付けてください。`,
  'workspacePrsS2.bindResolveFailed': (v) =>
    `PR を解決できませんでした: PR #${v?.number ?? ''} GitHub CLI (gh) 経由。\`gh auth status\` を確認するか、完全な PR URL を貼り付けてください。`,
};

export const WORKSPACE_PRS_S2_MESSAGES_ZH: Record<string, MessageEntry> = {
  'workspacePrsS2.searchPlaceholder': '搜索 #编号、标题、分支或作者…',
  'workspacePrsS2.searchAriaLabel': '筛选 Pull Request',
  'workspacePrsS2.clearSearch': '清除搜索',
  'workspacePrsS2.searchLocalOnlyHint': '以 "-" 开头时仅在已加载列表中本地过滤',
  'workspacePrsS2.stateGroupLabel': 'Pull Request 状态',
  'workspacePrsS2.state.open': '打开中',
  'workspacePrsS2.state.merged': '已合并',
  'workspacePrsS2.state.closed': '已关闭',
  'workspacePrsS2.filterGroupLabel': '快捷筛选',
  'workspacePrsS2.filter.all': '全部',
  'workspacePrsS2.filter.mine': '我的 PR',
  'workspacePrsS2.filter.attention': '需关注',
  'workspacePrsS2.filter.ready_to_merge': '可合并',
  'workspacePrsS2.filter.draft': '草稿',
  'workspacePrsS2.filter.watching': '监视中',
  'workspacePrsS2.sortLabel': '排序方式',
  'workspacePrsS2.sort.attentionFirst': '需关注优先',
  'workspacePrsS2.sort.updated': '最近更新',
  'workspacePrsS2.truncatedNotice': (v) =>
    `当前仅显示最近 ${v?.count ?? 0} 条 PR，结果可能已截断`,
  'workspacePrsS2.truncatedAtCap': (v) =>
    `当前已达上限，显示最近 ${v?.count ?? 0} 条 PR。请结合搜索或「我的 PR」缩小范围。`,
  'workspacePrsS2.loadMore': (v) => `加载更多（最多 ${v?.limit ?? 60} 条）`,
  'workspacePrsS2.loadingMore': '正在加载更多…',
  'workspacePrsS2.subtitleFiltered': (v) =>
    `显示 ${v?.visible ?? 0} / ${v?.total ?? 0}`,
  'workspacePrsS2.subtitleStateCount': (v) =>
    `${v?.count ?? 0} 个${v?.state ?? ''}`,
  'workspacePrsS2.emptyFiltered': '没有符合当前筛选条件的 Pull Request',
  'workspacePrsS2.emptyState': (v) => `暂无${v?.state ?? ''}的 Pull Request`,
  'workspacePrsS2.resetFilters': '重置筛选',
  'workspacePrsS2.badge.merged': '已合并',
  'workspacePrsS2.badge.closed': '已关闭',
  'workspacePrsS2.stackedTargetTooltip': (v) => `基于分支 ${v?.base ?? ''}`,
  'workspacePrsS2.linkedSessionBadge': (v) => `会话：${v?.label ?? ''}`,
  'workspacePrsS2.linkedSessionExtra': (v) => `+${v?.count ?? 0}`,
  'workspacePrsS2.linkedSessionTitle': (v) =>
    `跳转到关联会话 ${v?.label ?? ''}`,
  'workspacePrsS2.moreActions': (v) => `PR #${v?.number ?? ''} 的更多操作`,
  'workspacePrsS2.action.jumpToSession': (v) => `跳转到会话：${v?.label ?? ''}`,
  'workspacePrsS2.action.newWorktreeSession': '新建 Worktree 会话处理该 PR',
  'workspacePrsS2.action.bindToCurrentSession': '绑定到当前会话',
  'workspacePrsS2.action.boundToCurrentSession': '已绑定到当前会话',
  'workspacePrsS2.action.binding': '绑定中…',
  'workspacePrsS2.action.copyUrl': '复制 PR 链接',
  'workspacePrsS2.action.copyBranch': '复制分支名',
  'workspacePrsS2.action.openOnGitHub': '在 GitHub 打开',
  'workspacePrsS2.feedback.copiedUrl': '已复制 PR 链接',
  'workspacePrsS2.feedback.copiedBranch': '已复制分支名',
  'workspacePrsS2.feedback.copyFailed': '无法复制到剪贴板',
  'workspacePrsS2.feedback.boundSuccess': (v) =>
    `已将 #${v?.number ?? ''} 绑定到当前会话`,
  'workspacePrsS2.feedback.bindFailed': '绑定到当前会话失败',
  'workspacePrsS2.bindResolveTimeout': (v) =>
    `解析 PR #${v?.number ?? ''} 超时（GitHub CLI / gh）。请检查网络连接或运行 \`gh auth status\`，或粘贴完整的 PR 链接。`,
  'workspacePrsS2.bindResolveFailed': (v) =>
    `无法通过 GitHub CLI（gh）解析 PR #${v?.number ?? ''}。请检查 \`gh auth status\`，或粘贴完整的 PR 链接。`,
};

export const WORKSPACE_PRS_S2_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'workspacePrsS2.searchPlaceholder': '搜尋 #編號、標題、分支或作者…',
  'workspacePrsS2.searchAriaLabel': '篩選 Pull Request',
  'workspacePrsS2.clearSearch': '清除搜尋',
  'workspacePrsS2.searchLocalOnlyHint': '以 "-" 開頭時僅於已載入清單本地過濾',
  'workspacePrsS2.stateGroupLabel': 'Pull Request 狀態',
  'workspacePrsS2.state.open': '開啟中',
  'workspacePrsS2.state.merged': '已合併',
  'workspacePrsS2.state.closed': '已關閉',
  'workspacePrsS2.filterGroupLabel': '快捷篩選',
  'workspacePrsS2.filter.all': '全部',
  'workspacePrsS2.filter.mine': '我的 PR',
  'workspacePrsS2.filter.attention': '需注意',
  'workspacePrsS2.filter.ready_to_merge': '可合併',
  'workspacePrsS2.filter.draft': '草稿',
  'workspacePrsS2.filter.watching': '監看中',
  'workspacePrsS2.sortLabel': '排序方式',
  'workspacePrsS2.sort.attentionFirst': '需注意優先',
  'workspacePrsS2.sort.updated': '最近更新',
  'workspacePrsS2.truncatedNotice': (v) =>
    `目前僅顯示最近 ${v?.count ?? 0} 筆 PR，結果可能已截斷`,
  'workspacePrsS2.truncatedAtCap': (v) =>
    `目前已達上限，顯示最近 ${v?.count ?? 0} 筆 PR。請搭配搜尋或「我的 PR」縮小範圍。`,
  'workspacePrsS2.loadMore': (v) => `載入更多（最多 ${v?.limit ?? 60} 筆）`,
  'workspacePrsS2.loadingMore': '正在載入更多…',
  'workspacePrsS2.subtitleFiltered': (v) =>
    `顯示 ${v?.visible ?? 0} / ${v?.total ?? 0}`,
  'workspacePrsS2.subtitleStateCount': (v) =>
    `${v?.count ?? 0} 筆${v?.state ?? ''}`,
  'workspacePrsS2.emptyFiltered': '沒有符合目前篩選條件的 Pull Request',
  'workspacePrsS2.emptyState': (v) =>
    `目前沒有${v?.state ?? ''}的 Pull Request`,
  'workspacePrsS2.resetFilters': '重設篩選',
  'workspacePrsS2.badge.merged': '已合併',
  'workspacePrsS2.badge.closed': '已關閉',
  'workspacePrsS2.stackedTargetTooltip': (v) => `基於分支 ${v?.base ?? ''}`,
  'workspacePrsS2.linkedSessionBadge': (v) => `工作階段：${v?.label ?? ''}`,
  'workspacePrsS2.linkedSessionExtra': (v) => `+${v?.count ?? 0}`,
  'workspacePrsS2.linkedSessionTitle': (v) =>
    `跳轉至已連結工作階段 ${v?.label ?? ''}`,
  'workspacePrsS2.moreActions': (v) => `PR #${v?.number ?? ''} 的更多操作`,
  'workspacePrsS2.action.jumpToSession': (v) =>
    `跳轉至工作階段：${v?.label ?? ''}`,
  'workspacePrsS2.action.newWorktreeSession':
    '建立新的 Worktree 工作階段處理此 PR',
  'workspacePrsS2.action.bindToCurrentSession': '繫結至目前工作階段',
  'workspacePrsS2.action.boundToCurrentSession': '已繫結至目前工作階段',
  'workspacePrsS2.action.binding': '繫結中…',
  'workspacePrsS2.action.copyUrl': '複製 PR 連結',
  'workspacePrsS2.action.copyBranch': '複製分支名稱',
  'workspacePrsS2.action.openOnGitHub': '於 GitHub 開啟',
  'workspacePrsS2.feedback.copiedUrl': '已複製 PR 連結',
  'workspacePrsS2.feedback.copiedBranch': '已複製分支名稱',
  'workspacePrsS2.feedback.copyFailed': '無法複製至剪貼簿',
  'workspacePrsS2.feedback.boundSuccess': (v) =>
    `已將 #${v?.number ?? ''} 繫結至目前工作階段`,
  'workspacePrsS2.feedback.bindFailed': '繫結至目前工作階段失敗',
  'workspacePrsS2.bindResolveTimeout': (v) =>
    `解析 PR #${v?.number ?? ''} 逾時（GitHub CLI / gh）。請檢查網路連線或執行 \`gh auth status\`，或貼上完整的 PR 連結。`,
  'workspacePrsS2.bindResolveFailed': (v) =>
    `無法透過 GitHub CLI（gh）解析 PR #${v?.number ?? ''}。請檢查 \`gh auth status\`，或貼上完整的 PR 連結。`,
};

export const WORKSPACE_PRS_S2_MESSAGES_RU: Record<string, MessageEntry> = {
  'workspacePrsS2.searchPlaceholder':
    'Поиск по #номеру, названию, ветке или автору…',
  'workspacePrsS2.searchAriaLabel': 'Фильтр Pull Request',
  'workspacePrsS2.clearSearch': 'Очистить поиск',
  'workspacePrsS2.searchLocalOnlyHint':
    'Запрос с "-" фильтрует уже загруженный список локально',
  'workspacePrsS2.stateGroupLabel': 'Статус Pull Request',
  'workspacePrsS2.state.open': 'Открытые',
  'workspacePrsS2.state.merged': 'Слитые',
  'workspacePrsS2.state.closed': 'Закрытые',
  'workspacePrsS2.filterGroupLabel': 'Быстрые фильтры',
  'workspacePrsS2.filter.all': 'Все',
  'workspacePrsS2.filter.mine': 'Мои PR',
  'workspacePrsS2.filter.attention': 'Требуют внимания',
  'workspacePrsS2.filter.ready_to_merge': 'Готово к слиянию',
  'workspacePrsS2.filter.draft': 'Черновики',
  'workspacePrsS2.filter.watching': 'Под наблюдением',
  'workspacePrsS2.sortLabel': 'Сортировка',
  'workspacePrsS2.sort.attentionFirst': 'Сначала важные',
  'workspacePrsS2.sort.updated': 'По обновлению',
  'workspacePrsS2.truncatedNotice': (v) =>
    `Показаны последние ${v?.count ?? 0} PR — список может быть неполным`,
  'workspacePrsS2.truncatedAtCap': (v) =>
    `Показаны последние ${v?.count ?? 0} PR (предел). Уточните поиск или выберите «Мои PR».`,
  'workspacePrsS2.loadMore': (v) => `Загрузить ещё (до ${v?.limit ?? 60})`,
  'workspacePrsS2.loadingMore': 'Загрузка…',
  'workspacePrsS2.subtitleFiltered': (v) =>
    `${v?.visible ?? 0} из ${v?.total ?? 0}`,
  'workspacePrsS2.subtitleStateCount': (v) =>
    `${v?.count ?? 0} · ${v?.state ?? ''}`,
  'workspacePrsS2.emptyFiltered': 'Нет Pull Request по текущим фильтрам',
  'workspacePrsS2.emptyState': (v) => `Нет Pull Request (${v?.state ?? ''})`,
  'workspacePrsS2.resetFilters': 'Сбросить фильтры',
  'workspacePrsS2.badge.merged': 'Слит',
  'workspacePrsS2.badge.closed': 'Закрыт',
  'workspacePrsS2.stackedTargetTooltip': (v) => `Поверх ветки ${v?.base ?? ''}`,
  'workspacePrsS2.linkedSessionBadge': (v) => `Сессия: ${v?.label ?? ''}`,
  'workspacePrsS2.linkedSessionExtra': (v) => `+${v?.count ?? 0}`,
  'workspacePrsS2.linkedSessionTitle': (v) =>
    `Перейти к связанной сессии ${v?.label ?? ''}`,
  'workspacePrsS2.moreActions': (v) =>
    `Ещё действия для PR #${v?.number ?? ''}`,
  'workspacePrsS2.action.jumpToSession': (v) =>
    `Перейти к сессии: ${v?.label ?? ''}`,
  'workspacePrsS2.action.newWorktreeSession':
    'Новая worktree-сессия для этого PR',
  'workspacePrsS2.action.bindToCurrentSession': 'Привязать к текущей сессии',
  'workspacePrsS2.action.boundToCurrentSession': 'Привязан к текущей сессии',
  'workspacePrsS2.action.binding': 'Привязка…',
  'workspacePrsS2.action.copyUrl': 'Копировать ссылку на PR',
  'workspacePrsS2.action.copyBranch': 'Копировать имя ветки',
  'workspacePrsS2.action.openOnGitHub': 'Открыть на GitHub',
  'workspacePrsS2.feedback.copiedUrl': 'Ссылка на PR скопирована',
  'workspacePrsS2.feedback.copiedBranch': 'Имя ветки скопировано',
  'workspacePrsS2.feedback.copyFailed': 'Не удалось скопировать в буфер обмена',
  'workspacePrsS2.feedback.boundSuccess': (v) =>
    `PR #${v?.number ?? ''} привязан к текущей сессии`,
  'workspacePrsS2.feedback.bindFailed':
    'Не удалось привязать PR к текущей сессии',
  'workspacePrsS2.bindResolveTimeout': (v) =>
    `Время ожидания разрешения PR #${v?.number ?? ''} через GitHub CLI (gh) истекло. Проверьте подключение или выполните \`gh auth status\`, либо вставьте полную ссылку на PR.`,
  'workspacePrsS2.bindResolveFailed': (v) =>
    `Не удалось разрешить PR #${v?.number ?? ''} через GitHub CLI (gh). Проверьте \`gh auth status\` или вставьте полную ссылку на PR.`,
};

export const WORKSPACE_PRS_S2_MESSAGES_AR: Record<string, MessageEntry> = {
  'workspacePrsS2.searchPlaceholder':
    'ابحث برقم # أو العنوان أو الفرع أو المؤلف…',
  'workspacePrsS2.searchAriaLabel': 'تصفية طلبات السحب',
  'workspacePrsS2.clearSearch': 'مسح البحث',
  'workspacePrsS2.searchLocalOnlyHint':
    'البداية بـ "-" تصفي القائمة المحمّلة محلياً فقط',
  'workspacePrsS2.stateGroupLabel': 'حالة طلب السحب',
  'workspacePrsS2.state.open': 'مفتوحة',
  'workspacePrsS2.state.merged': 'مدمجة',
  'workspacePrsS2.state.closed': 'مغلقة',
  'workspacePrsS2.filterGroupLabel': 'عوامل تصفية سريعة',
  'workspacePrsS2.filter.all': 'الكل',
  'workspacePrsS2.filter.mine': 'طلباتي',
  'workspacePrsS2.filter.attention': 'تحتاج اهتماماً',
  'workspacePrsS2.filter.ready_to_merge': 'جاهز للدمج',
  'workspacePrsS2.filter.draft': 'مسودة',
  'workspacePrsS2.filter.watching': 'قيد المراقبة',
  'workspacePrsS2.sortLabel': 'ترتيب العرض',
  'workspacePrsS2.sort.attentionFirst': 'الأهم أولاً',
  'workspacePrsS2.sort.updated': 'الأحدث تحديثاً',
  'workspacePrsS2.truncatedNotice': (v) =>
    `يُعرض أحدث ${v?.count ?? 0} طلبات سحب — قد تكون القائمة مقتطعة`,
  'workspacePrsS2.truncatedAtCap': (v) =>
    `يُعرض أحدث ${v?.count ?? 0} طلبات سحب (الحد الأقصى). ضيّق النتائج بالبحث أو "طلباتي".`,
  'workspacePrsS2.loadMore': (v) => `تحميل المزيد (حتى ${v?.limit ?? 60})`,
  'workspacePrsS2.loadingMore': 'جارٍ تحميل المزيد…',
  'workspacePrsS2.subtitleFiltered': (v) =>
    `${v?.visible ?? 0} من ${v?.total ?? 0}`,
  'workspacePrsS2.subtitleStateCount': (v) =>
    `${v?.count ?? 0} · ${v?.state ?? ''}`,
  'workspacePrsS2.emptyFiltered':
    'لا توجد طلبات سحب تطابق عوامل التصفية الحالية',
  'workspacePrsS2.emptyState': (v) => `لا توجد طلبات سحب (${v?.state ?? ''})`,
  'workspacePrsS2.resetFilters': 'إعادة تعيين التصفية',
  'workspacePrsS2.badge.merged': 'مدمج',
  'workspacePrsS2.badge.closed': 'مغلق',
  'workspacePrsS2.stackedTargetTooltip': (v) =>
    `مبني على الفرع ${v?.base ?? ''}`,
  'workspacePrsS2.linkedSessionBadge': (v) => `جلسة: ${v?.label ?? ''}`,
  'workspacePrsS2.linkedSessionExtra': (v) => `+${v?.count ?? 0}`,
  'workspacePrsS2.linkedSessionTitle': (v) =>
    `الانتقال إلى الجلسة المرتبطة ${v?.label ?? ''}`,
  'workspacePrsS2.moreActions': (v) =>
    `مزيد من الإجراءات لطلب السحب #${v?.number ?? ''}`,
  'workspacePrsS2.action.jumpToSession': (v) =>
    `الانتقال إلى الجلسة: ${v?.label ?? ''}`,
  'workspacePrsS2.action.newWorktreeSession':
    'جلسة Worktree جديدة لطلب السحب هذا',
  'workspacePrsS2.action.bindToCurrentSession': 'ربط بالجلسة الحالية',
  'workspacePrsS2.action.boundToCurrentSession': 'مرتبط بالجلسة الحالية',
  'workspacePrsS2.action.binding': 'جارٍ الربط…',
  'workspacePrsS2.action.copyUrl': 'نسخ رابط طلب السحب',
  'workspacePrsS2.action.copyBranch': 'نسخ اسم الفرع',
  'workspacePrsS2.action.openOnGitHub': 'فتح على GitHub',
  'workspacePrsS2.feedback.copiedUrl': 'تم نسخ رابط طلب السحب',
  'workspacePrsS2.feedback.copiedBranch': 'تم نسخ اسم الفرع',
  'workspacePrsS2.feedback.copyFailed': 'تعذّر النسخ إلى الحافظة',
  'workspacePrsS2.feedback.boundSuccess': (v) =>
    `تم ربط #${v?.number ?? ''} بالجلسة الحالية`,
  'workspacePrsS2.feedback.bindFailed': 'فشل ربط طلب السحب بالجلسة الحالية',
  'workspacePrsS2.bindResolveTimeout': (v) =>
    `انتهت مهلة حل طلب السحب #${v?.number ?? ''} عبر GitHub CLI (gh). تحقق من الاتصال أو نفّذ \`gh auth status\`، أو الصق رابط طلب السحب كاملاً.`,
  'workspacePrsS2.bindResolveFailed': (v) =>
    `تعذّر حل طلب السحب #${v?.number ?? ''} عبر GitHub CLI (gh). تحقق من \`gh auth status\` أو الصق رابط طلب السحب كاملاً.`,
};
