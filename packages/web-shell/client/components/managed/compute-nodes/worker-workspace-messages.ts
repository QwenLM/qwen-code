/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n, type WebShellLanguage } from '../../../i18n';

export interface WorkerWorkspaceMessages {
  readonly changedFiles: (count: number) => string;
  readonly removeConfirmation: string;
  readonly upgradeWorker: string;
  readonly managementUnavailable: string;
  readonly executionLocationLabel: string;
  readonly localTargetTitle: string;
  readonly localTargetDescription: string;
  readonly remoteTargetTitle: string;
  readonly remoteTargetDescription: string;
  readonly onlineCount: (count: number) => string;
  readonly chooseNodeLabel: string;
  readonly cpuCount: (count: number) => string;
  readonly memoryFree: (size: string) => string;
  readonly rootFree: (size: string) => string;
  readonly directoryFree: (size: string) => string;
  readonly lowResources: string;
  readonly noOnlineNodesNotice: string;
  readonly refreshNodes: string;
  readonly refreshingNodes: string;
  readonly continueOnNode: (nodeName: string) => string;
  readonly bindRemoteDirectoryAction: string;
  readonly cancel: string;
  readonly gatewayPairHint: string;
  readonly bindingTimeout: string;
  readonly moreAllowedRoots: (count: number) => string;
  readonly localBadge: string;
  readonly remoteWorkerBadge: string;
  readonly statusOnline: string;
  readonly statusDraining: string;
  readonly statusUnknown: string;
  readonly statusUnknownLastKnown: (lastKnownLabel: string) => string;
  readonly statusOffline: string;
  readonly statusRevoked: string;
  readonly versionOutdatedBadge: string;
  readonly versionTooltip: (
    versionLabel: string,
    protocolVersion: number,
  ) => string;
  readonly versionOutdatedTooltip: (
    versionLabel: string,
    expectedLabel: string,
    protocolVersion: number,
  ) => string;
  readonly statusBusy: string;
  readonly badgeStatusSuffix: (statusLabel: string) => string;
  readonly capacitySessions: (
    active: number | null | undefined,
    max: number,
  ) => string;
  readonly capacityTurns: (
    active: number | null | undefined,
    max: number,
  ) => string;
  readonly tooltipLocal: (label: string) => string;
  readonly tooltipRemote: (
    label: string,
    nodeName: string | undefined,
    statusLabel: string | undefined,
    remotePath: string | undefined,
    capacityLabel?: string,
  ) => string;
  readonly ariaRemoteWorkspace: (
    label: string,
    nodeName: string | undefined,
  ) => string;
  readonly ariaLocalWorkspace: (label: string) => string;
  readonly nodeLookupFailed: string;
  readonly standaloneRemoteHostLabel: string;
  readonly standaloneRemotePathLabel: string;
  readonly standaloneLocalHostLabel: string;
  readonly workerEnvironment: string;
  readonly executionEnvironment: string;
  readonly modelShell: string;
  readonly approvalRequired: string;
}

