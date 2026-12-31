/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_EN: Record<
  string,
  MessageEntry
> = {
  'managedImport.menu.import': 'Import to Managed',
  'managedImport.menu.open': 'Open in Managed',
  'managedImport.menu.importing': 'Importing to Managed…',
  'managedImport.sidebar.openDialog': 'Import local workspaces & assets',
  'managedImport.dialog.title': 'Import Local Workspaces & Assets to Managed',
  'managedImport.dialog.description':
    'Share trusted local daemon workspaces with Managed mode or explicitly sync host skills, MCP servers, and hooks into isolated Managed storage.',
  'managedImport.tab.workspaces': 'Workspaces',
  'managedImport.tab.assets': 'Local Assets',
  'managedImport.workspaces.empty':
    'No trusted local workspaces are available to import.',
  'managedImport.workspaces.selectAll': 'Select all unimported',
  'managedImport.workspaces.clearSelection': 'Clear selection',
  'managedImport.workspaces.importSelected': (v) =>
    `Import selected (${v?.['count'] ?? 0})`,
  'managedImport.workspaces.importingSelected': 'Importing…',
  'managedImport.workspaces.status.imported': 'Imported',
  'managedImport.workspaces.status.notImported': 'Not imported',
  'managedImport.workspaces.status.importing': 'Importing…',
  'managedImport.workspaces.status.failed': 'Failed',
  'managedImport.workspaces.action.open': 'Open',
  'managedImport.workspaces.action.import': 'Import',
  'managedImport.toast.imported': (v) =>
    `Imported "${v?.['name'] ?? ''}" to Managed.`,
  'managedImport.toast.opened': (v) =>
    `Opened "${v?.['name'] ?? ''}" in Managed.`,
  'managedImport.toast.failed': (v) =>
    `Failed to import "${v?.['name'] ?? ''}": ${v?.['error'] ?? ''}`,
  'managedImport.toast.batchComplete': (v) =>
    `Managed import complete: ${v?.['imported'] ?? 0} imported, ${v?.['reused'] ?? 0} already imported, ${v?.['failed'] ?? 0} failed.`,
  'managedImport.assets.targetWorkspace': 'Target Managed workspace',
  'managedImport.assets.skillDestination': 'Skill destination',
  'managedImport.assets.skillTarget.workerHome':
    'Isolated worker home (all Managed sessions)',
  'managedImport.assets.skillTarget.workspace':
    'Selected local workspace (.qwen/skills)',
  'managedImport.assets.refresh': 'Refresh',
  'managedImport.assets.loading': 'Scanning local user assets…',
  'managedImport.assets.unavailable':
    'Local asset bridge is unavailable for this Managed gateway.',
  'managedImport.assets.isolationNote':
    'Host ~/.qwen/ is read-only here. Skills are copied without symlinks; MCP and hooks write to isolated Managed manifests without modifying host settings.',
  'managedImport.assets.section.skills': 'User Skills',
  'managedImport.assets.section.mcp': 'MCP Servers (Executable)',
  'managedImport.assets.section.hooks': 'Hooks (Executable)',
  'managedImport.assets.emptySection': 'None found in host ~/.qwen/.',
  'managedImport.assets.status.synced': 'Synced',
  'managedImport.assets.status.outdated': 'Update available',
  'managedImport.assets.status.conflict': 'Conflict',
  'managedImport.assets.status.notSynced': 'Not synced',
  'managedImport.assets.status.incompatible': 'Incompatible',
  'managedImport.assets.confirmExecutableLabel':
    'I reviewed the selected executable MCP servers and hooks and confirm syncing them to isolated Managed manifests.',
  'managedImport.assets.syncButton': (v) =>
    `Sync selected (${v?.['count'] ?? 0})`,
  'managedImport.assets.syncing': 'Syncing…',
  'managedImport.assets.syncSuccess': (v) =>
    `Synced ${v?.['synced'] ?? 0} item(s) (${v?.['unchanged'] ?? 0} unchanged, ${v?.['conflicts'] ?? 0} conflicts).`,
  'managedImport.assets.restartNotice':
    'MCP and hook manifest changes apply to newly started Managed Runtime workers.',
  'managedImport.assets.close': 'Close',
};
export const LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_JA: Record<
  string,
  MessageEntry
