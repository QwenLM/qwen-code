/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const PR_PANEL_MESSAGES_EN: Record<string, MessageEntry> = {
  'prPanel.tabs.ariaLabel': 'Pull request sections',
  'prPanel.tabs.summary': 'Summary',
  'prPanel.tabs.guide': 'Guide',
  'prPanel.tabs.changes': 'Changes',
  'prPanel.actions.copyLink': 'Copy PR link',
  'prPanel.actions.linkCopied': 'PR link copied',
  'prPanel.actions.copyFailed': 'Unable to copy PR link',
  'prPanel.actions.openInPanel': 'Open in panel',
  'prPanel.actions.openInPanelFor': (v) =>
    `Open PR #${v?.['number'] ?? ''} in right panel`,
  'prPanel.actions.moreActions': 'More PR actions',
  'prPanel.actions.editLabels': 'Edit labels',
  'prPanel.actions.closePrConfirmPrompt': (v) =>
    `Close pull request #${v?.['number'] ?? ''}?`,
  'prPanel.dependency.candidate': (v) =>
    `${v?.['delivery']} may depend on #${v?.['upstream']}`,
  'prPanel.dependency.bind': 'Review dependency',
  'prPanel.dependency.confirm': 'Confirm dependency',
  'prPanel.dependency.refresh': 'Could not verify. Refresh the PR and retry.',
  'prPanel.dependency.sent': 'Check the command result in chat.',
  'prPanel.actions.addToChat': 'Add to chat',
  'prPanel.actions.addReportToChatAria': (v) =>
    `Add ${v?.['name'] ?? ''} report to chat`,
  'prPanel.actions.addFileToChatAria': (v) =>
    `Add ${v?.['path'] ?? ''} to chat`,
  'prPanel.actions.addCommentToChatAria': (v) =>
    `Add comment by @${v?.['author'] ?? ''} to chat`,
  'prPanel.actions.addBodyToChatAria': 'Add pull request description to chat',
  'prPanel.actions.addThreadToChatAria': (v) =>
    `Add review thread on ${v?.['path'] ?? ''} to chat`,
  'prPanel.decisionUnsupported': 'PR decision view requires a newer daemon.',
  'prPanel.checks.toggleAria': 'Toggle CI checks details',
  'prPanel.checks.passingOnly': (v) => `${v?.['passing'] ?? 0} passing`,
  'prPanel.checks.failingCount': (v) => `${v?.['failing'] ?? 0} failing`,
  'prPanel.checks.pendingCount': (v) => `${v?.['pending'] ?? 0} pending`,
  'prPanel.discussion.heading': 'Discussion',
  'prPanel.discussion.loading': 'Loading discussion…',
  'prPanel.discussion.error': 'Failed to load full discussion.',
  'prPanel.discussion.retry': 'Retry',
  'prPanel.discussion.empty': 'No description or discussion yet.',
  'prPanel.discussion.filterAria': 'Filter discussion items',
  'prPanel.discussion.filter.all': 'All',
  'prPanel.discussion.filter.unresolved': (v) =>
    `Unresolved threads (${v?.['count'] ?? 0})`,
  'prPanel.discussion.filter.comments': 'Comments & reviews',
  'prPanel.discussion.filterEmpty': 'No items match the selected filter.',
  'prPanel.discussion.openedBy': (v) =>
    `@${v?.['author'] ?? ''} opened this pull request`,
  'prPanel.discussion.noDescription': 'No description provided.',
  'prPanel.discussion.minimized': 'Hidden comment',
  'prPanel.discussion.truncatedBody':
    'Content truncated — open on GitHub to view full text.',
  'prPanel.discussion.expand': 'Expand',
  'prPanel.discussion.collapse': 'Collapse',
  'prPanel.discussion.openCommentAria': 'Open comment on GitHub',
  'prPanel.discussion.loadOlder': 'Load older comments',
  'prPanel.discussion.loadingOlder': 'Loading older comments…',
  'prPanel.discussion.fallbackNotice':
    'Showing recent excerpts from PR summary.',
  'prPanel.discussion.reviewsTruncated': 'Some older reviews were omitted.',
  'prPanel.discussion.threadsTruncated': 'Some review threads were omitted.',
  'prPanel.discussion.thread.resolved': 'Resolved',
  'prPanel.discussion.thread.unresolved': 'Unresolved',
  'prPanel.discussion.thread.outdated': 'Outdated',
  'prPanel.discussion.thread.showDiff': 'Show diff',
  'prPanel.discussion.thread.hideDiff': 'Hide diff',
  'prPanel.discussion.thread.showThread': (v) =>
    `Show resolved thread (${v?.['count'] ?? 0})`,
  'prPanel.discussion.thread.hideThread': 'Hide thread',
  'prPanel.discussion.thread.commentsTruncated':
    'Additional replies omitted — open on GitHub.',
  'prPanel.discussion.thread.generalFile': 'Review thread',
  'prPanel.discussion.composer.placeholder': 'Write a comment…',
  'prPanel.discussion.composer.ariaLabel': 'Add a comment to this pull request',
  'prPanel.discussion.composer.submit': 'Comment',
  'prPanel.discussion.composer.submitting': 'Commenting…',
  'prPanel.discussion.composer.hint': 'Cmd/Ctrl+Enter to submit',
  'prPanel.discussion.composer.failed': 'Failed to post comment.',
  'prPanel.discussion.thread.resolve': 'Resolve',
  'prPanel.discussion.thread.resolving': 'Resolving…',
  'prPanel.discussion.thread.unresolve': 'Unresolve',
  'prPanel.discussion.thread.unresolving': 'Unresolving…',
  'prPanel.discussion.thread.resolutionFailed':
    'Failed to update review thread status.',
  'prPanel.discussion.thread.reply': 'Reply',
  'prPanel.discussion.thread.replyPlaceholder': 'Write a reply…',
  'prPanel.discussion.thread.replyAria': (v) =>
    `Reply to review thread on ${v?.['path'] ?? ''}`,
  'prPanel.discussion.thread.replySubmit': 'Reply',
  'prPanel.discussion.thread.replySubmitting': 'Replying…',
  'prPanel.discussion.thread.replyCancel': 'Cancel',
  'prPanel.discussion.thread.replyFailed': 'Failed to post reply.',
  'prPanel.discussion.reaction.toggleAria': (v) =>
    `Toggle ${v?.['emoji'] ?? ''} reaction (${v?.['count'] ?? 0})`,
  'prPanel.discussion.reaction.addAria': 'Add reaction',
  'prPanel.discussion.reaction.pickerAria': 'Choose a reaction',
  'prPanel.discussion.reaction.failed': 'Failed to update reaction.',
  'prPanel.files.viewedCount': (v) =>
    `${v?.['viewed'] ?? 0}/${v?.['total'] ?? 0} viewed`,
  'prPanel.files.viewedCountPartial': (v) => `${v?.['viewed'] ?? 0} viewed`,
  'prPanel.files.markViewedAria': (v) => `Mark ${v?.['path'] ?? ''} as viewed`,
  'prPanel.files.unmarkViewedAria': (v) =>
    `Mark ${v?.['path'] ?? ''} as unviewed`,
  'prPanel.files.viewedTooltip': 'Viewed on GitHub',
  'prPanel.files.markViewedTooltip': 'Mark as viewed',
  'prPanel.files.dismissedBadge': 'Changed',
  'prPanel.files.dismissedTooltip': 'Changed since you last viewed this file',
  'prPanel.files.viewedSyncFailed': 'Could not update viewed state on GitHub.',
  'prPanel.files.viewedForbidden':
    'Permission denied: unable to update viewed state on GitHub.',
  'prPanel.changes.expandDiffAria': (v) =>
    `Expand diff for ${v?.['path'] ?? ''}`,
  'prPanel.changes.collapseDiffAria': (v) =>
    `Collapse diff for ${v?.['path'] ?? ''}`,
  'prPanel.changes.loadingDiff': 'Loading diff…',
  'prPanel.changes.diffError': 'Failed to load file diff.',
  'prPanel.changes.diffHeadMismatch':
    'This pull request has newer commits. Refresh to view the updated diff.',
  'prPanel.changes.diffNotFound':
    'File diff is no longer available in this pull request.',
  'prPanel.changes.diffRetry': 'Retry',
  'prPanel.changes.diffRefresh': 'Refresh',
  'prPanel.changes.binaryOrEmpty': 'Binary file or no textual diff available.',
  'prPanel.changes.renamedWithoutChanges':
    'File renamed without content changes.',
  'prPanel.changes.renamedFrom': (v) => `Renamed from ${v?.['path'] ?? ''}`,
  'prPanel.changes.diffTooLarge': 'Diff is too large to display inline.',
  'prPanel.changes.diffTruncated':
    'Diff truncated — open on GitHub to view full changes.',
  'prPanel.changes.viewOnGitHub': 'View on GitHub',
  'prPanel.changes.diffRegionAria': (v) =>
    `Unified diff for ${v?.['path'] ?? ''}`,
  'prPanel.guide.unsupported':
    'Review guide requires a newer daemon with workspace generation enabled.',
  'prPanel.guide.loading': 'Checking cached review guide…',
  'prPanel.guide.generating': 'Generating review guide…',
  'prPanel.guide.emptyTitle': 'AI Review Guide',
  'prPanel.guide.emptyDesc':
    'Organizes changed files into an ordered tour with key review points and folded mechanical edits.',
  'prPanel.guide.generate': 'Generate guide',
  'prPanel.guide.regenerate': 'Regenerate',
  'prPanel.guide.retry': 'Retry',
  'prPanel.guide.error': 'Failed to load review guide.',
  'prPanel.guide.staleNotice': (v) =>
    `Guide is from commit ${v?.['cachedSha'] ?? ''}; latest is ${v?.['headSha'] ?? ''}.`,
  'prPanel.guide.metaStats': (v) =>
    `${v?.['stops'] ?? 0} stops · ${v?.['files'] ?? 0} files`,
  'prPanel.guide.stopProgress': (v) =>
    `Stop ${v?.['current'] ?? 1} of ${v?.['total'] ?? 1}`,
  'prPanel.guide.prevStop': 'Previous stop',
  'prPanel.guide.nextStop': 'Next stop',
  'prPanel.guide.nextStopNamed': (v) => `Next: ${v?.['title'] ?? ''}`,
  'prPanel.guide.toggleStopsList': 'Toggle stop list',
  'prPanel.guide.lookClosely': 'Look closely',
  'prPanel.guide.lookCloselyKind.risk': 'Risk',
  'prPanel.guide.lookCloselyKind.tradeoff': 'Tradeoff',
  'prPanel.guide.lookCloselyKind.contract': 'Contract',
  'prPanel.guide.lookCloselyKind.product': 'Product call',
  'prPanel.guide.lookCloselyKind.accessibility': 'Accessibility',
  'prPanel.guide.changesHeading': 'Key changes',
  'prPanel.guide.filesHeading': 'Files in this stop',
  'prPanel.guide.openFileDiffAria': (v) =>
    `Inspect ${v?.['path'] ?? ''} in Changes`,
  'prPanel.guide.questionsHeading': 'Questions to consider',
  'prPanel.guide.askStop': 'Ask about this stop',
  'prPanel.guide.mechanicalHeading': (v) =>
    `Mechanical changes (${v?.['count'] ?? 0})`,
  'prPanel.guide.mechanicalOnly':
    'All changed files in this pull request are mechanical edits.',
  'prPanel.guide.mechanicalReason.lockfile': 'Lockfile',
  'prPanel.guide.mechanicalReason.snapshot': 'Snapshot',
  'prPanel.guide.mechanicalReason.generated': 'Generated',
  'prPanel.guide.mechanicalReason.rename_only': 'Pure rename',
  'prPanel.guide.mechanicalReason.mechanical': 'Mechanical',
  'prPanel.guide.filesTruncated':
    'Large PR: guide covers the first batch of changed files; see Changes for the full list.',
  'prPanel.guide.fallbackStopTitle': 'Other changed files',
  'prPanel.guide.fallbackStopSummary':
    'Changed files not grouped into earlier stops.',
};
export const PR_PANEL_MESSAGES_JA: Record<string, MessageEntry> = {
  'prPanel.tabs.ariaLabel': 'プルリクエストのセクション',
  'prPanel.tabs.summary': '概要',
  'prPanel.tabs.guide': 'ガイド',
  'prPanel.tabs.changes': '変更',
  'prPanel.actions.copyLink': 'PR リンクをコピー',
  'prPanel.actions.linkCopied': 'PR リンクをコピーしました',
  'prPanel.actions.copyFailed': 'PR リンクをコピーできません',
  'prPanel.actions.openInPanel': 'パネルで開く',
  'prPanel.actions.openInPanelFor': (v) =>
    `PR を開く #${v?.['number'] ?? ''} 右パネル内`,
  'prPanel.actions.moreActions': 'PR のその他の操作',
  'prPanel.actions.editLabels': 'ラベルを編集',
  'prPanel.actions.closePrConfirmPrompt': (v) =>
    `プルリクエストを閉じる #${v?.['number'] ?? ''}?`,
  'prPanel.dependency.candidate': (v) =>
    `${v?.['delivery']} は #${v?.['upstream']} に依存する可能性があります`,
  'prPanel.dependency.bind': '依存関係を確認',
  'prPanel.dependency.confirm': '依存関係を設定',
  'prPanel.dependency.refresh':
    '確認できません。PR を更新して再試行してください。',
  'prPanel.dependency.sent': 'チャットでコマンドの結果を確認してください。',
  'prPanel.actions.addToChat': 'チャットに追加',
  'prPanel.actions.addReportToChatAria': (v) =>
    `追加 ${v?.['name'] ?? ''} チャットに報告`,
  'prPanel.actions.addFileToChatAria': (v) =>
    `追加 ${v?.['path'] ?? ''} でチャット`,
  'prPanel.actions.addCommentToChatAria': (v) =>
    `@ でコメントを追加${v?.['author'] ?? ''} でチャット`,
  'prPanel.actions.addBodyToChatAria': 'プルリクエストの説明をチャットに追加',
  'prPanel.actions.addThreadToChatAria': (v) =>
    `レビュースレッドを追加: ${v?.['path'] ?? ''} でチャット`,
  'prPanel.decisionUnsupported': 'PR 判定ビューには新しいデーモンが必要です。',
  'prPanel.checks.toggleAria': 'CI チェックの詳細を表示/非表示',
  'prPanel.checks.passingOnly': (v) => `${v?.['passing'] ?? 0} 成功`,
  'prPanel.checks.failingCount': (v) => `${v?.['failing'] ?? 0} 失敗中`,
  'prPanel.checks.pendingCount': (v) => `${v?.['pending'] ?? 0} 保留中`,
  'prPanel.discussion.heading': 'ディスカッション',
  'prPanel.discussion.loading': 'ディスカッションを読み込み中…',
  'prPanel.discussion.error': 'ディスカッション全体の読み込みに失敗しました。',
  'prPanel.discussion.retry': '再試行',
  'prPanel.discussion.empty': '説明や議論はまだありません。',
  'prPanel.discussion.filterAria': 'ディスカッション項目をフィルター',
  'prPanel.discussion.filter.all': 'すべて',
  'prPanel.discussion.filter.unresolved': (v) =>
    `未解決のスレッド (${v?.['count'] ?? 0})`,
  'prPanel.discussion.filter.comments': 'コメントとレビュー',
  'prPanel.discussion.filterEmpty':
    '選択したフィルターに一致する項目はありません。',
  'prPanel.discussion.openedBy': (v) =>
    `@${v?.['author'] ?? ''} がこのプルリクエストを作成しました`,
  'prPanel.discussion.noDescription': '説明はありません。',
  'prPanel.discussion.minimized': '非表示のコメント',
  'prPanel.discussion.truncatedBody':
    'コンテンツを省略しました — 全文は GitHub で開いて確認してください。',
  'prPanel.discussion.expand': '展開',
  'prPanel.discussion.collapse': '折りたたむ',
  'prPanel.discussion.openCommentAria': 'GitHub でコメントを開く',
  'prPanel.discussion.loadOlder': '古いコメントを読み込む',
  'prPanel.discussion.loadingOlder': '以前のコメントを読み込み中…',
  'prPanel.discussion.fallbackNotice':
    'PR サマリーの最近の抜粋を表示しています。',
  'prPanel.discussion.reviewsTruncated': '一部の古いレビューは省略されました。',
  'prPanel.discussion.threadsTruncated':
    '一部のレビュースレッドは省略されました。',
  'prPanel.discussion.thread.resolved': '解決済み',
  'prPanel.discussion.thread.unresolved': '未解決',
  'prPanel.discussion.thread.outdated': '古い',
  'prPanel.discussion.thread.showDiff': '差分を表示',
  'prPanel.discussion.thread.hideDiff': '差分を非表示',
  'prPanel.discussion.thread.showThread': (v) =>
    `解決済みスレッドを表示 (${v?.['count'] ?? 0})`,
  'prPanel.discussion.thread.hideThread': 'スレッドを非表示',
  'prPanel.discussion.thread.commentsTruncated':
    '他の返信は省略されています — GitHub で開いてください。',
  'prPanel.discussion.thread.generalFile': 'スレッドを確認',
  'prPanel.discussion.composer.placeholder': 'コメントを入力…',
  'prPanel.discussion.composer.ariaLabel': 'このプルリクエストにコメントを追加',
  'prPanel.discussion.composer.submit': 'コメント',
  'prPanel.discussion.composer.submitting': 'コメント中…',
  'prPanel.discussion.composer.hint': 'Cmd/Ctrl+Enter で送信',
  'prPanel.discussion.composer.failed': 'コメントを投稿できませんでした。',
  'prPanel.discussion.thread.resolve': '解決済みにする',
  'prPanel.discussion.thread.resolving': '更新中…',
  'prPanel.discussion.thread.unresolve': '未解決に戻す',
  'prPanel.discussion.thread.unresolving': '更新中…',
  'prPanel.discussion.thread.resolutionFailed':
    'レビュースレッドの状態を更新できませんでした。',
  'prPanel.discussion.thread.reply': '返信',
  'prPanel.discussion.thread.replyPlaceholder': '返信を入力…',
  'prPanel.discussion.thread.replyAria': (v) =>
    `${v?.['path'] ?? ''} のレビュースレッドに返信`,
  'prPanel.discussion.thread.replySubmit': '返信',
  'prPanel.discussion.thread.replySubmitting': '送信中…',
  'prPanel.discussion.thread.replyCancel': 'キャンセル',
  'prPanel.discussion.thread.replyFailed': '返信を投稿できませんでした。',
  'prPanel.discussion.reaction.toggleAria': (v) =>
    `${v?.['emoji'] ?? ''} リアクションを切り替え (${v?.['count'] ?? 0})`,
  'prPanel.discussion.reaction.addAria': 'リアクションを追加',
  'prPanel.discussion.reaction.pickerAria': 'リアクションを選択',
  'prPanel.discussion.reaction.failed': 'リアクションを更新できませんでした。',
  'prPanel.changes.expandDiffAria': (v) => `${v?.['path'] ?? ''} の差分を展開`,
  'prPanel.changes.collapseDiffAria': (v) =>
    `${v?.['path'] ?? ''} の差分を折りたたむ`,
  'prPanel.changes.loadingDiff': '差分を読み込み中…',
  'prPanel.changes.diffError': 'ファイルの差分を読み込めませんでした。',
  'prPanel.changes.diffHeadMismatch':
    'このプルリクエストに新しいコミットがあります。更新して最新の差分を表示してください。',
  'prPanel.changes.diffNotFound':
    'このファイルの差分は、このプルリクエストではもう利用できません。',
  'prPanel.changes.diffRetry': '再試行',
  'prPanel.changes.diffRefresh': '更新',
  'prPanel.changes.binaryOrEmpty':
    'バイナリファイル、または表示できるテキスト差分がありません。',
  'prPanel.changes.renamedWithoutChanges':
    'ファイル名のみ変更され、内容に変更はありません。',
  'prPanel.changes.renamedFrom': (v) => `${v?.['path'] ?? ''} から名前を変更`,
  'prPanel.changes.diffTooLarge':
    '差分が大きすぎるため、ここには表示できません。',
  'prPanel.changes.diffTruncated':
    '差分を省略しました — すべての変更は GitHub で開いて確認してください。',
  'prPanel.changes.viewOnGitHub': 'GitHub で表示',
  'prPanel.changes.diffRegionAria': (v) =>
    `${v?.['path'] ?? ''} のユニファイド差分`,
  'prPanel.files.viewedCount': (v) =>
    `${v?.['viewed'] ?? 0}/${v?.['total'] ?? 0} 閲覧済み`,
  'prPanel.files.viewedCountPartial': (v) => `${v?.['viewed'] ?? 0} 閲覧済み`,
  'prPanel.files.markViewedAria': (v) =>
    `${v?.['path'] ?? ''} を閲覧済みにする`,
  'prPanel.files.unmarkViewedAria': (v) =>
    `${v?.['path'] ?? ''} の閲覧済みを解除`,
  'prPanel.files.viewedTooltip': 'GitHub で閲覧済み',
  'prPanel.files.markViewedTooltip': '閲覧済みにする',
  'prPanel.files.dismissedBadge': '変更あり',
  'prPanel.files.dismissedTooltip': '前回の閲覧後に変更されたファイルです',
  'prPanel.files.viewedSyncFailed': 'GitHub で閲覧状態を更新できませんでした。',
  'prPanel.files.viewedForbidden':
    '権限がありません: GitHub で閲覧状態を更新できません。',
  'prPanel.guide.unsupported':
    'レビューガイドにはワークスペース生成機能を備えた新しいデーモンが必要です。',
  'prPanel.guide.loading': 'レビューガイドのキャッシュを確認中…',
  'prPanel.guide.generating': 'レビューガイドを生成中…',
  'prPanel.guide.emptyTitle': 'AI レビューガイド',
  'prPanel.guide.emptyDesc':
    '変更ファイルを読みやすい順に整理し、注意点と機械的な変更をまとめて表示します。',
  'prPanel.guide.generate': 'ガイドを生成',
  'prPanel.guide.regenerate': '再生成',
  'prPanel.guide.retry': '再試行',
  'prPanel.guide.error': 'レビューガイドの読み込みに失敗しました。',
  'prPanel.guide.staleNotice': (v) =>
    `このガイドはコミット ${v?.['cachedSha'] ?? ''} に基づいています（最新: ${v?.['headSha'] ?? ''}）。`,
  'prPanel.guide.metaStats': (v) =>
    `${v?.['stops'] ?? 0} ステップ · ${v?.['files'] ?? 0} ファイル`,
  'prPanel.guide.stopProgress': (v) =>
    `ステップ ${v?.['current'] ?? 1} / ${v?.['total'] ?? 1}`,
  'prPanel.guide.prevStop': '前のステップ',
  'prPanel.guide.nextStop': '次のステップ',
  'prPanel.guide.nextStopNamed': (v) => `次へ: ${v?.['title'] ?? ''}`,
  'prPanel.guide.toggleStopsList': 'ステップ一覧を開閉',
  'prPanel.guide.lookClosely': '要確認',
  'prPanel.guide.lookCloselyKind.risk': 'リスク',
  'prPanel.guide.lookCloselyKind.tradeoff': 'トレードオフ',
  'prPanel.guide.lookCloselyKind.contract': 'コントラクト',
  'prPanel.guide.lookCloselyKind.product': 'プロダクト判断',
  'prPanel.guide.lookCloselyKind.accessibility': 'アクセシビリティ',
  'prPanel.guide.changesHeading': '主な変更点',
  'prPanel.guide.filesHeading': 'このステップのファイル',
  'prPanel.guide.openFileDiffAria': (v) =>
    `変更タブで ${v?.['path'] ?? ''} を表示`,
  'prPanel.guide.questionsHeading': '確認すべき質問',
  'prPanel.guide.askStop': 'このステップについて質問',
  'prPanel.guide.mechanicalHeading': (v) =>
    `機械的な変更 (${v?.['count'] ?? 0})`,
  'prPanel.guide.mechanicalOnly':
    'このプルリクエストの変更はすべて機械的な編集です。',
  'prPanel.guide.mechanicalReason.lockfile': 'ロックファイル',
  'prPanel.guide.mechanicalReason.snapshot': 'スナップショット',
  'prPanel.guide.mechanicalReason.generated': '自動生成',
  'prPanel.guide.mechanicalReason.rename_only': '名前変更のみ',
  'prPanel.guide.mechanicalReason.mechanical': '機械的変更',
  'prPanel.guide.filesTruncated':
    '大規模な PR です: ガイドは先頭の変更ファイルのみ対象です。全一覧は変更タブで確認してください。',
  'prPanel.guide.fallbackStopTitle': 'その他の変更ファイル',
  'prPanel.guide.fallbackStopSummary':
    '前述のステップに含まれなかった変更ファイル。',
};