const EN_MESSAGES: WorkerWorkspaceMessages = {
  changedFiles: (count) => `${count} changed ${count === 1 ? 'file' : 'files'}`,
  removeConfirmation:
    'Remove this workspace? Remote files and session history will not be deleted. Adding the same directory again creates a new workspace.',
  upgradeWorker:
    'Upgrade the Worker, then use Add workspace to select the original directory on the same node again. Do not remove this workspace.',
  managementUnavailable:
    'Renaming and removal are unavailable for this workspace.',
  executionLocationLabel: 'Execution location',
  localTargetTitle: 'This machine (Local)',
  localTargetDescription: 'Use a folder on this server',
  remoteTargetTitle: 'Remote Worker node',
  remoteTargetDescription: 'Bind a folder on a connected remote machine',
  onlineCount: (count) => `${count} online`,
  chooseNodeLabel: 'Select a remote worker node',
  cpuCount: (n) => `${n} ${n === 1 ? 'CPU' : 'CPUs'}`,
  memoryFree: (size) => `${size} RAM available`,
  rootFree: (size) => `Root: ${size} free`,
  directoryFree: (size) => `Folder: ${size} free`,
  lowResources: 'Low resources',
  noOnlineNodesNotice:
    'No remote worker nodes are currently online. Reconnect the worker on your remote machine or refresh below.',
  refreshNodes: 'Refresh nodes',
  refreshingNodes: 'Refreshing…',
  continueOnNode: (nodeName) => `Continue on ${nodeName}`,
  bindRemoteDirectoryAction: 'Choose folder on remote node…',
  cancel: 'Cancel',
  gatewayPairHint:
    'In the project folder on the remote computer, run qwen worker connect --server <gateway-url> --start and ask the gateway administrator to approve the pairing code.',
  bindingTimeout:
    'Workspace binding timed out after 30 seconds. Check the workspace list before retrying.',
  moreAllowedRoots: (count) => `+${count} more`,
  localBadge: 'This machine',
  remoteWorkerBadge: 'Remote worker',
  statusOnline: 'Online',
  statusDraining: 'Draining',
  statusUnknown: 'Unknown',
  statusUnknownLastKnown: (lastKnownLabel) =>
    `Status unavailable · last known: ${lastKnownLabel}`,
  statusOffline: 'Offline',
  statusRevoked: 'Revoked',
  versionOutdatedBadge: 'Update recommended',
  versionTooltip: (versionLabel, protocolVersion) =>
    `Worker ${versionLabel} · protocol v${protocolVersion}`,
  versionOutdatedTooltip: (versionLabel, expectedLabel, protocolVersion) =>
    `Worker ${versionLabel} (protocol v${protocolVersion}) is older than local Managed Agent ${expectedLabel}. Update qwen on the worker host and restart it.`,
  statusBusy: 'Busy',
  badgeStatusSuffix: (statusLabel) => ` (${statusLabel})`,
  capacitySessions: (active, max) => `${active ?? 0}/${max} sessions`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} turns`,
  tooltipLocal: (label) => `${label} · This machine (Local)`,
  tooltipRemote: (label, nodeName, statusLabel, remotePath, capacityLabel) => {
    const hostPart = nodeName
      ? statusLabel
        ? `Remote worker: ${nodeName} (${statusLabel})`
        : `Remote worker: ${nodeName}`
      : 'Remote worker';
    const capacityPart = capacityLabel ? ` · ${capacityLabel}` : '';
    return remotePath
      ? `${label} · ${hostPart}${capacityPart} · ${remotePath}`
      : `${label} · ${hostPart}${capacityPart}`;
  },
  ariaRemoteWorkspace: (label, nodeName) =>
    nodeName
      ? `${label}, remote worker workspace on ${nodeName}`
      : `${label}, remote worker workspace`,
  ariaLocalWorkspace: (label) => `${label}, local workspace on this machine`,
  nodeLookupFailed: 'Could not refresh remote worker nodes.',
  standaloneRemoteHostLabel: 'Remote worker',
  standaloneRemotePathLabel: 'Remote path',
  standaloneLocalHostLabel: 'This machine',
  workerEnvironment: 'Worker environment',
  executionEnvironment: 'Execution environment',
  modelShell: 'Model Shell',
  approvalRequired: 'Approval required',
};

const ZH_CN_MESSAGES: WorkerWorkspaceMessages = {
  changedFiles: (count) => `${count} 个文件有变更`,
  removeConfirmation:
    '确认移除此工作区？不会删除远程文件和会话历史。重新添加同一目录会创建新的工作区。',
  upgradeWorker:
    '请升级 Worker，然后通过“添加工作区”重新选择同一节点上的原目录。请勿移除此工作区。',
  managementUnavailable: '此工作区暂不支持重命名和移除。',
  executionLocationLabel: '执行位置',
  localTargetTitle: '本机（Local）',
  localTargetDescription: '使用当前服务器上的目录',
  remoteTargetTitle: '远程 Worker 节点',
  remoteTargetDescription: '绑定已连接远程设备上的目录',
  onlineCount: (count) => `${count} 台在线`,
  chooseNodeLabel: '选择远程 Worker 节点',
  cpuCount: (n) => `${n} 核`,
  memoryFree: (size) => `可用内存 ${size}`,
  rootFree: (size) => `根目录可用 ${size}`,
  directoryFree: (size) => `当前目录可用 ${size}`,
  lowResources: '资源紧张',
  noOnlineNodesNotice:
    '当前没有在线的远程 Worker 节点。请在远端设备上重连 Worker，或点击下方刷新。',
  refreshNodes: '刷新节点',
  refreshingNodes: '正在刷新…',
  continueOnNode: (nodeName) => `在 ${nodeName} 上绑定目录`,
  bindRemoteDirectoryAction: '在远程节点上选择目录…',
  cancel: '取消',
  gatewayPairHint:
    '请在远程电脑的项目目录中运行 qwen worker connect --server <网关地址> --start，然后请网关管理员批准配对码。',
  bindingTimeout: '绑定工作区已超时（30 秒）。请先检查工作区列表再重试。',
  moreAllowedRoots: (count) => `另有 ${count} 个`,
  localBadge: '本机',
  remoteWorkerBadge: '远程节点',
  statusOnline: '在线',
  statusDraining: '排空中',
  statusUnknown: '未知',
  statusUnknownLastKnown: (lastKnownLabel) =>
    `状态暂不可用 · 上次已知：${lastKnownLabel}`,
  statusOffline: '离线',
  statusRevoked: '已吊销',
  versionOutdatedBadge: '建议升级',
  versionTooltip: (versionLabel, protocolVersion) =>
    `Worker ${versionLabel} · 协议 v${protocolVersion}`,
  versionOutdatedTooltip: (versionLabel, expectedLabel, protocolVersion) =>
    `Worker ${versionLabel}（协议 v${protocolVersion}）低于当前本地 Managed Agent ${expectedLabel}，建议在 Worker 主机升级 qwen 并重启。`,
  statusBusy: '忙碌',
  badgeStatusSuffix: (statusLabel) => `（${statusLabel}）`,
  capacitySessions: (active, max) => `${active ?? 0}/${max} 会话`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} 轮次`,
  tooltipLocal: (label) => `${label} · 本机`,
  tooltipRemote: (label, nodeName, statusLabel, remotePath, capacityLabel) => {
    const hostPart = nodeName
      ? statusLabel
        ? `远程节点：${nodeName}（${statusLabel}）`
        : `远程节点：${nodeName}`
      : '远程节点';
    const capacityPart = capacityLabel ? ` · ${capacityLabel}` : '';
    return remotePath
      ? `${label} · ${hostPart}${capacityPart} · ${remotePath}`
      : `${label} · ${hostPart}${capacityPart}`;
  },
  ariaRemoteWorkspace: (label, nodeName) =>
    nodeName
      ? `${label}，远程 Worker 工作区，位于 ${nodeName}`
      : `${label}，远程 Worker 工作区`,
  ariaLocalWorkspace: (label) => `${label}，本机工作区`,
  nodeLookupFailed: '刷新远程 Worker 节点失败。',
  standaloneRemoteHostLabel: '远程节点',
  standaloneRemotePathLabel: '远程路径',
  standaloneLocalHostLabel: '本机',
  workerEnvironment: 'Worker 环境',
  executionEnvironment: '执行环境',
  modelShell: '模型 Shell',
  approvalRequired: '需要审批',
};