> = {
  'managedImport.menu.import': 'Managed にインポート',
  'managedImport.menu.open': 'Managed で開く',
  'managedImport.menu.importing': 'Managed にインポート中…',
  'managedImport.sidebar.openDialog':
    'ローカルのワークスペースとアセットをインポート',
  'managedImport.dialog.title':
    'ローカルのワークスペースとアセットを Managed にインポート',
  'managedImport.dialog.description':
    '信頼できるローカルデーモンのワークスペースを Managed モードと共有するか、ホストのスキル、MCP サーバー、フックを分離された Managed ストレージに明示的に同期します。',
  'managedImport.tab.workspaces': 'ワークスペース',
  'managedImport.tab.assets': 'ローカルアセット',
  'managedImport.workspaces.empty':
    'インポートできる信頼済みのローカルワークスペースはありません。',
  'managedImport.workspaces.selectAll': '未インポートのものをすべて選択',
  'managedImport.workspaces.clearSelection': '選択をクリア',
  'managedImport.workspaces.importSelected': (v) =>
    `選択項目をインポート (${v?.['count'] ?? 0})`,
  'managedImport.workspaces.importingSelected': 'インポート中…',
  'managedImport.workspaces.status.imported': 'インポート済み',
  'managedImport.workspaces.status.notImported': '未インポート',
  'managedImport.workspaces.status.importing': 'インポート中…',
  'managedImport.workspaces.status.failed': '失敗',
  'managedImport.workspaces.action.open': '開く',
  'managedImport.workspaces.action.import': 'インポート',
  'managedImport.toast.imported': (v) =>
    `インポートしました "${v?.['name'] ?? ''}" を Managed に。`,
  'managedImport.toast.opened': (v) =>
    `開きました "${v?.['name'] ?? ''}"(Managed 内)。`,
  'managedImport.toast.failed': (v) =>
    `インポートに失敗しました: "${v?.['name'] ?? ''}": ${v?.['error'] ?? ''}`,
  'managedImport.toast.batchComplete': (v) =>
    `マネージドのインポートが完了しました: ${v?.['imported'] ?? 0} 取り込み済み、 ${v?.['reused'] ?? 0} インポート済み、 ${v?.['failed'] ?? 0} 失敗。`,
  'managedImport.assets.targetWorkspace': '対象の Managed ワークスペース',
  'managedImport.assets.skillDestination': 'スキルの保存先',
  'managedImport.assets.skillTarget.workerHome':
    '分離されたワーカーホーム（すべてのマネージドセッション）',
  'managedImport.assets.skillTarget.workspace':
    '選択したローカルワークスペース (.qwen/skills)',
  'managedImport.assets.refresh': '更新',
  'managedImport.assets.loading': 'ローカルユーザーアセットをスキャン中…',
  'managedImport.assets.unavailable':
    'この Managed ゲートウェイではローカルアセットブリッジを利用できません。',
  'managedImport.assets.isolationNote':
    'ここではホストの ~/.qwen/ は読み取り専用です。スキルはシンボリックリンクなしでコピーされ、MCP とフックはホスト設定を変更せず、分離された Managed マニフェストに書き込まれます。',
  'managedImport.assets.section.skills': 'ユーザースキル',
  'managedImport.assets.section.mcp': 'MCP サーバー (実行可能)',
  'managedImport.assets.section.hooks': 'フック (実行可能)',
  'managedImport.assets.emptySection':
    'ホストの ~/.qwen/ には見つかりませんでした。',
  'managedImport.assets.status.synced': '同期済み',
  'managedImport.assets.status.outdated': 'アップデートがあります',
  'managedImport.assets.status.conflict': '競合',
  'managedImport.assets.status.notSynced': '未同期',
  'managedImport.assets.status.incompatible': '互換性なし',
  'managedImport.assets.confirmExecutableLabel':
    '選択された実行可能な MCP サーバーとフックを確認し、分離された Managed マニフェストへの同期を承認しました。',
  'managedImport.assets.syncButton': (v) =>
    `選択した項目を同期 (${v?.['count'] ?? 0})`,
  'managedImport.assets.syncing': '同期中…',
  'managedImport.assets.syncSuccess': (v) =>
    `同期済み ${v?.['synced'] ?? 0} 件 (${v?.['unchanged'] ?? 0} 変更なし、 ${v?.['conflicts'] ?? 0} 件の競合)。`,
  'managedImport.assets.restartNotice':
    'MCP とフックのマニフェストの変更は、新しく起動された Managed Runtime ワーカーに適用されます。',
  'managedImport.assets.close': '閉じる',
};