export const PR_PANEL_MESSAGES_ZH: Record<string, MessageEntry> = {
  'prPanel.tabs.ariaLabel': '拉取请求视图',
  'prPanel.tabs.summary': '摘要',
  'prPanel.tabs.guide': '导览',
  'prPanel.tabs.changes': '变更',
  'prPanel.actions.copyLink': '复制 PR 链接',
  'prPanel.actions.linkCopied': '已复制 PR 链接',
  'prPanel.actions.copyFailed': '无法复制 PR 链接',
  'prPanel.actions.openInPanel': '在右侧栏打开',
  'prPanel.actions.openInPanelFor': (v) =>
    `在右侧栏打开 PR #${v?.['number'] ?? ''}`,
  'prPanel.actions.moreActions': '更多 PR 操作',
  'prPanel.actions.editLabels': '编辑标签',
  'prPanel.actions.closePrConfirmPrompt': (v) =>
    `确认关闭 PR #${v?.['number'] ?? ''}？`,
  'prPanel.dependency.candidate': (v) =>
    `${v?.['delivery']} 可能依赖 #${v?.['upstream']}`,
  'prPanel.dependency.bind': '核对依赖',
  'prPanel.dependency.confirm': '确认绑定依赖',
  'prPanel.dependency.refresh': '无法验证，请刷新 PR 后重试。',
  'prPanel.dependency.sent': '请在对话中查看命令结果。',
  'prPanel.actions.addToChat': '加入对话',
  'prPanel.actions.addReportToChatAria': (v) =>
    `将 ${v?.['name'] ?? ''} 报告加入对话`,
  'prPanel.actions.addFileToChatAria': (v) =>
    `将文件 ${v?.['path'] ?? ''} 加入对话`,
  'prPanel.actions.addCommentToChatAria': (v) =>
    `将 @${v?.['author'] ?? ''} 的评论加入对话`,
  'prPanel.actions.addBodyToChatAria': '将 PR 描述加入对话',
  'prPanel.actions.addThreadToChatAria': (v) =>
    `将 ${v?.['path'] ?? ''} 上的评审讨论加入对话`,
  'prPanel.decisionUnsupported': '查看 PR 决策面板需要较新版本的守护进程。',
  'prPanel.checks.toggleAria': '展开或收起 CI 检查明细',
  'prPanel.checks.passingOnly': (v) => `${v?.['passing'] ?? 0} 通过`,
  'prPanel.checks.failingCount': (v) => `${v?.['failing'] ?? 0} 失败`,
  'prPanel.checks.pendingCount': (v) => `${v?.['pending'] ?? 0} 运行中`,
  'prPanel.discussion.heading': '讨论',
  'prPanel.discussion.loading': '正在加载讨论…',
  'prPanel.discussion.error': '加载完整讨论失败。',
  'prPanel.discussion.retry': '重试',
  'prPanel.discussion.empty': '暂无描述或讨论。',
  'prPanel.discussion.filterAria': '筛选讨论内容',
  'prPanel.discussion.filter.all': '全部',
  'prPanel.discussion.filter.unresolved': (v) =>
    `未解决讨论 (${v?.['count'] ?? 0})`,
  'prPanel.discussion.filter.comments': '评论与评审',
  'prPanel.discussion.filterEmpty': '当前筛选条件下没有内容。',
  'prPanel.discussion.openedBy': (v) =>
    `@${v?.['author'] ?? ''} 创建了此拉取请求`,
  'prPanel.discussion.noDescription': '未填写描述。',
  'prPanel.discussion.minimized': '已折叠的评论',
  'prPanel.discussion.truncatedBody': '内容已截断——可在 GitHub 查看全文。',
  'prPanel.discussion.expand': '展开',
  'prPanel.discussion.collapse': '收起',
  'prPanel.discussion.openCommentAria': '在 GitHub 打开该评论',
  'prPanel.discussion.loadOlder': '加载更早评论',
  'prPanel.discussion.loadingOlder': '正在加载更早评论…',
  'prPanel.discussion.fallbackNotice': '当前显示 PR 摘要中的近期节选。',
  'prPanel.discussion.reviewsTruncated': '部分较早评审已省略。',
  'prPanel.discussion.threadsTruncated': '部分评审讨论已省略。',
  'prPanel.discussion.thread.resolved': '已解决',
  'prPanel.discussion.thread.unresolved': '未解决',
  'prPanel.discussion.thread.outdated': '已过时',
  'prPanel.discussion.thread.showDiff': '查看差异',
  'prPanel.discussion.thread.hideDiff': '隐藏差异',
  'prPanel.discussion.thread.showThread': (v) =>
    `展开已解决讨论 (${v?.['count'] ?? 0})`,
  'prPanel.discussion.thread.hideThread': '收起讨论',
  'prPanel.discussion.thread.commentsTruncated':
    '还有更多回复未展示——请在 GitHub 查看。',
  'prPanel.discussion.thread.generalFile': '评审讨论',
  'prPanel.discussion.composer.placeholder': '写下评论…',
  'prPanel.discussion.composer.ariaLabel': '为此拉取请求添加评论',
  'prPanel.discussion.composer.submit': '发表评论',
  'prPanel.discussion.composer.submitting': '发表中…',
  'prPanel.discussion.composer.hint': '按 Cmd/Ctrl+Enter 提交',
  'prPanel.discussion.composer.failed': '发表评论失败。',
  'prPanel.discussion.thread.resolve': '标记已解决',
  'prPanel.discussion.thread.resolving': '处理中…',
  'prPanel.discussion.thread.unresolve': '重新打开',
  'prPanel.discussion.thread.unresolving': '处理中…',
  'prPanel.discussion.thread.resolutionFailed': '更新评审讨论状态失败。',
  'prPanel.discussion.thread.reply': '回复',
  'prPanel.discussion.thread.replyPlaceholder': '写下回复…',
  'prPanel.discussion.thread.replyAria': (v) =>
    `回复 ${v?.['path'] ?? ''} 上的评审讨论`,
  'prPanel.discussion.thread.replySubmit': '回复',
  'prPanel.discussion.thread.replySubmitting': '发送中…',
  'prPanel.discussion.thread.replyCancel': '取消',
  'prPanel.discussion.thread.replyFailed': '发送回复失败。',
  'prPanel.discussion.reaction.toggleAria': (v) =>
    `切换 ${v?.['emoji'] ?? ''} 回应（${v?.['count'] ?? 0}）`,
  'prPanel.discussion.reaction.addAria': '添加表情回应',
  'prPanel.discussion.reaction.pickerAria': '选择表情回应',
  'prPanel.discussion.reaction.failed': '更新表情回应失败。',
  'prPanel.files.viewedCount': (v) =>
    `已阅 ${v?.['viewed'] ?? 0}/${v?.['total'] ?? 0}`,
  'prPanel.files.viewedCountPartial': (v) => `已阅 ${v?.['viewed'] ?? 0}`,
  'prPanel.files.markViewedAria': (v) => `将 ${v?.['path'] ?? ''} 标记为已阅`,
  'prPanel.files.unmarkViewedAria': (v) =>
    `取消 ${v?.['path'] ?? ''} 的已阅标记`,
  'prPanel.files.viewedTooltip': '已在 GitHub 标为已阅',
  'prPanel.files.markViewedTooltip': '标为已阅',
  'prPanel.files.dismissedBadge': '已变更',
  'prPanel.files.dismissedTooltip': '上次已阅后文件有更新，建议重看',
  'prPanel.files.viewedSyncFailed': '无法将文件已阅状态同步到 GitHub。',
  'prPanel.files.viewedForbidden':
    '无权限更新 GitHub 上的文件已阅状态（当前凭证可能为只读）。',
  'prPanel.changes.expandDiffAria': (v) => `展开 ${v?.['path'] ?? ''} 的差异`,
  'prPanel.changes.collapseDiffAria': (v) => `收起 ${v?.['path'] ?? ''} 的差异`,
  'prPanel.changes.loadingDiff': '正在加载差异…',
  'prPanel.changes.diffError': '加载文件差异失败。',
  'prPanel.changes.diffHeadMismatch':
    '此拉取请求已有新的提交，请刷新以查看最新差异。',
  'prPanel.changes.diffNotFound': '此拉取请求中已找不到该文件的差异。',
  'prPanel.changes.diffRetry': '重试',
  'prPanel.changes.diffRefresh': '刷新',
  'prPanel.changes.binaryOrEmpty': '二进制文件或无可展示的文本差异。',
  'prPanel.changes.renamedWithoutChanges': '文件已重命名且内容无改动。',
  'prPanel.changes.renamedFrom': (v) => `重命名自 ${v?.['path'] ?? ''}`,
  'prPanel.changes.diffTooLarge': '差异过大，无法直接内联展示。',
  'prPanel.changes.diffTruncated': '差异已截断——请在 GitHub 查看完整变更。',
  'prPanel.changes.viewOnGitHub': '在 GitHub 查看',
  'prPanel.changes.diffRegionAria': (v) => `${v?.['path'] ?? ''} 的统一差异`,
  'prPanel.guide.unsupported': '评审导览需要支持工作区生成能力的较新守护进程。',
  'prPanel.guide.loading': '正在检查评审导览缓存…',
  'prPanel.guide.generating': '正在生成评审导览…',
  'prPanel.guide.emptyTitle': 'AI 评审导览',
  'prPanel.guide.emptyDesc':
    '按阅读顺序梳理改动站点、标注关键风险点，并自动折叠机械改动。',
  'prPanel.guide.generate': '生成导览',
  'prPanel.guide.regenerate': '重新生成',
  'prPanel.guide.retry': '重试',
  'prPanel.guide.error': '加载评审导览失败。',
  'prPanel.guide.staleNotice': (v) =>
    `当前导览基于提交 ${v?.['cachedSha'] ?? ''}，最新提交为 ${v?.['headSha'] ?? ''}。`,
  'prPanel.guide.metaStats': (v) =>
    `${v?.['stops'] ?? 0} 站 · ${v?.['files'] ?? 0} 个文件`,
  'prPanel.guide.stopProgress': (v) =>
    `第 ${v?.['current'] ?? 1} / ${v?.['total'] ?? 1} 站`,
  'prPanel.guide.prevStop': '上一站',
  'prPanel.guide.nextStop': '下一站',
  'prPanel.guide.nextStopNamed': (v) => `下一站：${v?.['title'] ?? ''}`,
  'prPanel.guide.toggleStopsList': '展开或收起站点目录',
  'prPanel.guide.lookClosely': '重点关注',
  'prPanel.guide.lookCloselyKind.risk': '风险',
  'prPanel.guide.lookCloselyKind.tradeoff': '权衡',
  'prPanel.guide.lookCloselyKind.contract': '契约',
  'prPanel.guide.lookCloselyKind.product': '产品决策',
  'prPanel.guide.lookCloselyKind.accessibility': '无障碍',
  'prPanel.guide.changesHeading': '改动要点',
  'prPanel.guide.filesHeading': '本站涉及文件',
  'prPanel.guide.openFileDiffAria': (v) =>
    `在变更列表中查看 ${v?.['path'] ?? ''}`,
  'prPanel.guide.questionsHeading': '建议思考的问题',
  'prPanel.guide.askStop': '围绕此站追问',
  'prPanel.guide.mechanicalHeading': (v) => `机械改动（${v?.['count'] ?? 0}）`,
  'prPanel.guide.mechanicalOnly': '此 PR 的所有变更均为机械改动。',
  'prPanel.guide.mechanicalReason.lockfile': '锁文件',
  'prPanel.guide.mechanicalReason.snapshot': '快照',
  'prPanel.guide.mechanicalReason.generated': '生成文件',
  'prPanel.guide.mechanicalReason.rename_only': '纯重命名',
  'prPanel.guide.mechanicalReason.mechanical': '机械改动',
  'prPanel.guide.filesTruncated':
    'PR 文件较多：导览仅覆盖首批变更文件，完整列表请在变更页查看。',
  'prPanel.guide.fallbackStopTitle': '其他变更文件',
  'prPanel.guide.fallbackStopSummary': '未归入前述站点的变更文件。',
};

