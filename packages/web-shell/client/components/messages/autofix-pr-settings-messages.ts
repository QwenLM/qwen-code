/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n';

export interface AutofixPrSettingsMessages {
  title: string;
  subtitle: string;
  workspaceReadOnlyNotice: string;
  switchToUserScope: string;
  badgeRequiresRestart: string;
  badgeHotReload: string;
  badgeUnsaved: string;
  sectionOrchestration: string;
  sectionModelRouting: string;
  sectionRoundPolicy: string;
  centralDriverLabel: string;
  centralDriverDescription: string;
  maxConcurrentRoundsLabel: string;
  maxConcurrentRoundsDescription: string;
  onMergedLabel: string;
  onMergedDescription: string;
  onMergedNotifyOnly: string;
  onMergedSafeCloseout: string;
  deleteMergedBranchLabel: string;
  deleteMergedBranchDescription: string;
  deleteMergedBranchDisabledHint: string;
  repairGroupTitle: string;
  repairPrimaryModelLabel: string;
  repairPrimaryModelDescription: string;
  repairFallbacksLabel: string;
  repairFallbacksDescription: string;
  repairEscalationModelLabel: string;
  repairEscalationModelDescription: string;
  repairEscalateFailuresLabel: string;
  repairEscalateFailuresDescription: string;
  auditGroupTitle: string;
  auditEnabledLabel: string;
  auditEnabledDescription: string;
  auditPrimaryModelLabel: string;
  auditPrimaryModelDescription: string;
  auditFallbacksLabel: string;
  auditFallbacksDescription: string;
  auditReasoningEffortLabel: string;
  auditReasoningEffortDescription: string;
  auditAdversarialLabel: string;
  auditAdversarialDescription: string;
  effortDefault: string;
  effortNone: string;
  effortLow: string;
  effortMedium: string;
  effortHigh: string;
  effortMax: string;
  effortXhigh: string;
  modelIdPlaceholder: string;
  fallbackInputPlaceholder: string;
  fallbackAddButton: string;
  fallbackEmpty: string;
  fallbackLimitHint: (count: number, max: number) => string;
  fallbackMoveUpAria: (modelId: string) => string;
  fallbackMoveDownAria: (modelId: string) => string;
  fallbackRemoveAria: (modelId: string) => string;
  fallbackTruncatedNotice: (max: number) => string;
  fallbackInvalidNotice: string;
  defaultInstructionsLabel: string;
  defaultInstructionsDescription: string;
  defaultInstructionsPlaceholder: string;
  fillTriplePresetButton: string;
  triplePresetInstructions: string;
  charCount: (count: number, max: number) => string;
  auditOnStartLabel: string;
  auditOnStartDescription: string;
  maxPushesLabel: string;
  maxPushesDescription: string;
  autoCompressBeforeRoundLabel: string;
  autoCompressBeforeRoundDescription: string;
  autoCompressRatioLabel: string;
  autoCompressRatioDescription: string;
  saveButton: string;
  savingButton: string;
  discardButton: string;
  savedHotReload: string;
  savedRestartRequired: string;
  saveErrorPrefix: string;
  validationErrors: {
    maxConcurrentRoundsRange: string;
    escalateFailuresRange: string;
    maxPushesRange: string;
    autoCompressRatioRange: string;
    modelIdInvalid: string;
    fallbacksTooMany: string;
    instructionsTooLong: string;
    instructionsInvalid: string;
  };
}

