/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Interactive-only copy for the hooks management dialog and the turn-level
 * manage entry. Kept out of the transcript-reachable catalogs: the document
 * export renderer inlines those tables, and this surface can never render
 * there. The transcript stub empties every record.
 */

import { ruPlural } from '../../utils/plural.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const WORKSPACE_HOOKS_MESSAGES_EN: Record<string, MessageEntry> = {
  'hooks.manage': 'Manage hooks',
  'hooks.disableThis': 'Disable this hook',
  'workspaceHooks.title': 'Hooks',
  'workspaceHooks.loading': 'Loading hooks…',
  'workspaceHooks.empty': 'No hooks configured for this workspace.',
  'workspaceHooks.enabled': 'Enabled',
  'workspaceHooks.disabled': 'Disabled',
  'workspaceHooks.allDisabled': 'Disable all hooks',
  'workspaceHooks.showLegacyTimeoutWarnings': 'Show legacy timeout warnings',
  'workspaceHooks.restartNote':
    'Restart the daemon for changes to this setting to take effect in existing sessions.',
  'workspaceHooks.systemLocked': 'Managed by system settings. Read-only.',
  'workspaceHooks.ambiguous':
    'Multiple entries share this key. Edit the settings file instead.',
  'workspaceHooks.reason.bareMode': 'Bare mode',
  'workspaceHooks.reason.safeMode': 'Safe mode',
  'workspaceHooks.reason.allHooksDisabled': 'All hooks disabled',
  'workspaceHooks.reason.untrusted': 'Untrusted workspace',
  'workspaceHooks.reason.pendingApproval': 'Awaiting approval',
  'workspaceHooks.reason.rejected': 'Approval denied',
  'workspaceHooks.reason.registryDisabled': 'Disabled in registry',
  'workspaceHooks.reason.settingsDisabled': 'Disabled in settings',
  'workspaceHooks.reason.autoMuted': 'Auto-muted after failures',
  'workspaceHooks.reloadIncomplete':
    'Changes were saved, but not all active sessions reloaded them.',
  'workspaceHooks.writesUnavailable':
    'Hook edits are unavailable on this daemon (read-only).',
  'workspaceHooks.untrustedWriteNote':
    'Workspace is untrusted; project-scope hook edits are disabled.',
  'workspaceHooks.masterScope': (v) => `Scope: ${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} hook${v?.count === 1 ? '' : 's'} statically broken (missing executable or script, or cross-platform path).`,
  'workspaceHooks.partialSave':
    'Some hook changes were saved, but another scope failed. Check the updated list before retrying.',
  'workspaceHooks.disableAllBroken': 'Disable all broken hooks',
  'workspaceHooks.bulkScopeNote':
    'Session hooks are not settings entries; the bulk action leaves them untouched.',
  'workspaceHooks.actionFailed': 'The hooks change could not be saved.',
  'workspaceHooks.filter.all': 'All',
  'workspaceHooks.filter.broken': 'Broken',
  'workspaceHooks.filter.disabled': 'Disabled',
  'workspaceHooks.healthOk': 'OK',
  'workspaceHooks.healthWarning': 'Warning',
  'workspaceHooks.healthBroken': 'Broken',
  'workspaceHooks.health.missing_executable': 'Executable not found',
  'workspaceHooks.health.missing_script': 'Script not found',
  'workspaceHooks.health.platform_path_mismatch':
    'Path targets another platform',
  'workspaceHooks.health.legacy_ms_timeout':
    'Timeout looks like legacy milliseconds',
  'workspaceHooks.disabledByKey': 'Disabled in settings',
  'workspaceHooks.enable': 'Enable hook',
  'workspaceHooks.disable': 'Disable hook',
  'workspaceHooks.reinjectNote':
    'Stored in hooks.disabled so it stays disabled even if external tools re-inject the hook.',
  'workspaceHooks.delete': 'Delete',
  'workspaceHooks.deleteTitle': 'Delete this hook?',
  'workspaceHooks.deleteDescription': (v) =>
    `This permanently removes the hook from settings. Scope: ${v?.scope ?? ''}.`,
  'workspaceHooks.deleteCancel': 'Cancel',
  'workspaceHooks.deleteConfirm': 'Delete from settings',
  'workspaceHooks.emptyFiltered': 'No hooks match this filter.',
};
export const WORKSPACE_HOOKS_MESSAGES_JA: Record<string, MessageEntry> = {
  'hooks.manage': 'フックを管理',
  'hooks.disableThis': 'このフックを無効化',
  'workspaceHooks.title': 'フック',
  'workspaceHooks.loading': 'フックを読み込み中…',
  'workspaceHooks.empty': 'このワークスペースにはフックが設定されていません。',
  'workspaceHooks.enabled': '有効',
  'workspaceHooks.disabled': '無効',
  'workspaceHooks.allDisabled': 'すべてのフックを無効化',
  'workspaceHooks.showLegacyTimeoutWarnings': '旧形式のタイムアウト警告を表示',
  'workspaceHooks.restartNote':
    'この設定の変更を既存のセッションに反映するには、デーモンを再起動してください。',
  'workspaceHooks.systemLocked':
    'システム設定で管理されています。読み取り専用です。',
  'workspaceHooks.ambiguous':
    '複数のエントリがこのキーを共有しています。代わりに設定ファイルを編集してください。',
  'workspaceHooks.reason.bareMode': 'ベアモード',
  'workspaceHooks.reason.safeMode': 'セーフモード',
  'workspaceHooks.reason.allHooksDisabled': 'すべてのフックが無効です',
  'workspaceHooks.reason.untrusted': '信頼されていないワークスペース',
  'workspaceHooks.reason.pendingApproval': '承認待ち',
  'workspaceHooks.reason.rejected': '承認が拒否されました',
  'workspaceHooks.reason.registryDisabled': 'レジストリで無効',
  'workspaceHooks.reason.settingsDisabled': '設定で無効',
  'workspaceHooks.reason.autoMuted': '失敗により自動ミュート',
  'workspaceHooks.reloadIncomplete':
    '変更は保存されましたが、一部のアクティブなセッションでは再読み込みされていません。',
  'workspaceHooks.writesUnavailable':
    'このデーモンではフックを編集できません (読み取り専用)。',
  'workspaceHooks.untrustedWriteNote':
    'ワークスペースが信頼されていないため、プロジェクトスコープのフックの編集は無効です。',
  'workspaceHooks.masterScope': (v) => `スコープ: ${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} 件のフックが静的に破損しています (実行ファイルまたはスクリプトが存在しない、またはクロスプラットフォームのパス)。`,
  'workspaceHooks.partialSave':
    '一部のフック変更は保存されましたが、別のスコープで失敗しました。再試行する前に、更新されたリストを確認してください。',
  'workspaceHooks.disableAllBroken': '壊れたフックをすべて無効化',
  'workspaceHooks.bulkScopeNote':
    'セッションフックは設定項目ではないため、一括操作では変更されません。',
  'workspaceHooks.actionFailed': 'フックの変更を保存できませんでした。',
  'workspaceHooks.filter.all': 'すべて',
  'workspaceHooks.filter.broken': '破損',
  'workspaceHooks.filter.disabled': '無効',
  'workspaceHooks.healthOk': 'OK',
  'workspaceHooks.healthWarning': '警告',
  'workspaceHooks.healthBroken': '破損',
  'workspaceHooks.health.missing_executable': '実行ファイルが見つかりません',
  'workspaceHooks.health.missing_script': 'スクリプトが見つかりません',
  'workspaceHooks.health.platform_path_mismatch':
    'パスが別のプラットフォームを指しています',
  'workspaceHooks.health.legacy_ms_timeout':
    'タイムアウトは旧形式のミリ秒のようです',
  'workspaceHooks.disabledByKey': '設定で無効',
  'workspaceHooks.enable': 'フックを有効化',
  'workspaceHooks.disable': 'フックを無効化',
  'workspaceHooks.reinjectNote':
    'hooks.disabled に保存されるため、外部ツールがフックを再注入しても無効のままになります。',
  'workspaceHooks.delete': '削除',
  'workspaceHooks.deleteTitle': 'このフックを削除しますか?',
  'workspaceHooks.deleteDescription': (v) =>
    `このフックを設定から完全に削除します。スコープ: ${v?.scope ?? ''}.`,
  'workspaceHooks.deleteCancel': 'キャンセル',
  'workspaceHooks.deleteConfirm': '設定から削除',
  'workspaceHooks.emptyFiltered':
    'このフィルターに一致するフックはありません。',
};

