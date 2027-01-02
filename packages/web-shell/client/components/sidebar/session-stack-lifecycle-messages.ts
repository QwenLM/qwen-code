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
  'sidebar.stackSync.deliveryUnconfirmed': 'Delivery unconfirmed',
  'sidebar.stackSync.stopped': 'Request failed or cancelled',
  'sidebar.stackSync.confirmed': 'Remote base confirmed',
  'sidebar.stackSync.check': 'Check base',
  'sidebar.stackSync.retry': 'Review retry',
  'sidebar.stackSync.failed': (v) => `Send failed: ${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': 'not accepted; retry in a moment',
  'sidebar.stackSync.queueBlocked':
    'This session cannot queue messages while a submit hook is active.',
  'sidebar.stackSync.deliveryUncertain':
    'Delivery could not be confirmed; check the session before retrying.',
  'sidebar.stackSync.close': 'Close',
  'sidebar.sessionPrStackUpstreamMergedHint': (v) =>
    `Upstream PR #${v?.['number'] ?? ''} merged · still targets ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrStackTargetsOpenUpstream': (v) =>
    `Targets open upstream PR #${v?.['number'] ?? ''} (${v?.['base'] ?? ''})`,
  'sidebar.sessionPrStackNonDefaultBaseHint': (v) =>
    `Targets non-default branch ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrRetarget': 'Retarget…',
  'sidebar.sessionPrRetargetFor': (v) => `Retarget PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRetargetTitle': (v) =>
    `Retarget PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRetargetDesc':
    'Change this pull request’s base branch or ask the session to rebase and retarget.',
  'sidebar.sessionPrRetargetModeLabel': 'How to retarget',
  'sidebar.sessionPrRetargetModeSync':
    'Sync & retarget in session (Recommended)',
  'sidebar.sessionPrRetargetModeSyncDesc':
    'Asks the current session to check git status, rebase onto the new base, verify changes, and confirm before pushing or changing the PR base.',
  'sidebar.sessionPrRetargetModeDirect': 'Change GitHub PR base only',
  'sidebar.sessionPrRetargetModeDirectDesc':
    'Updates the PR target branch directly on GitHub without rebasing local commits. Best when already rebased or when upstream used a merge commit.',
  'sidebar.sessionPrRetargetDirectWarning':
    'Only changes the base branch on GitHub and does not rebase local commits. If the upstream was squash- or rebase-merged, rebase locally first or use session sync to avoid conflicts.',
  'sidebar.sessionPrRetargetLoading': 'Loading pull request branches…',
  'sidebar.sessionPrRetargetLoadFailed': 'Could not load branch info.',
  'sidebar.sessionPrRetargetTerminal':
    'This pull request is already merged or closed.',
  'sidebar.sessionPrRetargetNoPermission':
    'Your GitHub account cannot edit this pull request’s base branch.',
  'sidebar.sessionPrRetargetBranchLabel': 'New base branch',
  'sidebar.sessionPrRetargetRecommendedTag': 'Recommended',
  'sidebar.sessionPrRetargetDefaultTag': 'Default',
  'sidebar.sessionPrRetargetCustomToggle': 'Enter another branch name',
  'sidebar.sessionPrRetargetCustomPlaceholder': 'e.g. main or release/2.0',
  'sidebar.sessionPrRetargetInvalidBranch':
    'Enter a valid branch name different from the current base and head.',
  'sidebar.sessionPrRetargetTruncatedHint':
    'Showing the first 50 repository branches. Enter a branch name manually if yours is not listed.',
  'sidebar.sessionPrRetargetConfirmDirect': 'Change base branch',
  'sidebar.sessionPrRetargetSubmitting': 'Updating base…',
  'sidebar.sessionPrRetargetSucceeded': (v) =>
    `Base branch changed to ${v?.['branch'] ?? ''}.`,
  'sidebar.sessionPrRetargetFailed': 'Failed to change base branch.',
  'sidebar.sessionPrRetargetBaseMismatch':
    'The base branch changed on GitHub while this dialog was open. Reload to inspect the latest base.',
  'sidebar.sessionPrRetargetSyncPromptPreview': 'Sync instruction to send',
  'sidebar.sessionPrRetargetSyncSend': 'Send sync instruction',
  'sidebar.sessionPrRetargetSyncSending': 'Sending…',
  'sidebar.sessionPrRetargetSyncSent': 'Sync instruction sent to this session.',
  'sidebar.sessionPrRetargetSyncFailed': 'Failed to send sync instruction.',
  'sidebar.sessionPrRetargetSyncUnavailable':
    'Direct GitHub base editing is unavailable on this daemon; use session sync instead.',
  'sidebar.sessionPrRetargetSyncTargetMissing':
    'Cannot confirm the upstream target branch. Close this dialog and check the PR dependencies before syncing.',
  'sidebar.sessionPrRetargetSyncNotNeeded': (v) =>
    `This pull request no longer targets the upstream branch (current base: ${v?.['base'] ?? ''}). No sync is needed.`,
  'sidebar.sessionPrMergeOpenUpstreamWarn': (v) =>
    `This PR targets ${v?.['base'] ?? ''} (open upstream PR #${v?.['number'] ?? ''}), not the default branch. Merging lands changes into that feature branch.`,
  'sidebar.sessionPrMergeUpstreamMergedWarn': (v) =>
    `Upstream PR #${v?.['number'] ?? ''} already merged while this PR still targets ${v?.['base'] ?? ''}. Retarget or sync before merging.`,
  'sidebar.sessionPrMergeNonDefaultBaseWarn': (v) =>
    `This PR targets ${v?.['base'] ?? ''}, which is not the default branch. Retarget before merging if this is unintended.`,
  'sidebar.sessionPrMergeDownstreamHint': (v) =>
    `Downstream PRs still targeting this branch: ${v?.['prs'] ?? ''}. Review and retarget them when ready.`,
  'prDecision.actions.changeBase': 'Change base…',
  'prDecision.actions.baseUpdated': (v) =>
    `Base branch changed to ${v?.['branch'] ?? ''}.`,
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
  'sidebar.stackSync.deliveryUnconfirmed': '送信結果は未確認です',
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
  'sidebar.stackSync.deliveryUncertain':
    '配信を確認できませんでした。再試行する前にセッションを確認してください。',
  'sidebar.stackSync.close': '閉じる',
  'sidebar.sessionPrStackUpstreamMergedHint': (v) =>
    `上流 PR #${v?.['number'] ?? ''} マージ済み · 現在の対象: ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrStackTargetsOpenUpstream': (v) =>
    `未マージの上流 PR #${v?.['number'] ?? ''} (${v?.['base'] ?? ''}) を対象にしています`,
  'sidebar.sessionPrStackNonDefaultBaseHint': (v) =>
    `デフォルト以外のブランチ ${v?.['base'] ?? ''} を対象にしています`,
  'sidebar.sessionPrRetarget': 'ベース変更…',
  'sidebar.sessionPrRetargetFor': (v) =>
    `PR #${v?.['number'] ?? ''} のベース変更`,
  'sidebar.sessionPrRetargetTitle': (v) =>
    `PR #${v?.['number'] ?? ''} のベースブランチを変更`,
  'sidebar.sessionPrRetargetDesc':
    'この PR のベースブランチを直接変更するか、セッションにリベースと変更を依頼します。',
  'sidebar.sessionPrRetargetModeLabel': '変更方法',
  'sidebar.sessionPrRetargetModeSync': 'セッションで同期して変更（推奨）',
  'sidebar.sessionPrRetargetModeSyncDesc':
    '現在のセッションに git status 確認・新ベースへのリベース・検証を行わせ、確認後にプッシュとベース変更を実行します。',
  'sidebar.sessionPrRetargetModeDirect': 'GitHub のベースブランチのみ変更',
  'sidebar.sessionPrRetargetModeDirectDesc':
    'ローカルコミットをリベースせず GitHub 上のターゲットブランチのみ更新します。既にリベース済みまたは通常マージの場合に適しています。',
  'sidebar.sessionPrRetargetDirectWarning':
    'GitHub 上のベースブランチのみ変更され、ローカルコミットはリベースされません。上流が Squash/Rebase マージされた場合は競合を避けるため先にリベースするかセッション同期を利用してください。',
  'sidebar.sessionPrRetargetLoading': 'PR のブランチ情報を読み込み中…',
  'sidebar.sessionPrRetargetLoadFailed': 'ブランチ情報を読み込めませんでした。',
  'sidebar.sessionPrRetargetTerminal':
    'このプルリクエストは既にマージまたはクローズされています。',
  'sidebar.sessionPrRetargetNoPermission':
    'この GitHub アカウントには PR のベースブランチを変更する権限がありません。',
  'sidebar.sessionPrRetargetBranchLabel': '新しいベースブランチ',
  'sidebar.sessionPrRetargetRecommendedTag': '推奨',
  'sidebar.sessionPrRetargetDefaultTag': 'デフォルト',
  'sidebar.sessionPrRetargetCustomToggle': '別のブランチ名を入力',
  'sidebar.sessionPrRetargetCustomPlaceholder': '例: main または release/2.0',
  'sidebar.sessionPrRetargetInvalidBranch':
    '現在のベース・ヘッドと異なる有効なブランチ名を入力してください。',
  'sidebar.sessionPrRetargetTruncatedHint':
    '先頭 50 件のブランチを表示しています。一覧にない場合は手動で入力してください。',
  'sidebar.sessionPrRetargetConfirmDirect': 'ベースブランチを変更',
  'sidebar.sessionPrRetargetSubmitting': 'ベースを更新中…',
  'sidebar.sessionPrRetargetSucceeded': (v) =>
    `ベースブランチを ${v?.['branch'] ?? ''} に変更しました。`,
  'sidebar.sessionPrRetargetFailed': 'ベースブランチの変更に失敗しました。',
  'sidebar.sessionPrRetargetBaseMismatch':
    'ダイアログを開いている間に GitHub 上でベースブランチが変更されました。再読み込みして確認してください。',
  'sidebar.sessionPrRetargetSyncPromptPreview': '送信する同期指示',
  'sidebar.sessionPrRetargetSyncSend': '同期指示を送信',
  'sidebar.sessionPrRetargetSyncSending': '送信中…',
  'sidebar.sessionPrRetargetSyncSent':
    'このセッションに同期指示を送信しました。',
  'sidebar.sessionPrRetargetSyncFailed': '同期指示の送信に失敗しました。',
  'sidebar.sessionPrRetargetSyncUnavailable':
    'このデーモンでは GitHub ベースの直接変更が利用できないため、セッション同期を使用してください。',
  'sidebar.sessionPrRetargetSyncTargetMissing':
    '上流の対象ブランチを確認できません。このダイアログを閉じ、同期する前に PR の依存関係を確認してください。',
  'sidebar.sessionPrRetargetSyncNotNeeded': (v) =>
    `このプルリクエストは上流ブランチを対象にしていません（現在のベース: ${v?.['base'] ?? ''}）。同期は不要です。`,
  'sidebar.sessionPrMergeOpenUpstreamWarn': (v) =>
    `この PR のマージ先はデフォルトブランチではなく、未マージの上流 PR #${v?.['number'] ?? ''} (${v?.['base'] ?? ''}) です。マージすると変更はそのフィーチャーブランチに入ります。`,
  'sidebar.sessionPrMergeUpstreamMergedWarn': (v) =>
    `上流 PR #${v?.['number'] ?? ''} は既にマージ済みですが、この PR はまだ ${v?.['base'] ?? ''} を対象にしています。マージ前にベース変更または同期してください。`,
  'sidebar.sessionPrMergeNonDefaultBaseWarn': (v) =>
    `この PR のベースはデフォルトブランチではない ${v?.['base'] ?? ''} です。意図しない場合はマージ前にベースを変更してください。`,
  'sidebar.sessionPrMergeDownstreamHint': (v) =>
    `このブランチを対象にした下流 PR があります: ${v?.['prs'] ?? ''}。準備ができたらベースを変更してください。`,
  'prDecision.actions.changeBase': 'ベース変更…',
  'prDecision.actions.baseUpdated': (v) =>
    `ベースブランチを ${v?.['branch'] ?? ''} に変更しました。`,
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
  'sidebar.stackSync.deliveryUnconfirmed': '派发结果未确认',
  'sidebar.stackSync.stopped': '请求失败或已取消',
  'sidebar.stackSync.confirmed': '已确认远端目标分支',
  'sidebar.stackSync.check': '核对目标分支',
  'sidebar.stackSync.retry': '查看并重试',
  'sidebar.stackSync.failed': (v) => `发送失败：${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': '未被接受，请稍后重试',
  'sidebar.stackSync.queueBlocked':
    '此会话的提交钩子处于启用状态，无法将消息加入队列。',
  'sidebar.stackSync.deliveryUncertain':
    '无法确认是否已发送，请先检查会话再重试。',
  'sidebar.stackSync.close': '关闭',
  'sidebar.sessionPrStackUpstreamMergedHint': (v) =>
    `上游 PR #${v?.['number'] ?? ''} 已合入 · 当前仍指向 ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrStackTargetsOpenUpstream': (v) =>
    `目标为未合并的上游 PR #${v?.['number'] ?? ''}（${v?.['base'] ?? ''}）`,
  'sidebar.sessionPrStackNonDefaultBaseHint': (v) =>
    `目标分支为非默认分支 ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrRetarget': '改目标分支…',
  'sidebar.sessionPrRetargetFor': (v) =>
    `修改 PR #${v?.['number'] ?? ''} 的目标分支`,
  'sidebar.sessionPrRetargetTitle': (v) =>
    `修改 PR #${v?.['number'] ?? ''} 的目标分支`,
  'sidebar.sessionPrRetargetDesc':
    '修改此 PR 的目标分支，或交由当前会话先 rebase 再改目标分支。',
  'sidebar.sessionPrRetargetModeLabel': '调整方式',
  'sidebar.sessionPrRetargetModeSync': '交由当前会话同步并改目标分支（推荐）',
  'sidebar.sessionPrRetargetModeSyncDesc':
    '让当前会话检查工作区、rebase 到新基线、核验改动并在人工确认后推送及修改 PR 目标分支，避免 Squash/Rebase 合入引发冲突。',
  'sidebar.sessionPrRetargetModeDirect': '仅修改 GitHub PR 目标分支',
  'sidebar.sessionPrRetargetModeDirectDesc':
    '直接更新 GitHub 上的目标分支，不改动本地提交。适合已完成 rebase 推送、上游为普通 Merge 合入或仅需调整目标分支的场景。',
  'sidebar.sessionPrRetargetDirectWarning':
    '此操作仅变更 GitHub 上的目标分支，不会 rebase 本地提交。若上游通过 Squash 或 Rebase 合入，建议先本地 rebase 或使用会话同步流程以避免冲突。',
  'sidebar.sessionPrRetargetLoading': '正在加载 PR 分支信息…',
  'sidebar.sessionPrRetargetLoadFailed': '无法加载分支信息。',
  'sidebar.sessionPrRetargetTerminal': '此 PR 已合并或已关闭。',
  'sidebar.sessionPrRetargetNoPermission':
    '当前 GitHub 账号无权修改此 PR 的目标分支。',
  'sidebar.sessionPrRetargetBranchLabel': '新的目标分支',
  'sidebar.sessionPrRetargetRecommendedTag': '推荐',
  'sidebar.sessionPrRetargetDefaultTag': '默认',
  'sidebar.sessionPrRetargetCustomToggle': '手动输入其他分支名',
  'sidebar.sessionPrRetargetCustomPlaceholder': '例如 main 或 release/2.0',
  'sidebar.sessionPrRetargetInvalidBranch':
    '请输入合法且不同于当前目标分支与源分支的名称。',
  'sidebar.sessionPrRetargetTruncatedHint':
    '当前仅列出前 50 个仓库分支，若未找到请手动输入分支名。',
  'sidebar.sessionPrRetargetConfirmDirect': '确认修改目标分支',
  'sidebar.sessionPrRetargetSubmitting': '正在更新目标分支…',
  'sidebar.sessionPrRetargetSucceeded': (v) =>
    `目标分支已修改为 ${v?.['branch'] ?? ''}。`,
  'sidebar.sessionPrRetargetFailed': '修改目标分支失败。',
  'sidebar.sessionPrRetargetBaseMismatch':
    '弹窗打开期间 GitHub 上的目标分支已发生变化，请重新加载后重试。',
  'sidebar.sessionPrRetargetSyncPromptPreview': '将发送的同步指令',
  'sidebar.sessionPrRetargetSyncSend': '发送同步指令',
  'sidebar.sessionPrRetargetSyncSending': '发送中…',
  'sidebar.sessionPrRetargetSyncSent': '同步指令已发送至当前会话。',
  'sidebar.sessionPrRetargetSyncFailed': '发送同步指令失败。',
  'sidebar.sessionPrRetargetSyncUnavailable':
    '当前 Daemon 不支持直接修改 GitHub 目标分支，请使用会话同步方式。',
  'sidebar.sessionPrRetargetSyncTargetMissing':
    '无法确认上游目标分支。请关闭弹窗，检查 PR 依赖关系后再同步。',
  'sidebar.sessionPrRetargetSyncNotNeeded': (v) =>
    `此 PR 已不再指向上游分支（当前目标分支：${v?.['base'] ?? ''}），无需同步。`,
  'sidebar.sessionPrMergeOpenUpstreamWarn': (v) =>
    `此 PR 的目标分支是 ${v?.['base'] ?? ''}（未合并的上游 PR #${v?.['number'] ?? ''}），并非默认分支。合并将把改动合入该特性分支。`,
  'sidebar.sessionPrMergeUpstreamMergedWarn': (v) =>
    `上游 PR #${v?.['number'] ?? ''} 已合入，但此 PR 仍以 ${v?.['base'] ?? ''} 为目标分支。建议先同步并改目标分支后再合并。`,
  'sidebar.sessionPrMergeNonDefaultBaseWarn': (v) =>
    `此 PR 的目标分支是非默认分支 ${v?.['base'] ?? ''}。若非有意，请先修改目标分支再合并。`,
  'sidebar.sessionPrMergeDownstreamHint': (v) =>
    `仍有下游 PR 以此分支为目标：${v?.['prs'] ?? ''}。就绪后请检查并调整它们的目标分支。`,
  'prDecision.actions.changeBase': '改目标分支…',
  'prDecision.actions.baseUpdated': (v) =>
    `目标分支已修改为 ${v?.['branch'] ?? ''}。`,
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
  'sidebar.stackSync.deliveryUnconfirmed': '傳送結果未確認',
  'sidebar.stackSync.stopped': '請求失敗或已取消',
  'sidebar.stackSync.confirmed': '已確認遠端目標分支',
  'sidebar.stackSync.check': '核對目標分支',
  'sidebar.stackSync.retry': '查看並重試',
  'sidebar.stackSync.failed': (v) => `傳送失敗：${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': '未被接受，請稍後重試',
  'sidebar.stackSync.queueBlocked':
    '此工作階段的提交鉤子啟用中，無法將訊息加入佇列。',
  'sidebar.stackSync.deliveryUncertain':
    '無法確認是否已傳送，請先檢查工作階段再重試。',
  'sidebar.stackSync.close': '關閉',
  'sidebar.sessionPrStackUpstreamMergedHint': (v) =>
    `上游 PR #${v?.['number'] ?? ''} 已合併 · 目前仍指向 ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrStackTargetsOpenUpstream': (v) =>
    `目標為未合併的上游 PR #${v?.['number'] ?? ''}（${v?.['base'] ?? ''}）`,
  'sidebar.sessionPrStackNonDefaultBaseHint': (v) =>
    `目標分支為非預設分支 ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrRetarget': '改目標分支…',
  'sidebar.sessionPrRetargetFor': (v) =>
    `修改 PR #${v?.['number'] ?? ''} 的目標分支`,
  'sidebar.sessionPrRetargetTitle': (v) =>
    `修改 PR #${v?.['number'] ?? ''} 的目標分支`,
  'sidebar.sessionPrRetargetDesc':
    '修改此 PR 的目標分支，或交由目前工作階段先 rebase 再改目標分支。',
  'sidebar.sessionPrRetargetModeLabel': '調整方式',
  'sidebar.sessionPrRetargetModeSync':
    '交由目前工作階段同步並改目標分支（推薦）',
  'sidebar.sessionPrRetargetModeSyncDesc':
    '讓目前工作階段檢查工作區、rebase 到新基線、核驗改動並在人工確認後推送及修改 PR 目標分支，避免 Squash/Rebase 合併引發衝突。',
  'sidebar.sessionPrRetargetModeDirect': '僅修改 GitHub PR 目標分支',
  'sidebar.sessionPrRetargetModeDirectDesc':
    '直接更新 GitHub 上的目標分支，不改動本地提交。適合已完成 rebase 推送、上游為一般 Merge 合併或僅需調整目標分支的情境。',
  'sidebar.sessionPrRetargetDirectWarning':
    '此操作僅變更 GitHub 上的目標分支，不會 rebase 本地提交。若上游透過 Squash 或 Rebase 合併，建議先本地 rebase 或使用工作階段同步流程以避免衝突。',
  'sidebar.sessionPrRetargetLoading': '正在載入 PR 分支資訊…',
  'sidebar.sessionPrRetargetLoadFailed': '無法載入分支資訊。',
  'sidebar.sessionPrRetargetTerminal': '此 PR 已合併或已關閉。',
  'sidebar.sessionPrRetargetNoPermission':
    '目前 GitHub 帳號無權修改此 PR 的目標分支。',
  'sidebar.sessionPrRetargetBranchLabel': '新的目標分支',
  'sidebar.sessionPrRetargetRecommendedTag': '推薦',
  'sidebar.sessionPrRetargetDefaultTag': '預設',
  'sidebar.sessionPrRetargetCustomToggle': '手動輸入其他分支名',
  'sidebar.sessionPrRetargetCustomPlaceholder': '例如 main 或 release/2.0',
  'sidebar.sessionPrRetargetInvalidBranch':
    '請輸入合法且不同於目前目標分支與來源分支的名稱。',
  'sidebar.sessionPrRetargetTruncatedHint':
    '目前僅列出前 50 個儲存庫分支，若未找到請手動輸入分支名。',
  'sidebar.sessionPrRetargetConfirmDirect': '確認修改目標分支',
  'sidebar.sessionPrRetargetSubmitting': '正在更新目標分支…',
  'sidebar.sessionPrRetargetSucceeded': (v) =>
    `目標分支已修改為 ${v?.['branch'] ?? ''}。`,
  'sidebar.sessionPrRetargetFailed': '修改目標分支失敗。',
  'sidebar.sessionPrRetargetBaseMismatch':
    '對話框開啟期間 GitHub 上的目標分支已發生變化，請重新載入後重試。',
  'sidebar.sessionPrRetargetSyncPromptPreview': '將傳送的同步指令',
  'sidebar.sessionPrRetargetSyncSend': '傳送同步指令',
  'sidebar.sessionPrRetargetSyncSending': '傳送中…',
  'sidebar.sessionPrRetargetSyncSent': '同步指令已傳送至目前工作階段。',
  'sidebar.sessionPrRetargetSyncFailed': '傳送同步指令失敗。',
  'sidebar.sessionPrRetargetSyncUnavailable':
    '目前 Daemon 不支援直接修改 GitHub 目標分支，請使用工作階段同步方式。',
  'sidebar.sessionPrRetargetSyncTargetMissing':
    '無法確認上游目標分支。請關閉對話框，檢查 PR 相依關係後再同步。',
  'sidebar.sessionPrRetargetSyncNotNeeded': (v) =>
    `此 PR 已不再指向上游分支（目前目標分支：${v?.['base'] ?? ''}），無需同步。`,
  'sidebar.sessionPrMergeOpenUpstreamWarn': (v) =>
    `此 PR 的目標分支是 ${v?.['base'] ?? ''}（未合併的上游 PR #${v?.['number'] ?? ''}），並非預設分支。合併將把改動合入該特性分支。`,
  'sidebar.sessionPrMergeUpstreamMergedWarn': (v) =>
    `上游 PR #${v?.['number'] ?? ''} 已合併，但此 PR 仍以 ${v?.['base'] ?? ''} 為目標分支。建議先同步並改目標分支後再合併。`,
  'sidebar.sessionPrMergeNonDefaultBaseWarn': (v) =>
    `此 PR 的目標分支是非預設分支 ${v?.['base'] ?? ''}。若非有意，請先修改目標分支再合併。`,
  'sidebar.sessionPrMergeDownstreamHint': (v) =>
    `仍有下游 PR 以此分支為目標：${v?.['prs'] ?? ''}。就緒後請檢查並調整它們的目標分支。`,
  'prDecision.actions.changeBase': '改目標分支…',
  'prDecision.actions.baseUpdated': (v) =>
    `目標分支已修改為 ${v?.['branch'] ?? ''}。`,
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
  'sidebar.stackSync.deliveryUnconfirmed': 'Отправка не подтверждена',
  'sidebar.stackSync.stopped': 'Запрос завершился ошибкой или отменён',
  'sidebar.stackSync.confirmed': 'Удалённая база подтверждена',
  'sidebar.stackSync.check': 'Проверить базу',
  'sidebar.stackSync.retry': 'Проверить и повторить',
  'sidebar.stackSync.failed': (v) => `Ошибка отправки: ${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': 'не принято; повторите через мгновение',
  'sidebar.stackSync.queueBlocked':
    'В этом сеансе нельзя поставить сообщение в очередь, пока активен хук отправки.',
  'sidebar.stackSync.deliveryUncertain':
    'Не удалось подтвердить доставку; проверьте сессию перед повтором.',
  'sidebar.stackSync.close': 'Закрыть',
  'sidebar.sessionPrStackUpstreamMergedHint': (v) =>
    `Верхний PR #${v?.['number'] ?? ''} слит · текущая база ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrStackTargetsOpenUpstream': (v) =>
    `Нацелен на открытый верхний PR #${v?.['number'] ?? ''} (${v?.['base'] ?? ''})`,
  'sidebar.sessionPrStackNonDefaultBaseHint': (v) =>
    `Нацелен на ветку не по умолчанию ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrRetarget': 'Сменить базу…',
  'sidebar.sessionPrRetargetFor': (v) =>
    `Сменить базу для PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRetargetTitle': (v) =>
    `Сменить базу PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRetargetDesc':
    'Измените базовую ветку PR или попросите сессию выполнить rebase и перенацеливание.',
  'sidebar.sessionPrRetargetModeLabel': 'Способ перенацеливания',
  'sidebar.sessionPrRetargetModeSync':
    'Синхронизировать и сменить базу в сессии (рекомендуется)',
  'sidebar.sessionPrRetargetModeSyncDesc':
    'Текущая сессия проверит git status, выполнит rebase на новую базу, проверит изменения и запросит подтверждение перед push и сменой базы PR.',
  'sidebar.sessionPrRetargetModeDirect': 'Изменить только базу PR на GitHub',
  'sidebar.sessionPrRetargetModeDirectDesc':
    'Обновляет целевую ветку на GitHub без rebase локальных коммитов. Подходит, если ветка уже перебазирована или верхний PR слит обычным merge-коммитом.',
  'sidebar.sessionPrRetargetDirectWarning':
    'Изменяется только базовая ветка на GitHub без rebase локальных коммитов. Если верхний PR слит через squash/rebase, сначала сделайте rebase или используйте синхронизацию в сессии.',
  'sidebar.sessionPrRetargetLoading': 'Загрузка веток PR…',
  'sidebar.sessionPrRetargetLoadFailed': 'Не удалось загрузить ветки.',
  'sidebar.sessionPrRetargetTerminal': 'Этот PR уже слит или закрыт.',
  'sidebar.sessionPrRetargetNoPermission':
    'У вашей учётной записи GitHub нет прав на изменение базовой ветки этого PR.',
  'sidebar.sessionPrRetargetBranchLabel': 'Новая базовая ветка',
  'sidebar.sessionPrRetargetRecommendedTag': 'Рекомендуется',
  'sidebar.sessionPrRetargetDefaultTag': 'По умолчанию',
  'sidebar.sessionPrRetargetCustomToggle': 'Ввести другое имя ветки',
  'sidebar.sessionPrRetargetCustomPlaceholder': 'напр., main или release/2.0',
  'sidebar.sessionPrRetargetInvalidBranch':
    'Введите корректное имя ветки, отличное от текущих base и head.',
  'sidebar.sessionPrRetargetTruncatedHint':
    'Показаны первые 50 веток репозитория. Введите имя ветки вручную, если нужной нет в списке.',
  'sidebar.sessionPrRetargetConfirmDirect': 'Сменить базовую ветку',
  'sidebar.sessionPrRetargetSubmitting': 'Обновление базы…',
  'sidebar.sessionPrRetargetSucceeded': (v) =>
    `Базовая ветка изменена на ${v?.['branch'] ?? ''}.`,
  'sidebar.sessionPrRetargetFailed': 'Не удалось изменить базовую ветку.',
  'sidebar.sessionPrRetargetBaseMismatch':
    'Базовая ветка изменилась на GitHub, пока диалог был открыт. Обновите данные и повторите.',
  'sidebar.sessionPrRetargetSyncPromptPreview':
    'Инструкция синхронизации для отправки',
  'sidebar.sessionPrRetargetSyncSend': 'Отправить инструкцию',
  'sidebar.sessionPrRetargetSyncSending': 'Отправка…',
  'sidebar.sessionPrRetargetSyncSent':
    'Инструкция синхронизации отправлена в эту сессию.',
  'sidebar.sessionPrRetargetSyncFailed':
    'Не удалось отправить инструкцию синхронизации.',
  'sidebar.sessionPrRetargetSyncUnavailable':
    'Прямая смена базы на GitHub недоступна в этом демоне; используйте синхронизацию в сессии.',
  'sidebar.sessionPrRetargetSyncTargetMissing':
    'Не удалось определить целевую ветку вышестоящего PR. Закройте окно и проверьте зависимости PR перед синхронизацией.',
  'sidebar.sessionPrRetargetSyncNotNeeded': (v) =>
    `Этот PR больше не нацелен на ветку верхнего PR (текущая база: ${v?.['base'] ?? ''}). Синхронизация не требуется.`,
  'sidebar.sessionPrMergeOpenUpstreamWarn': (v) =>
    `Этот PR нацелен на ${v?.['base'] ?? ''} (открытый верхний PR #${v?.['number'] ?? ''}), а не на ветку по умолчанию. Слияние внесёт изменения в эту ветку.`,
  'sidebar.sessionPrMergeUpstreamMergedWarn': (v) =>
    `Верхний PR #${v?.['number'] ?? ''} уже слит, но этот PR всё ещё нацелен на ${v?.['base'] ?? ''}. Сначала смените базу или синхронизируйте ветку.`,
  'sidebar.sessionPrMergeNonDefaultBaseWarn': (v) =>
    `Этот PR нацелен на ${v?.['base'] ?? ''}, а не на ветку по умолчанию. Если это не задумано, смените базу перед слиянием.`,
  'sidebar.sessionPrMergeDownstreamHint': (v) =>
    `Нижние PR всё ещё нацелены на эту ветку: ${v?.['prs'] ?? ''}. Проверьте и перенацельте их при готовности.`,
  'prDecision.actions.changeBase': 'Сменить базу…',
  'prDecision.actions.baseUpdated': (v) =>
    `Базовая ветка изменена на ${v?.['branch'] ?? ''}.`,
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
  'sidebar.stackSync.deliveryUnconfirmed': 'الإرسال غير مؤكد',
  'sidebar.stackSync.stopped': 'فشل الطلب أو أُلغي',
  'sidebar.stackSync.confirmed': 'تم تأكيد الفرع الهدف البعيد',
  'sidebar.stackSync.check': 'تحقق من الفرع الهدف',
  'sidebar.stackSync.retry': 'مراجعة إعادة المحاولة',
  'sidebar.stackSync.failed': (v) => `فشل الإرسال: ${v?.['error'] ?? ''}`,
  'sidebar.stackSync.refused': 'غير مقبول؛ أعد المحاولة بعد قليل',
  'sidebar.stackSync.queueBlocked':
    'لا يمكن لهذه الجلسة وضع الرسائل في قائمة الانتظار أثناء تفعيل خطاف الإرسال.',
  'sidebar.stackSync.deliveryUncertain':
    'تعذر تأكيد التسليم؛ تحقق من الجلسة قبل إعادة المحاولة.',
  'sidebar.stackSync.close': 'إغلاق',
  'sidebar.sessionPrStackUpstreamMergedHint': (v) =>
    `تم دمج PR المنبع #${v?.['number'] ?? ''} · ما زال يستهدف ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrStackTargetsOpenUpstream': (v) =>
    `يستهدف PR منبع مفتوح #${v?.['number'] ?? ''} (${v?.['base'] ?? ''})`,
  'sidebar.sessionPrStackNonDefaultBaseHint': (v) =>
    `يستهدف فرعًا غير الفرع الافتراضي ${v?.['base'] ?? ''}`,
  'sidebar.sessionPrRetarget': 'تغيير الأساس…',
  'sidebar.sessionPrRetargetFor': (v) =>
    `تغيير فرع الأساس لـ PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRetargetTitle': (v) =>
    `تغيير فرع الأساس لـ PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRetargetDesc':
    'غيّر فرع الأساس لطلب السحب هذا أو اطلب من الجلسة إعادة الأساس وتحديث الهدف.',
  'sidebar.sessionPrRetargetModeLabel': 'طريقة تغيير الأساس',
  'sidebar.sessionPrRetargetModeSync':
    'المزامنة وتغيير الأساس عبر الجلسة (موصى به)',
  'sidebar.sessionPrRetargetModeSyncDesc':
    'يطلب من الجلسة الحالية فحص git status وإعادة الأساس والتحقق ثم التأكيد قبل الدفع وتغيير هدف PR.',
  'sidebar.sessionPrRetargetModeDirect': 'تغيير فرع الأساس على GitHub فقط',
  'sidebar.sessionPrRetargetModeDirectDesc':
    'يحدّث فرع الهدف مباشرة على GitHub دون إعادة أساس الالتزامات المحلية. مناسب عند إتمام إعادة الأساس مسبقاً أو عند دمج المنبع بالتزام دمج عادي.',
  'sidebar.sessionPrRetargetDirectWarning':
    'يغيّر هذا الإجراء فرع الأساس على GitHub فقط ولا يعيد أساس الالتزامات المحلية. إذا دُمج المنبع عبر Squash أو Rebase فأعد الأساس محلياً أولاً أو استخدم مزامنة الجلسة.',
  'sidebar.sessionPrRetargetLoading': 'جارٍ تحميل فروع طلب السحب…',
  'sidebar.sessionPrRetargetLoadFailed': 'تعذر تحميل معلومات الفروع.',
  'sidebar.sessionPrRetargetTerminal': 'تم دمج طلب السحب هذا أو إغلاقه بالفعل.',
  'sidebar.sessionPrRetargetNoPermission':
    'لا يملك حساب GitHub الخاص بك صلاحية تعديل فرع الأساس لطلب السحب هذا.',
  'sidebar.sessionPrRetargetBranchLabel': 'فرع الأساس الجديد',
  'sidebar.sessionPrRetargetRecommendedTag': 'موصى به',
  'sidebar.sessionPrRetargetDefaultTag': 'افتراضي',
  'sidebar.sessionPrRetargetCustomToggle': 'إدخال اسم فرع آخر',
  'sidebar.sessionPrRetargetCustomPlaceholder': 'مثلاً main أو release/2.0',
  'sidebar.sessionPrRetargetInvalidBranch':
    'أدخل اسم فرع صالحاً يختلف عن الأساس والرأس الحاليين.',
  'sidebar.sessionPrRetargetTruncatedHint':
    'يُعرض أول 50 فرعاً في المستودع. أدخل اسم الفرع يدوياً إذا لم يكن مدرجاً.',
  'sidebar.sessionPrRetargetConfirmDirect': 'تغيير فرع الأساس',
  'sidebar.sessionPrRetargetSubmitting': 'جارٍ تحديث الأساس…',
  'sidebar.sessionPrRetargetSucceeded': (v) =>
    `تم تغيير فرع الأساس إلى ${v?.['branch'] ?? ''}.`,
  'sidebar.sessionPrRetargetFailed': 'فشل تغيير فرع الأساس.',
  'sidebar.sessionPrRetargetBaseMismatch':
    'تغيّر فرع الأساس على GitHub أثناء فتح هذا الحوار. أعد التحميل للتحقق من أحدث فرع أساس.',
  'sidebar.sessionPrRetargetSyncPromptPreview': 'تعليمة المزامنة التي ستُرسل',
  'sidebar.sessionPrRetargetSyncSend': 'إرسال تعليمة المزامنة',
  'sidebar.sessionPrRetargetSyncSending': 'جارٍ الإرسال…',
  'sidebar.sessionPrRetargetSyncSent':
    'تم إرسال تعليمة المزامنة إلى هذه الجلسة.',
  'sidebar.sessionPrRetargetSyncFailed': 'فشل إرسال تعليمة المزامنة.',
  'sidebar.sessionPrRetargetSyncUnavailable':
    'تعديل فرع الأساس مباشرة على GitHub غير متاح على هذا الخادم؛ استخدم مزامنة الجلسة بدلاً من ذلك.',
  'sidebar.sessionPrRetargetSyncTargetMissing':
    'تعذّر تحديد الفرع المستهدف لطلب السحب السابق. أغلق مربع الحوار وتحقّق من تبعيات طلب السحب قبل المزامنة.',
  'sidebar.sessionPrRetargetSyncNotNeeded': (v) =>
    `لم يعد طلب السحب هذا يستهدف فرع المنبع (فرع الأساس الحالي: ${v?.['base'] ?? ''}). لا حاجة إلى المزامنة.`,
  'sidebar.sessionPrMergeOpenUpstreamWarn': (v) =>
    `يستهدف طلب السحب هذا ${v?.['base'] ?? ''} (PR منبع مفتوح #${v?.['number'] ?? ''}) وليس الفرع الافتراضي. ستُدمج التغييرات في فرع الميزة هذا.`,
  'sidebar.sessionPrMergeUpstreamMergedWarn': (v) =>
    `تم دمج PR المنبع #${v?.['number'] ?? ''} بالفعل بينما ما زال هذا الطلب يستهدف ${v?.['base'] ?? ''}. غيّر الأساس أو زامن قبل الدمج.`,
  'sidebar.sessionPrMergeNonDefaultBaseWarn': (v) =>
    `يستهدف طلب السحب هذا ${v?.['base'] ?? ''} وليس الفرع الافتراضي. غيّر الأساس قبل الدمج إن لم يكن ذلك مقصودًا.`,
  'sidebar.sessionPrMergeDownstreamHint': (v) =>
    `طلبات سحب مصب ما زالت تستهدف هذا الفرع: ${v?.['prs'] ?? ''}. راجعها وغيّر أساسها عند الجاهزية.`,
  'prDecision.actions.changeBase': 'تغيير الأساس…',
  'prDecision.actions.baseUpdated': (v) =>
    `تم تغيير فرع الأساس إلى ${v?.['branch'] ?? ''}.`,
};
