/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const PR_ATTENTION_MESSAGES_EN: Record<string, MessageEntry> = {
  'autofixPr.action.start': 'Watch and fix',
  'autofixPr.action.startHint': (v) =>
    `Watch PR #${v?.['number'] ?? ''} in a new session to automatically fix CI failures, address review feedback, and resolve merge conflicts`,
  'autofixPr.action.startInSessionHint': (v) =>
    `Watch PR #${v?.['number'] ?? ''} in this session to automatically fix CI failures, address review feedback, and resolve merge conflicts`,
  'autofixPr.menu.start': (v) =>
    `Watch and fix PR #${v?.['number'] ?? ''} in this session`,
  'sessionWatch.short.watching': 'Watch',
  'sessionWatch.short.fixing': 'Fix',
  'sessionWatch.short.retrying': 'Retry',
  'sessionWatch.short.overdue': 'Late',
  'sessionWatch.short.pending': 'Wait',
  'sessionWatch.short.unknown': 'N/A',
  'sessionWatch.watching': 'Watching',
  'sessionWatch.fixing': 'Fixing',
  'sessionWatch.retrying': 'Retry due',
  'sessionWatch.needsHuman': (v) => `Human ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': 'Overdue',
  'sessionWatch.pending': 'First check',
  'sessionWatch.unknown': 'Watch ?',
  'sessionWatch.unavailable': 'Watch refresh failed; status may be stale',
  'sidebar.sessionPrStateDraft': 'Draft',
  'sidebar.sessionPrConflict': 'Merge conflict',
  'sidebar.sessionPrCiFailed': 'CI failing',
  'sidebar.sessionPrCiFailedCount': (v) => `CI failing (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `+${v?.['count'] ?? 0} more`,
  'sidebar.sessionPrCiPending': 'Checks pending',
  'sidebar.sessionPrRefresh': 'Refresh',
  'sidebar.sessionPrRefreshing': 'Refreshing…',
  'sidebar.sessionPrRefreshFor': (v) => `Refresh PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) =>
    `Refreshing PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed':
    'Refresh failed. Showing the previous snapshot.',
  'sidebar.sessionPrActionsMenu': 'PR actions',
  'sidebar.sessionPrActionsMenuFor': (v) =>
    `Actions for PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrUpdateBranch': 'Update branch',
  'sidebar.sessionPrUpdatingBranch': 'Updating…',
  'sidebar.sessionPrUpdateBranchFor': (v) =>
    `Update branch for PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrUpdateBranchConflictHint':
    'Resolve merge conflicts locally first',
  'sidebar.sessionPrUpdateBranchSucceeded': 'Branch updated.',
  'sidebar.sessionPrUpdateBranchFailed': 'Update branch failed.',
  'sidebar.sessionPrUpdateBranchConfirmTitle': (v) =>
    `Update branch for PR #${v?.['number'] ?? ''}?`,
  'sidebar.sessionPrUpdateBranchConfirmDesc':
    'Merging the base branch on GitHub triggers a new CI run and may dismiss existing approvals depending on repository rules.',
  'sidebar.sessionPrUpdateBranchConfirmAction': 'Update branch',
  'sidebar.sessionPrDismissReview': 'Dismiss review…',
  'sidebar.sessionPrDismissReviewMenu': 'Dismiss requested changes…',
  'sidebar.sessionPrDismissReviewTitle': (v) =>
    `Dismiss requested changes on PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrDismissReviewDesc':
    'Select the blocking reviews to dismiss and enter a reason recorded on GitHub.',
  'sidebar.sessionPrDismissReviewLoading': 'Loading blocking reviews…',
  'sidebar.sessionPrDismissReviewLoadFailed':
    'Could not load blocking reviews.',
  'sidebar.sessionPrDismissReviewRetry': 'Retry',
  'sidebar.sessionPrDismissReviewEmpty':
    'No active "changes requested" reviews remain on this PR.',
  'sidebar.sessionPrDismissReviewTerminal': 'This PR is no longer open.',
  'sidebar.sessionPrDismissReviewTruncated':
    'Showing the 50 most recent opinionated reviews.',
  'sidebar.sessionPrDismissReviewStaleCommit': (v) =>
    `Outdated commit ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewCurrentCommit': (v) =>
    `Current commit ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewActor': (v) =>
    `Acting as @${v?.['login'] ?? ''} on GitHub`,
  'sidebar.sessionPrDismissReviewReasonLabel': 'Dismissal reason',
  'sidebar.sessionPrDismissReviewReasonPlaceholder':
    'Explain why the requested changes are being dismissed…',
  'sidebar.sessionPrDismissReviewPresetAddressed': 'Addressed in latest commit',
  'sidebar.sessionPrDismissReviewPresetOutdated': 'Review is outdated',
  'sidebar.sessionPrDismissReviewPresetNonBlocking': 'No longer blocking merge',
  'sidebar.sessionPrDismissReviewSubmit': (v) =>
    v?.['count'] === 1
      ? 'Dismiss 1 review'
      : `Dismiss ${v?.['count'] ?? 0} reviews`,
  'sidebar.sessionPrDismissReviewSubmitting': 'Dismissing…',
  'sidebar.sessionPrDismissReviewSucceeded': (v) =>
    v?.['count'] === 1
      ? 'Dismissed 1 review.'
      : `Dismissed ${v?.['count'] ?? 0} reviews.`,
  'sidebar.sessionPrDismissReviewPartialFailed': (v) =>
    `Dismissed ${v?.['dismissed'] ?? 0}; ${v?.['failed'] ?? 0} failed.`,
  'sidebar.sessionPrDismissReviewFailed': 'Dismiss failed.',
  'sidebar.sessionPrActionCancel': 'Cancel',
  'sidebar.sessionPrMerge': 'Merge…',
  'sidebar.sessionPrMergeMenu': 'Merge / Auto-merge…',
  'sidebar.sessionPrMergeFor': (v) => `Merge PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeTitle': (v) => `Merge PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeDesc':
    'Choose a repository-allowed merge strategy to land this pull request or manage GitHub Auto-merge.',
  'sidebar.sessionPrMergeLoading': 'Loading pull request merge status…',
  'sidebar.sessionPrMergeLoadFailed': 'Could not load merge status.',
  'sidebar.sessionPrMergeRetry': 'Retry',
  'sidebar.sessionPrMergeTerminal':
    'This pull request is already merged or closed.',
  'sidebar.sessionPrMergeMethodLabel': 'Merge strategy',
  'sidebar.sessionPrMergeMethodSquash': 'Squash and merge',
  'sidebar.sessionPrMergeMethodMerge': 'Create a merge commit',
  'sidebar.sessionPrMergeMethodRebase': 'Rebase and merge',
  'sidebar.sessionPrMergeNoMethodsAllowed':
    'No merge methods are enabled for this repository.',
  'sidebar.sessionPrMergeDraftHint':
    'Draft pull requests cannot be merged or use auto-merge until marked ready for review.',
  'sidebar.sessionPrMergeConflictHint':
    'This pull request has merge conflicts that must be resolved before merging.',
  'sidebar.sessionPrMergeBlockedHint':
    'Merge rules or checks are not yet satisfied. Direct merge may be rejected by GitHub; consider enabling auto-merge instead.',
  'sidebar.sessionPrMergeUnstableHint':
    'Required merge rules are satisfied, but some non-required checks are still running or failed. Auto-merge is unavailable in this state — merge now or wait for those checks to finish.',
  'sidebar.sessionPrMergeUnstableQueueHint':
    'Required merge rules are satisfied, but some non-required checks are still running or failed. Enable auto-merge to add this pull request to the base branch merge queue.',
  'sidebar.sessionPrMergeHeadLabel': (v) => `Head ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrMergeCommitTitleLabel': 'Commit title (optional)',
  'sidebar.sessionPrMergeCommitTitlePlaceholder':
    'Leave blank to use GitHub default',
  'sidebar.sessionPrMergeCommitMessageLabel': 'Commit description (optional)',
  'sidebar.sessionPrMergeCommitMessagePlaceholder':
    'Optional extended commit message…',
  'sidebar.sessionPrMergeCommitMessageTruncatedHint':
    'Preview truncated at 4,000 characters; leave unchanged to use GitHub’s full default message.',
  'sidebar.sessionPrMergeNow': 'Merge now',
  'sidebar.sessionPrMerging': 'Merging…',
  'sidebar.sessionPrMergeSucceeded': 'Pull request merged.',
  'sidebar.sessionPrMergeFailed': 'Failed to merge pull request.',
  'sidebar.sessionPrAutoMergeEnabledBadge': (v) =>
    v?.['method']
      ? `Auto-merge enabled (${v?.['method']})`
      : 'Auto-merge enabled',
  'sidebar.sessionPrAutoMergeEnable': 'Enable auto-merge',
  'sidebar.sessionPrAutoMergeEnabling': 'Enabling auto-merge…',
  'sidebar.sessionPrAutoMergeEnabledSucceeded': 'Auto-merge enabled.',
  'sidebar.sessionPrAutoMergeEnableFailed': 'Failed to enable auto-merge.',
  'sidebar.sessionPrAutoMergeDisable': 'Disable auto-merge',
  'sidebar.sessionPrAutoMergeDisabling': 'Disabling…',
  'sidebar.sessionPrAutoMergeDisabledSucceeded': 'Auto-merge disabled.',
  'sidebar.sessionPrAutoMergeDisableFailed': 'Failed to disable auto-merge.',
  'sidebar.sessionPrAutoMergeUnavailableHint':
    'Auto-merge is not enabled in this repository settings.',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `Checks pending (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    v?.['count'] === 1
      ? '1 unresolved review thread'
      : `${v?.['count'] ?? 0} unresolved review threads`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `${v?.['count'] ?? 0}+ unresolved review threads`,
  'sidebar.sessionPrReadyToMerge': 'Ready to merge',
  'sidebar.sessionPrBehindBase': 'Branch behind base',
  'sidebar.sessionPrMergeBlocked': 'Blocked by merge rules',
  'sidebar.sessionPrApproved': 'Approved',
  'sidebar.sessionPrApprovedCount': (v) => `Approved (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrApprovedMore': (v) => `+${v?.['count'] ?? 0} more`,
  'sidebar.sessionPrChangesRequested': 'Changes requested',
  'sidebar.sessionPrReviewRequired': 'Review required',
  'sidebar.sessionPrNewComment': 'New comment',
  'sidebar.sessionPrNewCommentAt': (v) => `New comment · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) =>
    `New comment by @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `New comment by @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestComment': 'Latest comment',
  'sidebar.sessionPrLatestCommentAt': (v) =>
    `Latest comment · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestCommentBy': (v) =>
    `Latest comment by @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrLatestCommentByAt': (v) =>
    `Latest comment by @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrVerificationRunning': 'Sandboxed verification running',
  'sidebar.sessionPrVerificationPassed': 'Sandboxed verification passed',
  'sidebar.sessionPrVerificationPassedWithFindings':
    'Sandboxed verification passed with findings',
  'sidebar.sessionPrVerificationFailed': 'Sandboxed verification failed',
  'sidebar.sessionPrVerificationInconclusive':
    'Sandboxed verification inconclusive',
  'sidebar.sessionPrVerificationIncomplete':
    'Sandboxed verification incomplete',
  'sidebar.sessionPrVerificationStaleHead': (v) =>
    `Previous commit ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrVerificationReasonMergeReady': 'Merge-ready',
  'sidebar.sessionPrVerificationReasonFindings': 'Findings reported',
  'sidebar.sessionPrVerificationReasonBlocked': 'Blocked',
  'sidebar.sessionPrVerificationReasonFlaky': 'Flaky tests',
  'sidebar.sessionPrVerificationReasonBuildFailed': 'Build failed',
  'sidebar.sessionPrVerificationReasonCancelled': 'Cancelled',
  'sidebar.sessionPrVerificationReasonTimeout': 'Timed out',
  'sidebar.sessionPrVerificationReasonInfraError': 'Infrastructure error',
  'sidebar.sessionPrVerificationReasonSkipped': 'Skipped',
  'sidebar.sessionPrVerificationReasonUnavailable': 'Results unavailable',
  'sidebar.sessionPrVerificationReasonInconclusive': 'No structured verdict',
  'sidebar.sessionPrVerificationAssertions': (v) =>
    `${v?.['passed'] ?? 0} passed · ${v?.['failed'] ?? 0} failed · ${v?.['total'] ?? 0} total`,
  'sidebar.sessionPrCommentsUnavailable': 'Comments unavailable',
  'sidebar.sessionPrCommentsSyncedAt': (v) =>
    `Comments synced ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'Remote commits updated',
  'sidebar.sessionPrRemoteUpdateSha': (v) => `Remote head ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `Synced ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': 'Other PRs',
  'sidebar.sessionPrCompletedCount': (v) =>
    `Merged / closed PRs (${v?.['count'] ?? 0})`,
};
export const PR_ATTENTION_MESSAGES_JA: Record<string, MessageEntry> = {
  'autofixPr.action.start': '監視して修正',
  'autofixPr.action.startHint': (v) =>
    `新しいセッションで PR #${v?.['number'] ?? ''} を監視し、CI の失敗を自動修正し、レビューの指摘に対応し、マージ競合を解決します`,
  'autofixPr.action.startInSessionHint': (v) =>
    `このセッションで PR #${v?.['number'] ?? ''} を監視し、CI の失敗を自動修正し、レビューの指摘に対応し、マージ競合を解決します`,
  'autofixPr.menu.start': (v) =>
    `このセッションで PR #${v?.['number'] ?? ''} を監視して修正`,
  'sessionWatch.short.watching': '監視',
  'sessionWatch.short.fixing': '修正',
  'sessionWatch.short.retrying': '再試行',
  'sessionWatch.short.overdue': '遅延',
  'sessionWatch.short.pending': '待機',
  'sessionWatch.short.unknown': '該当なし',
  'sessionWatch.watching': '監視中',
  'sessionWatch.fixing': '修正中',
  'sessionWatch.retrying': '再試行予定',
  'sessionWatch.needsHuman': (v) => `人間 ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': '期限超過',
  'sessionWatch.pending': '初回チェック',
  'sessionWatch.unknown': '監視 ?',
  'sessionWatch.unavailable':
    '監視の更新に失敗しました。ステータスが古い可能性があります',
  'sidebar.sessionPrStateDraft': '下書き',
  'sidebar.sessionPrConflict': 'マージ競合',
  'sidebar.sessionPrCiFailed': 'CI 失敗中',
  'sidebar.sessionPrCiFailedCount': (v) => `CI 失敗中 (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `+${v?.['count'] ?? 0} 件追加`,
  'sidebar.sessionPrCiPending': 'チェック保留中',
  'sidebar.sessionPrRefresh': '更新',
  'sidebar.sessionPrRefreshing': '更新中…',
  'sidebar.sessionPrRefreshFor': (v) => `PR #を更新${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) => `PR #を更新中${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed':
    '更新に失敗しました。以前のスナップショットを表示しています。',
  'sidebar.sessionPrActionsMenu': 'PR アクション',
  'sidebar.sessionPrActionsMenuFor': (v) =>
    `アクション: PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrUpdateBranch': 'ブランチを更新',
  'sidebar.sessionPrUpdatingBranch': '更新中…',
  'sidebar.sessionPrUpdateBranchFor': (v) =>
    `ブランチを更新: PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrUpdateBranchConflictHint':
    'まずローカルでマージコンフリクトを解決してください',
  'sidebar.sessionPrUpdateBranchSucceeded': 'ブランチを更新しました。',
  'sidebar.sessionPrUpdateBranchFailed': 'ブランチの更新に失敗しました。',
  'sidebar.sessionPrUpdateBranchConfirmTitle': (v) =>
    `ブランチを更新: PR #${v?.['number'] ?? ''}?`,
  'sidebar.sessionPrUpdateBranchConfirmDesc':
    'GitHub でベースブランチをマージすると新しい CI 実行がトリガーされ、リポジトリのルールによっては既存の承認が取り消される場合があります。',
  'sidebar.sessionPrUpdateBranchConfirmAction': 'ブランチを更新',
  'sidebar.sessionPrDismissReview': 'レビューを却下…',
  'sidebar.sessionPrDismissReviewMenu': '変更要求を却下…',
  'sidebar.sessionPrDismissReviewTitle': (v) =>
    `変更要求を却下: PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrDismissReviewDesc':
    '却下するブロッキングレビューを選択し、GitHub に記録される理由を入力してください。',
  'sidebar.sessionPrDismissReviewLoading': 'ブロッキングレビューを読み込み中…',
  'sidebar.sessionPrDismissReviewLoadFailed':
    'ブロッキングレビューを読み込めませんでした。',
  'sidebar.sessionPrDismissReviewRetry': '再試行',
  'sidebar.sessionPrDismissReviewEmpty':
    'この PR に有効な「変更要求」レビューは残っていません。',
  'sidebar.sessionPrDismissReviewTerminal':
    'このPRはすでにクローズされています。',
  'sidebar.sessionPrDismissReviewTruncated':
    '最新の意見付きレビュー 50 件を表示しています。',
  'sidebar.sessionPrDismissReviewStaleCommit': (v) =>
    `古いコミット ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewCurrentCommit': (v) =>
    `現在のコミット ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewActor': (v) =>
    `代理操作中: @${v?.['login'] ?? ''} 件 (GitHub)`,
  'sidebar.sessionPrDismissReviewReasonLabel': '却下の理由',
  'sidebar.sessionPrDismissReviewReasonPlaceholder':
    '要求された変更を却下する理由を説明してください…',
  'sidebar.sessionPrDismissReviewPresetAddressed': '最新のコミットで対応済み',
  'sidebar.sessionPrDismissReviewPresetOutdated': 'レビューが古くなっています',
  'sidebar.sessionPrDismissReviewPresetNonBlocking':
    'マージをブロックしていません',
  'sidebar.sessionPrDismissReviewSubmit': (v) =>
    v?.['count'] === 1
      ? '1 件のレビューを却下'
      : `閉じる ${v?.['count'] ?? 0} 件のレビュー`,
  'sidebar.sessionPrDismissReviewSubmitting': '却下中…',
  'sidebar.sessionPrDismissReviewSucceeded': (v) =>
    v?.['count'] === 1
      ? '1 件のレビューを却下しました。'
      : `却下しました ${v?.['count'] ?? 0} 件のレビュー。`,
  'sidebar.sessionPrDismissReviewPartialFailed': (v) =>
    `却下しました ${v?.['dismissed'] ?? 0}; ${v?.['failed'] ?? 0} 失敗。`,
  'sidebar.sessionPrDismissReviewFailed': '却下に失敗しました。',
  'sidebar.sessionPrActionCancel': 'キャンセル',
  'sidebar.sessionPrMerge': 'マージ…',
  'sidebar.sessionPrMergeMenu': 'マージ / 自動マージ…',
  'sidebar.sessionPrMergeFor': (v) => `マージする PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeTitle': (v) => `マージする PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeDesc':
    'リポジトリで許可されているマージ戦略を選択して、このプルリクエストを反映するか、GitHub の自動マージを管理します。',
  'sidebar.sessionPrMergeLoading': 'プルリクエストのマージ状態を読み込み中…',
  'sidebar.sessionPrMergeLoadFailed': 'マージ状態を読み込めませんでした。',
  'sidebar.sessionPrMergeRetry': '再試行',
  'sidebar.sessionPrMergeTerminal':
    'このプルリクエストはすでにマージまたはクローズされています。',
  'sidebar.sessionPrMergeMethodLabel': 'マージ戦略',
  'sidebar.sessionPrMergeMethodSquash': 'スカッシュしてマージ',
  'sidebar.sessionPrMergeMethodMerge': 'マージコミットを作成',
  'sidebar.sessionPrMergeMethodRebase': 'リベースしてマージ',
  'sidebar.sessionPrMergeNoMethodsAllowed':
    'このリポジトリでは有効なマージ方法がありません。',
  'sidebar.sessionPrMergeDraftHint':
    'ドラフトプルリクエストは、レビュー準備完了としてマークするまでマージや自動マージを利用できません。',
  'sidebar.sessionPrMergeConflictHint':
    'このプルリクエストにはマージ競合があり、マージ前に解決する必要があります。',
  'sidebar.sessionPrMergeBlockedHint':
    'マージルールまたはチェックがまだ満たされていません。直接マージすると GitHub に拒否される可能性があります。代わりに自動マージの有効化を検討してください。',
  'sidebar.sessionPrMergeUnstableHint':
    '必須のマージルールは満たされていますが、必須ではないチェックがまだ実行中または失敗しています。この状態では自動マージを利用できません。今すぐマージするか、それらのチェックが完了するまで待ってください。',
  'sidebar.sessionPrMergeUnstableQueueHint':
    '必須のマージルールは満たされていますが、必須ではないチェックがまだ実行中または失敗しています。自動マージを有効にすると、このプルリクエストをベースブランチのマージキューに追加できます。',
  'sidebar.sessionPrMergeHeadLabel': (v) => `ヘッド ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrMergeCommitTitleLabel': 'コミットタイトル（任意）',
  'sidebar.sessionPrMergeCommitTitlePlaceholder':
    '空欄にすると GitHub のデフォルトを使用します',
  'sidebar.sessionPrMergeCommitMessageLabel': 'コミットの説明（任意）',
  'sidebar.sessionPrMergeCommitMessagePlaceholder':
    '拡張コミットメッセージ（任意）…',
  'sidebar.sessionPrMergeCommitMessageTruncatedHint':
    'プレビューは4,000文字で切り捨てられています。変更せずにそのままにすると、GitHubのデフォルトメッセージ全文が使用されます。',
  'sidebar.sessionPrMergeNow': '今すぐマージ',
  'sidebar.sessionPrMerging': 'マージ中…',
  'sidebar.sessionPrMergeSucceeded': 'プルリクエストをマージしました。',
  'sidebar.sessionPrMergeFailed': 'プルリクエストのマージに失敗しました。',
  'sidebar.sessionPrAutoMergeEnabledBadge': (v) =>
    v?.['method'] ? `自動マージが有効 (${v?.['method']})` : '自動マージが有効',
  'sidebar.sessionPrAutoMergeEnable': '自動マージを有効化',
  'sidebar.sessionPrAutoMergeEnabling': '自動マージを有効化しています…',
  'sidebar.sessionPrAutoMergeEnabledSucceeded': '自動マージは有効です。',
  'sidebar.sessionPrAutoMergeEnableFailed':
    '自動マージの有効化に失敗しました。',
  'sidebar.sessionPrAutoMergeDisable': '自動マージを無効化',
  'sidebar.sessionPrAutoMergeDisabling': '無効化中…',
  'sidebar.sessionPrAutoMergeDisabledSucceeded': '自動マージは無効です。',
  'sidebar.sessionPrAutoMergeDisableFailed':
    '自動マージの無効化に失敗しました。',
  'sidebar.sessionPrAutoMergeUnavailableHint':
    'このリポジトリの設定では自動マージが有効になっていません。',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `チェック保留中 (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    v?.['count'] === 1
      ? '未解決のレビュースレッド 1 件'
      : `${v?.['count'] ?? 0}未解決のレビュースレッド`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `${v?.['count'] ?? 0}+ 件の未解決レビュースレッド`,
  'sidebar.sessionPrReadyToMerge': 'マージ可能',
  'sidebar.sessionPrBehindBase': 'ブランチがベースより遅れています',
  'sidebar.sessionPrMergeBlocked': 'マージルールによりブロック',
  'sidebar.sessionPrApproved': '承認済み',
  'sidebar.sessionPrApprovedCount': (v) => `承認済み (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrApprovedMore': (v) => `+${v?.['count'] ?? 0} 件追加`,
  'sidebar.sessionPrChangesRequested': '変更要求あり',
  'sidebar.sessionPrReviewRequired': 'レビューが必要',
  'sidebar.sessionPrNewComment': '新しいコメント',
  'sidebar.sessionPrNewCommentAt': (v) =>
    `新しいコメント · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) =>
    `新しいコメント @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `新しいコメント @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestComment': '最新のコメント',
  'sidebar.sessionPrLatestCommentAt': (v) =>
    `最新のコメント · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestCommentBy': (v) =>
    `最新のコメント: @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrLatestCommentByAt': (v) =>
    `最新のコメント: @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrVerificationRunning': 'サンドボックス検証を実行中',
  'sidebar.sessionPrVerificationPassed': 'サンドボックス検証に合格',
  'sidebar.sessionPrVerificationPassedWithFindings':
    'サンドボックス検証に合格（指摘事項あり）',
  'sidebar.sessionPrVerificationFailed': 'サンドボックスでの検証に失敗しました',
  'sidebar.sessionPrVerificationInconclusive':
    'サンドボックス検証の結果は不確定',
  'sidebar.sessionPrVerificationIncomplete': 'サンドボックス検証が未完了',
  'sidebar.sessionPrVerificationStaleHead': (v) =>
    `前のコミット ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrVerificationReasonMergeReady': 'マージ可能',
  'sidebar.sessionPrVerificationReasonFindings': '報告された検出事項',
  'sidebar.sessionPrVerificationReasonBlocked': 'ブロック済み',
  'sidebar.sessionPrVerificationReasonFlaky': '不安定なテスト',
  'sidebar.sessionPrVerificationReasonBuildFailed': 'ビルド失敗',
  'sidebar.sessionPrVerificationReasonCancelled': 'キャンセル済み',
  'sidebar.sessionPrVerificationReasonTimeout': 'タイムアウトしました',
  'sidebar.sessionPrVerificationReasonInfraError': 'インフラストラクチャエラー',
  'sidebar.sessionPrVerificationReasonSkipped': 'スキップ済み',
  'sidebar.sessionPrVerificationReasonUnavailable': '結果は利用できません',
  'sidebar.sessionPrVerificationReasonInconclusive': '構造化された判定なし',
  'sidebar.sessionPrVerificationAssertions': (v) =>
    `${v?.['passed'] ?? 0} 件成功 · ${v?.['failed'] ?? 0} 失敗 · ${v?.['total'] ?? 0} 合計`,
  'sidebar.sessionPrCommentsUnavailable': 'コメントを取得できません',
  'sidebar.sessionPrCommentsSyncedAt': (v) =>
    `コメント同期済み ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'リモートコミットを更新しました',
  'sidebar.sessionPrRemoteUpdateSha': (v) =>
    `リモートヘッド ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `同期済み ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': 'その他の PR',
  'sidebar.sessionPrCompletedCount': (v) =>
    `マージ/クローズ済み PR (${v?.['count'] ?? 0})`,
};

export const PR_ATTENTION_MESSAGES_ZH: Record<string, MessageEntry> = {
  'autofixPr.action.start': '监视并修复',
  'autofixPr.action.startHint': (v) =>
    `在新会话中持续监视 PR #${v?.['number'] ?? ''}，自动修复 CI 失败、处理评审意见并解决合并冲突`,
  'autofixPr.action.startInSessionHint': (v) =>
    `在本会话中持续监视 PR #${v?.['number'] ?? ''}，自动修复 CI 失败、处理评审意见并解决合并冲突`,
  'autofixPr.menu.start': (v) =>
    `在本会话中监视并修复 PR #${v?.['number'] ?? ''}`,
  'sessionWatch.short.watching': '监视',
  'sessionWatch.short.fixing': '修复',
  'sessionWatch.short.retrying': '重试',
  'sessionWatch.short.overdue': '超期',
  'sessionWatch.short.pending': '待查',
  'sessionWatch.short.unknown': '未知',
  'sessionWatch.watching': '监视中',
  'sessionWatch.fixing': '修复中',
  'sessionWatch.retrying': '待重试',
  'sessionWatch.needsHuman': (v) => `人工 ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': '超期未查',
  'sessionWatch.pending': '待首查',
  'sessionWatch.unknown': '监视未知',
  'sessionWatch.unavailable': '监视状态刷新失败，数据可能已过期',
  'sidebar.sessionPrStateDraft': '草稿',
  'sidebar.sessionPrConflict': '存在冲突',
  'sidebar.sessionPrCiFailed': 'CI 失败',
  'sidebar.sessionPrCiFailedCount': (v) => `CI 失败（${v?.['count'] ?? 0}）`,
  'sidebar.sessionPrCiFailedMore': (v) => `另有 ${v?.['count'] ?? 0} 项`,
  'sidebar.sessionPrCiPending': '检查待完成',
  'sidebar.sessionPrRefresh': '刷新',
  'sidebar.sessionPrRefreshing': '正在刷新…',
  'sidebar.sessionPrRefreshFor': (v) => `刷新 PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) =>
    `正在刷新 PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed': '刷新失败，仍显示上一份快照。',
  'sidebar.sessionPrActionsMenu': 'PR 操作',
  'sidebar.sessionPrActionsMenuFor': (v) => `PR #${v?.['number'] ?? ''} 操作`,
  'sidebar.sessionPrUpdateBranch': '更新分支',
  'sidebar.sessionPrUpdatingBranch': '正在更新…',
  'sidebar.sessionPrUpdateBranchFor': (v) =>
    `更新 PR #${v?.['number'] ?? ''} 分支`,
  'sidebar.sessionPrUpdateBranchConflictHint': '存在合并冲突，请先在本地解决',
  'sidebar.sessionPrUpdateBranchSucceeded': '分支已更新。',
  'sidebar.sessionPrUpdateBranchFailed': '更新分支失败。',
  'sidebar.sessionPrUpdateBranchConfirmTitle': (v) =>
    `确认更新 PR #${v?.['number'] ?? ''} 分支？`,
  'sidebar.sessionPrUpdateBranchConfirmDesc':
    '在 GitHub 上合并目标分支会触发新一轮 CI，并可能因仓库规则使现有批准失效。',
  'sidebar.sessionPrUpdateBranchConfirmAction': '确认更新',
  'sidebar.sessionPrDismissReview': '解除修改请求…',
  'sidebar.sessionPrDismissReviewMenu': '解除修改请求…',
  'sidebar.sessionPrDismissReviewTitle': (v) =>
    `解除 PR #${v?.['number'] ?? ''} 的修改请求`,
  'sidebar.sessionPrDismissReviewDesc':
    '勾选要解除的阻断评审，并填写将记录在 GitHub 上的原因。',
  'sidebar.sessionPrDismissReviewLoading': '正在加载阻断评审…',
  'sidebar.sessionPrDismissReviewLoadFailed': '无法加载阻断评审。',
  'sidebar.sessionPrDismissReviewRetry': '重试',
  'sidebar.sessionPrDismissReviewEmpty':
    '当前已没有处于“需要修改”状态的阻断评审。',
  'sidebar.sessionPrDismissReviewTerminal': '此 PR 已不再处于打开状态。',
  'sidebar.sessionPrDismissReviewTruncated': '仅展示最近 50 条意见评审。',
  'sidebar.sessionPrDismissReviewStaleCommit': (v) =>
    `基于旧提交 ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewCurrentCommit': (v) =>
    `基于当前提交 ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewActor': (v) =>
    `将以 @${v?.['login'] ?? ''} 身份在 GitHub 上执行`,
  'sidebar.sessionPrDismissReviewReasonLabel': '解除原因',
  'sidebar.sessionPrDismissReviewReasonPlaceholder': '说明为何解除该修改请求…',
  'sidebar.sessionPrDismissReviewPresetAddressed': '已在最新提交中修复',
  'sidebar.sessionPrDismissReviewPresetOutdated': '评审意见已过时',
  'sidebar.sessionPrDismissReviewPresetNonBlocking': '不再阻断合并',
  'sidebar.sessionPrDismissReviewSubmit': (v) =>
    `解除 ${v?.['count'] ?? 0} 条评审`,
  'sidebar.sessionPrDismissReviewSubmitting': '正在解除…',
  'sidebar.sessionPrDismissReviewSucceeded': (v) =>
    `已解除 ${v?.['count'] ?? 0} 条修改请求。`,
  'sidebar.sessionPrDismissReviewPartialFailed': (v) =>
    `已解除 ${v?.['dismissed'] ?? 0} 条，另有 ${v?.['failed'] ?? 0} 条失败。`,
  'sidebar.sessionPrDismissReviewFailed': '解除评审失败。',
  'sidebar.sessionPrActionCancel': '取消',
  'sidebar.sessionPrMerge': '合并…',
  'sidebar.sessionPrMergeMenu': '合并 / 自动合并…',
  'sidebar.sessionPrMergeFor': (v) => `合并 PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeTitle': (v) => `合并 PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeDesc':
    '选择仓库允许的合并方式以立即合入此 PR，或管理 GitHub 自动合并。',
  'sidebar.sessionPrMergeLoading': '正在加载 PR 合并状态…',
  'sidebar.sessionPrMergeLoadFailed': '无法加载合并状态。',
  'sidebar.sessionPrMergeRetry': '重试',
  'sidebar.sessionPrMergeTerminal': '此 PR 已合并或已关闭。',
  'sidebar.sessionPrMergeMethodLabel': '合并方式',
  'sidebar.sessionPrMergeMethodSquash': '压缩并合并 (Squash)',
  'sidebar.sessionPrMergeMethodMerge': '创建合并提交 (Merge)',
  'sidebar.sessionPrMergeMethodRebase': '变基并合并 (Rebase)',
  'sidebar.sessionPrMergeNoMethodsAllowed': '该仓库未启用任何允许的合并方式。',
  'sidebar.sessionPrMergeDraftHint':
    '草稿 PR 无法直接合并或开启自动合并，请先标记为 Ready for review。',
  'sidebar.sessionPrMergeConflictHint':
    '此 PR 存在合并冲突，请先解决冲突后再合并。',
  'sidebar.sessionPrMergeBlockedHint':
    '合并规则或检查尚未全部满足，直接合并可能被 GitHub 拒绝，可改用自动合并。',
  'sidebar.sessionPrMergeUnstableHint':
    '必需的合并规则已满足，但仍有非必需检查正在运行或失败。此状态下无法使用自动合并，你可以立即合并，或等待这些检查完成。',
  'sidebar.sessionPrMergeUnstableQueueHint':
    '必需的合并规则已满足，但仍有非必需检查正在运行或失败。可开启自动合并将本 PR 加入目标分支的合并队列。',
  'sidebar.sessionPrMergeHeadLabel': (v) => `提交 ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrMergeCommitTitleLabel': '提交标题（可选）',
  'sidebar.sessionPrMergeCommitTitlePlaceholder': '留空则使用 GitHub 默认标题',
  'sidebar.sessionPrMergeCommitMessageLabel': '提交说明（可选）',
  'sidebar.sessionPrMergeCommitMessagePlaceholder': '可选的详细提交说明…',
  'sidebar.sessionPrMergeCommitMessageTruncatedHint':
    '预览已在 4,000 字符处截断；保持未修改将使用 GitHub 完整默认说明。',
  'sidebar.sessionPrMergeNow': '立即合并',
  'sidebar.sessionPrMerging': '正在合并…',
  'sidebar.sessionPrMergeSucceeded': 'PR 已合并。',
  'sidebar.sessionPrMergeFailed': '合并 PR 失败。',
  'sidebar.sessionPrAutoMergeEnabledBadge': (v) =>
    v?.['method'] ? `已开启自动合并（${v?.['method']}）` : '已开启自动合并',
  'sidebar.sessionPrAutoMergeEnable': '开启自动合并',
  'sidebar.sessionPrAutoMergeEnabling': '正在开启自动合并…',
  'sidebar.sessionPrAutoMergeEnabledSucceeded': '已开启自动合并。',
  'sidebar.sessionPrAutoMergeEnableFailed': '开启自动合并失败。',
  'sidebar.sessionPrAutoMergeDisable': '取消自动合并',
  'sidebar.sessionPrAutoMergeDisabling': '正在取消…',
  'sidebar.sessionPrAutoMergeDisabledSucceeded': '已取消自动合并。',
  'sidebar.sessionPrAutoMergeDisableFailed': '取消自动合并失败。',
  'sidebar.sessionPrAutoMergeUnavailableHint':
    '当前仓库设置未启用自动合并功能。',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `检查待完成（${v?.['count'] ?? 0}）`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 条未解决行内评论`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `${v?.['count'] ?? 0}+ 条未解决行内评论`,
  'sidebar.sessionPrReadyToMerge': '可合并',
  'sidebar.sessionPrBehindBase': '分支落后于目标分支',
  'sidebar.sessionPrMergeBlocked': '被合并规则阻断',
  'sidebar.sessionPrApproved': '已批准',
  'sidebar.sessionPrApprovedCount': (v) => `已批准（${v?.['count'] ?? 0}）`,
  'sidebar.sessionPrApprovedMore': (v) => `另有 ${v?.['count'] ?? 0} 人`,
  'sidebar.sessionPrChangesRequested': '需要修改',
  'sidebar.sessionPrReviewRequired': '待评审',
  'sidebar.sessionPrNewComment': '有新评论',
  'sidebar.sessionPrNewCommentAt': (v) => `有新评论 · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) => `新评论（@${v?.['author'] ?? ''}）`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `新评论（@${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}）`,
  'sidebar.sessionPrLatestComment': '最新评论',
  'sidebar.sessionPrLatestCommentAt': (v) => `最新评论 · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestCommentBy': (v) =>
    `最新评论（@${v?.['author'] ?? ''}）`,
  'sidebar.sessionPrLatestCommentByAt': (v) =>
    `最新评论（@${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}）`,
  'sidebar.sessionPrVerificationRunning': '沙箱验证运行中',
  'sidebar.sessionPrVerificationPassed': '沙箱验证通过',
  'sidebar.sessionPrVerificationPassedWithFindings': '沙箱验证通过（有发现）',
  'sidebar.sessionPrVerificationFailed': '沙箱验证未通过',
  'sidebar.sessionPrVerificationInconclusive': '沙箱验证无法判定',
  'sidebar.sessionPrVerificationIncomplete': '沙箱验证未完成',
  'sidebar.sessionPrVerificationStaleHead': (v) => `旧提交 ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrVerificationReasonMergeReady': '可合入',
  'sidebar.sessionPrVerificationReasonFindings': '有发现项',
  'sidebar.sessionPrVerificationReasonBlocked': '阻塞',
  'sidebar.sessionPrVerificationReasonFlaky': '存在抖动测试',
  'sidebar.sessionPrVerificationReasonBuildFailed': '构建失败',
  'sidebar.sessionPrVerificationReasonCancelled': '已取消',
  'sidebar.sessionPrVerificationReasonTimeout': '运行超时',
  'sidebar.sessionPrVerificationReasonInfraError': '基础设施故障',
  'sidebar.sessionPrVerificationReasonSkipped': '已跳过',
  'sidebar.sessionPrVerificationReasonUnavailable': '结果不可用',
  'sidebar.sessionPrVerificationReasonInconclusive': '无结构化判定',
  'sidebar.sessionPrVerificationAssertions': (v) =>
    `${v?.['passed'] ?? 0} 通过 · ${v?.['failed'] ?? 0} 失败 · 共 ${v?.['total'] ?? 0} 项`,
  'sidebar.sessionPrCommentsUnavailable': '评论状态暂不可用',
  'sidebar.sessionPrCommentsSyncedAt': (v) => `评论同步于 ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': '远端有新提交',
  'sidebar.sessionPrRemoteUpdateSha': (v) => `远端提交 ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `同步于 ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': '其他 PR',
  'sidebar.sessionPrCompletedCount': (v) =>
    `已合入 / 已关闭 PR（${v?.['count'] ?? 0}）`,
};

export const PR_ATTENTION_MESSAGES_RU: Record<string, MessageEntry> = {
  'autofixPr.action.start': 'Следить и исправлять',
  'autofixPr.action.startHint': (v) =>
    `Следить за PR #${v?.['number'] ?? ''} в новой сессии, автоматически исправлять ошибки CI, обрабатывать замечания и разрешать конфликты слияния`,
  'autofixPr.action.startInSessionHint': (v) =>
    `Следить за PR #${v?.['number'] ?? ''} в этой сессии, автоматически исправлять ошибки CI, обрабатывать замечания и разрешать конфликты слияния`,
  'autofixPr.menu.start': (v) =>
    `Следить за PR #${v?.['number'] ?? ''} и исправлять его в этой сессии`,
  'sessionWatch.short.watching': 'Слеж.',
  'sessionWatch.short.fixing': 'Испр.',
  'sessionWatch.short.retrying': 'Ещё',
  'sessionWatch.short.overdue': 'Позд.',
  'sessionWatch.short.pending': 'Ждём',
  'sessionWatch.short.unknown': 'Н/Д',
  'sessionWatch.watching': 'Слежение',
  'sessionWatch.fixing': 'Исправл.',
  'sessionWatch.retrying': 'Повтор',
  'sessionWatch.needsHuman': (v) => `Вам: ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': 'Задержка',
  'sessionWatch.pending': 'Ожидание',
  'sessionWatch.unknown': 'Нет данных',
  'sessionWatch.unavailable':
    'Ошибка обновления наблюдения, данные могут устареть',
  'sidebar.sessionPrStateDraft': 'Черновик',
  'sidebar.sessionPrConflict': 'Конфликт слияния',
  'sidebar.sessionPrCiFailed': 'Ошибка CI',
  'sidebar.sessionPrCiFailedCount': (v) => `Ошибка CI (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `и ещё ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrCiPending': 'Проверки ожидаются',
  'sidebar.sessionPrRefresh': 'Обновить',
  'sidebar.sessionPrRefreshing': 'Обновление…',
  'sidebar.sessionPrRefreshFor': (v) => `Обновить PR №${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) =>
    `Обновление PR №${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed':
    'Не удалось обновить. Показан предыдущий снимок.',
  'sidebar.sessionPrActionsMenu': 'Действия с PR',
  'sidebar.sessionPrActionsMenuFor': (v) =>
    `Действия с PR №${v?.['number'] ?? ''}`,
  'sidebar.sessionPrUpdateBranch': 'Обновить ветку',
  'sidebar.sessionPrUpdatingBranch': 'Обновление…',
  'sidebar.sessionPrUpdateBranchFor': (v) =>
    `Обновить ветку PR №${v?.['number'] ?? ''}`,
  'sidebar.sessionPrUpdateBranchConflictHint':
    'Сначала разрешите конфликты слияния локально',
  'sidebar.sessionPrUpdateBranchSucceeded': 'Ветка обновлена.',
  'sidebar.sessionPrUpdateBranchFailed': 'Не удалось обновить ветку.',
  'sidebar.sessionPrUpdateBranchConfirmTitle': (v) =>
    `Обновить ветку PR №${v?.['number'] ?? ''}?`,
  'sidebar.sessionPrUpdateBranchConfirmDesc':
    'Слияние базовой ветки на GitHub запустит новые проверки CI и может сбросить текущие одобрения в зависимости от правил репозитория.',
  'sidebar.sessionPrUpdateBranchConfirmAction': 'Обновить ветку',
  'sidebar.sessionPrDismissReview': 'Снять замечания…',
  'sidebar.sessionPrDismissReviewMenu': 'Снять запрос правок…',
  'sidebar.sessionPrDismissReviewTitle': (v) =>
    `Снять запрос правок для PR №${v?.['number'] ?? ''}`,
  'sidebar.sessionPrDismissReviewDesc':
    'Выберите блокирующие ревью для снятия и укажите причину для журнала GitHub.',
  'sidebar.sessionPrDismissReviewLoading': 'Загрузка блокирующих ревью…',
  'sidebar.sessionPrDismissReviewLoadFailed':
    'Не удалось загрузить блокирующие ревью.',
  'sidebar.sessionPrDismissReviewRetry': 'Повторить',
  'sidebar.sessionPrDismissReviewEmpty':
    'Активных ревью с запросом правок больше нет.',
  'sidebar.sessionPrDismissReviewTerminal': 'Этот PR больше не открыт.',
  'sidebar.sessionPrDismissReviewTruncated':
    'Показаны последние 50 ревью с оценкой.',
  'sidebar.sessionPrDismissReviewStaleCommit': (v) =>
    `Устаревший коммит ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewCurrentCommit': (v) =>
    `Текущий коммит ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewActor': (v) =>
    `Действие от имени @${v?.['login'] ?? ''} на GitHub`,
  'sidebar.sessionPrDismissReviewReasonLabel': 'Причина снятия',
  'sidebar.sessionPrDismissReviewReasonPlaceholder':
    'Объясните, почему запрос правок снимается…',
  'sidebar.sessionPrDismissReviewPresetAddressed':
    'Исправлено в последнем коммите',
  'sidebar.sessionPrDismissReviewPresetOutdated': 'Ревью устарело',
  'sidebar.sessionPrDismissReviewPresetNonBlocking':
    'Больше не блокирует слияние',
  'sidebar.sessionPrDismissReviewSubmit': (v) =>
    `Снять ревью (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrDismissReviewSubmitting': 'Снятие…',
  'sidebar.sessionPrDismissReviewSucceeded': (v) =>
    `Снято ревью: ${v?.['count'] ?? 0}.`,
  'sidebar.sessionPrDismissReviewPartialFailed': (v) =>
    `Снято: ${v?.['dismissed'] ?? 0}; ошибок: ${v?.['failed'] ?? 0}.`,
  'sidebar.sessionPrDismissReviewFailed': 'Не удалось снять ревью.',
  'sidebar.sessionPrActionCancel': 'Отмена',
  'sidebar.sessionPrMerge': 'Слить…',
  'sidebar.sessionPrMergeMenu': 'Слить / Автослияние…',
  'sidebar.sessionPrMergeFor': (v) => `Слить PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeTitle': (v) => `Слить PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeDesc':
    'Выберите разрешённый репозиторием способ слияния или управляйте автослиянием GitHub.',
  'sidebar.sessionPrMergeLoading': 'Загрузка статуса слияния PR…',
  'sidebar.sessionPrMergeLoadFailed': 'Не удалось загрузить статус слияния.',
  'sidebar.sessionPrMergeRetry': 'Повторить',
  'sidebar.sessionPrMergeTerminal': 'Этот PR уже слит или закрыт.',
  'sidebar.sessionPrMergeMethodLabel': 'Способ слияния',
  'sidebar.sessionPrMergeMethodSquash': 'Сжать и слить (Squash)',
  'sidebar.sessionPrMergeMethodMerge': 'Коммит слияния (Merge)',
  'sidebar.sessionPrMergeMethodRebase': 'Перебазировать и слить (Rebase)',
  'sidebar.sessionPrMergeNoMethodsAllowed':
    'В настройках репозитория не разрешён ни один способ слияния.',
  'sidebar.sessionPrMergeDraftHint':
    'Черновик PR нельзя слить или поставить на автослияние до готовности к ревью.',
  'sidebar.sessionPrMergeConflictHint':
    'В PR есть конфликты слияния; разрешите их перед слиянием.',
  'sidebar.sessionPrMergeBlockedHint':
    'Не все проверки или правила слияния выполнены. Прямое слияние может быть отклонено GitHub — попробуйте включить автослияние.',
  'sidebar.sessionPrMergeUnstableHint':
    'Обязательные правила слияния выполнены, но некоторые необязательные проверки ещё идут или завершились с ошибкой. Автослияние в этом состоянии недоступно — можно слить сейчас или дождаться их завершения.',
  'sidebar.sessionPrMergeUnstableQueueHint':
    'Обязательные правила слияния выполнены, но некоторые необязательные проверки ещё идут или завершились с ошибкой. Включите автослияние, чтобы добавить этот PR в очередь слияния целевой ветки.',
  'sidebar.sessionPrMergeHeadLabel': (v) => `Коммит ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrMergeCommitTitleLabel': 'Заголовок коммита (необязательно)',
  'sidebar.sessionPrMergeCommitTitlePlaceholder':
    'Оставьте пустым для значения GitHub по умолчанию',
  'sidebar.sessionPrMergeCommitMessageLabel':
    'Описание коммита (необязательно)',
  'sidebar.sessionPrMergeCommitMessagePlaceholder':
    'Дополнительное описание коммита…',
  'sidebar.sessionPrMergeCommitMessageTruncatedHint':
    'Предпросмотр обрезан на 4 000 символах; оставьте без изменений, чтобы использовать полное сообщение GitHub по умолчанию.',
  'sidebar.sessionPrMergeNow': 'Слить сейчас',
  'sidebar.sessionPrMerging': 'Слияние…',
  'sidebar.sessionPrMergeSucceeded': 'PR успешно слит.',
  'sidebar.sessionPrMergeFailed': 'Не удалось слить PR.',
  'sidebar.sessionPrAutoMergeEnabledBadge': (v) =>
    v?.['method']
      ? `Автослияние включено (${v?.['method']})`
      : 'Автослияние включено',
  'sidebar.sessionPrAutoMergeEnable': 'Включить автослияние',
  'sidebar.sessionPrAutoMergeEnabling': 'Включение автослияния…',
  'sidebar.sessionPrAutoMergeEnabledSucceeded': 'Автослияние включено.',
  'sidebar.sessionPrAutoMergeEnableFailed': 'Не удалось включить автослияние.',
  'sidebar.sessionPrAutoMergeDisable': 'Отключить автослияние',
  'sidebar.sessionPrAutoMergeDisabling': 'Отключение…',
  'sidebar.sessionPrAutoMergeDisabledSucceeded': 'Автослияние отключено.',
  'sidebar.sessionPrAutoMergeDisableFailed':
    'Не удалось отключить автослияние.',
  'sidebar.sessionPrAutoMergeUnavailableHint':
    'Автослияние отключено в настройках этого репозитория.',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `Проверки ожидаются (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    `Неразрешённых веток ревью: ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `Неразрешённых веток ревью: ${v?.['count'] ?? 0}+`,
  'sidebar.sessionPrReadyToMerge': 'Готово к слиянию',
  'sidebar.sessionPrBehindBase': 'Ветка отстаёт от базовой',
  'sidebar.sessionPrMergeBlocked': 'Заблокировано правилами слияния',
  'sidebar.sessionPrApproved': 'Одобрено',
  'sidebar.sessionPrApprovedCount': (v) => `Одобрено (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrApprovedMore': (v) => `и ещё ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrChangesRequested': 'Требуются правки',
  'sidebar.sessionPrReviewRequired': 'Требуется ревью',
  'sidebar.sessionPrNewComment': 'Новый комментарий',
  'sidebar.sessionPrNewCommentAt': (v) =>
    `Новый комментарий · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) =>
    `Новый комментарий от @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `Новый комментарий от @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestComment': 'Последний комментарий',
  'sidebar.sessionPrLatestCommentAt': (v) =>
    `Последний комментарий · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestCommentBy': (v) =>
    `Последний комментарий от @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrLatestCommentByAt': (v) =>
    `Последний комментарий от @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrVerificationRunning': 'Проверка в песочнице выполняется',
  'sidebar.sessionPrVerificationPassed': 'Проверка в песочнице пройдена',
  'sidebar.sessionPrVerificationPassedWithFindings':
    'Проверка в песочнице пройдена с замечаниями',
  'sidebar.sessionPrVerificationFailed': 'Проверка в песочнице не пройдена',
  'sidebar.sessionPrVerificationInconclusive':
    'Проверка в песочнице: нет вывода',
  'sidebar.sessionPrVerificationIncomplete':
    'Проверка в песочнице не завершена',
  'sidebar.sessionPrVerificationStaleHead': (v) =>
    `Предыдущий коммит ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrVerificationReasonMergeReady': 'Готово к слиянию',
  'sidebar.sessionPrVerificationReasonFindings': 'Есть замечания',
  'sidebar.sessionPrVerificationReasonBlocked': 'Заблокировано',
  'sidebar.sessionPrVerificationReasonFlaky': 'Нестабильные тесты',
  'sidebar.sessionPrVerificationReasonBuildFailed': 'Ошибка сборки',
  'sidebar.sessionPrVerificationReasonCancelled': 'Отменено',
  'sidebar.sessionPrVerificationReasonTimeout': 'Превышено время ожидания',
  'sidebar.sessionPrVerificationReasonInfraError': 'Ошибка инфраструктуры',
  'sidebar.sessionPrVerificationReasonSkipped': 'Пропущено',
  'sidebar.sessionPrVerificationReasonUnavailable': 'Результаты недоступны',
  'sidebar.sessionPrVerificationReasonInconclusive':
    'Нет структурированного вердикта',
  'sidebar.sessionPrVerificationAssertions': (v) =>
    `${v?.['passed'] ?? 0} пройдено · ${v?.['failed'] ?? 0} провалено · всего ${v?.['total'] ?? 0}`,
  'sidebar.sessionPrCommentsUnavailable': 'Комментарии недоступны',
  'sidebar.sessionPrCommentsSyncedAt': (v) =>
    `Комментарии обновлены ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'Удалённые коммиты обновлены',
  'sidebar.sessionPrRemoteUpdateSha': (v) =>
    `Удалённый head ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `Синхронизировано ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': 'Другие PR',
  'sidebar.sessionPrCompletedCount': (v) =>
    `Слитые и закрытые PR (${v?.['count'] ?? 0})`,
};