export const WORKSPACE_HOOKS_MESSAGES_ZH: Record<string, MessageEntry> = {
  'hooks.manage': '管理 Hooks',
  'hooks.disableThis': '禁用此 Hook',
  'workspaceHooks.title': 'Hooks',
  'workspaceHooks.loading': '正在加载 hooks…',
  'workspaceHooks.empty': '此工作区尚未配置任何 hook。',
  'workspaceHooks.enabled': '已启用',
  'workspaceHooks.disabled': '已禁用',
  'workspaceHooks.allDisabled': '禁用全部 Hooks',
  'workspaceHooks.showLegacyTimeoutWarnings': '显示旧版超时警告',
  'workspaceHooks.restartNote':
    '更改此设置后，需重启守护进程才会对现有会话生效。',
  'workspaceHooks.systemLocked': '由系统设置控制，仅供查看。',
  'workspaceHooks.ambiguous': '多个条目共用此键，请直接编辑设置文件。',
  'workspaceHooks.reason.bareMode': '精简模式',
  'workspaceHooks.reason.safeMode': '安全模式',
  'workspaceHooks.reason.allHooksDisabled': '已禁用全部 Hooks',
  'workspaceHooks.reason.untrusted': '工作区未受信任',
  'workspaceHooks.reason.pendingApproval': '等待批准',
  'workspaceHooks.reason.rejected': '已拒绝批准',
  'workspaceHooks.reason.registryDisabled': '已在注册表中禁用',
  'workspaceHooks.reason.settingsDisabled': '已在设置中禁用',
  'workspaceHooks.reason.autoMuted': '连续失败后已自动静默',
  'workspaceHooks.reloadIncomplete':
    '更改已保存，但并非所有活跃会话都完成了热重载。',
  'workspaceHooks.writesUnavailable':
    '当前守护进程不支持编辑 Hooks（仅只读）。',
  'workspaceHooks.untrustedWriteNote':
    '工作区未受信任，已禁用项目作用域的 Hook 编辑。',
  'workspaceHooks.masterScope': (v) => `作用域：${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} 个 hook 静态失效（可执行文件或脚本缺失、跨平台路径）。`,
  'workspaceHooks.partialSave':
    '部分 Hook 更改已保存，但另一作用域保存失败。请核对更新后的列表再重试。',
  'workspaceHooks.disableAllBroken': '一键禁用全部失效 Hooks',
  'workspaceHooks.bulkScopeNote':
    'session hook 不是 settings 条目，批量动作不会处置它们。',
  'workspaceHooks.actionFailed': 'Hooks 更改保存失败。',
  'workspaceHooks.filter.all': '全部',
  'workspaceHooks.filter.broken': '异常',
  'workspaceHooks.filter.disabled': '已禁用',
  'workspaceHooks.healthOk': '正常',
  'workspaceHooks.healthWarning': '警告',
  'workspaceHooks.healthBroken': '失效',
  'workspaceHooks.health.missing_executable': '可执行文件不存在',
  'workspaceHooks.health.missing_script': '脚本不存在',
  'workspaceHooks.health.platform_path_mismatch': '路径指向其他平台',
  'workspaceHooks.health.legacy_ms_timeout': '超时疑似遗留毫秒值',
  'workspaceHooks.disabledByKey': '已在设置中禁用',
  'workspaceHooks.enable': '启用 hook',
  'workspaceHooks.disable': '禁用 hook',
  'workspaceHooks.reinjectNote':
    '禁用记录保存在 hooks.disabled 中，即使外部工具重新注入该 hook 也会保持禁用。',
  'workspaceHooks.delete': '删除',
  'workspaceHooks.deleteTitle': '删除此 hook？',
  'workspaceHooks.deleteDescription': (v) =>
    `此操作将从${v?.scope ?? ''}设置中永久删除该 hook 条目。`,
  'workspaceHooks.deleteCancel': '取消',
  'workspaceHooks.deleteConfirm': '从 settings 删除',
  'workspaceHooks.emptyFiltered': '没有符合此筛选条件的 hook。',
};

