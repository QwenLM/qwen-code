/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKTREE_CLEANUP_MESSAGES_EN: Record<string, MessageEntry> = {
  'worktreeOps.filter.blocked': 'Protected',
  'worktreeOps.filter.occupied': 'In use',
  'worktreeOps.filter.ahead': 'Ahead',
  'worktreeOps.block.ahead': 'Batch blocked: ahead of upstream',
  'worktreeOps.activity': 'Session activity',
  'worktreeOps.unknown': 'Unknown',
  'worktreeOps.pushUnknown': 'Push status unknown',
  'worktreeOps.candidate': 'Candidate',
  'worktreeOps.openPr': 'Open PR',
  'worktreeOps.ownedPr': 'Owned',
  'worktreeOps.search': 'Path, branch, session or #PR',
  'worktreeOps.wizard.batchTitle': (v) =>
    `Preview batch removal (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemove': (v) =>
    `Force remove (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemoveHint':
    'Reclaimable worktrees blocked by dirty, locked, or unavailable status checks',
  'worktreeOps.wizard.forceSectionTitle': (v) =>
    `Force-eligible worktrees (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.forceNotice':
    'Force removal bypasses dirty, locked, unmerged, and status checks. Uncommitted changes in these worktrees are permanently discarded.',
  'worktreeOps.wizard.forceOptIn': (v) =>
    `Force-remove ${v?.['count'] ?? 0} eligible worktree(s)`,
  'worktreeOps.wizard.confirmForceRemove': (v) =>
    `Confirm force removal (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.statForced': (v) => `Force-removed: ${v?.['count'] ?? 0}`,
};
export const WORKTREE_CLEANUP_MESSAGES_JA: Record<string, MessageEntry> = {
  'worktreeOps.filter.blocked': '保護対象',
  'worktreeOps.filter.occupied': '使用中',
  'worktreeOps.filter.ahead': '上流より先行',
  'worktreeOps.block.ahead': '一括削除不可：上流より先行',
  'worktreeOps.activity': '最終セッション活動',
  'worktreeOps.unknown': '不明',
  'worktreeOps.pushUnknown': 'プッシュ状態不明',
  'worktreeOps.candidate': '削除候補',
  'worktreeOps.openPr': 'オープン PR',
  'worktreeOps.ownedPr': '自分の PR',
  'worktreeOps.search': 'パス、ブランチ、セッション、#PR',
  'worktreeOps.wizard.batchTitle': (v) =>
    `一括削除のプレビュー (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemove': (v) => `強制削除 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemoveHint':
    'ダーティ、ロック済み、または利用不可のステータスチェックによりブロックされた回収可能なワークツリー',
  'worktreeOps.wizard.forceSectionTitle': (v) =>
    `強制削除可能なワークツリー (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.forceNotice':
    '強制削除はダーティ、ロック、未マージ、およびステータスのチェックをスキップします。これらのワークツリーの未コミットの変更は完全に破棄されます。',
  'worktreeOps.wizard.forceOptIn': (v) =>
    `強制削除 ${v?.['count'] ?? 0} 件の対象 worktree`,
  'worktreeOps.wizard.confirmForceRemove': (v) =>
    `強制削除の確認 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.statForced': (v) => `強制削除済み: ${v?.['count'] ?? 0}`,
};

export const WORKTREE_CLEANUP_MESSAGES_ZH: Record<string, MessageEntry> = {
  'worktreeOps.filter.blocked': '受保护',
  'worktreeOps.filter.occupied': '占用中',
  'worktreeOps.filter.ahead': '领先上游',
  'worktreeOps.block.ahead': '禁止批量清理：领先上游',
  'worktreeOps.activity': '最近会话活动',
  'worktreeOps.unknown': '未知',
  'worktreeOps.pushUnknown': '推送状态未知',
  'worktreeOps.candidate': '清理候选',
  'worktreeOps.openPr': '未关闭 PR',
  'worktreeOps.ownedPr': '自有',
  'worktreeOps.search': '路径、分支、会话或 #PR',
  'worktreeOps.wizard.batchTitle': (v) => `预览批量清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemove': (v) => `强制清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemoveHint':
    '可回收但被未提交改动、锁定或状态检查拦截的工作树',
  'worktreeOps.wizard.forceSectionTitle': (v) =>
    `可强制清理的工作树 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.forceNotice':
    '强制清理会绕过未提交改动、锁定、未合并提交和状态检查；这些工作树中的未提交改动将被永久丢弃。',
  'worktreeOps.wizard.forceOptIn': (v) =>
    `强制清理 ${v?.['count'] ?? 0} 个符合条件的工作树`,
  'worktreeOps.wizard.confirmForceRemove': (v) =>
    `确认强制清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.statForced': (v) => `强制移除：${v?.['count'] ?? 0}`,
};

export const WORKTREE_CLEANUP_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'worktreeOps.filter.blocked': '受保護',
  'worktreeOps.filter.occupied': '使用中',
  'worktreeOps.filter.ahead': '領先上游',
  'worktreeOps.block.ahead': '禁止批次清理：領先上游',
  'worktreeOps.activity': '最近工作階段活動',
  'worktreeOps.unknown': '未知',
  'worktreeOps.pushUnknown': '推送狀態未知',
  'worktreeOps.candidate': '清理候選',
  'worktreeOps.openPr': '未關閉 PR',
  'worktreeOps.ownedPr': '自有',
  'worktreeOps.search': '路徑、分支、工作階段或 #PR',
  'worktreeOps.wizard.batchTitle': (v) => `預覽批次清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemove': (v) => `強制清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemoveHint':
    '可回收但被未提交變更、鎖定或狀態檢查攔截的工作樹',
  'worktreeOps.wizard.forceSectionTitle': (v) =>
    `可強制清理的工作樹 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.forceNotice':
    '強制清理會略過未提交變更、鎖定、未合併提交與狀態檢查；這些工作樹中的未提交變更將被永久捨棄。',
  'worktreeOps.wizard.forceOptIn': (v) =>
    `強制清理 ${v?.['count'] ?? 0} 個符合條件的工作樹`,
  'worktreeOps.wizard.confirmForceRemove': (v) =>
    `確認強制清理 (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.statForced': (v) => `強制移除：${v?.['count'] ?? 0}`,
};

export const WORKTREE_CLEANUP_MESSAGES_RU: Record<string, MessageEntry> = {
  'worktreeOps.filter.blocked': 'Защищены',
  'worktreeOps.filter.occupied': 'Заняты',
  'worktreeOps.filter.ahead': 'Впереди',
  'worktreeOps.block.ahead': 'Групповое удаление запрещено: впереди upstream',
  'worktreeOps.activity': 'Активность сессии',
  'worktreeOps.unknown': 'Неизвестно',
  'worktreeOps.pushUnknown': 'Статус отправки неизвестен',
  'worktreeOps.candidate': 'Кандидат',
  'worktreeOps.openPr': 'Открытый PR',
  'worktreeOps.ownedPr': 'Собственный',
  'worktreeOps.search': 'Путь, ветка, сессия или #PR',
  'worktreeOps.wizard.batchTitle': (v) =>
    `Просмотр группового удаления (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemove': (v) =>
    `Принудительное удаление (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemoveHint':
    'Деревья, подлежащие очистке, но заблокированные изменениями, блокировкой или недоступным статусом',
  'worktreeOps.wizard.forceSectionTitle': (v) =>
    `Деревья для принудительного удаления (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.forceNotice':
    'Принудительное удаление обходит проверки изменений, блокировки, неслитых коммитов и статуса. Незафиксированные изменения в этих деревьях будут безвозвратно потеряны.',
  'worktreeOps.wizard.forceOptIn': (v) =>
    `Принудительно удалить подходящие деревья (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.confirmForceRemove': (v) =>
    `Подтвердить принудительное удаление (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.statForced': (v) =>
    `Удалено принудительно: ${v?.['count'] ?? 0}`,
};

export const WORKTREE_CLEANUP_MESSAGES_AR: Record<string, MessageEntry> = {
  'worktreeOps.filter.blocked': 'محمية',
  'worktreeOps.filter.occupied': 'قيد الاستخدام',
  'worktreeOps.filter.ahead': 'متقدمة',
  'worktreeOps.block.ahead': 'الحذف الجماعي ممنوع: متقدمة على المنبع',
  'worktreeOps.activity': 'آخر نشاط للجلسة',
  'worktreeOps.unknown': 'غير معروف',
  'worktreeOps.pushUnknown': 'حالة الدفع غير معروفة',
  'worktreeOps.candidate': 'مرشحة للحذف',
  'worktreeOps.openPr': 'طلب سحب مفتوح',
  'worktreeOps.ownedPr': 'خاص بالجلسة',
  'worktreeOps.search': 'المسار أو الفرع أو الجلسة أو #PR',
  'worktreeOps.wizard.batchTitle': (v) =>
    `معاينة الإزالة الجماعية (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemove': (v) => `إزالة قسرية (${v?.['count'] ?? 0})`,
  'worktreeOps.action.forceRemoveHint':
    'أشجار عمل قابلة للاستصلاح لكنها محجوبة بتغييرات أو قفل أو فحص حالة غير متاح',
  'worktreeOps.wizard.forceSectionTitle': (v) =>
    `أشجار عمل مؤهلة للإزالة القسرية (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.forceNotice':
    'تتجاوز الإزالة القسرية فحوصات التغييرات والقفل والالتزامات غير المدمجة والحالة. ستُفقد التغييرات غير الملتزم بها في أشجار العمل هذه نهائياً.',
  'worktreeOps.wizard.forceOptIn': (v) =>
    `إزالة قسرية لـ ${v?.['count'] ?? 0} من أشجار العمل المؤهلة`,
  'worktreeOps.wizard.confirmForceRemove': (v) =>
    `تأكيد الإزالة القسرية (${v?.['count'] ?? 0})`,
  'worktreeOps.wizard.statForced': (v) => `أزيلت قسرياً: ${v?.['count'] ?? 0}`,
};