const EN_MESSAGES: AutofixPrSettingsMessages = {
  title: 'PR Autofix Automation',
  subtitle:
    'Configure daemon PR orchestration, model routing, and per-round repair guardrails.',
  workspaceReadOnlyNotice:
    'PR automation is an operator-level setting. Switch to User settings to edit.',
  switchToUserScope: 'Switch to User settings',
  badgeRequiresRestart: 'Requires Daemon restart',
  badgeHotReload: 'Hot-reloaded (no restart)',
  badgeUnsaved: 'Unsaved changes',
  sectionOrchestration: 'Orchestration & Post-Merge Closeout',
  sectionModelRouting: 'Model Routing (Repair & Audit)',
  sectionRoundPolicy: 'Per-Round Defaults & Pre-Compression',
  centralDriverLabel: 'Central Autofix Driver',
  centralDriverDescription:
    'Route PR watch events through the daemon central scheduler with global concurrency gating.',
  maxConcurrentRoundsLabel: 'Max Concurrent Rounds',
  maxConcurrentRoundsDescription:
    'Global ceiling on simultaneous PR autofix rounds across workspaces (1–16).',
  onMergedLabel: 'Post-Merge Action',
  onMergedDescription:
    'Action performed after a watched PR is detected as merged.',
  onMergedNotifyOnly: 'Notify only',
  onMergedSafeCloseout: 'Safe closeout (archive & clean worktree)',
  deleteMergedBranchLabel: 'Delete Merged Local Branch',
  deleteMergedBranchDescription:
    'Delete the local PR branch after safe closeout verifies no unmerged commits remain.',
  deleteMergedBranchDisabledHint:
    'Available only when Post-Merge Action is set to Safe closeout.',
  repairGroupTitle: 'PR Repair Routing (serve.autofixPr.repair)',
  repairPrimaryModelLabel: 'Primary Repair Model',
  repairPrimaryModelDescription:
    'Optional model(provider) used for automated PR repair rounds. Leave blank to inherit the session model.',
  repairFallbacksLabel: 'Repair Failover Models',
  repairFallbacksDescription:
    'Ordered fallback pool for rate limits or channel outages (comma-separated supported, up to 8).',
  repairEscalationModelLabel: 'Escalation Model',
  repairEscalationModelDescription:
    'Stronger model(provider) to switch to after consecutive failed repair rounds.',
  repairEscalateFailuresLabel: 'Escalate After Consecutive Failures',
  repairEscalateFailuresDescription:
    'Number of consecutive failed repair rounds before switching to the escalation model (1–10).',
  auditGroupTitle: 'Post-Fix Audit Routing (serve.autofixPr.audit)',
  auditEnabledLabel: 'Enable Strict Read-Only Audit',
  auditEnabledDescription:
    'Run an independent read-only audit after repair rounds before stopping.',
  auditPrimaryModelLabel: 'Audit Primary Model',
  auditPrimaryModelDescription:
    'Optional model(provider) for read-only audit sessions. Leave blank to inherit workspace default.',
  auditFallbacksLabel: 'Audit Failover Models',
  auditFallbacksDescription:
    'Ordered fallback list for audit quota/rate-limit recovery (up to 8).',
  auditReasoningEffortLabel: 'Audit Reasoning Effort',
  auditReasoningEffortDescription:
    'Reasoning tier requested for read-only audit passes.',
  auditAdversarialLabel: 'Adversarial Red-Team Pass',
  auditAdversarialDescription:
    'Run Stage 2 adversarial review after open-ended passes are clean.',
  effortDefault: 'Default',
  effortNone: 'None',
  effortLow: 'Low',
  effortMedium: 'Medium',
  effortHigh: 'High',
  effortMax: 'Max',
  effortXhigh: 'Extra high',
  modelIdPlaceholder: 'model(provider), e.g. deepseek-v4.1-flash(idealab)',
  fallbackInputPlaceholder: 'Add model(provider), comma-separated…',
  fallbackAddButton: 'Add',
  fallbackEmpty: 'No fallback models configured.',
  fallbackLimitHint: (count, max) => `${count} / ${max}`,
  fallbackMoveUpAria: (modelId) => `Move ${modelId} up`,
  fallbackMoveDownAria: (modelId) => `Move ${modelId} down`,
  fallbackRemoveAria: (modelId) => `Remove ${modelId}`,
  fallbackTruncatedNotice: (max) =>
    `List is limited to ${max} models; extra entries were skipped.`,
  fallbackInvalidNotice:
    'Skipped empty entries, control characters, or IDs over 256 characters.',
  defaultInstructionsLabel: 'Default Round Instructions',
  defaultInstructionsDescription:
    'Default checklist injected when starting an /autofix-pr loop without explicit instructions.',
  defaultInstructionsPlaceholder:
    'Describe how automated PR maintenance rounds should handle comments, CI, conflicts, and verification…',
  fillTriplePresetButton: 'Fill 3-step preset',
  triplePresetInstructions:
    '1. Handle all unresolved review comments, CI failures, and merge conflicts.\n' +
    '2. Run multiple open-ended and adversarial self-audit rounds until two consecutive passes find no new issues.\n' +
    '3. Verify end-to-end in a real local environment (beyond mocks) before pushing.',
  charCount: (count, max) => `${count} / ${max}`,
  auditOnStartLabel: 'Proactive First-Round Audit',
  auditOnStartDescription:
    'Trigger a proactive self-audit on start even when no external CI or review blockers exist.',
  maxPushesLabel: 'Max Auto Pushes',
  maxPushesDescription:
    'Maximum pushes allowed per /autofix-pr watch loop (1–100).',
  autoCompressBeforeRoundLabel: 'Auto-Compress Before Round',
  autoCompressBeforeRoundDescription:
    'Automatically compact idle sessions before dispatching a new repair round once context usage reaches the threshold below.',
  autoCompressRatioLabel: 'Auto-Compress Context Threshold',
  autoCompressRatioDescription:
    'Context usage ratio triggering pre-round compression (0.20–0.95).',
  saveButton: 'Save changes',
  savingButton: 'Saving…',
  discardButton: 'Discard',
  savedHotReload: 'Saved and applied immediately.',
  savedRestartRequired:
    'Saved. Restart the daemon for orchestration and model-routing changes to take effect.',
  saveErrorPrefix: 'Failed to save PR automation settings:',
  validationErrors: {
    maxConcurrentRoundsRange: 'Must be an integer between 1 and 16.',
    escalateFailuresRange: 'Must be an integer between 1 and 10.',
    maxPushesRange: 'Must be an integer between 1 and 100.',
    autoCompressRatioRange: 'Must be a number between 0.20 and 0.95.',
    modelIdInvalid:
      'Must be at most 256 characters with no control characters.',
    fallbacksTooMany: 'At most 8 fallback models are allowed.',
    instructionsTooLong: 'Must be at most 2000 characters.',
    instructionsInvalid: 'Must not contain control characters.',
  },
};
const JA_MESSAGES: AutofixPrSettingsMessages = {
  title: 'PR 自動修正の自動化',
  subtitle:
    'デーモンの PR オーケストレーション、モデルルーティング、ラウンドごとの修復ガードレールを設定します。',
  workspaceReadOnlyNotice:
    'PR 自動化はオペレーターレベルの設定です。編集するにはユーザー設定に切り替えてください。',
  switchToUserScope: 'ユーザー設定に切り替え',
  badgeRequiresRestart: 'Daemon の再起動が必要です',
  badgeHotReload: 'ホットリロード済み (再起動なし)',
  badgeUnsaved: '未保存の変更',
  sectionOrchestration: 'オーケストレーションとマージ後の完了処理',
  sectionModelRouting: 'モデルルーティング (修復と監査)',
  sectionRoundPolicy: 'ラウンドごとのデフォルトと事前圧縮',
  centralDriverLabel: '中央自動修正ドライバー',
  centralDriverDescription:
    'PR ウォッチイベントをデーモンの中央スケジューラ経由でルーティングし、グローバルな同時実行制限を適用します。',
  maxConcurrentRoundsLabel: '最大同時ラウンド数',
  maxConcurrentRoundsDescription:
    'ワークスペース全体で同時に実行できるPR自動修正ラウンド数の上限（1–16）。',
  onMergedLabel: 'マージ後のアクション',
  onMergedDescription:
    '監視中の PR がマージされたと検出された後に実行されるアクション。',
  onMergedNotifyOnly: '通知のみ',
  onMergedSafeCloseout:
    '安全な終了処理 (アーカイブとワークツリーのクリーンアップ)',
  deleteMergedBranchLabel: 'マージ済みのローカルブランチを削除',
  deleteMergedBranchDescription:
    '安全なクローズアウトで未マージのコミットが残っていないことを確認した後、ローカルの PR ブランチを削除します。',
  deleteMergedBranchDisabledHint:
    'マージ後のアクションが「安全なクローズアウト」に設定されている場合のみ利用できます。',
  repairGroupTitle: 'PR 修復ルーティング (serve.autofixPr.repair)',
  repairPrimaryModelLabel: 'プライマリ修復モデル',
  repairPrimaryModelDescription:
    'PR の自動修復ラウンドで使用する model(provider)（任意）。空欄の場合はセッションのモデルを継承します。',
  repairFallbacksLabel: 'フェイルオーバーモデルを修復',
  repairFallbacksDescription:
    'レート制限やチャネル障害に備えた順序付きフォールバックプール（カンマ区切り対応、最大 8 件）。',
  repairEscalationModelLabel: 'エスカレーションモデル',
  repairEscalationModelDescription:
    '修復ラウンドが連続して失敗した後に切り替える、より強力なモデル(プロバイダー)。',
  repairEscalateFailuresLabel: '連続失敗後のエスカレーション',
  repairEscalateFailuresDescription:
    'エスカレーションモデルに切り替えるまでの修復失敗の連続回数 (1–10)。',
  auditGroupTitle: '修正後監査のルーティング (serve.autofixPr.audit)',
  auditEnabledLabel: '厳格な読み取り専用監査を有効化',
  auditEnabledDescription:
    '停止する前に、修正ラウンドの後に独立した読み取り専用監査を実行する',
  auditPrimaryModelLabel: '監査プライマリモデル',
  auditPrimaryModelDescription:
    '読み取り専用の監査セッションで使用する model(provider)（任意）。空欄の場合はワークスペースの既定値を継承します。',
  auditFallbacksLabel: '監査フェイルオーバーモデル',
  auditFallbacksDescription:
    '監査のクォータ／レート制限から復旧するための順序付きフォールバックリスト（最大 8 件）。',
  auditReasoningEffortLabel: '監査の推論強度',
  auditReasoningEffortDescription:
    '読み取り専用の監査パスで要求される推論ティア。',
  auditAdversarialLabel: '敵対的レッドチーム検査',
  auditAdversarialDescription:
    'オープンエンドのパスで問題がなくなったら、ステージ 2 の敵対的レビューを実行する',
  effortDefault: 'デフォルト',
  effortNone: 'なし',
  effortLow: '低',
  effortMedium: '中',
  effortHigh: '高',
  effortMax: '最大',
  effortXhigh: '非常に高い',
  modelIdPlaceholder: 'モデル(プロバイダー)、例: deepseek-v4.1-flash(idealab)',
  fallbackInputPlaceholder: 'モデル(プロバイダー)を追加、カンマ区切り…',
  fallbackAddButton: '追加',
  fallbackEmpty: 'フォールバックモデルは設定されていません。',
  fallbackLimitHint: (count, max) => `${count} / ${max}`,
  fallbackMoveUpAria: (modelId) => `移動 ${modelId} 稼働中`,
  fallbackMoveDownAria: (modelId) => `移動 ${modelId} を下へ移動`,
  fallbackRemoveAria: (modelId) => `削除 ${modelId}`,
  fallbackTruncatedNotice: (max) =>
    `リストの上限: ${max} 件のモデル。余分なエントリはスキップされました。`,
  fallbackInvalidNotice:
    '空のエントリ、制御文字、または 256 文字を超える ID をスキップしました。',
  defaultInstructionsLabel: 'デフォルトのラウンド指示',
  defaultInstructionsDescription:
    '明示的な指示なしで /autofix-pr ループを開始する際に挿入されるデフォルトのチェックリスト。',
  defaultInstructionsPlaceholder:
    '自動 PR メンテナンスの各ラウンドでコメント、CI、コンフリクト、検証をどのように処理するかを記述…',
  fillTriplePresetButton: '3 ステップのプリセットを入力',
  triplePresetInstructions:
    '1. 未解決のレビューコメント、CI の失敗、マージ競合をすべて解決してください。\n' +
    '2. 2 回連続で新しい問題が見つからなくなるまで、オープンエンドかつ敵対的な自己監査を複数ラウンド実行してください。\n' +
    '3. プッシュ前に、実際のローカル環境で (モックだけでなく) エンドツーエンドで検証してください。',
  charCount: (count, max) => `${count} / ${max}`,
  auditOnStartLabel: 'プロアクティブな初回監査',
  auditOnStartDescription:
    '外部の CI やレビューのブロッカーがない場合でも、開始時にプロアクティブな自己監査を実行します。',
  maxPushesLabel: '自動プッシュの最大数',
  maxPushesDescription:
    '/autofix-pr の監視ループごとに許可される最大プッシュ数 (1–100)。',
  autoCompressBeforeRoundLabel: 'ラウンド前に自動圧縮',
  autoCompressBeforeRoundDescription:
    'コンテキスト使用量が下記のしきい値に達したら、新しい修復ラウンドを開始する前にアイドル状態のセッションを自動で圧縮します。',
  autoCompressRatioLabel: '自動圧縮のコンテキストしきい値',
  autoCompressRatioDescription:
    'ラウンド前の圧縮をトリガーするコンテキスト使用率（0.20–0.95）。',
  saveButton: '変更を保存',
  savingButton: '保存中…',
  discardButton: '破棄',
  savedHotReload: '保存され、すぐに適用されました。',
  savedRestartRequired:
    '保存しました。オーケストレーションとモデルルーティングの変更を反映するには、デーモンを再起動してください。',
  saveErrorPrefix: 'PR 自動化設定を保存できませんでした:',
  validationErrors: {
    maxConcurrentRoundsRange: '1 から 16 までの整数である必要があります。',
    escalateFailuresRange: '1 から 10 までの整数である必要があります。',
    maxPushesRange: '1 から 100 までの整数である必要があります。',
    autoCompressRatioRange: '0.20 から 0.95 までの数値である必要があります。',
    modelIdInvalid: '256文字以内で、制御文字を含めないでください。',
    fallbacksTooMany: 'フォールバックモデルは最大 8 個までです。',
    instructionsTooLong: '2000文字以内で入力してください。',
    instructionsInvalid: '制御文字を含めることはできません。',
  },
};