export const WORKSPACE_HOOKS_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  'hooks.manage': '管理 Hooks',
  'hooks.disableThis': '停用此 Hook',
  'workspaceHooks.title': 'Hooks',
  'workspaceHooks.loading': '正在載入 hooks…',
  'workspaceHooks.empty': '此工作區尚未配置任何 hook。',
  'workspaceHooks.enabled': '已啟用',
  'workspaceHooks.disabled': '已禁用',
  'workspaceHooks.allDisabled': '停用全部 Hooks',
  'workspaceHooks.showLegacyTimeoutWarnings': '顯示舊版逾時警告',
  'workspaceHooks.restartNote':
    '變更此設定後，需重新啟動守護行程才會對現有工作階段生效。',
  'workspaceHooks.systemLocked': '由系統設定控制，僅供檢視。',
  'workspaceHooks.ambiguous': '多個項目共用此鍵，請直接編輯設定檔。',
  'workspaceHooks.reason.bareMode': '精簡模式',
  'workspaceHooks.reason.safeMode': '安全模式',
  'workspaceHooks.reason.allHooksDisabled': '已停用全部 Hooks',
  'workspaceHooks.reason.untrusted': '工作區未受信任',
  'workspaceHooks.reason.pendingApproval': '等待核准',
  'workspaceHooks.reason.rejected': '已拒絕核准',
  'workspaceHooks.reason.registryDisabled': '已在登錄表中停用',
  'workspaceHooks.reason.settingsDisabled': '已在設定中停用',
  'workspaceHooks.reason.autoMuted': '連續失敗後已自動靜音',
  'workspaceHooks.reloadIncomplete':
    '變更已儲存，但並非所有活躍工作階段都完成了熱重載。',
  'workspaceHooks.writesUnavailable':
    '目前守護行程不支援編輯 Hooks（僅唯讀）。',
  'workspaceHooks.untrustedWriteNote':
    '工作區未受信任，已停用專案作用域的 Hook 編輯。',
  'workspaceHooks.masterScope': (v) => `作用域：${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} 個 hook 靜態失效（可執行檔或腳本缺失、跨平台路徑）。`,
  'workspaceHooks.partialSave':
    '部分 Hook 變更已儲存，但另一作用域儲存失敗。請先核對更新後的清單再重試。',
  'workspaceHooks.disableAllBroken': '一鍵停用全部失效 Hooks',
  'workspaceHooks.bulkScopeNote':
    'session hook 不是 settings 條目，批量動作不會處置它們。',
  'workspaceHooks.actionFailed': 'Hooks 變更儲存失敗。',
  'workspaceHooks.filter.all': '全部',
  'workspaceHooks.filter.broken': '異常',
  'workspaceHooks.filter.disabled': '已停用',
  'workspaceHooks.healthOk': '正常',
  'workspaceHooks.healthWarning': '警告',
  'workspaceHooks.healthBroken': '失效',
  'workspaceHooks.health.missing_executable': '可執行檔不存在',
  'workspaceHooks.health.missing_script': '腳本不存在',
  'workspaceHooks.health.platform_path_mismatch': '路徑指向其他平台',
  'workspaceHooks.health.legacy_ms_timeout': '超時疑似遺留毫秒值',
  'workspaceHooks.disabledByKey': '已在設定中停用',
  'workspaceHooks.enable': '啟用 hook',
  'workspaceHooks.disable': '停用 hook',
  'workspaceHooks.reinjectNote':
    '停用記錄儲存在 hooks.disabled 中，即使外部工具重新注入該 hook 也會保持停用。',
  'workspaceHooks.delete': '刪除',
  'workspaceHooks.deleteTitle': '刪除此 hook？',
  'workspaceHooks.deleteDescription': (v) =>
    `此操作將從${v?.scope ?? ''}設定中永久刪除該 hook 項目。`,
  'workspaceHooks.deleteCancel': '取消',
  'workspaceHooks.deleteConfirm': '從 settings 刪除',
  'workspaceHooks.emptyFiltered': '沒有符合此篩選條件的 hook。',
};