export const LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_ZH: Record<
  string,
  MessageEntry
> = {
  'managedImport.menu.import': '导入为托管工作区',
  'managedImport.menu.open': '在托管模式中打开',
  'managedImport.menu.importing': '正在导入到托管模式…',
  'managedImport.sidebar.openDialog': '导入本地工作区与资产',
  'managedImport.dialog.title': '将本地工作区与资产导入到托管模式',
  'managedImport.dialog.description':
    '将受信任的本地 Daemon 工作区共享给托管模式，或显式将宿主 ~/.qwen/ 中的 skills、MCP 服务器与 hooks 同步到隔离的托管存储。',
  'managedImport.tab.workspaces': '工作区',
  'managedImport.tab.assets': '本地资产',
  'managedImport.workspaces.empty': '没有可导入的受信任本地工作区。',
  'managedImport.workspaces.selectAll': '全选未导入',
  'managedImport.workspaces.clearSelection': '清空选择',
  'managedImport.workspaces.importSelected': (v) =>
    `导入所选（${v?.['count'] ?? 0}）`,
  'managedImport.workspaces.importingSelected': '正在导入…',
  'managedImport.workspaces.status.imported': '已导入',
  'managedImport.workspaces.status.notImported': '未导入',
  'managedImport.workspaces.status.importing': '导入中…',
  'managedImport.workspaces.status.failed': '失败',
  'managedImport.workspaces.action.open': '打开',
  'managedImport.workspaces.action.import': '导入',
  'managedImport.toast.imported': (v) =>
    `已将「${v?.['name'] ?? ''}」导入到托管模式。`,
  'managedImport.toast.opened': (v) =>
    `已在托管模式中打开「${v?.['name'] ?? ''}」。`,
  'managedImport.toast.failed': (v) =>
    `导入「${v?.['name'] ?? ''}」失败：${v?.['error'] ?? ''}`,
  'managedImport.toast.batchComplete': (v) =>
    `批量导入完成：新导入 ${v?.['imported'] ?? 0} 个，已复用 ${v?.['reused'] ?? 0} 个，失败 ${v?.['failed'] ?? 0} 个。`,
  'managedImport.assets.targetWorkspace': '目标托管工作区',
  'managedImport.assets.skillDestination': 'Skill 同步位置',
  'managedImport.assets.skillTarget.workerHome':
    '隔离的 Worker 主目录（所有托管会话可见）',
  'managedImport.assets.skillTarget.workspace':
    '所选本地工作区（.qwen/skills）',
  'managedImport.assets.refresh': '刷新',
  'managedImport.assets.loading': '正在扫描宿主用户资产…',
  'managedImport.assets.unavailable': '当前托管网关未启用本地资产桥接。',
  'managedImport.assets.isolationNote':
    '此处对宿主 ~/.qwen/ 严格只读。Skills 采用无符号链接常规文件复制；MCP 与 Hooks 写入隔离的托管清单，绝不修改宿主配置。',
  'managedImport.assets.section.skills': '用户级 Skills',
  'managedImport.assets.section.mcp': 'MCP 服务器（可执行）',
  'managedImport.assets.section.hooks': 'Hooks（可执行）',
  'managedImport.assets.emptySection': '宿主 ~/.qwen/ 中未发现相关配置。',
  'managedImport.assets.status.synced': '已同步',
  'managedImport.assets.status.outdated': '可更新',
  'managedImport.assets.status.conflict': '存在冲突',
  'managedImport.assets.status.notSynced': '未同步',
  'managedImport.assets.status.incompatible': '不兼容',
  'managedImport.assets.confirmExecutableLabel':
    '我已核对所选的可执行 MCP 服务器与 Hooks，确认将其同步到隔离的托管清单。',
  'managedImport.assets.syncButton': (v) => `同步所选（${v?.['count'] ?? 0}）`,
  'managedImport.assets.syncing': '正在同步…',
  'managedImport.assets.syncSuccess': (v) =>
    `已同步 ${v?.['synced'] ?? 0} 项（${v?.['unchanged'] ?? 0} 项无变化，${v?.['conflicts'] ?? 0} 项冲突）。`,
  'managedImport.assets.restartNotice':
    'MCP 与 Hook 清单更新将对新启动的托管 Runtime Worker 生效。',
  'managedImport.assets.close': '关闭',
};