const ZH_CN_MESSAGES: AutofixPrSettingsMessages = {
  title: 'PR 自动修复与流水线配置',
  subtitle: '配置 Daemon 侧 PR 自动调度、修复/审计模型路由及轮次默认守卫。',
  workspaceReadOnlyNotice:
    'PR 自动化为操作员级配置，请切换到用户设置（User）修改。',
  switchToUserScope: '切换到用户设置',
  badgeRequiresRestart: '需重启 Daemon 生效',
  badgeHotReload: '热生效，无需重启',
  badgeUnsaved: '有未保存修改',
  sectionOrchestration: '调度与合后收尾（serve.autofixPr）',
  sectionModelRouting: '模型路由（修复与严审）',
  sectionRoundPolicy: '轮次默认策略与自动预压缩（autofixPr）',
  centralDriverLabel: '启用中央自动调度（centralDriver）',
  centralDriverDescription:
    '由 Daemon 中央调度器统一派发 PR 监视事件并受全局并发闸门控制。',
  maxConcurrentRoundsLabel: '最大并发修复轮次',
  maxConcurrentRoundsDescription:
    '跨工作区同时进行的 PR 自动修复轮次上限（1–16）。',
  onMergedLabel: 'PR 合入后动作',
  onMergedDescription: '检测到监视中的 PR 已合入后执行的自动收尾动作。',
  onMergedNotifyOnly: '仅通知（notify_only）',
  onMergedSafeCloseout: '安全收尾：归档会话并清理 worktree（safe_closeout）',
  deleteMergedBranchLabel: '安全收尾时删除已合入本地分支',
  deleteMergedBranchDescription: '在确认无未合入提交后自动删除本地 PR 分支。',
  deleteMergedBranchDisabledHint:
    '仅当「PR 合入后动作」为安全收尾（safe_closeout）时可开启。',
  repairGroupTitle: 'PR 修复模型路由（serve.autofixPr.repair）',
  repairPrimaryModelLabel: 'PR 修复主模型',
  repairPrimaryModelDescription:
    '自动化 PR 修复轮次优先使用的 model(provider)；留空则沿用会话当前模型。',
  repairFallbacksLabel: '多渠道故障转移列表',
  repairFallbacksDescription:
    '限流或渠道故障时按顺序自动切换（支持逗号分隔批量添加，最多 8 项）。',
  repairEscalationModelLabel: '连续失败自动升档模型',
  repairEscalationModelDescription:
    '连续多轮修复未收敛时自动切换的强模型 model(provider)。',
  repairEscalateFailuresLabel: '连续失败升档阈值',
  repairEscalateFailuresDescription:
    '连续失败达到此次数后自动切到升档模型（1–10）。',
  auditGroupTitle: '修复后只读严审（serve.autofixPr.audit）',
  auditEnabledLabel: '启用修复后只读严审',
  auditEnabledDescription: '修复轮次完成后自动启动独立只读审计会话核查改动。',
  auditPrimaryModelLabel: '审计主模型',
  auditPrimaryModelDescription:
    '只读审计会话优先使用的 model(provider)；留空则继承工作区默认模型。',
  auditFallbacksLabel: '审计回退模型列表',
  auditFallbacksDescription: '审计模型遇限流/配额耗尽时按序回退（最多 8 项）。',
  auditReasoningEffortLabel: '审计推理强度',
  auditReasoningEffortDescription: '只读审计轮次请求的推理深度档位。',
  auditAdversarialLabel: '启用对抗式红队复审',
  auditAdversarialDescription: '无方向审计通过后追加一轮对抗式漏洞与回归检查。',
  effortDefault: '默认（default）',
  effortNone: '关闭（none）',
  effortLow: '低（low）',
  effortMedium: '中（medium）',
  effortHigh: '高（high）',
  effortMax: '最高（max）',
  effortXhigh: '极高（xhigh）',
  modelIdPlaceholder: '输入 model(provider)，例如 deepseek-v4.1-flash(idealab)',
  fallbackInputPlaceholder: '输入 model(provider)，支持逗号分隔…',
  fallbackAddButton: '添加',
  fallbackEmpty: '尚未配置回退模型。',
  fallbackLimitHint: (count, max) => `${count} / ${max}`,
  fallbackMoveUpAria: (modelId) => `上移 ${modelId}`,
  fallbackMoveDownAria: (modelId) => `下移 ${modelId}`,
  fallbackRemoveAria: (modelId) => `移除 ${modelId}`,
  fallbackTruncatedNotice: (max) =>
    `最多允许配置 ${max} 个回退模型，超出项已忽略。`,
  fallbackInvalidNotice: '已忽略空条目、含控制字符或超过 256 字符的模型标识。',
  defaultInstructionsLabel: '默认轮次修复指令',
  defaultInstructionsDescription:
    '启动 /autofix-pr 未显式提供指令时默认注入的处理规范。',
  defaultInstructionsPlaceholder:
    '填写每轮 PR 自动修复需遵循的评论、CI、冲突处理与验证步骤…',
  fillTriplePresetButton: '填入三段式预设',
  triplePresetInstructions:
    '1. 处理当前 PR 的所有未解决评审评论、CI 报错与合并冲突；\n' +
    '2. 对当前 PR 做多轮无方向自审和对抗审计，直至连续两轮无新问题；\n' +
    '3. 在本地构造真实环境（非纯 mock）验证通过后再推送。',
  charCount: (count, max) => `${count} / ${max}`,
  auditOnStartLabel: '启动监视时主动审计（auditOnStart）',
  auditOnStartDescription:
    '即使暂无外部 CI 报错或评审评论，也在首轮主动触发一次自审。',
  maxPushesLabel: '最大自动推送次数',
  maxPushesDescription: '单次 /autofix-pr 监视允许的自动推送上限（1–100）。',
  autoCompressBeforeRoundLabel: '轮次边界自动预压缩',
  autoCompressBeforeRoundDescription:
    '新一轮 PR 修复派发前，若会话空闲且上下文占比达到下方阈值，自动先触发一次压缩。',
  autoCompressRatioLabel: '自动预压缩上下文阈值',
  autoCompressRatioDescription:
    '触发轮次前预压缩的上下文占比阈值（0.20–0.95）。',
  saveButton: '保存配置',
  savingButton: '保存中…',
  discardButton: '放弃修改',
  savedHotReload: '已保存并即时热生效。',
  savedRestartRequired: '已保存。调度与模型路由改动需重启 Daemon 后生效。',
  saveErrorPrefix: '保存 PR 自动化配置失败：',
  validationErrors: {
    maxConcurrentRoundsRange: '请输入 1 到 16 之间的整数。',
    escalateFailuresRange: '请输入 1 到 10 之间的整数。',
    maxPushesRange: '请输入 1 到 100 之间的整数。',
    autoCompressRatioRange: '请输入 0.20 到 0.95 之间的数值。',
    modelIdInvalid: '长度不能超过 256 个字符且不能包含控制字符。',
    fallbacksTooMany: '回退模型列表最多 8 项。',
    instructionsTooLong: '默认指令不能超过 2000 个字符。',
    instructionsInvalid: '不能包含非法控制字符。',
  },
};