export const WORKSPACE_HOOKS_MESSAGES_RU: Record<string, MessageEntry> = {
  'hooks.manage': 'Управление хуками',
  'hooks.disableThis': 'Отключить этот хук',
  'workspaceHooks.title': 'Hooks',
  'workspaceHooks.loading': 'Загрузка хуков…',
  'workspaceHooks.empty': 'Для этой рабочей области хуки не настроены.',
  'workspaceHooks.enabled': 'Включено',
  'workspaceHooks.disabled': 'Отключено',
  'workspaceHooks.allDisabled': 'Отключить все хуки',
  'workspaceHooks.showLegacyTimeoutWarnings':
    'Показывать предупреждения об устаревших тайм-аутах',
  'workspaceHooks.restartNote':
    'Чтобы изменения вступили в силу в текущих сеансах, перезапустите демон.',
  'workspaceHooks.systemLocked':
    'Задано в системных настройках. Только для чтения.',
  'workspaceHooks.ambiguous':
    'Несколько записей с одним ключом. Измените файл настроек вручную.',
  'workspaceHooks.reason.bareMode': 'Минимальный режим',
  'workspaceHooks.reason.safeMode': 'Безопасный режим',
  'workspaceHooks.reason.allHooksDisabled': 'Все хуки отключены',
  'workspaceHooks.reason.untrusted': 'Недоверенная рабочая область',
  'workspaceHooks.reason.pendingApproval': 'Ожидает одобрения',
  'workspaceHooks.reason.rejected': 'Отклонено',
  'workspaceHooks.reason.registryDisabled': 'Отключено в реестре',
  'workspaceHooks.reason.settingsDisabled': 'Отключено в настройках',
  'workspaceHooks.reason.autoMuted': 'Автоматически заглушён после сбоев',
  'workspaceHooks.reloadIncomplete':
    'Изменения сохранены, но не все активные сеансы их перезагрузили.',
  'workspaceHooks.writesUnavailable':
    'Редактирование хуков недоступно в этом демоне (только чтение).',
  'workspaceHooks.untrustedWriteNote':
    'Рабочая область недоверена; редактирование хуков проекта отключено.',
  'workspaceHooks.masterScope': (v) => `Область: ${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'хук сломан', 'хука сломаны', 'хуков сломано')} (нет исполняемого файла или скрипта, путь другой платформы).`,
  'workspaceHooks.partialSave':
    'Часть изменений сохранена, но запись в другую область не удалась. Проверьте обновлённый список перед повтором.',
  'workspaceHooks.disableAllBroken': 'Отключить все сломанные хуки',
  'workspaceHooks.bulkScopeNote':
    'Сессионные хуки не являются записями settings; массовое действие их не затрагивает.',
  'workspaceHooks.actionFailed': 'Не удалось сохранить изменение хуков.',
  'workspaceHooks.filter.all': 'Все',
  'workspaceHooks.filter.broken': 'Сломанные',
  'workspaceHooks.filter.disabled': 'Отключённые',
  'workspaceHooks.healthOk': 'ОК',
  'workspaceHooks.healthWarning': 'Предупреждение',
  'workspaceHooks.healthBroken': 'Сломан',
  'workspaceHooks.health.missing_executable': 'Исполняемый файл не найден',
  'workspaceHooks.health.missing_script': 'Скрипт не найден',
  'workspaceHooks.health.platform_path_mismatch':
    'Путь предназначен для другой платформы',
  'workspaceHooks.health.legacy_ms_timeout':
    'Тайм-аут похож на устаревшие миллисекунды',
  'workspaceHooks.disabledByKey': 'Отключено в настройках',
  'workspaceHooks.enable': 'Включить хук',
  'workspaceHooks.disable': 'Отключить хук',
  'workspaceHooks.reinjectNote':
    'Сохраняется в hooks.disabled и остаётся отключённым даже при повторном добавлении извне.',
  'workspaceHooks.delete': 'Удалить',
  'workspaceHooks.deleteTitle': 'Удалить этот хук?',
  'workspaceHooks.deleteDescription': (v) =>
    `Хук будет безвозвратно удалён из настроек. Область: ${v?.scope ?? ''}.`,
  'workspaceHooks.deleteCancel': 'Отмена',
  'workspaceHooks.deleteConfirm': 'Удалить из settings',
  'workspaceHooks.emptyFiltered': 'Нет хуков, подходящих под этот фильтр.',
};

