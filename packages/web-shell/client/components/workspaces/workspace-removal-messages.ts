/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WORKSPACE_REMOVAL_MESSAGES_EN: Record<string, string> = {
  'sidebar.removeWorkspacePrimaryDisabled':
    'Primary workspace cannot be removed',
  'sidebar.removeWorkspaceStaticDisabled':
    'This workspace cannot be removed at runtime',
  'sidebar.removeWorkspaceStartupNotice':
    'This workspace was passed via --workspace at startup. Removing it unloads it now and omits it from qwen daemon restart; if an external launch script passes --workspace, update it before restarting.',
};

export const WORKSPACE_REMOVAL_MESSAGES_ZH: Record<string, string> = {
  'sidebar.removeWorkspacePrimaryDisabled': '主工作区无法移除',
  'sidebar.removeWorkspaceStaticDisabled': '此工作区无法在运行时移除',
  'sidebar.removeWorkspaceStartupNotice':
    '此工作区通过启动参数 --workspace 传入。移除后会立即卸载且不再由 qwen daemon restart 恢复；若外部脚本或服务固定传入了 --workspace，重启前请同步更新。',
};

export const WORKSPACE_REMOVAL_MESSAGES_RU: Record<string, string> = {
  'sidebar.removeWorkspacePrimaryDisabled':
    'Основную рабочую область нельзя удалить',
  'sidebar.removeWorkspaceStaticDisabled':
    'Эту рабочую область нельзя удалить во время работы',
  'sidebar.removeWorkspaceStartupNotice':
    'Эта рабочая область была передана через --workspace при запуске. После удаления она сразу выгрузится и не будет восстановлена командой qwen daemon restart; если внешний скрипт запуска передаёт --workspace, обновите его перед перезапуском.',
};