export const LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_ZH_TW: Record<
  string,
  MessageEntry
> = {
  'managedImport.menu.import': '匯入為託管工作區',
  'managedImport.menu.open': '在託管模式中開啟',
  'managedImport.menu.importing': '正在匯入至託管模式…',
  'managedImport.sidebar.openDialog': '匯入本機工作區與資產',
  'managedImport.dialog.title': '將本機工作區與資產匯入至託管模式',
  'managedImport.dialog.description':
    '將受信任的本機 Daemon 工作區共享給託管模式，或明確將宿主 ~/.qwen/ 中的 skills、MCP 伺服器與 hooks 同步至隔離的託管儲存空間。',
  'managedImport.tab.workspaces': '工作區',
  'managedImport.tab.assets': '本機資產',
  'managedImport.workspaces.empty': '沒有可匯入的受信任本機工作區。',
  'managedImport.workspaces.selectAll': '全選未匯入',
  'managedImport.workspaces.clearSelection': '清除選取',
  'managedImport.workspaces.importSelected': (v) =>
    `匯入所選（${v?.['count'] ?? 0}）`,
  'managedImport.workspaces.importingSelected': '正在匯入…',
  'managedImport.workspaces.status.imported': '已匯入',
  'managedImport.workspaces.status.notImported': '未匯入',
  'managedImport.workspaces.status.importing': '匯入中…',
  'managedImport.workspaces.status.failed': '失敗',
  'managedImport.workspaces.action.open': '開啟',
  'managedImport.workspaces.action.import': '匯入',
  'managedImport.toast.imported': (v) =>
    `已將「${v?.['name'] ?? ''}」匯入至託管模式。`,
  'managedImport.toast.opened': (v) =>
    `已在託管模式中開啟「${v?.['name'] ?? ''}」。`,
  'managedImport.toast.failed': (v) =>
    `匯入「${v?.['name'] ?? ''}」失敗：${v?.['error'] ?? ''}`,
  'managedImport.toast.batchComplete': (v) =>
    `批次匯入完成：新匯入 ${v?.['imported'] ?? 0} 個，已重用 ${v?.['reused'] ?? 0} 個，失敗 ${v?.['failed'] ?? 0} 個。`,
  'managedImport.assets.targetWorkspace': '目標託管工作區',
  'managedImport.assets.skillDestination': 'Skill 同步位置',
  'managedImport.assets.skillTarget.workerHome':
    '隔離的 Worker 主目錄（所有託管工作階段可見）',
  'managedImport.assets.skillTarget.workspace':
    '所選本機工作區（.qwen/skills）',
  'managedImport.assets.refresh': '重新整理',
  'managedImport.assets.loading': '正在掃描宿主使用者資產…',
  'managedImport.assets.unavailable': '目前託管閘道未啟用本機資產橋接。',
  'managedImport.assets.isolationNote':
    '此處對宿主 ~/.qwen/ 嚴格唯讀。Skills 採用無符號連結一般檔案複製；MCP 與 Hooks 寫入隔離的託管清單，絕不修改宿主設定。',
  'managedImport.assets.section.skills': '使用者層級 Skills',
  'managedImport.assets.section.mcp': 'MCP 伺服器（可執行）',
  'managedImport.assets.section.hooks': 'Hooks（可執行）',
  'managedImport.assets.emptySection': '宿主 ~/.qwen/ 中未找到相關設定。',
  'managedImport.assets.status.synced': '已同步',
  'managedImport.assets.status.outdated': '可更新',
  'managedImport.assets.status.conflict': '存在衝突',
  'managedImport.assets.status.notSynced': '未同步',
  'managedImport.assets.status.incompatible': '不相容',
  'managedImport.assets.confirmExecutableLabel':
    '我已檢視所選的可執行 MCP 伺服器與 Hooks，確認將其同步至隔離的託管清單。',
  'managedImport.assets.syncButton': (v) => `同步所選（${v?.['count'] ?? 0}）`,
  'managedImport.assets.syncing': '正在同步…',
  'managedImport.assets.syncSuccess': (v) =>
    `已同步 ${v?.['synced'] ?? 0} 項（${v?.['unchanged'] ?? 0} 項無變更，${v?.['conflicts'] ?? 0} 項衝突）。`,
  'managedImport.assets.restartNotice':
    'MCP 與 Hook 清單更新將對新啟動的託管 Runtime Worker 生效。',
  'managedImport.assets.close': '關閉',
};