export const WORKSPACE_HOOKS_MESSAGES_AR: Record<string, MessageEntry> = {
  'hooks.manage': 'إدارة الخطافات',
  'hooks.disableThis': 'تعطيل هذا الخطاف',
  'workspaceHooks.title': 'الخطافات',
  'workspaceHooks.loading': 'جارٍ تحميل الخطافات…',
  'workspaceHooks.empty': 'لم يتم إعداد أي خطافات لمساحة العمل هذه.',
  'workspaceHooks.enabled': 'مفعّل',
  'workspaceHooks.disabled': 'معطّل',
  'workspaceHooks.allDisabled': 'تعطيل جميع الخطافات',
  'workspaceHooks.showLegacyTimeoutWarnings':
    'عرض تحذيرات المهلة بالتنسيق القديم',
  'workspaceHooks.restartNote':
    'أعد تشغيل الخدمة لتطبيق هذا التغيير على الجلسات الحالية.',
  'workspaceHooks.systemLocked':
    'تتحكم إعدادات النظام بهذا الخيار. للقراءة فقط.',
  'workspaceHooks.ambiguous':
    'تشترك عدة إدخالات في هذا المفتاح. عدّل ملف الإعدادات مباشرةً.',
  'workspaceHooks.reason.bareMode': 'الوضع الأساسي',
  'workspaceHooks.reason.safeMode': 'الوضع الآمن',
  'workspaceHooks.reason.allHooksDisabled': 'جميع الخطافات معطّلة',
  'workspaceHooks.reason.untrusted': 'مساحة عمل غير موثوقة',
  'workspaceHooks.reason.pendingApproval': 'بانتظار الموافقة',
  'workspaceHooks.reason.rejected': 'رُفض الطلب',
  'workspaceHooks.reason.registryDisabled': 'معطّل في السجل',
  'workspaceHooks.reason.settingsDisabled': 'معطّل في الإعدادات',
  'workspaceHooks.reason.autoMuted': 'كُتم تلقائياً بعد إخفاقات متكررة',
  'workspaceHooks.reloadIncomplete':
    'حُفظت التغييرات، لكن لم تُعد جميع الجلسات النشطة تحميلها.',
  'workspaceHooks.writesUnavailable':
    'تعديل الخطافات غير متاح في هذه الخدمة (للقراءة فقط).',
  'workspaceHooks.untrustedWriteNote':
    'مساحة العمل غير موثوقة؛ تم تعطيل تعديل خطافات المشروع.',
  'workspaceHooks.masterScope': (v) => `النطاق: ${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `عدد الخطافات المعطوبة حسب الفحص الثابت: ${v?.count ?? 0} (ملف تنفيذي أو نص برمجي مفقود، أو مسار لمنصة أخرى).`,
  'workspaceHooks.partialSave':
    'حُفظ بعض التغييرات لكن تعذّر الحفظ في النطاق الآخر. راجع القائمة المحدّثة قبل إعادة المحاولة.',
  'workspaceHooks.disableAllBroken': 'تعطيل جميع الخطافات المعطوبة',
  'workspaceHooks.bulkScopeNote':
    'خطافات الجلسة ليست ضمن الإعدادات ولن تتأثر بالإجراء الجماعي.',
  'workspaceHooks.actionFailed': 'تعذّر حفظ التغييرات على الخطافات.',
  'workspaceHooks.filter.all': 'الكل',
  'workspaceHooks.filter.broken': 'المعطوبة',
  'workspaceHooks.filter.disabled': 'المعطّلة',
  'workspaceHooks.healthOk': 'سليم',
  'workspaceHooks.healthWarning': 'تحذير',
  'workspaceHooks.healthBroken': 'معطوب',
  'workspaceHooks.health.missing_executable': 'الملف التنفيذي غير موجود',
  'workspaceHooks.health.missing_script': 'النص البرمجي غير موجود',
  'workspaceHooks.health.platform_path_mismatch': 'المسار مخصص لمنصة أخرى',
  'workspaceHooks.health.legacy_ms_timeout':
    'يبدو أن المهلة بالمللي ثانية كما في الإصدارات القديمة',
  'workspaceHooks.disabledByKey': 'معطّل في الإعدادات',
  'workspaceHooks.enable': 'تفعيل الخطاف',
  'workspaceHooks.disable': 'تعطيل الخطاف',
  'workspaceHooks.reinjectNote':
    'يُحفظ التعطيل في hooks.disabled ليبقى معطّلاً حتى إذا أعادت أدوات خارجية حقنه.',
  'workspaceHooks.delete': 'حذف',
  'workspaceHooks.deleteTitle': 'هل تريد حذف هذا الخطاف؟',
  'workspaceHooks.deleteDescription': (v) =>
    `سيُحذف الخطاف نهائيًا من الإعدادات. النطاق: ${v?.scope ?? ''}.`,
  'workspaceHooks.deleteCancel': 'إلغاء',
  'workspaceHooks.deleteConfirm': 'حذف من الإعدادات',
  'workspaceHooks.emptyFiltered': 'لا توجد خطافات تطابق هذا المرشح.',
};