const ZH_TW_MESSAGES: AutofixPrSettingsMessages = {
  ...ZH_CN_MESSAGES,
  title: 'PR 自動修復與流水線設定',
  subtitle: '設定 Daemon 端 PR 自動排程、修復/審計模型路由與輪次預設守衛。',
  workspaceReadOnlyNotice:
    'PR 自動化為操作員層級設定，請切換至使用者設定（User）修改。',
  switchToUserScope: '切換至使用者設定',
  badgeRequiresRestart: '需重啟 Daemon 生效',
  badgeHotReload: '即時生效，無需重啟',
  badgeUnsaved: '有未儲存變更',
  sectionOrchestration: '排程與合入收尾（serve.autofixPr）',
  sectionModelRouting: '模型路由（修復與嚴審）',
  sectionRoundPolicy: '輪次預設策略與自動預壓縮（autofixPr）',
  centralDriverLabel: '啟用中央自動排程（centralDriver）',
  centralDriverDescription:
    '由 Daemon 中央排程器統一派發 PR 監視事件並受全域併發閘門控制。',
  maxConcurrentRoundsLabel: '最大併發修復輪次',
  maxConcurrentRoundsDescription:
    '跨工作區同時執行的 PR 自動修復輪次上限（1–16）。',
  onMergedLabel: 'PR 合入後動作',
  onMergedDescription: '偵測到監視中的 PR 已合入後執行的收尾動作。',
  onMergedNotifyOnly: '僅通知（notify_only）',
  onMergedSafeCloseout: '安全收尾：封存會話並清理 worktree（safe_closeout）',
  deleteMergedBranchLabel: '安全收尾時刪除已合入本地分支',
  deleteMergedBranchDescription: '確認無未合入提交後自動刪除本地 PR 分支。',
  deleteMergedBranchDisabledHint:
    '僅當「PR 合入後動作」為安全收尾（safe_closeout）時可開啟。',
  repairGroupTitle: 'PR 修復模型路由（serve.autofixPr.repair）',
  repairPrimaryModelLabel: 'PR 修復主模型',
  repairPrimaryModelDescription:
    '自動 PR 修復輪次優先使用的 model(provider)；留空則沿用會話目前模型。',
  repairFallbacksLabel: '多通道容錯轉移清單',
  repairFallbacksDescription:
    '限流或通道故障時依序自動切換（支援逗號分隔批次新增，最多 8 項）。',
  repairEscalationModelLabel: '連續失敗自動升檔模型',
  repairEscalationModelDescription:
    '連續多輪修復未收斂時自動切換的強模型 model(provider)。',
  repairEscalateFailuresLabel: '連續失敗升檔門檻',
  repairEscalateFailuresDescription:
    '連續失敗達到此次數後自動切換至升檔模型（1–10）。',
  auditGroupTitle: '修復後唯讀嚴審（serve.autofixPr.audit）',
  auditEnabledLabel: '啟用修復後唯讀嚴審',
  auditEnabledDescription: '修復輪次完成後自動啟動獨立唯讀審計會話核查變更。',
  auditPrimaryModelLabel: '審計主模型',
  auditPrimaryModelDescription:
    '唯讀審計會話優先使用的 model(provider)；留空則繼承工作區預設模型。',
  auditFallbacksLabel: '審計回退模型清單',
  auditFallbacksDescription: '審計模型遇限流/配額耗盡時依序回退（最多 8 項）。',
  auditReasoningEffortLabel: '審計推理強度',
  auditReasoningEffortDescription: '唯讀審計輪次請求的推理深度檔位。',
  auditAdversarialLabel: '啟用對抗式紅隊複審',
  auditAdversarialDescription: '無方向審計通過後追加一輪對抗式漏洞與回歸檢查。',
  effortDefault: '預設（default）',
  effortNone: '關閉（none）',
  effortMax: '最高（max）',
  modelIdPlaceholder: '輸入 model(provider)，例如 deepseek-v4.1-flash(idealab)',
  fallbackInputPlaceholder: '輸入 model(provider)，支援逗號分隔…',
  fallbackAddButton: '新增',
  fallbackEmpty: '尚未設定回退模型。',
  fallbackTruncatedNotice: (max) =>
    `最多允許設定 ${max} 個回退模型，超出項已忽略。`,
  fallbackInvalidNotice:
    '已忽略空項目、含控制字元或超過 256 字元的模型識別碼。',
  defaultInstructionsLabel: '預設輪次修復指令',
  defaultInstructionsDescription:
    '啟動 /autofix-pr 未明示指令時預設注入的處理規範。',
  defaultInstructionsPlaceholder:
    '填寫每輪 PR 自動修復需遵循的評論、CI、衝突處理與驗證步驟…',
  fillTriplePresetButton: '填入三段式預設',
  triplePresetInstructions:
    '1. 處理目前 PR 的所有未解決評審評論、CI 報錯與合併衝突；\n' +
    '2. 對目前 PR 執行多輪無方向自審與對抗審計，直至連續兩輪無新問題；\n' +
    '3. 在本地建構真實環境（非純 mock）驗證通過後再推送。',
  auditOnStartLabel: '啟動監視時主動審計（auditOnStart）',
  auditOnStartDescription:
    '即使暫無外部 CI 報錯或評審評論，也在首輪主動觸發一次自審。',
  maxPushesLabel: '最大自動推送次數',
  maxPushesDescription: '單次 /autofix-pr 監視允許的自動推送上限（1–100）。',
  autoCompressBeforeRoundLabel: '輪次邊界自動預壓縮',
  autoCompressBeforeRoundDescription:
    '新一輪 PR 修復派發前，若會話閒置且上下文占比達到下方門檻，自動先觸發一次壓縮。',
  autoCompressRatioLabel: '自動預壓縮上下文門檻',
  autoCompressRatioDescription:
    '觸發輪次前預壓縮的上下文占比門檻（0.20–0.95）。',
  saveButton: '儲存設定',
  savingButton: '儲存中…',
  discardButton: '捨棄變更',
  savedHotReload: '已儲存並即時生效。',
  savedRestartRequired: '已儲存。排程與模型路由變更需重啟 Daemon 後生效。',
  saveErrorPrefix: '儲存 PR 自動化設定失敗：',
  validationErrors: {
    maxConcurrentRoundsRange: '請輸入 1 到 16 之間的整數。',
    escalateFailuresRange: '請輸入 1 到 10 之間的整數。',
    maxPushesRange: '請輸入 1 到 100 之間的整數。',
    autoCompressRatioRange: '請輸入 0.20 到 0.95 之間的數值。',
    modelIdInvalid: '長度不可超過 256 個字元且不可包含控制字元。',
    fallbacksTooMany: '回退模型清單最多 8 項。',
    instructionsTooLong: '預設指令不可超過 2000 個字元。',
    instructionsInvalid: '不可包含非法控制字元。',
  },
};