const ZH_TW_MESSAGES: WorkerWorkspaceMessages = {
  changedFiles: (count) => `${count} 個檔案有變更`,
  removeConfirmation:
    '確定移除此工作區？不會刪除遠端檔案和工作階段記錄。再次新增相同目錄會建立新的工作區。',
  upgradeWorker:
    '請升級 Worker，然後透過「新增工作區」重新選擇同一節點上的原目錄。請勿移除此工作區。',
  managementUnavailable: '此工作區暫不支援重新命名和移除。',
  executionLocationLabel: '執行位置',
  localTargetTitle: '本機（Local）',
  localTargetDescription: '使用目前伺服器上的目錄',
  remoteTargetTitle: '遠端 Worker 節點',
  remoteTargetDescription: '繫結已連線遠端裝置上的目錄',
  onlineCount: (count) => `${count} 台線上`,
  chooseNodeLabel: '選擇遠端 Worker 節點',
  cpuCount: (n) => `${n} 核心`,
  memoryFree: (size) => `可用記憶體 ${size}`,
  rootFree: (size) => `根目錄可用 ${size}`,
  directoryFree: (size) => `目前目錄可用 ${size}`,
  lowResources: '資源吃緊',
  noOnlineNodesNotice:
    '目前沒有線上的遠端 Worker 節點。請在遠端裝置上重新連線 Worker，或點擊下方重新整理。',
  refreshNodes: '重新整理節點',
  refreshingNodes: '重新整理中…',
  continueOnNode: (nodeName) => `在 ${nodeName} 上繫結目錄`,
  bindRemoteDirectoryAction: '在遠端節點上選擇目錄…',
  cancel: '取消',
  gatewayPairHint:
    '請在遠端電腦的專案目錄中執行 qwen worker connect --server <閘道位址> --start，然後請閘道管理員核准配對碼。',
  bindingTimeout: '綁定工作區已逾時（30 秒）。請先檢查工作區清單再重試。',
  moreAllowedRoots: (count) => `另有 ${count} 個`,
  localBadge: '本機',
  remoteWorkerBadge: '遠端節點',
  statusOnline: '線上',
  statusDraining: '排空中',
  statusUnknown: '未知',
  statusUnknownLastKnown: (lastKnownLabel) =>
    `狀態暫不可用 · 上次已知：${lastKnownLabel}`,
  statusOffline: '離線',
  statusRevoked: '已撤銷',
  versionOutdatedBadge: '建議升級',
  versionTooltip: (versionLabel, protocolVersion) =>
    `Worker ${versionLabel} · 協定 v${protocolVersion}`,
  versionOutdatedTooltip: (versionLabel, expectedLabel, protocolVersion) =>
    `Worker ${versionLabel}（協定 v${protocolVersion}）低於目前本機 Managed Agent ${expectedLabel}，建議在 Worker 主機升級 qwen 並重啟。`,
  statusBusy: '忙碌',
  badgeStatusSuffix: (statusLabel) => `（${statusLabel}）`,
  capacitySessions: (active, max) => `${active ?? 0}/${max} 會話`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} 輪次`,
  tooltipLocal: (label) => `${label} · 本機`,
  tooltipRemote: (label, nodeName, statusLabel, remotePath, capacityLabel) => {
    const hostPart = nodeName
      ? statusLabel
        ? `遠端節點：${nodeName}（${statusLabel}）`
        : `遠端節點：${nodeName}`
      : '遠端節點';
    const capacityPart = capacityLabel ? ` · ${capacityLabel}` : '';
    return remotePath
      ? `${label} · ${hostPart}${capacityPart} · ${remotePath}`
      : `${label} · ${hostPart}${capacityPart}`;
  },
  ariaRemoteWorkspace: (label, nodeName) =>
    nodeName
      ? `${label}，遠端 Worker 工作區，位於 ${nodeName}`
      : `${label}，遠端 Worker 工作區`,
  ariaLocalWorkspace: (label) => `${label}，本機工作區`,
  nodeLookupFailed: '重新整理遠端 Worker 節點失敗。',
  standaloneRemoteHostLabel: '遠端節點',
  standaloneRemotePathLabel: '遠端路徑',
  standaloneLocalHostLabel: '本機',
  workerEnvironment: 'Worker 環境',
  executionEnvironment: '執行環境',
  modelShell: '模型 Shell',
  approvalRequired: '需要核准',
};

const JA_MESSAGES: WorkerWorkspaceMessages = {
  changedFiles: (count) => `変更ファイル数：${count}`,
  removeConfirmation:
    'このワークスペースを削除しますか？リモートファイルとセッション履歴は削除されません。同じディレクトリを再度追加すると、新しいワークスペースが作成されます。',
  upgradeWorker:
    'Worker を更新し、「ワークスペースを追加」から同じノードの元のディレクトリを再選択してください。このワークスペースは削除しないでください。',
  managementUnavailable: 'このワークスペースの名前変更と削除は利用できません。',
  executionLocationLabel: '実行場所',
  localTargetTitle: 'このマシン（ローカル）',
  localTargetDescription: 'このサーバー上のフォルダーを使用',
  remoteTargetTitle: 'リモート Worker ノード',
  remoteTargetDescription: '接続済みリモートマシンのフォルダーを紐付け',
  onlineCount: (count) => `${count} 台オンライン`,
  chooseNodeLabel: 'リモート Worker ノードを選択',
  cpuCount: (n) => `${n} コア`,
  memoryFree: (size) => `空きメモリ ${size}`,
  rootFree: (size) => `ルートの空き ${size}`,
  directoryFree: (size) => `現在のフォルダーの空き ${size}`,
  lowResources: 'リソース不足',
  noOnlineNodesNotice:
    'オンラインのリモート Worker ノードがありません。リモートマシンで Worker を再接続するか、下から更新してください。',
  refreshNodes: 'ノードを更新',
  refreshingNodes: '更新中…',
  continueOnNode: (nodeName) => `${nodeName} で続行`,
  bindRemoteDirectoryAction: 'リモートノード上のフォルダーを選択…',
  cancel: 'キャンセル',
  gatewayPairHint:
    'リモート端末のプロジェクトフォルダーで qwen worker connect --server <ゲートウェイURL> --start を実行し、ゲートウェイ管理者にペアリングコードの承認を依頼してください。',
  bindingTimeout:
    'ワークスペースの登録が 30 秒でタイムアウトしました。再試行の前にワークスペース一覧を確認してください。',
  moreAllowedRoots: (count) => `他 ${count} 件`,
  localBadge: 'このマシン',
  remoteWorkerBadge: 'リモート Worker',
  statusOnline: 'オンライン',
  statusDraining: 'ドレイン中',
  statusUnknown: '不明',
  statusUnknownLastKnown: (lastKnownLabel) =>
    `状態を取得できません · 前回確認: ${lastKnownLabel}`,
  statusOffline: 'オフライン',
  statusRevoked: '失効済み',
  versionOutdatedBadge: 'アップデート推奨',
  versionTooltip: (versionLabel, protocolVersion) =>
    `ワーカー ${versionLabel} · プロトコル v${protocolVersion}`,
  versionOutdatedTooltip: (versionLabel, expectedLabel, protocolVersion) =>
    `ワーカー ${versionLabel}（プロトコル v${protocolVersion}）はローカル Managed Agent ${expectedLabel} より古いため、ワーカーホストで qwen を更新して再起動してください。`,
  statusBusy: 'ビジー',
  badgeStatusSuffix: (statusLabel) => `（${statusLabel}）`,
  capacitySessions: (active, max) => `${active ?? 0}/${max} セッション`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} ターン`,
  tooltipLocal: (label) => `${label} · このマシン（ローカル）`,
  tooltipRemote: (label, nodeName, statusLabel, remotePath, capacityLabel) => {
    const hostPart = nodeName
      ? statusLabel
        ? `リモート Worker: ${nodeName}（${statusLabel}）`
        : `リモート Worker: ${nodeName}`
      : 'リモート Worker';
    const capacityPart = capacityLabel ? ` · ${capacityLabel}` : '';
    return remotePath
      ? `${label} · ${hostPart}${capacityPart} · ${remotePath}`
      : `${label} · ${hostPart}${capacityPart}`;
  },
  ariaRemoteWorkspace: (label, nodeName) =>
    nodeName
      ? `${label}、${nodeName} 上のリモート Worker ワークスペース`
      : `${label}、リモート Worker ワークスペース`,
  ariaLocalWorkspace: (label) => `${label}、このマシンのローカルワークスペース`,
  nodeLookupFailed: 'リモート Worker ノードを更新できませんでした。',
  standaloneRemoteHostLabel: 'リモート Worker',
  standaloneRemotePathLabel: 'リモートパス',
  standaloneLocalHostLabel: 'このマシン',
  workerEnvironment: 'Worker 環境',
  executionEnvironment: '実行環境',
  modelShell: 'モデルの Shell',
  approvalRequired: '承認が必要',
};