export const PR_PANEL_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'prPanel.tabs.ariaLabel': '拉取請求檢視',
  'prPanel.tabs.summary': '摘要',
  'prPanel.tabs.guide': '導覽',
  'prPanel.tabs.changes': '變更',
  'prPanel.actions.copyLink': '複製 PR 連結',
  'prPanel.actions.linkCopied': '已複製 PR 連結',
  'prPanel.actions.copyFailed': '無法複製 PR 連結',
  'prPanel.actions.openInPanel': '在右側欄開啟',
  'prPanel.actions.openInPanelFor': (v) =>
    `在右側欄開啟 PR #${v?.['number'] ?? ''}`,
  'prPanel.actions.moreActions': '更多 PR 操作',
  'prPanel.actions.editLabels': '編輯標籤',
  'prPanel.actions.closePrConfirmPrompt': (v) =>
    `確認關閉 PR #${v?.['number'] ?? ''}？`,
  'prPanel.dependency.candidate': (v) =>
    `${v?.['delivery']} 可能依賴 #${v?.['upstream']}`,
  'prPanel.dependency.bind': '核對依賴',
  'prPanel.dependency.confirm': '確認綁定依賴',
  'prPanel.dependency.refresh': '無法驗證，請重新整理 PR 後重試。',
  'prPanel.dependency.sent': '請在對話中查看指令結果。',
  'prPanel.actions.addToChat': '加入對話',
  'prPanel.actions.addReportToChatAria': (v) =>
    `將 ${v?.['name'] ?? ''} 報告加入對話`,
  'prPanel.actions.addFileToChatAria': (v) =>
    `將檔案 ${v?.['path'] ?? ''} 加入對話`,
  'prPanel.actions.addCommentToChatAria': (v) =>
    `將 @${v?.['author'] ?? ''} 的評論加入對話`,
  'prPanel.actions.addBodyToChatAria': '將 PR 描述加入對話',
  'prPanel.actions.addThreadToChatAria': (v) =>
    `將 ${v?.['path'] ?? ''} 上的審閱討論加入對話`,
  'prPanel.decisionUnsupported': '檢視 PR 決策面板需要較新版本的背景服務。',
  'prPanel.checks.toggleAria': '展開或收起 CI 檢查明細',
  'prPanel.checks.passingOnly': (v) => `${v?.['passing'] ?? 0} 通過`,
  'prPanel.checks.failingCount': (v) => `${v?.['failing'] ?? 0} 失敗`,
  'prPanel.checks.pendingCount': (v) => `${v?.['pending'] ?? 0} 執行中`,
  'prPanel.discussion.heading': '討論',
  'prPanel.discussion.loading': '正在載入討論…',
  'prPanel.discussion.error': '載入完整討論失敗。',
  'prPanel.discussion.retry': '重試',
  'prPanel.discussion.empty': '暫無描述或討論。',
  'prPanel.discussion.filterAria': '篩選討論內容',
  'prPanel.discussion.filter.all': '全部',
  'prPanel.discussion.filter.unresolved': (v) =>
    `未解決討論 (${v?.['count'] ?? 0})`,
  'prPanel.discussion.filter.comments': '評論與審閱',
  'prPanel.discussion.filterEmpty': '目前篩選條件下沒有內容。',
  'prPanel.discussion.openedBy': (v) =>
    `@${v?.['author'] ?? ''} 建立了此拉取請求`,
  'prPanel.discussion.noDescription': '未填寫描述。',
  'prPanel.discussion.minimized': '已收合的評論',
  'prPanel.discussion.truncatedBody': '內容已截斷——可在 GitHub 檢視全文。',
  'prPanel.discussion.expand': '展開',
  'prPanel.discussion.collapse': '收起',
  'prPanel.discussion.openCommentAria': '在 GitHub 開啟該評論',
  'prPanel.discussion.loadOlder': '載入較早評論',
  'prPanel.discussion.loadingOlder': '正在載入較早評論…',
  'prPanel.discussion.fallbackNotice': '目前顯示 PR 摘要中的近期節錄。',
  'prPanel.discussion.reviewsTruncated': '部分較早審閱已省略。',
  'prPanel.discussion.threadsTruncated': '部分審閱討論已省略。',
  'prPanel.discussion.thread.resolved': '已解決',
  'prPanel.discussion.thread.unresolved': '未解決',
  'prPanel.discussion.thread.outdated': '已過時',
  'prPanel.discussion.thread.showDiff': '檢視差異',
  'prPanel.discussion.thread.hideDiff': '隱藏差異',
  'prPanel.discussion.thread.showThread': (v) =>
    `展開已解決討論 (${v?.['count'] ?? 0})`,
  'prPanel.discussion.thread.hideThread': '收起討論',
  'prPanel.discussion.thread.commentsTruncated':
    '還有更多回覆未顯示——請在 GitHub 檢視。',
  'prPanel.discussion.thread.generalFile': '審閱討論',
  'prPanel.discussion.composer.placeholder': '撰寫評論…',
  'prPanel.discussion.composer.ariaLabel': '為此拉取請求新增評論',
  'prPanel.discussion.composer.submit': '發表評論',
  'prPanel.discussion.composer.submitting': '發表中…',
  'prPanel.discussion.composer.hint': '按 Cmd/Ctrl+Enter 提交',
  'prPanel.discussion.composer.failed': '發表評論失敗。',
  'prPanel.discussion.thread.resolve': '標記已解決',
  'prPanel.discussion.thread.resolving': '處理中…',
  'prPanel.discussion.thread.unresolve': '重新開啟',
  'prPanel.discussion.thread.unresolving': '處理中…',
  'prPanel.discussion.thread.resolutionFailed': '更新評審討論狀態失敗。',
  'prPanel.discussion.thread.reply': '回覆',
  'prPanel.discussion.thread.replyPlaceholder': '撰寫回覆…',
  'prPanel.discussion.thread.replyAria': (v) =>
    `回覆 ${v?.['path'] ?? ''} 上的評審討論`,
  'prPanel.discussion.thread.replySubmit': '回覆',
  'prPanel.discussion.thread.replySubmitting': '傳送中…',
  'prPanel.discussion.thread.replyCancel': '取消',
  'prPanel.discussion.thread.replyFailed': '傳送回覆失敗。',
  'prPanel.discussion.reaction.toggleAria': (v) =>
    `切換 ${v?.['emoji'] ?? ''} 回應（${v?.['count'] ?? 0}）`,
  'prPanel.discussion.reaction.addAria': '新增表情回應',
  'prPanel.discussion.reaction.pickerAria': '選擇表情回應',
  'prPanel.discussion.reaction.failed': '更新表情回應失敗。',
  'prPanel.files.viewedCount': (v) =>
    `已閱 ${v?.['viewed'] ?? 0}/${v?.['total'] ?? 0}`,
  'prPanel.files.viewedCountPartial': (v) => `已閱 ${v?.['viewed'] ?? 0}`,
  'prPanel.files.markViewedAria': (v) => `將 ${v?.['path'] ?? ''} 標記為已閱`,
  'prPanel.files.unmarkViewedAria': (v) =>
    `取消 ${v?.['path'] ?? ''} 的已閱標記`,
  'prPanel.files.viewedTooltip': '已在 GitHub 標為已閱',
  'prPanel.files.markViewedTooltip': '標為已閱',
  'prPanel.files.dismissedBadge': '已變更',
  'prPanel.files.dismissedTooltip': '上次已閱後檔案有更新，建議重看',
  'prPanel.files.viewedSyncFailed': '無法將檔案已閱狀態同步至 GitHub。',
  'prPanel.files.viewedForbidden':
    '無權限更新 GitHub 上的檔案已閱狀態（目前憑證可能為唯讀）。',
  'prPanel.changes.expandDiffAria': (v) => `展開 ${v?.['path'] ?? ''} 的差異`,
  'prPanel.changes.collapseDiffAria': (v) => `收起 ${v?.['path'] ?? ''} 的差異`,
  'prPanel.changes.loadingDiff': '正在載入差異…',
  'prPanel.changes.diffError': '載入檔案差異失敗。',
  'prPanel.changes.diffHeadMismatch':
    '此拉取請求已有更新的提交，請重新整理以檢視最新差異。',
  'prPanel.changes.diffNotFound': '此拉取請求中已找不到該檔案的差異。',
  'prPanel.changes.diffRetry': '重試',
  'prPanel.changes.diffRefresh': '重新整理',
  'prPanel.changes.binaryOrEmpty': '二進位檔案或無文字差異可顯示。',
  'prPanel.changes.renamedWithoutChanges': '檔案已重新命名且內容未變更。',
  'prPanel.changes.renamedFrom': (v) => `重新命名自 ${v?.['path'] ?? ''}`,
  'prPanel.changes.diffTooLarge': '差異內容過大，無法直接內嵌顯示。',
  'prPanel.changes.diffTruncated': '差異已截斷——請在 GitHub 檢視完整變更。',
  'prPanel.changes.viewOnGitHub': '在 GitHub 檢視',
  'prPanel.changes.diffRegionAria': (v) => `${v?.['path'] ?? ''} 的統一差異`,
  'prPanel.guide.unsupported': '評審導覽需要支援工作區產生能力的較新守護程式。',
  'prPanel.guide.loading': '正在檢查評審導覽快取…',
  'prPanel.guide.generating': '正在產生評審導覽…',
  'prPanel.guide.emptyTitle': 'AI 評審導覽',
  'prPanel.guide.emptyDesc':
    '依閱讀順序整理變更站點、標註關鍵風險點，並自動摺疊機械式變更。',
  'prPanel.guide.generate': '產生導覽',
  'prPanel.guide.regenerate': '重新產生',
  'prPanel.guide.retry': '重試',
  'prPanel.guide.error': '載入評審導覽失敗。',
  'prPanel.guide.staleNotice': (v) =>
    `目前導覽基於提交 ${v?.['cachedSha'] ?? ''}，最新提交為 ${v?.['headSha'] ?? ''}。`,
  'prPanel.guide.metaStats': (v) =>
    `${v?.['stops'] ?? 0} 站 · ${v?.['files'] ?? 0} 個檔案`,
  'prPanel.guide.stopProgress': (v) =>
    `第 ${v?.['current'] ?? 1} / ${v?.['total'] ?? 1} 站`,
  'prPanel.guide.prevStop': '上一站',
  'prPanel.guide.nextStop': '下一站',
  'prPanel.guide.nextStopNamed': (v) => `下一站：${v?.['title'] ?? ''}`,
  'prPanel.guide.toggleStopsList': '展開或收合站點目錄',
  'prPanel.guide.lookClosely': '重點檢視',
  'prPanel.guide.lookCloselyKind.risk': '風險',
  'prPanel.guide.lookCloselyKind.tradeoff': '權衡',
  'prPanel.guide.lookCloselyKind.contract': '契約',
  'prPanel.guide.lookCloselyKind.product': '產品決策',
  'prPanel.guide.lookCloselyKind.accessibility': '無障礙',
  'prPanel.guide.changesHeading': '變更要點',
  'prPanel.guide.filesHeading': '本站涉及檔案',
  'prPanel.guide.openFileDiffAria': (v) =>
    `在變更清單中檢視 ${v?.['path'] ?? ''}`,
  'prPanel.guide.questionsHeading': '建議思考的問題',
  'prPanel.guide.askStop': '關於此站提問',
  'prPanel.guide.mechanicalHeading': (v) =>
    `機械式變更（${v?.['count'] ?? 0}）`,
  'prPanel.guide.mechanicalOnly': '此 PR 的所有變更均為機械式變更。',
  'prPanel.guide.mechanicalReason.lockfile': '鎖定檔',
  'prPanel.guide.mechanicalReason.snapshot': '快照',
  'prPanel.guide.mechanicalReason.generated': '自動產生',
  'prPanel.guide.mechanicalReason.rename_only': '純重新命名',
  'prPanel.guide.mechanicalReason.mechanical': '機械式',
  'prPanel.guide.filesTruncated':
    'PR 檔案較多：導覽僅涵蓋首批變更檔案，完整清單請在變更分頁檢視。',
  'prPanel.guide.fallbackStopTitle': '其他變更檔案',
  'prPanel.guide.fallbackStopSummary': '未歸入前述站點的變更檔案。',
};