export const LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_RU: Record<
  string,
  MessageEntry
> = {
  'managedImport.menu.import': 'Импортировать в Managed',
  'managedImport.menu.open': 'Открыть в Managed',
  'managedImport.menu.importing': 'Импорт в Managed…',
  'managedImport.sidebar.openDialog': 'Импорт локальных пространств и активов',
  'managedImport.dialog.title':
    'Импорт локальных рабочих пространств и активов в Managed',
  'managedImport.dialog.description':
    'Подключите доверенные локальные рабочие пространства Daemon к режиму Managed или явно синхронизируйте skills, MCP-серверы и hooks из ~/.qwen/ в изолированное хранилище Managed.',
  'managedImport.tab.workspaces': 'Рабочие пространства',
  'managedImport.tab.assets': 'Локальные активы',
  'managedImport.workspaces.empty':
    'Нет доверенных локальных рабочих пространств для импорта.',
  'managedImport.workspaces.selectAll': 'Выбрать все неимпортированные',
  'managedImport.workspaces.clearSelection': 'Сбросить выбор',
  'managedImport.workspaces.importSelected': (v) =>
    `Импортировать выбранные (${v?.['count'] ?? 0})`,
  'managedImport.workspaces.importingSelected': 'Импорт…',
  'managedImport.workspaces.status.imported': 'Импортировано',
  'managedImport.workspaces.status.notImported': 'Не импортировано',
  'managedImport.workspaces.status.importing': 'Импорт…',
  'managedImport.workspaces.status.failed': 'Ошибка',
  'managedImport.workspaces.action.open': 'Открыть',
  'managedImport.workspaces.action.import': 'Импорт',
  'managedImport.toast.imported': (v) =>
    `Пространство «${v?.['name'] ?? ''}» импортировано в Managed.`,
  'managedImport.toast.opened': (v) =>
    `Пространство «${v?.['name'] ?? ''}» открыто в Managed.`,
  'managedImport.toast.failed': (v) =>
    `Не удалось импортировать «${v?.['name'] ?? ''}»: ${v?.['error'] ?? ''}`,
  'managedImport.toast.batchComplete': (v) =>
    `Импорт завершён: импортировано ${v?.['imported'] ?? 0}, уже были ${v?.['reused'] ?? 0}, ошибок ${v?.['failed'] ?? 0}.`,
  'managedImport.assets.targetWorkspace': 'Целевое пространство Managed',
  'managedImport.assets.skillDestination': 'Назначение skills',
  'managedImport.assets.skillTarget.workerHome':
    'Изолированный каталог worker-home (для всех сессий Managed)',
  'managedImport.assets.skillTarget.workspace':
    'Выбранное локальное пространство (.qwen/skills)',
  'managedImport.assets.refresh': 'Обновить',
  'managedImport.assets.loading': 'Сканирование пользовательских активов…',
  'managedImport.assets.unavailable':
    'Мост локальных активов недоступен для этого шлюза Managed.',
  'managedImport.assets.isolationNote':
    'Каталог ~/.qwen/ хоста используется только для чтения. Skills копируются без симлинков; MCP и hooks записываются в изолированные манифесты Managed без изменения настроек хоста.',
  'managedImport.assets.section.skills': 'Пользовательские Skills',
  'managedImport.assets.section.mcp': 'MCP-серверы (исполняемые)',
  'managedImport.assets.section.hooks': 'Hooks (исполняемые)',
  'managedImport.assets.emptySection': 'В ~/.qwen/ ничего не найдено.',
  'managedImport.assets.status.synced': 'Синхронизировано',
  'managedImport.assets.status.outdated': 'Есть обновление',
  'managedImport.assets.status.conflict': 'Конфликт',
  'managedImport.assets.status.notSynced': 'Не синхронизировано',
  'managedImport.assets.status.incompatible': 'Несовместимо',
  'managedImport.assets.confirmExecutableLabel':
    'Я проверил выбранные исполняемые MCP-серверы и hooks и подтверждаю их синхронизацию в изолированные манифесты Managed.',
  'managedImport.assets.syncButton': (v) =>
    `Синхронизировать выбранные (${v?.['count'] ?? 0})`,
  'managedImport.assets.syncing': 'Синхронизация…',
  'managedImport.assets.syncSuccess': (v) =>
    `Синхронизировано: ${v?.['synced'] ?? 0} (без изменений: ${v?.['unchanged'] ?? 0}, конфликтов: ${v?.['conflicts'] ?? 0}).`,
  'managedImport.assets.restartNotice':
    'Обновления манифестов MCP и hooks применяются к новым рабочим процессам Managed Runtime.',
  'managedImport.assets.close': 'Закрыть',
};