const RU_MESSAGES: WorkerWorkspaceMessages = {
  changedFiles: (count) => `Изменено файлов: ${count}`,
  removeConfirmation:
    'Убрать рабочую область? Файлы на удалённом узле и история сеансов сохранятся. Повторное добавление той же папки создаст новую рабочую область.',
  upgradeWorker:
    'Обновите Worker и снова выберите исходную папку на том же узле через «Добавить рабочую область». Не удаляйте эту рабочую область.',
  managementUnavailable:
    'Переименование и удаление этой рабочей области недоступны.',
  executionLocationLabel: 'Место выполнения',
  localTargetTitle: 'Этот компьютер (локально)',
  localTargetDescription: 'Использовать папку на этом сервере',
  remoteTargetTitle: 'Удалённый узел Worker',
  remoteTargetDescription: 'Привязать папку на подключённой удалённой машине',
  onlineCount: (count) => `${count} в сети`,
  chooseNodeLabel: 'Выберите удалённый узел Worker',
  cpuCount: (n) => `${n} ЦП`,
  memoryFree: (size) => `Доступно ОЗУ: ${size}`,
  rootFree: (size) => `Свободно в корне: ${size}`,
  directoryFree: (size) => `Свободно в папке: ${size}`,
  lowResources: 'Мало ресурсов',
  noOnlineNodesNotice:
    'Сейчас нет удалённых узлов Worker в сети. Переподключите Worker на удалённой машине или обновите список ниже.',
  refreshNodes: 'Обновить узлы',
  refreshingNodes: 'Обновление…',
  continueOnNode: (nodeName) => `Продолжить на ${nodeName}`,
  bindRemoteDirectoryAction: 'Выбрать папку на удалённом узле…',
  cancel: 'Отмена',
  gatewayPairHint:
    'В папке проекта на удалённом компьютере выполните qwen worker connect --server <адрес-шлюза> --start и попросите администратора шлюза подтвердить код сопряжения.',
  bindingTimeout:
    'Время привязки рабочей области истекло (30 секунд). Перед повторной попыткой проверьте список рабочих областей.',
  moreAllowedRoots: (count) => `и ещё ${count}`,
  localBadge: 'Этот компьютер',
  remoteWorkerBadge: 'Удалённый узел',
  statusOnline: 'В сети',
  statusDraining: 'Освобождается',
  statusUnknown: 'Неизвестно',
  statusUnknownLastKnown: (lastKnownLabel) =>
    `Статус недоступен · последнее известное состояние: ${lastKnownLabel}`,
  statusOffline: 'Не в сети',
  statusRevoked: 'Отозван',
  versionOutdatedBadge: 'Рекомендуется обновление',
  versionTooltip: (versionLabel, protocolVersion) =>
    `Воркер ${versionLabel} · протокол v${protocolVersion}`,
  versionOutdatedTooltip: (versionLabel, expectedLabel, protocolVersion) =>
    `Воркер ${versionLabel} (протокол v${protocolVersion}) старше локального Managed Agent ${expectedLabel}. Обновите qwen на хосте воркера и перезапустите его.`,
  statusBusy: 'Занят',
  badgeStatusSuffix: (statusLabel) => ` (${statusLabel})`,
  capacitySessions: (active, max) => `${active ?? 0}/${max} сеансов`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} ходов`,
  tooltipLocal: (label) => `${label} · Этот компьютер (локально)`,
  tooltipRemote: (label, nodeName, statusLabel, remotePath, capacityLabel) => {
    const hostPart = nodeName
      ? statusLabel
        ? `Удалённый Worker: ${nodeName} (${statusLabel})`
        : `Удалённый Worker: ${nodeName}`
      : 'Удалённый Worker';
    const capacityPart = capacityLabel ? ` · ${capacityLabel}` : '';
    return remotePath
      ? `${label} · ${hostPart}${capacityPart} · ${remotePath}`
      : `${label} · ${hostPart}${capacityPart}`;
  },
  ariaRemoteWorkspace: (label, nodeName) =>
    nodeName
      ? `${label}, удалённая рабочая область Worker на ${nodeName}`
      : `${label}, удалённая рабочая область Worker`,
  ariaLocalWorkspace: (label) =>
    `${label}, локальная рабочая область на этом компьютере`,
  nodeLookupFailed: 'Не удалось обновить список удалённых узлов Worker.',
  standaloneRemoteHostLabel: 'Удалённый Worker',
  standaloneRemotePathLabel: 'Удалённый путь',
  standaloneLocalHostLabel: 'Этот компьютер',
  workerEnvironment: 'Среда Worker',
  executionEnvironment: 'Среда выполнения',
  modelShell: 'Shell модели',
  approvalRequired: 'Требуется одобрение',
};

const AR_MESSAGES: WorkerWorkspaceMessages = {
  changedFiles: (count) => `عدد الملفات المتغيرة: ${count}`,
  removeConfirmation:
    'هل تريد إزالة مساحة العمل؟ لن تُحذف الملفات البعيدة أو سجل الجلسات. تؤدي إضافة المجلد نفسه مجددًا إلى إنشاء مساحة عمل جديدة.',
  upgradeWorker:
    'حدّث Worker ثم اختر المجلد الأصلي على العقدة نفسها مجددًا عبر «إضافة مساحة عمل». لا تُزِل مساحة العمل هذه.',
  managementUnavailable: 'إعادة تسمية مساحة العمل هذه وإزالتها غير متاحتين.',
  executionLocationLabel: 'موقع التنفيذ',
  localTargetTitle: 'هذا الجهاز (محلي)',
  localTargetDescription: 'استخدام مجلد على هذا الخادم',
  remoteTargetTitle: 'عقدة Worker بعيدة',
  remoteTargetDescription: 'ربط مجلد على جهاز بعيد متصل',
  onlineCount: (count) => `${count} متصل`,
  chooseNodeLabel: 'اختر عقدة Worker بعيدة',
  cpuCount: (n) => `عدد المعالجات: ${n}`,
  memoryFree: (size) => `الذاكرة المتاحة: ${size}`,
  rootFree: (size) => `المتاح في الجذر: ${size}`,
  directoryFree: (size) => `المتاح في المجلد: ${size}`,
  lowResources: 'الموارد منخفضة',
  noOnlineNodesNotice:
    'لا توجد عقد Worker بعيدة متصلة حاليًا. أعد توصيل Worker على جهازك البعيد أو حدّث القائمة أدناه.',
  refreshNodes: 'تحديث العقد',
  refreshingNodes: 'جارٍ التحديث…',
  continueOnNode: (nodeName) => `المتابعة على ${nodeName}`,
  bindRemoteDirectoryAction: 'اختيار مجلد على العقدة البعيدة…',
  cancel: 'إلغاء',
  gatewayPairHint:
    'في مجلد المشروع على الجهاز البعيد، شغّل \u2066qwen worker connect --server <gateway-url> --start\u2069 واطلب من مسؤول البوابة الموافقة على رمز الإقران.',
  bindingTimeout:
    'انتهت مهلة ربط مساحة العمل بعد 30 ثانية. تحقّق من قائمة مساحات العمل قبل إعادة المحاولة.',
  moreAllowedRoots: (count) => `+${count} إضافية`,
  localBadge: 'هذا الجهاز',
  remoteWorkerBadge: 'عقدة بعيدة',
  statusOnline: 'متصل',
  statusDraining: 'جارٍ التفريغ',
  statusUnknown: 'غير معروف',
  statusUnknownLastKnown: (lastKnownLabel) =>
    `الحالة غير متاحة · آخر حالة معروفة: ${lastKnownLabel}`,
  statusOffline: 'غير متصل',
  statusRevoked: 'ملغى',
  versionOutdatedBadge: 'يوصى بالتحديث',
  versionTooltip: (versionLabel, protocolVersion) =>
    `العامل \u2066${versionLabel}\u2069 · البروتوكول \u2066v${protocolVersion}\u2069`,
  versionOutdatedTooltip: (versionLabel, expectedLabel, protocolVersion) =>
    `العامل \u2066${versionLabel}\u2069 (البروتوكول \u2066v${protocolVersion}\u2069) أقدم من Managed Agent المحلي \u2066${expectedLabel}\u2069. حدّث qwen على مضيف العامل ثم أعد تشغيله.`,
  statusBusy: 'مشغول',
  badgeStatusSuffix: (statusLabel) => ` (${statusLabel})`,
  capacitySessions: (active, max) => `${active ?? 0}/${max} جلسات`,
  capacityTurns: (active, max) => `${active ?? 0}/${max} أدوار`,
  tooltipLocal: (label) => `${label} · هذا الجهاز (محلي)`,
  tooltipRemote: (label, nodeName, statusLabel, remotePath, capacityLabel) => {
    const hostPart = nodeName
      ? statusLabel
        ? `Worker بعيد: ${nodeName} (${statusLabel})`
        : `Worker بعيد: ${nodeName}`
      : 'Worker بعيد';
    const capacityPart = capacityLabel ? ` · ${capacityLabel}` : '';
    return remotePath
      ? `${label} · ${hostPart}${capacityPart} · ${remotePath}`
      : `${label} · ${hostPart}${capacityPart}`;
  },
  ariaRemoteWorkspace: (label, nodeName) =>
    nodeName
      ? `${label}، مساحة عمل Worker بعيدة على ${nodeName}`
      : `${label}، مساحة عمل Worker بعيدة`,
  ariaLocalWorkspace: (label) => `${label}، مساحة عمل محلية على هذا الجهاز`,
  nodeLookupFailed: 'تعذر تحديث عقد Worker البعيدة.',
  standaloneRemoteHostLabel: 'Worker بعيد',
  standaloneRemotePathLabel: 'المسار البعيد',
  standaloneLocalHostLabel: 'هذا الجهاز',
  workerEnvironment: 'بيئة Worker',
  executionEnvironment: 'بيئة التنفيذ',
  modelShell: 'Shell النموذج',
  approvalRequired: 'تتطلب موافقة',
};

export function getWorkerWorkspaceMessages(
  language: WebShellLanguage,
): WorkerWorkspaceMessages {
  switch (language) {
    case 'zh-CN':
      return ZH_CN_MESSAGES;
    case 'zh-TW':
      return ZH_TW_MESSAGES;
    case 'ja':
      return JA_MESSAGES;
    case 'ru':
      return RU_MESSAGES;
    case 'ar':
      return AR_MESSAGES;
    default:
      return EN_MESSAGES;
  }
}

export function useWorkerWorkspaceMessages(): WorkerWorkspaceMessages {
  const { language } = useI18n();
  return getWorkerWorkspaceMessages(language);
}