export const PR_PANEL_MESSAGES_RU: Record<string, MessageEntry> = {
  'prPanel.tabs.ariaLabel': 'Разделы пул-реквеста',
  'prPanel.tabs.summary': 'Сводка',
  'prPanel.tabs.guide': 'Гид',
  'prPanel.tabs.changes': 'Изменения',
  'prPanel.actions.copyLink': 'Копировать ссылку на PR',
  'prPanel.actions.linkCopied': 'Ссылка на PR скопирована',
  'prPanel.actions.copyFailed': 'Не удалось скопировать ссылку на PR',
  'prPanel.actions.openInPanel': 'Открыть в панели',
  'prPanel.actions.openInPanelFor': (v) =>
    `Открыть PR #${v?.['number'] ?? ''} в правой панели`,
  'prPanel.actions.moreActions': 'Другие действия с PR',
  'prPanel.actions.editLabels': 'Изменить метки',
  'prPanel.actions.closePrConfirmPrompt': (v) =>
    `Закрыть пул-реквест #${v?.['number'] ?? ''}?`,
  'prPanel.dependency.candidate': (v) =>
    `${v?.['delivery']} может зависеть от #${v?.['upstream']}`,
  'prPanel.dependency.bind': 'Проверить зависимость',
  'prPanel.dependency.confirm': 'Подтвердить зависимость',
  'prPanel.dependency.refresh':
    'Не удалось проверить. Обновите PR и повторите попытку.',
  'prPanel.dependency.sent': 'Результат команды доступен в чате.',
  'prPanel.actions.addToChat': 'В чат',
  'prPanel.actions.addReportToChatAria': (v) =>
    `Добавить отчёт ${v?.['name'] ?? ''} в чат`,
  'prPanel.actions.addFileToChatAria': (v) =>
    `Добавить файл ${v?.['path'] ?? ''} в чат`,
  'prPanel.actions.addCommentToChatAria': (v) =>
    `Добавить комментарий @${v?.['author'] ?? ''} в чат`,
  'prPanel.actions.addBodyToChatAria': 'Добавить описание пул-реквеста в чат',
  'prPanel.actions.addThreadToChatAria': (v) =>
    `Добавить ветку ревью по ${v?.['path'] ?? ''} в чат`,
  'prPanel.decisionUnsupported':
    'Для панели решения по PR требуется более новая версия демона.',
  'prPanel.checks.toggleAria': 'Показать или скрыть детали проверок CI',
  'prPanel.checks.passingOnly': (v) => `Успешно: ${v?.['passing'] ?? 0}`,
  'prPanel.checks.failingCount': (v) => `Ошибок: ${v?.['failing'] ?? 0}`,
  'prPanel.checks.pendingCount': (v) => `В работе: ${v?.['pending'] ?? 0}`,
  'prPanel.discussion.heading': 'Обсуждение',
  'prPanel.discussion.loading': 'Загрузка обсуждения…',
  'prPanel.discussion.error': 'Не удалось загрузить полное обсуждение.',
  'prPanel.discussion.retry': 'Повторить',
  'prPanel.discussion.empty': 'Описания и обсуждений пока нет.',
  'prPanel.discussion.filterAria': 'Фильтр обсуждения',
  'prPanel.discussion.filter.all': 'Все',
  'prPanel.discussion.filter.unresolved': (v) =>
    `Нерешённые ветки (${v?.['count'] ?? 0})`,
  'prPanel.discussion.filter.comments': 'Комментарии и ревью',
  'prPanel.discussion.filterEmpty': 'Нет записей для выбранного фильтра.',
  'prPanel.discussion.openedBy': (v) =>
    `@${v?.['author'] ?? ''} открыл(а) этот пул-реквест`,
  'prPanel.discussion.noDescription': 'Описание не указано.',
  'prPanel.discussion.minimized': 'Скрытый комментарий',
  'prPanel.discussion.truncatedBody':
    'Текст обрезан — откройте на GitHub, чтобы увидеть целиком.',
  'prPanel.discussion.expand': 'Развернуть',
  'prPanel.discussion.collapse': 'Свернуть',
  'prPanel.discussion.openCommentAria': 'Открыть комментарий на GitHub',
  'prPanel.discussion.loadOlder': 'Загрузить более ранние комментарии',
  'prPanel.discussion.loadingOlder': 'Загрузка ранних комментариев…',
  'prPanel.discussion.fallbackNotice':
    'Показаны недавние фрагменты из сводки PR.',
  'prPanel.discussion.reviewsTruncated': 'Часть ранних ревью скрыта.',
  'prPanel.discussion.threadsTruncated': 'Часть веток ревью скрыта.',
  'prPanel.discussion.thread.resolved': 'Решено',
  'prPanel.discussion.thread.unresolved': 'Не решено',
  'prPanel.discussion.thread.outdated': 'Устарело',
  'prPanel.discussion.thread.showDiff': 'Показать diff',
  'prPanel.discussion.thread.hideDiff': 'Скрыть diff',
  'prPanel.discussion.thread.showThread': (v) =>
    `Показать решённую ветку (${v?.['count'] ?? 0})`,
  'prPanel.discussion.thread.hideThread': 'Скрыть ветку',
  'prPanel.discussion.thread.commentsTruncated':
    'Дополнительные ответы скрыты — откройте на GitHub.',
  'prPanel.discussion.thread.generalFile': 'Ветка ревью',
  'prPanel.discussion.composer.placeholder': 'Написать комментарий…',
  'prPanel.discussion.composer.ariaLabel':
    'Добавить комментарий к этому пул-реквесту',
  'prPanel.discussion.composer.submit': 'Отправить',
  'prPanel.discussion.composer.submitting': 'Отправка…',
  'prPanel.discussion.composer.hint': 'Cmd/Ctrl+Enter для отправки',
  'prPanel.discussion.composer.failed': 'Не удалось отправить комментарий.',
  'prPanel.discussion.thread.resolve': 'Решить',
  'prPanel.discussion.thread.resolving': 'Обновление…',
  'prPanel.discussion.thread.unresolve': 'Открыть снова',
  'prPanel.discussion.thread.unresolving': 'Обновление…',
  'prPanel.discussion.thread.resolutionFailed':
    'Не удалось обновить статус обсуждения.',
  'prPanel.discussion.thread.reply': 'Ответить',
  'prPanel.discussion.thread.replyPlaceholder': 'Напишите ответ…',
  'prPanel.discussion.thread.replyAria': (v) =>
    `Ответить в ветке ревью для ${v?.['path'] ?? ''}`,
  'prPanel.discussion.thread.replySubmit': 'Ответить',
  'prPanel.discussion.thread.replySubmitting': 'Отправка…',
  'prPanel.discussion.thread.replyCancel': 'Отмена',
  'prPanel.discussion.thread.replyFailed': 'Не удалось отправить ответ.',
  'prPanel.discussion.reaction.toggleAria': (v) =>
    `Переключить реакцию ${v?.['emoji'] ?? ''} (${v?.['count'] ?? 0})`,
  'prPanel.discussion.reaction.addAria': 'Добавить реакцию',
  'prPanel.discussion.reaction.pickerAria': 'Выберите реакцию',
  'prPanel.discussion.reaction.failed': 'Не удалось обновить реакцию.',
  'prPanel.files.viewedCount': (v) =>
    `Просмотрено ${v?.['viewed'] ?? 0}/${v?.['total'] ?? 0}`,
  'prPanel.files.viewedCountPartial': (v) =>
    `Просмотрено ${v?.['viewed'] ?? 0}`,
  'prPanel.files.markViewedAria': (v) =>
    `Отметить ${v?.['path'] ?? ''} как просмотренный`,
  'prPanel.files.unmarkViewedAria': (v) =>
    `Снять отметку просмотра с ${v?.['path'] ?? ''}`,
  'prPanel.files.viewedTooltip': 'Просмотрено на GitHub',
  'prPanel.files.markViewedTooltip': 'Отметить просмотренным',
  'prPanel.files.dismissedBadge': 'Изменён',
  'prPanel.files.dismissedTooltip': 'Файл изменился с последнего просмотра',
  'prPanel.files.viewedSyncFailed':
    'Не удалось синхронизировать статус просмотра с GitHub.',
  'prPanel.files.viewedForbidden':
    'Недостаточно прав для обновления статуса просмотра на GitHub.',
  'prPanel.changes.expandDiffAria': (v) =>
    `Развернуть diff для ${v?.['path'] ?? ''}`,
  'prPanel.changes.collapseDiffAria': (v) =>
    `Свернуть diff для ${v?.['path'] ?? ''}`,
  'prPanel.changes.loadingDiff': 'Загрузка diff…',
  'prPanel.changes.diffError': 'Не удалось загрузить diff файла.',
  'prPanel.changes.diffHeadMismatch':
    'В этом пул-реквесте появились новые коммиты. Обновите, чтобы увидеть актуальный diff.',
  'prPanel.changes.diffNotFound':
    'Diff файла больше недоступен в этом пул-реквесте.',
  'prPanel.changes.diffRetry': 'Повторить',
  'prPanel.changes.diffRefresh': 'Обновить',
  'prPanel.changes.binaryOrEmpty': 'Бинарный файл или нет текстовых изменений.',
  'prPanel.changes.renamedWithoutChanges':
    'Файл переименован без изменения содержимого.',
  'prPanel.changes.renamedFrom': (v) => `Переименован из ${v?.['path'] ?? ''}`,
  'prPanel.changes.diffTooLarge':
    'Diff слишком большой для встроенного отображения.',
  'prPanel.changes.diffTruncated':
    'Diff обрезан — откройте на GitHub для просмотра целиком.',
  'prPanel.changes.viewOnGitHub': 'Открыть на GitHub',
  'prPanel.changes.diffRegionAria': (v) =>
    `Единый diff для ${v?.['path'] ?? ''}`,
  'prPanel.guide.unsupported':
    'Для гида ревью требуется более новый демон с поддержкой генерации в рабочей области.',
  'prPanel.guide.loading': 'Проверка кэша гида ревью…',
  'prPanel.guide.generating': 'Создание гида ревью…',
  'prPanel.guide.emptyTitle': 'ИИ-гид по ревью',
  'prPanel.guide.emptyDesc':
    'Упорядочивает изменённые файлы по шагам ревью, выделяет риски и сворачивает механические правки.',
  'prPanel.guide.generate': 'Создать гид',
  'prPanel.guide.regenerate': 'Обновить',
  'prPanel.guide.retry': 'Повторить',
  'prPanel.guide.error': 'Не удалось загрузить гид ревью.',
  'prPanel.guide.staleNotice': (v) =>
    `Гид создан для коммита ${v?.['cachedSha'] ?? ''}; последний коммит — ${v?.['headSha'] ?? ''}.`,
  'prPanel.guide.metaStats': (v) =>
    `Шагов: ${v?.['stops'] ?? 0} · файлов: ${v?.['files'] ?? 0}`,
  'prPanel.guide.stopProgress': (v) =>
    `Шаг ${v?.['current'] ?? 1} из ${v?.['total'] ?? 1}`,
  'prPanel.guide.prevStop': 'Предыдущий шаг',
  'prPanel.guide.nextStop': 'Следующий шаг',
  'prPanel.guide.nextStopNamed': (v) => `Далее: ${v?.['title'] ?? ''}`,
  'prPanel.guide.toggleStopsList': 'Показать или скрыть список шагов',
  'prPanel.guide.lookClosely': 'Обратите внимание',
  'prPanel.guide.lookCloselyKind.risk': 'Риск',
  'prPanel.guide.lookCloselyKind.tradeoff': 'Компромисс',
  'prPanel.guide.lookCloselyKind.contract': 'Контракт',
  'prPanel.guide.lookCloselyKind.product': 'Продукт',
  'prPanel.guide.lookCloselyKind.accessibility': 'Доступность',
  'prPanel.guide.changesHeading': 'Ключевые изменения',
  'prPanel.guide.filesHeading': 'Файлы на этом шаге',
  'prPanel.guide.openFileDiffAria': (v) =>
    `Открыть ${v?.['path'] ?? ''} в Изменениях`,
  'prPanel.guide.questionsHeading': 'Вопросы для проверки',
  'prPanel.guide.askStop': 'Спросить об этом шаге',
  'prPanel.guide.mechanicalHeading': (v) =>
    `Механические правки (${v?.['count'] ?? 0})`,
  'prPanel.guide.mechanicalOnly':
    'Все изменения в этом PR являются механическими.',
  'prPanel.guide.mechanicalReason.lockfile': 'Файл блокировки',
  'prPanel.guide.mechanicalReason.snapshot': 'Снимок',
  'prPanel.guide.mechanicalReason.generated': 'Сгенерированный',
  'prPanel.guide.mechanicalReason.rename_only': 'Переименование',
  'prPanel.guide.mechanicalReason.mechanical': 'Механическое',
  'prPanel.guide.filesTruncated':
    'Крупный PR: гид охватывает первую часть файлов; полный список доступен в «Изменениях».',
  'prPanel.guide.fallbackStopTitle': 'Прочие изменённые файлы',
  'prPanel.guide.fallbackStopSummary':
    'Изменённые файлы, не вошедшие в предыдущие шаги.',
};

