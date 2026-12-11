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
 *
 * Arabic has no hooks-management copy (it falls back to English), matching
 * the catalog state before this surface was split out.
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
  'workspaceHooks.masterScope': (v) => `Scope: ${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} hook${v?.count === 1 ? '' : 's'} statically broken (missing executable or script, cross-platform path, or legacy millisecond timeout).`,
  'workspaceHooks.disableAllBroken': 'Disable all broken hooks',
  'workspaceHooks.bulkScopeNote':
    'Session hooks are not settings entries; the bulk action leaves them untouched.',
  'workspaceHooks.actionFailed': 'The hooks change could not be saved.',
  'workspaceHooks.filter.all': 'All',
  'workspaceHooks.filter.broken': 'Broken',
  'workspaceHooks.filter.disabled': 'Disabled',
  'workspaceHooks.filter.user': 'User',
  'workspaceHooks.filter.project': 'Project',
  'workspaceHooks.healthOk': 'OK',
  'workspaceHooks.healthWarning': 'Warning',
  'workspaceHooks.healthBroken': 'Broken',
  'workspaceHooks.health.missing_executable': 'Executable not found',
  'workspaceHooks.health.missing_script': 'Script not found',
  'workspaceHooks.health.platform_path_mismatch':
    'Path targets another platform',
  'workspaceHooks.health.legacy_ms_timeout':
    'Timeout looks like legacy milliseconds',
  'workspaceHooks.disabledByKey': 'Disabled (not yet enforced)',
  'workspaceHooks.enable': 'Enable hook',
  'workspaceHooks.disable': 'Disable hook',
  'workspaceHooks.reinjectNote':
    'Disabling writes hooks.disabled. This build records the list but does not enforce it yet; the hook keeps running until the hooks-core update lands.',
  'workspaceHooks.delete': 'Delete',
  'workspaceHooks.deleteTitle': 'Delete this hook?',
  'workspaceHooks.deleteDescription': (v) =>
    `This removes the hook entry from ${v?.file ?? 'settings.json'}. To stop it running but keep the entry, use the disable switch instead.`,
  'workspaceHooks.deleteCancel': 'Cancel',
  'workspaceHooks.deleteConfirm': 'Delete from settings',
  'workspaceHooks.emptyFiltered': 'No hooks match this filter.',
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
  'workspaceHooks.masterScope': (v) => `作用域：${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} 个 hook 静态失效（可执行文件或脚本缺失、跨平台路径、遗留毫秒超时）。`,
  'workspaceHooks.disableAllBroken': '一键禁用全部失效 Hooks',
  'workspaceHooks.bulkScopeNote':
    'session hook 不是 settings 条目，批量动作不会处置它们。',
  'workspaceHooks.actionFailed': 'Hooks 更改保存失败。',
  'workspaceHooks.filter.all': '全部',
  'workspaceHooks.filter.broken': '异常',
  'workspaceHooks.filter.disabled': '已禁用',
  'workspaceHooks.filter.user': 'User',
  'workspaceHooks.filter.project': 'Project',
  'workspaceHooks.healthOk': '正常',
  'workspaceHooks.healthWarning': '警告',
  'workspaceHooks.healthBroken': '失效',
  'workspaceHooks.health.missing_executable': '可执行文件不存在',
  'workspaceHooks.health.missing_script': '脚本不存在',
  'workspaceHooks.health.platform_path_mismatch': '路径指向其他平台',
  'workspaceHooks.health.legacy_ms_timeout': '超时疑似遗留毫秒值',
  'workspaceHooks.disabledByKey': '已禁用（尚未生效）',
  'workspaceHooks.enable': '启用 hook',
  'workspaceHooks.disable': '禁用 hook',
  'workspaceHooks.reinjectNote':
    '禁用会写入 hooks.disabled。当前版本只记录该列表、尚不强制执行；在 hooks-core 更新落地前，该 hook 仍会运行。',
  'workspaceHooks.delete': '删除',
  'workspaceHooks.deleteTitle': '删除此 hook？',
  'workspaceHooks.deleteDescription': (v) =>
    `此操作将从 ${v?.file ?? 'settings.json'} 中移除该 hook 条目。若只想停止运行但保留条目，请改用禁用开关。`,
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
  'workspaceHooks.masterScope': (v) => `作用域：${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} 個 hook 靜態失效（可執行檔或腳本缺失、跨平台路徑、遺留毫秒超時）。`,
  'workspaceHooks.disableAllBroken': '一鍵停用全部失效 Hooks',
  'workspaceHooks.bulkScopeNote':
    'session hook 不是 settings 條目，批量動作不會處置它們。',
  'workspaceHooks.actionFailed': 'Hooks 變更儲存失敗。',
  'workspaceHooks.filter.all': '全部',
  'workspaceHooks.filter.broken': '異常',
  'workspaceHooks.filter.disabled': '已停用',
  'workspaceHooks.filter.user': 'User',
  'workspaceHooks.filter.project': 'Project',
  'workspaceHooks.healthOk': '正常',
  'workspaceHooks.healthWarning': '警告',
  'workspaceHooks.healthBroken': '失效',
  'workspaceHooks.health.missing_executable': '可執行檔不存在',
  'workspaceHooks.health.missing_script': '腳本不存在',
  'workspaceHooks.health.platform_path_mismatch': '路徑指向其他平台',
  'workspaceHooks.health.legacy_ms_timeout': '超時疑似遺留毫秒值',
  'workspaceHooks.disabledByKey': '已停用（尚未生效）',
  'workspaceHooks.enable': '啟用 hook',
  'workspaceHooks.disable': '停用 hook',
  'workspaceHooks.reinjectNote':
    '停用會寫入 hooks.disabled。目前版本只記錄該清單、尚不強制執行；在 hooks-core 更新落地前，該 hook 仍會執行。',
  'workspaceHooks.delete': '刪除',
  'workspaceHooks.deleteTitle': '刪除此 hook？',
  'workspaceHooks.deleteDescription': (v) =>
    `此操作將從 ${v?.file ?? 'settings.json'} 中移除該 hook 條目。若只想停止執行但保留條目，請改用停用開關。`,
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
  'workspaceHooks.masterScope': (v) => `Область: ${v?.scope ?? ''}`,
  'workspaceHooks.brokenBanner': (v) =>
    `${v?.count ?? 0} ${ruPlural(v?.count, 'хук', 'хука', 'хуков')} статически сломано (нет исполняемого файла или скрипта, путь другой платформы, устаревший таймаут в миллисекундах).`,
  'workspaceHooks.disableAllBroken': 'Отключить все сломанные хуки',
  'workspaceHooks.bulkScopeNote':
    'Сессионные хуки не являются записями settings; массовое действие их не затрагивает.',
  'workspaceHooks.actionFailed': 'Не удалось сохранить изменение хуков.',
  'workspaceHooks.filter.all': 'Все',
  'workspaceHooks.filter.broken': 'Сломанные',
  'workspaceHooks.filter.disabled': 'Отключённые',
  'workspaceHooks.filter.user': 'User',
  'workspaceHooks.filter.project': 'Project',
  'workspaceHooks.healthOk': 'ОК',
  'workspaceHooks.healthWarning': 'Предупреждение',
  'workspaceHooks.healthBroken': 'Сломан',
  'workspaceHooks.health.missing_executable': 'Исполняемый файл не найден',
  'workspaceHooks.health.missing_script': 'Скрипт не найден',
  'workspaceHooks.health.platform_path_mismatch':
    'Путь предназначен для другой платформы',
  'workspaceHooks.health.legacy_ms_timeout':
    'Таймаут похож на устаревшие миллисекунды',
  'workspaceHooks.disabledByKey': 'Отключено (пока не применяется)',
  'workspaceHooks.enable': 'Включить хук',
  'workspaceHooks.disable': 'Отключить хук',
  'workspaceHooks.reinjectNote':
    'Отключение записывает hooks.disabled. Эта сборка только сохраняет список, но пока не применяет его; хук продолжает выполняться до обновления hooks-core.',
  'workspaceHooks.delete': 'Удалить',
  'workspaceHooks.deleteTitle': 'Удалить этот хук?',
  'workspaceHooks.deleteDescription': (v) =>
    `Запись хука будет удалена из ${v?.file ?? 'settings.json'}. Чтобы остановить выполнение, но сохранить запись, используйте переключатель отключения.`,
  'workspaceHooks.deleteCancel': 'Отмена',
  'workspaceHooks.deleteConfirm': 'Удалить из settings',
  'workspaceHooks.emptyFiltered': 'Нет хуков, подходящих под этот фильтр.',
};
