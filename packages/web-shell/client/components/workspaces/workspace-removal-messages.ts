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
  'sidebar.removeWorkspaceDiscoveryRecordWarning':
    'The workspace was removed, but the daemon could not update its discovery record. `qwen daemon restart` may still replay it until the record is writable.',
};
export const WORKSPACE_REMOVAL_MESSAGES_JA: Record<string, string> = {
  'sidebar.removeWorkspacePrimaryDisabled':
    'プライマリワークスペースは削除できません',
  'sidebar.removeWorkspaceStaticDisabled':
    'このワークスペースは実行中には削除できません',
  'sidebar.removeWorkspaceStartupNotice':
    'このワークスペースは起動時に --workspace で指定されました。削除すると今すぐアンロードされ、qwen daemon restart の対象からも除外されます。外部の起動スクリプトが --workspace を渡している場合は、再起動前にそのスクリプトを更新してください。',
  'sidebar.removeWorkspaceDiscoveryRecordWarning':
    'ワークスペースは削除されましたが、デーモンが検出レコードを更新できませんでした。レコードが書き込み可能になるまで、`qwen daemon restart` で再登録される可能性があります。',
};

export const WORKSPACE_REMOVAL_MESSAGES_ZH: Record<string, string> = {
  'sidebar.removeWorkspacePrimaryDisabled': '主工作区无法移除',
  'sidebar.removeWorkspaceStaticDisabled': '此工作区无法在运行时移除',
  'sidebar.removeWorkspaceStartupNotice':
    '此工作区通过启动参数 --workspace 传入。移除后会立即卸载且不再由 qwen daemon restart 恢复；若外部脚本或服务固定传入了 --workspace，重启前请同步更新。',
  'sidebar.removeWorkspaceDiscoveryRecordWarning':
    '工作区已移除，但 daemon 未能更新它的发现记录。在记录可写之前，qwen daemon restart 仍可能恢复它。',
};

export const WORKSPACE_REMOVAL_MESSAGES_RU: Record<string, string> = {
  'sidebar.removeWorkspacePrimaryDisabled':
    'Основную рабочую область нельзя удалить',
  'sidebar.removeWorkspaceStaticDisabled':
    'Эту рабочую область нельзя удалить во время работы',
  'sidebar.removeWorkspaceStartupNotice':
    'Эта рабочая область была передана через --workspace при запуске. После удаления она сразу выгрузится и не будет восстановлена командой qwen daemon restart; если внешний скрипт запуска передаёт --workspace, обновите его перед перезапуском.',
  'sidebar.removeWorkspaceDiscoveryRecordWarning':
    'Рабочая область удалена, но демон не смог обновить свою запись обнаружения. Команда qwen daemon restart может восстановить её, пока запись недоступна для записи.',
};