export const PR_PANEL_MESSAGES_AR: Record<string, MessageEntry> = {
  'prPanel.tabs.ariaLabel': 'أقسام طلب السحب',
  'prPanel.tabs.summary': 'الملخص',
  'prPanel.tabs.guide': 'الدليل',
  'prPanel.tabs.changes': 'التغييرات',
  'prPanel.actions.copyLink': 'نسخ رابط طلب السحب',
  'prPanel.actions.linkCopied': 'تم نسخ رابط طلب السحب',
  'prPanel.actions.copyFailed': 'تعذّر نسخ رابط طلب السحب',
  'prPanel.actions.openInPanel': 'فتح في اللوحة',
  'prPanel.actions.openInPanelFor': (v) =>
    `فتح طلب السحب #${v?.['number'] ?? ''} في اللوحة اليمنى`,
  'prPanel.actions.moreActions': 'المزيد من إجراءات طلب السحب',
  'prPanel.actions.editLabels': 'تعديل التصنيفات',
  'prPanel.actions.closePrConfirmPrompt': (v) =>
    `إغلاق طلب السحب #${v?.['number'] ?? ''}؟`,
  'prPanel.dependency.candidate': (v) =>
    `قد يعتمد ${v?.['delivery']} على #${v?.['upstream']}`,
  'prPanel.dependency.bind': 'مراجعة التبعية',
  'prPanel.dependency.confirm': 'تأكيد التبعية',
  'prPanel.dependency.refresh': 'تعذر التحقق. حدّث طلب السحب وحاول مجددًا.',
  'prPanel.dependency.sent': 'راجع نتيجة الأمر في المحادثة.',
  'prPanel.actions.addToChat': 'إضافة إلى المحادثة',
  'prPanel.actions.addReportToChatAria': (v) =>
    `إضافة تقرير ${v?.['name'] ?? ''} إلى المحادثة`,
  'prPanel.actions.addFileToChatAria': (v) =>
    `إضافة الملف ${v?.['path'] ?? ''} إلى المحادثة`,
  'prPanel.actions.addCommentToChatAria': (v) =>
    `إضافة تعليق @${v?.['author'] ?? ''} إلى المحادثة`,
  'prPanel.actions.addBodyToChatAria': 'إضافة وصف طلب السحب إلى المحادثة',
  'prPanel.actions.addThreadToChatAria': (v) =>
    `إضافة محادثة المراجعة على ${v?.['path'] ?? ''} إلى المحادثة`,
  'prPanel.decisionUnsupported':
    'تتطلب لوحة قرار طلب السحب إصداراً أحدث للخدمة.',
  'prPanel.checks.toggleAria': 'عرض أو إخفاء تفاصيل فحوصات CI',
  'prPanel.checks.passingOnly': (v) => `${v?.['passing'] ?? 0} ناجح`,
  'prPanel.checks.failingCount': (v) => `${v?.['failing'] ?? 0} فاشل`,
  'prPanel.checks.pendingCount': (v) => `${v?.['pending'] ?? 0} قيد التنفيذ`,
  'prPanel.discussion.heading': 'النقاش',
  'prPanel.discussion.loading': 'جارٍ تحميل النقاش…',
  'prPanel.discussion.error': 'فشل تحميل النقاش الكامل.',
  'prPanel.discussion.retry': 'إعادة المحاولة',
  'prPanel.discussion.empty': 'لا يوجد وصف أو نقاش بعد.',
  'prPanel.discussion.filterAria': 'تصفية عناصر النقاش',
  'prPanel.discussion.filter.all': 'الكل',
  'prPanel.discussion.filter.unresolved': (v) =>
    `محادثات غير محلولة (${v?.['count'] ?? 0})`,
  'prPanel.discussion.filter.comments': 'التعليقات والمراجعات',
  'prPanel.discussion.filterEmpty': 'لا توجد عناصر تطابق عامل التصفية المحدد.',
  'prPanel.discussion.openedBy': (v) =>
    `فتح @${v?.['author'] ?? ''} طلب السحب هذا`,
  'prPanel.discussion.noDescription': 'لم تتم إضافة وصف.',
  'prPanel.discussion.minimized': 'تعليق مخفي',
  'prPanel.discussion.truncatedBody':
    'تم اقتطاع المحتوى — افتحه على GitHub لعرض النص الكامل.',
  'prPanel.discussion.expand': 'توسيع',
  'prPanel.discussion.collapse': 'طيّ',
  'prPanel.discussion.openCommentAria': 'فتح التعليق على GitHub',
  'prPanel.discussion.loadOlder': 'تحميل التعليقات الأقدم',
  'prPanel.discussion.loadingOlder': 'جارٍ تحميل التعليقات الأقدم…',
  'prPanel.discussion.fallbackNotice': 'عرض مقتطفات حديثة من ملخص طلب السحب.',
  'prPanel.discussion.reviewsTruncated': 'تم استبعاد بعض المراجعات الأقدم.',
  'prPanel.discussion.threadsTruncated': 'تم استبعاد بعض محادثات المراجعة.',
  'prPanel.discussion.thread.resolved': 'محلولة',
  'prPanel.discussion.thread.unresolved': 'غير محلولة',
  'prPanel.discussion.thread.outdated': 'قديمة',
  'prPanel.discussion.thread.showDiff': 'عرض الفروقات',
  'prPanel.discussion.thread.hideDiff': 'إخفاء الفروقات',
  'prPanel.discussion.thread.showThread': (v) =>
    `عرض المحادثة المحلولة (${v?.['count'] ?? 0})`,
  'prPanel.discussion.thread.hideThread': 'إخفاء المحادثة',
  'prPanel.discussion.thread.commentsTruncated':
    'تم استبعاد ردود إضافية — افتحها على GitHub.',
  'prPanel.discussion.thread.generalFile': 'محادثة مراجعة',
  'prPanel.discussion.composer.placeholder': 'اكتب تعليقاً…',
  'prPanel.discussion.composer.ariaLabel': 'إضافة تعليق إلى طلب السحب هذا',
  'prPanel.discussion.composer.submit': 'تعليق',
  'prPanel.discussion.composer.submitting': 'جارٍ النشر…',
  'prPanel.discussion.composer.hint': 'اضغط Cmd/Ctrl+Enter للإرسال',
  'prPanel.discussion.composer.failed': 'فشل نشر التعليق.',
  'prPanel.discussion.thread.resolve': 'تم الحل',
  'prPanel.discussion.thread.resolving': 'جارٍ التحديث…',
  'prPanel.discussion.thread.unresolve': 'إعادة الفتح',
  'prPanel.discussion.thread.unresolving': 'جارٍ التحديث…',
  'prPanel.discussion.thread.resolutionFailed':
    'فشل تحديث حالة سلسلة المراجعة.',
  'prPanel.discussion.thread.reply': 'رد',
  'prPanel.discussion.thread.replyPlaceholder': 'اكتب رداً…',
  'prPanel.discussion.thread.replyAria': (v) =>
    `الرد على سلسلة المراجعة في ${v?.['path'] ?? ''}`,
  'prPanel.discussion.thread.replySubmit': 'رد',
  'prPanel.discussion.thread.replySubmitting': 'جارٍ الإرسال…',
  'prPanel.discussion.thread.replyCancel': 'إلغاء',
  'prPanel.discussion.thread.replyFailed': 'فشل إرسال الرد.',
  'prPanel.discussion.reaction.toggleAria': (v) =>
    `تبديل التفاعل ${v?.['emoji'] ?? ''} (${v?.['count'] ?? 0})`,
  'prPanel.discussion.reaction.addAria': 'إضافة تفاعل',
  'prPanel.discussion.reaction.pickerAria': 'اختر تفاعلاً',
  'prPanel.discussion.reaction.failed': 'فشل تحديث التفاعل.',
  'prPanel.files.viewedCount': (v) =>
    `تمت معاينة ${v?.['viewed'] ?? 0}/${v?.['total'] ?? 0}`,
  'prPanel.files.viewedCountPartial': (v) => `تمت معاينة ${v?.['viewed'] ?? 0}`,
  'prPanel.files.markViewedAria': (v) => `تحديد ${v?.['path'] ?? ''} كمُعايَن`,
  'prPanel.files.unmarkViewedAria': (v) =>
    `إلغاء تحديد ${v?.['path'] ?? ''} كمُعايَن`,
  'prPanel.files.viewedTooltip': 'تمت المعاينة على GitHub',
  'prPanel.files.markViewedTooltip': 'تحديد كمُعايَن',
  'prPanel.files.dismissedBadge': 'تغيّر',
  'prPanel.files.dismissedTooltip': 'تغيّر هذا الملف منذ آخر معاينة لك',
  'prPanel.files.viewedSyncFailed': 'تعذّر تحديث حالة المعاينة على GitHub.',
  'prPanel.files.viewedForbidden':
    'تم رفض الإذن: تعذّر تحديث حالة المعاينة على GitHub.',
  'prPanel.changes.expandDiffAria': (v) =>
    `توسيع الفروقات للملف ${v?.['path'] ?? ''}`,
  'prPanel.changes.collapseDiffAria': (v) =>
    `طيّ الفروقات للملف ${v?.['path'] ?? ''}`,
  'prPanel.changes.loadingDiff': 'جارٍ تحميل الفروقات…',
  'prPanel.changes.diffError': 'فشل تحميل فروقات الملف.',
  'prPanel.changes.diffHeadMismatch':
    'يحتوي طلب السحب هذا على إيداعات أحدث. حدّث لعرض الفروقات المحدثة.',
  'prPanel.changes.diffNotFound':
    'لم تعد فروقات هذا الملف متوفرة في طلب السحب.',
  'prPanel.changes.diffRetry': 'إعادة المحاولة',
  'prPanel.changes.diffRefresh': 'تحديث',
  'prPanel.changes.binaryOrEmpty': 'ملف ثنائي أو لا توجد فروقات نصية للعرض.',
  'prPanel.changes.renamedWithoutChanges':
    'تمت إعادة تسمية الملف دون تغييرات في المحتوى.',
  'prPanel.changes.renamedFrom': (v) => `أُعيدت تسميته من ${v?.['path'] ?? ''}`,
  'prPanel.changes.diffTooLarge': 'الفروقات كبيرة جداً للعرض المضمّن.',
  'prPanel.changes.diffTruncated':
    'تم اقتطاع الفروقات — افتح على GitHub لعرض التغييرات الكاملة.',
  'prPanel.changes.viewOnGitHub': 'عرض على GitHub',
  'prPanel.changes.diffRegionAria': (v) =>
    `فروقات موحّدة للملف ${v?.['path'] ?? ''}`,
  'prPanel.guide.unsupported':
    'يتطلب دليل المراجعة إصداراً أحدث من الخدمة الخلفية مع تفعيل التوليد في مساحة العمل.',
  'prPanel.guide.loading': 'جارٍ التحقق من ذاكرة دليل المراجعة…',
  'prPanel.guide.generating': 'جارٍ إنشاء دليل المراجعة…',
  'prPanel.guide.emptyTitle': 'دليل المراجعة بالذكاء الاصطناعي',
  'prPanel.guide.emptyDesc':
    'يرتّب الملفات المعدّلة في محطات مراجعة متسلسلة، ويبرز نقاط القرار، ويطوي التعديلات الآلية.',
  'prPanel.guide.generate': 'إنشاء الدليل',
  'prPanel.guide.regenerate': 'إعادة الإنشاء',
  'prPanel.guide.retry': 'إعادة المحاولة',
  'prPanel.guide.error': 'فشل تحميل دليل المراجعة.',
  'prPanel.guide.staleNotice': (v) =>
    `الدليل مبني على الالتزام ${v?.['cachedSha'] ?? ''}؛ الأحدث هو ${v?.['headSha'] ?? ''}.`,
  'prPanel.guide.metaStats': (v) =>
    `${v?.['stops'] ?? 0} محطات · ${v?.['files'] ?? 0} ملفات`,
  'prPanel.guide.stopProgress': (v) =>
    `المحطة ${v?.['current'] ?? 1} من ${v?.['total'] ?? 1}`,
  'prPanel.guide.prevStop': 'المحطة السابقة',
  'prPanel.guide.nextStop': 'المحطة التالية',
  'prPanel.guide.nextStopNamed': (v) => `التالي: ${v?.['title'] ?? ''}`,
  'prPanel.guide.toggleStopsList': 'إظهار أو إخفاء قائمة المحطات',
  'prPanel.guide.lookClosely': 'راجع بعناية',
  'prPanel.guide.lookCloselyKind.risk': 'مخاطرة',
  'prPanel.guide.lookCloselyKind.tradeoff': 'مفاضلة',
  'prPanel.guide.lookCloselyKind.contract': 'عقد واجهة',
  'prPanel.guide.lookCloselyKind.product': 'قرار منتج',
  'prPanel.guide.lookCloselyKind.accessibility': 'إتاحة الوصول',
  'prPanel.guide.changesHeading': 'أبرز التغييرات',
  'prPanel.guide.filesHeading': 'الملفات في هذه المحطة',
  'prPanel.guide.openFileDiffAria': (v) =>
    `افحص ${v?.['path'] ?? ''} في التغييرات`,
  'prPanel.guide.questionsHeading': 'أسئلة للمراجعة',
  'prPanel.guide.askStop': 'اسأل عن هذه المحطة',
  'prPanel.guide.mechanicalHeading': (v) =>
    `تعديلات آلية (${v?.['count'] ?? 0})`,
  'prPanel.guide.mechanicalOnly':
    'جميع الملفات المعدّلة في طلب السحب هذا هي تعديلات آلية.',
  'prPanel.guide.mechanicalReason.lockfile': 'ملف قفل',
  'prPanel.guide.mechanicalReason.snapshot': 'لقطة اختبار',
  'prPanel.guide.mechanicalReason.generated': 'مولّد آلياً',
  'prPanel.guide.mechanicalReason.rename_only': 'إعادة تسمية فقط',
  'prPanel.guide.mechanicalReason.mechanical': 'آلي',
  'prPanel.guide.filesTruncated':
    'طلب سحب كبير: يغطي الدليل الدفعة الأولى من الملفات؛ راجع التغييرات للقائمة الكاملة.',
  'prPanel.guide.fallbackStopTitle': 'ملفات معدّلة أخرى',
  'prPanel.guide.fallbackStopSummary':
    'ملفات معدّلة لم تُدرج ضمن المحطات السابقة.',
};