export const LOCAL_WORKSPACE_MANAGED_IMPORT_MESSAGES_AR: Record<
  string,
  MessageEntry
> = {
  'managedImport.menu.import': 'استيراد إلى الوضع المُدار',
  'managedImport.menu.open': 'فتح في الوضع المُدار',
  'managedImport.menu.importing': 'جارٍ الاستيراد إلى الوضع المُدار…',
  'managedImport.sidebar.openDialog': 'استيراد مساحات العمل والأصول المحلية',
  'managedImport.dialog.title':
    'استيراد مساحات العمل والأصول المحلية إلى الوضع المُدار',
  'managedImport.dialog.description':
    'شارك مساحات عمل Daemon المحلية الموثوقة مع الوضع المُدار أو زامن المهارات وخوادم MCP والخطافات من ~/.qwen/ بشكل صريح إلى التخزين المُدار المعزول.',
  'managedImport.tab.workspaces': 'مساحات العمل',
  'managedImport.tab.assets': 'الأصول المحلية',
  'managedImport.workspaces.empty':
    'لا توجد مساحات عمل محلية موثوقة متاحة للاستيراد.',
  'managedImport.workspaces.selectAll': 'تحديد جميع غير المستوردة',
  'managedImport.workspaces.clearSelection': 'مسح التحديد',
  'managedImport.workspaces.importSelected': (v) =>
    `استيراد المحدد (${v?.['count'] ?? 0})`,
  'managedImport.workspaces.importingSelected': 'جارٍ الاستيراد…',
  'managedImport.workspaces.status.imported': 'تم الاستيراد',
  'managedImport.workspaces.status.notImported': 'غير مستورد',
  'managedImport.workspaces.status.importing': 'جارٍ الاستيراد…',
  'managedImport.workspaces.status.failed': 'فشل',
  'managedImport.workspaces.action.open': 'فتح',
  'managedImport.workspaces.action.import': 'استيراد',
  'managedImport.toast.imported': (v) =>
    `تم استيراد «${v?.['name'] ?? ''}» إلى الوضع المُدار.`,
  'managedImport.toast.opened': (v) =>
    `تم فتح «${v?.['name'] ?? ''}» في الوضع المُدار.`,
  'managedImport.toast.failed': (v) =>
    `فشل استيراد «${v?.['name'] ?? ''}»: ${v?.['error'] ?? ''}`,
  'managedImport.toast.batchComplete': (v) =>
    `اكتمل الاستيراد المجمع: ${v?.['imported'] ?? 0} مستوردة، ${v?.['reused'] ?? 0} مستوردة مسبقاً، ${v?.['failed'] ?? 0} فشلت.`,
  'managedImport.assets.targetWorkspace': 'مساحة العمل المُدارة المستهدفة',
  'managedImport.assets.skillDestination': 'وجهة المهارات',
  'managedImport.assets.skillTarget.workerHome':
    'دليل worker-home المعزول (لجميع الجلسات المُدارة)',
  'managedImport.assets.skillTarget.workspace':
    'مساحة العمل المحلية المحددة (.qwen/skills)',
  'managedImport.assets.refresh': 'تحديث',
  'managedImport.assets.loading': 'جارٍ فحص أصول المستخدم المحلية…',
  'managedImport.assets.unavailable':
    'جسر الأصول المحلية غير متاح لهذه البوابة المُدارة.',
  'managedImport.assets.isolationNote':
    'يُقرأ ~/.qwen/ على المضيف للقراءة فقط. تُنسخ المهارات دون روابط رمزية؛ وتُكتب قوائم MCP والخطافات في ملفات مُدارة معزولة دون تعديل إعدادات المضيف.',
  'managedImport.assets.section.skills': 'مهارات المستخدم',
  'managedImport.assets.section.mcp': 'خوادم MCP (قابلة للتنفيذ)',
  'managedImport.assets.section.hooks': 'الخطافات (قابلة للتنفيذ)',
  'managedImport.assets.emptySection': 'لم يُعثر على عناصر في ~/.qwen/.',
  'managedImport.assets.status.synced': 'متزامن',
  'managedImport.assets.status.outdated': 'يتوفر تحديث',
  'managedImport.assets.status.conflict': 'تعارض',
  'managedImport.assets.status.notSynced': 'غير متزامن',
  'managedImport.assets.status.incompatible': 'غير متوافق',
  'managedImport.assets.confirmExecutableLabel':
    'راجعت خوادم MCP والخطافات القابلة للتنفيذ المحددة وأؤكد مزامنتها إلى القوائم المُدارة المعزولة.',
  'managedImport.assets.syncButton': (v) =>
    `مزامنة المحدد (${v?.['count'] ?? 0})`,
  'managedImport.assets.syncing': 'جارٍ المزامنة…',
  'managedImport.assets.syncSuccess': (v) =>
    `تمت مزامنة ${v?.['synced'] ?? 0} عنصر (${v?.['unchanged'] ?? 0} دون تغيير، ${v?.['conflicts'] ?? 0} تعارضات).`,
  'managedImport.assets.restartNotice':
    'تُطبّق تحديثات قوائم MCP والخطافات على عمليات Managed Runtime التي تبدأ حديثاً.',
  'managedImport.assets.close': 'إغلاق',
};