const RU_MESSAGES: AutofixPrSettingsMessages = {
  ...EN_MESSAGES,
  title: 'Автоматизация PR Autofix',
  subtitle:
    'Настройка оркестрации PR в демоне, маршрутизации моделей и правил раундов.',
  workspaceReadOnlyNotice:
    'Автоматизация PR — настройка уровня оператора. Переключитесь на пользовательские настройки (User) для редактирования.',
  switchToUserScope: 'Перейти к настройкам User',
  badgeRequiresRestart: 'Требуется перезапуск Daemon',
  badgeHotReload: 'Применяется сразу',
  badgeUnsaved: 'Несохранённые изменения',
  sectionOrchestration: 'Оркестрация и завершение после слияния',
  sectionModelRouting: 'Маршрутизация моделей (ремонт и аудит)',
  sectionRoundPolicy: 'Параметры раунда и авто-сжатие',
  fillTriplePresetButton: 'Заполнить 3-шаговый шаблон',
  saveButton: 'Сохранить',
  savingButton: 'Сохранение…',
  discardButton: 'Сбросить',
  savedHotReload: 'Сохранено и применено немедленно.',
  savedRestartRequired:
    'Сохранено. Перезапустите демон для применения изменений оркестрации и маршрутизации.',
  // Field-level tier is complete: the settings list already ships Russian
  // labels for these keys, so a Russian header over English controls would
  // read as a half-translated surface.
  centralDriverLabel: 'Центральный драйвер Autofix',
  centralDriverDescription:
    'Направлять события наблюдения PR через центральный планировщик демона с общим ограничением параллельности.',
  maxConcurrentRoundsLabel: 'Максимум параллельных раундов',
  maxConcurrentRoundsDescription:
    'Общий предел одновременных раундов autofix PR по всем рабочим областям (1–16).',
  onMergedLabel: 'Действие после слияния',
  onMergedDescription: 'Действие после обнаружения, что отслеживаемый PR слит.',
  onMergedNotifyOnly: 'Только уведомить',
  onMergedSafeCloseout:
    'Безопасное завершение (архивировать и очистить worktree)',
  deleteMergedBranchLabel: 'Удалить слитую локальную ветку',
  deleteMergedBranchDescription:
    'Удалить локальную ветку PR после того, как безопасное завершение подтвердит отсутствие неслитых коммитов.',
  deleteMergedBranchDisabledHint:
    'Доступно только если «Действие после слияния» — безопасное завершение.',
  repairGroupTitle: 'Маршрутизация ремонта PR (serve.autofixPr.repair)',
  repairPrimaryModelLabel: 'Основная модель ремонта',
  repairPrimaryModelDescription:
    'Необязательная model(provider) для автоматических раундов ремонта PR. Оставьте пустым, чтобы наследовать модель сессии.',
  repairFallbacksLabel: 'Резервные модели ремонта',
  repairFallbacksDescription:
    'Упорядоченный резервный пул при лимитах запросов или сбоях канала (поддерживается ввод через запятую, до 8).',
  repairEscalationModelLabel: 'Модель эскалации',
  repairEscalationModelDescription:
    'Более сильная model(provider), на которую переключаются после подряд идущих неудачных раундов ремонта.',
  repairEscalateFailuresLabel: 'Эскалация после подряд неудач',
  repairEscalateFailuresDescription:
    'Число подряд неудачных раундов ремонта до переключения на модель эскалации (1–10).',
  auditGroupTitle: 'Маршрутизация аудита после ремонта (serve.autofixPr.audit)',
  auditEnabledLabel: 'Включить строгий аудит только для чтения',
  auditEnabledDescription:
    'Запускать независимый аудит только для чтения после раундов ремонта перед остановкой.',
  auditPrimaryModelLabel: 'Основная модель аудита',
  auditPrimaryModelDescription:
    'Необязательная model(provider) для сессий аудита только для чтения. Оставьте пустым, чтобы наследовать модель рабочей области.',
  auditFallbacksLabel: 'Резервные модели аудита',
  auditFallbacksDescription:
    'Упорядоченный резервный список для восстановления при квотах/лимитах аудита (до 8).',
  auditReasoningEffortLabel: 'Усилия рассуждения аудита',
  auditReasoningEffortDescription:
    'Уровень рассуждения, запрашиваемый для проходов аудита только для чтения.',
  auditAdversarialLabel: 'Состязательный проход red-team',
  auditAdversarialDescription:
    'Запускать состязательную проверку этапа 2 после чистых открытых проходов.',
  effortDefault: 'По умолчанию',
  effortNone: 'Нет',
  effortLow: 'Низкий',
  effortMedium: 'Средний',
  effortHigh: 'Высокий',
  effortMax: 'Максимальный',
  effortXhigh: 'Очень высокий',
  modelIdPlaceholder: 'model(provider), например deepseek-v4.1-flash(idealab)',
  fallbackInputPlaceholder: 'Добавьте model(provider), через запятую…',
  fallbackAddButton: 'Добавить',
  fallbackEmpty: 'Резервные модели не настроены.',
  fallbackLimitHint: (count, max) => `${count} / ${max}`,
  fallbackMoveUpAria: (modelId) => `Переместить ${modelId} выше`,
  fallbackMoveDownAria: (modelId) => `Переместить ${modelId} ниже`,
  fallbackRemoveAria: (modelId) => `Удалить ${modelId}`,
  fallbackTruncatedNotice: (max) =>
    `Список ограничен ${max} моделями; лишние записи пропущены.`,
  fallbackInvalidNotice:
    'Пропущены пустые записи, управляющие символы или ID длиннее 256 символов.',
  defaultInstructionsLabel: 'Инструкции раунда по умолчанию',
  defaultInstructionsDescription:
    'Контрольный список по умолчанию, добавляемый при запуске цикла /autofix-pr без явных инструкций.',
  defaultInstructionsPlaceholder:
    'Опишите, как автоматические раунды обслуживания PR должны обрабатывать комментарии, CI, конфликты и проверку…',
  triplePresetInstructions:
    '1. Обработать все неразрешённые комментарии ревью, сбои CI и конфликты слияния.\n' +
    '2. Провести несколько открытых и состязательных раундов самоаудита, пока два прохода подряд не найдут новых проблем.\n' +
    '3. Проверить сквозной сценарий в реальном локальном окружении (не только на моках) перед отправкой.',
  charCount: (count, max) => `${count} / ${max}`,
  auditOnStartLabel: 'Упреждающий аудит первого раунда',
  auditOnStartDescription:
    'Запускать упреждающий самоаудит при старте, даже если внешних блокеров CI или ревью нет.',
  maxPushesLabel: 'Максимум авто-push',
  maxPushesDescription:
    'Максимальное число push за один цикл наблюдения /autofix-pr (1–100).',
  autoCompressBeforeRoundLabel: 'Авто-сжатие перед раундом',
  autoCompressBeforeRoundDescription:
    'Автоматически сжимать простаивающие сессии перед новым раундом ремонта, когда использование контекста достигает порога ниже.',
  autoCompressRatioLabel: 'Порог контекста авто-сжатия',
  autoCompressRatioDescription:
    'Доля использования контекста, запускающая сжатие перед раундом (0.20–0.95).',
  saveErrorPrefix: 'Не удалось сохранить настройки автоматизации PR:',
  validationErrors: {
    maxConcurrentRoundsRange: 'Должно быть целым числом от 1 до 16.',
    escalateFailuresRange: 'Должно быть целым числом от 1 до 10.',
    maxPushesRange: 'Должно быть целым числом от 1 до 100.',
    autoCompressRatioRange: 'Должно быть числом от 0.20 до 0.95.',
    modelIdInvalid: 'Не более 256 символов и без управляющих символов.',
    fallbacksTooMany: 'Допускается не более 8 резервных моделей.',
    instructionsTooLong: 'Не более 2000 символов.',
    instructionsInvalid: 'Не должно содержать управляющие символы.',
  },
};

// Arabic intentionally keeps the EN field-level tier: the settings list in
// client/settings/messages.ts also leaves these autofixPr keys in English, so
// chrome-only overrides here stay consistent with that surface. zh-CN and ru
// translate those settings-list keys; zh-TW does not (i18n-zh-tw.ts spreads no
// SETTINGS_MESSAGES_* catalog, so that list falls back to EN). All three still
// carry a full card field tier here.
const AR_MESSAGES: AutofixPrSettingsMessages = {
  ...EN_MESSAGES,
  title: 'أتمتة إصلاح PR',
  subtitle:
    'إعداد جدولة PR في الخادم الخفي وتوجيه النماذج وقواعد الجولات والضغط التلقائي.',
  workspaceReadOnlyNotice:
    'أتمتة PR إعداد على مستوى المشغّل. انتقل إلى إعدادات المستخدم (User) للتعديل.',
  switchToUserScope: 'الانتقال إلى إعدادات User',
  badgeRequiresRestart: 'يتطلب إعادة تشغيل Daemon',
  badgeHotReload: 'تفعيل فوري دون إعادة تشغيل',
  badgeUnsaved: 'تغييرات غير محفوظة',
  fillTriplePresetButton: 'تعبئة قالب 3 خطوات',
  saveButton: 'حفظ التغييرات',
  savingButton: 'جارٍ الحفظ…',
  discardButton: 'تجاهل',
};

const MESSAGES_BY_LANGUAGE: Record<
  WebShellLanguage,
  AutofixPrSettingsMessages
> = {
  en: EN_MESSAGES,
  'zh-CN': ZH_CN_MESSAGES,
  'zh-TW': ZH_TW_MESSAGES,
  ru: RU_MESSAGES,
  ar: AR_MESSAGES,

  ja: JA_MESSAGES,
};

export function getAutofixPrSettingsMessages(
  language: string,
): AutofixPrSettingsMessages {
  if (language in MESSAGES_BY_LANGUAGE) {
    return MESSAGES_BY_LANGUAGE[language as WebShellLanguage];
  }
  return EN_MESSAGES;
}
