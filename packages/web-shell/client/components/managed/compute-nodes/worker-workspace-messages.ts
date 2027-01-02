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
  // Worktree menu actions & dialogs
  readonly createWorktreeAction: string;
  readonly removeWorktreeAction: string;
  readonly createWorktreeTitle: string;
  readonly createWorktreeDescription: string;
  readonly worktreeMainRepoLabel: string;
  readonly worktreeCurrentBranchLabel: string;
  readonly worktreeBranchModeLabel: string;
  readonly worktreeModeNewBranch: string;
  readonly worktreeModeExistingBranch: string;
  readonly worktreeBranchNameLabel: string;
  readonly worktreeExistingBranchLabel: string;
  readonly worktreeBranchPlaceholder: string;
  readonly worktreeBaseRefLabel: string;
  readonly worktreeBaseRefPlaceholder: string;
  readonly worktreeDisplayNameLabel: string;
  readonly worktreeTargetParentLabel: string;
  readonly worktreeTargetParentPlaceholder: string;
  readonly worktreeTargetPathLabel: string;
  readonly worktreeInspectLoading: string;
  readonly worktreeInspectFailed: string;
  readonly worktreeNotGitRepo: string;
  readonly worktreeUnsupported: string;
  readonly worktreeParentOutsideRootsTitle: string;
  readonly worktreeParentNotEligibleTitle: string;
  readonly worktreeParentNotEligibleBody: string;
  readonly worktreeParentOutsideRootsBody: (
    parentDir: string | undefined,
  ) => string;
  readonly worktreeCopyCommand: string;
  readonly worktreeCommandCopied: string;
  readonly worktreeInvalidBranchName: string;
  readonly worktreeInvalidBaseRef: string;
  readonly worktreeNoExistingBranches: string;
  readonly worktreeBranchWord: string;
  readonly worktreeCreateSubmit: string;
  readonly worktreeCreating: string;
  readonly worktreeCreateFailed: string;
  readonly worktreeBranchConflict: string;
  readonly worktreePathConflict: string;
  readonly worktreeInvalidRef: string;
  readonly worktreeBusy: string;
  readonly worktreeWorkerOffline: string;
  readonly worktreeRequestTimedOut: string;
  readonly worktreeRequestFailed: string;
  readonly workspaceChanged: string;
  readonly worktreeOperationInProgress: string;
  readonly worktreeRegistrationRollbackCleaned: string;
  readonly worktreeRegistrationRollbackFailed: string;
  readonly removeWorktreeTitle: string;
  readonly removeWorktreeDescription: string;
  readonly removeWorktreePreflightLoading: string;
  readonly removeWorktreePreflightFailed: string;
  readonly removeWorktreePathLabel: string;
  readonly removeWorktreeBranchLabel: string;
  readonly removeWorktreeCleanNotice: string;
  readonly removeWorktreeAlreadyRemovedNotice: string;
  readonly removeWorktreeBlockedTitle: string;
  readonly removeWorktreeForceWarningTitle: string;
  readonly removeWorktreeCountsSummary: (
    dirty: number | undefined,
    untracked: number | undefined,
    unpushed: number | undefined,
    ignored: number | undefined,
  ) => string;
  readonly removeWorktreeForceConfirm: string;
  readonly removeWorktreeDeleteBranchLabel: (branch: string) => string;
  readonly removeWorktreeForceDeleteBranchLabel: (branch: string) => string;
  readonly removeWorktreeSubmit: string;
  readonly removeWorktreePruneSubmit: string;
  readonly removeWorktreeForceSubmit: string;
  readonly removeWorktreeRemoving: string;
  readonly removeWorktreeUnbindOnly: string;
  readonly worktreeWorkspaceBound: string;
  readonly worktreeRegistrationRetained: string;
  readonly removeWorktreeScanIncomplete: string;
  readonly removeWorktreeScanUnknown: string;
  readonly removeWorktreeAbsent: string;
  readonly removeWorktreeUnbound: string;
  readonly branchDeleteUnavailable: string;
  readonly removeWorktreeChanged: string;
  readonly removeWorktreeRecheck: string;
  readonly removeWorktreeClose: string;
  readonly removeWorktreeBranchKeptTitle: string;
  readonly removeWorktreeBranchNotMerged: (branch: string) => string;
  readonly removeWorktreeBranchDefault: (branch: string) => string;
  readonly removeWorktreeBranchRetentionUnknown: (branch: string) => string;
  readonly removeWorktreeBranchDeleteFailed: (branch: string) => string;
  readonly removeWorktreeFailed: string;
  readonly worktreeBlockerMessage: (code: string, fallback: string) => string;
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
  createWorktreeAction: 'Create isolated worktree…',
  removeWorktreeAction: 'Delete worktree & unbind…',
  createWorktreeTitle: 'Create isolated worktree',
  createWorktreeDescription:
    'Create a linked Git worktree on the remote worker and bind it as a separate workspace for parallel sessions.',
  worktreeMainRepoLabel: 'Main repository',
  worktreeCurrentBranchLabel: 'Current branch',
  worktreeBranchModeLabel: 'Branch mode',
  worktreeModeNewBranch: 'New branch',
  worktreeModeExistingBranch: 'Existing branch',
  worktreeBranchNameLabel: 'New branch name',
  worktreeExistingBranchLabel: 'Local branch',
  worktreeBranchPlaceholder: 'e.g. feat/my-task',
  worktreeBaseRefLabel: 'Base ref',
  worktreeBaseRefPlaceholder: 'HEAD or branch name',
  worktreeDisplayNameLabel: 'Workspace display name (optional)',
  worktreeTargetParentLabel: 'Allowed target root',
  worktreeTargetParentPlaceholder: 'Select an allowed root…',
  worktreeTargetPathLabel: 'Target path preview',
  worktreeInspectLoading: 'Inspecting remote repository…',
  worktreeInspectFailed: 'Failed to inspect the remote repository.',
  worktreeNotGitRepo:
    'This workspace is not a Git repository, so an isolated worktree cannot be created.',
  worktreeUnsupported:
    'This remote Worker does not support worktree operations yet. Upgrade the Worker and reconnect.',
  worktreeParentOutsideRootsTitle: 'Parent directory is outside allowed roots',
  worktreeParentNotEligibleTitle: 'Parent directory cannot host a worktree',
  worktreeParentNotEligibleBody:
    'The parent directory is inside a Git repository or the worktree namespace. Worktrees must be created outside any repository. Add a directory outside the repository to this Worker\'s allowed roots (for example, "qwen worker roots add /srv/worktrees") and recheck.',
  worktreeParentOutsideRootsBody: (parentDir) =>
    parentDir
      ? `Worktrees are created outside the main repository to avoid polluting Git status. Add ${parentDir} to this worker's allowed roots and retry:`
      : "Worktrees are created outside the main repository to avoid polluting Git status. Add the repository's parent directory to this worker's allowed roots and retry:",
  worktreeCopyCommand: 'Copy command',
  worktreeCommandCopied: 'Command copied',
  worktreeInvalidBranchName: 'Enter a valid Git branch name.',
  worktreeInvalidBaseRef: 'Enter a valid Git base ref.',
  worktreeNoExistingBranches: 'No other local branches found to check out.',
  worktreeBranchWord: 'branch',
  worktreeCreateSubmit: 'Create worktree',
  worktreeCreating: 'Creating worktree…',
  worktreeCreateFailed: 'Failed to create worktree.',
  worktreeBranchConflict:
    'That branch already exists or is already checked out in another worktree.',
  worktreePathConflict:
    'The target worktree directory already exists on the remote worker.',
  worktreeInvalidRef: 'The branch name or base ref is invalid.',
  worktreeBusy:
    'Another worktree operation is already running on this repository. Try again shortly.',
  worktreeWorkerOffline: 'The remote Worker node is offline.',
  worktreeRequestTimedOut:
    'The Worker request timed out. Refresh the workspace list and check the current state before retrying.',
  worktreeRequestFailed:
    'The Worker Gateway request failed. Check the Worker connection and try again.',
  workspaceChanged:
    'The workspace changed since it was loaded. Refresh the workspace list and try again.',
  worktreeOperationInProgress:
    'Another worktree operation is running for this workspace. Try again shortly.',
  worktreeRegistrationRollbackCleaned:
    'Workspace registration failed; the newly created worktree directory was cleaned up automatically.',
  worktreeRegistrationRollbackFailed:
    'Workspace registration failed and automatic cleanup did not complete. Check the remote worktree directory before retrying.',
  removeWorktreeTitle: 'Delete worktree & unbind workspace',
  removeWorktreeDescription:
    'Unbind this workspace and delete the linked Git worktree directory on the remote worker.',
  removeWorktreePreflightLoading: 'Checking worktree status…',
  removeWorktreePreflightFailed:
    'Failed to check worktree status before deletion.',
  removeWorktreePathLabel: 'Worktree path',
  removeWorktreeBranchLabel: 'Branch',
  removeWorktreeCleanNotice:
    'This worktree is clean and safe to delete. The local branch in the main repository is kept by default.',
  removeWorktreeAlreadyRemovedNotice:
    'The remote worktree directory is already gone. Confirming will unbind this workspace and may prune stale Git metadata.',
  removeWorktreeBlockedTitle: 'Cannot delete this worktree',
  removeWorktreeForceWarningTitle: 'Force deletion may cause data loss',
  removeWorktreeCountsSummary: (dirty, untracked, unpushed, ignored) =>
    [
      `${dirty ?? '?'} modified ${dirty === 1 ? 'file' : 'files'}`,
      `${untracked ?? '?'} untracked ${untracked === 1 ? 'file' : 'files'}`,
      `${unpushed ?? '?'} unpushed ${unpushed === 1 ? 'commit' : 'commits'}`,
      `${ignored ?? '?'} ignored ${ignored === 1 ? 'file' : 'files'}`,
    ].join(' · '),
  removeWorktreeForceConfirm:
    'I understand this will permanently discard uncommitted changes and untracked or ignored files, if any. Unpushed commits may also be lost.',
  removeWorktreeDeleteBranchLabel: (branch) =>
    `Also delete local branch "${branch}" (only if merged)`,
  removeWorktreeForceDeleteBranchLabel: (branch) =>
    `Force-delete local branch "${branch}" even if unmerged`,
  removeWorktreeSubmit: 'Delete worktree & unbind',
  removeWorktreePruneSubmit: 'Prune metadata & unbind',
  removeWorktreeForceSubmit: 'Force delete worktree & unbind',
  removeWorktreeRemoving: 'Deleting worktree…',
  removeWorktreeUnbindOnly: 'Unbind only (keep files)',
  worktreeRegistrationRetained:
    'The checkout was kept because binding may have started. Refresh the workspace list and check before creating again.',
  worktreeWorkspaceBound:
    'Workspace already bound. Refresh the workspace list instead of creating it again.',
  removeWorktreeScanIncomplete: 'Scan incomplete. Counts may be partial.',
  removeWorktreeScanUnknown: 'Scan completeness unknown.',
  removeWorktreeAbsent: 'Directory deletion not confirmed.',
  removeWorktreeUnbound: 'Workspace unbound.',
  removeWorktreeChanged:
    'Worktree status changed. Review the branch and confirm again.',
  branchDeleteUnavailable:
    'Branch deletion is unavailable. Worktree cleanup will keep the branch.',
  removeWorktreeRecheck: 'Recheck worktree',
  removeWorktreeClose: 'Close',
  removeWorktreeBranchKeptTitle: 'Worktree deleted; local branch kept',
  removeWorktreeBranchNotMerged: (branch) =>
    `Local branch "${branch}" has unmerged commits and was kept safely in the main repository.`,
  removeWorktreeBranchDefault: (branch) =>
    `The worktree was deleted, but local branch "${branch}" was kept because it is the repository's default branch.`,
  removeWorktreeBranchRetentionUnknown: (branch) =>
    `The worktree was deleted, but local branch "${branch}" was kept because another ref retaining its commits could not be identified.`,
  removeWorktreeBranchDeleteFailed: (branch) =>
    `The worktree was deleted, but local branch "${branch}" could not be deleted.`,
  removeWorktreeFailed: 'Failed to delete worktree.',
  worktreeBlockerMessage: (code, fallback) => {
    switch (code) {
      case 'worktree_not_linked':
        return 'Main repositories cannot be deleted here; only linked Git worktrees can be removed.';
      case 'worktree_scope_invalid':
        return 'Worktree path or Git metadata failed allowed-root safety validation.';
      case 'worktree_active_lease':
        return 'This workspace currently has an active runtime lease. Stop active runs before deleting.';
      case 'workspace_conflict':
        return 'This workspace has an active session, running tool, or schedule. Stop it before deleting.';
      case 'worktree_git_busy':
        return 'A Git operation (merge, rebase, cherry-pick, or lock) is in progress in this worktree.';
      case 'worktree_nested_repository':
        return 'A nested Git repository was found inside this worktree.';
      case 'worktree_submodule_unsupported':
        return 'This worktree contains Git submodules and cannot be deleted automatically.';
      case 'workspace_git_unavailable':
        return 'The worktree safety scan could not complete, so it cannot be deleted automatically.';
      case 'worktree_dirty':
        return 'Check for local changes and untracked or ignored files before deleting.';
      case 'worktree_unpushed_commits':
        return 'This branch has commits that have not been pushed to its upstream.';
      case 'worktree_unretained_commit':
        return 'HEAD has commits that are not reachable from any other branch, tag, or remote.';
      default:
        return fallback;
    }
  },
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
  createWorktreeAction: '创建隔离 Worktree…',
  removeWorktreeAction: '删除 Worktree 并解绑…',
  createWorktreeTitle: '创建隔离 Worktree',
  createWorktreeDescription:
    '在远程 Worker 上创建独立的 Git linked worktree，并自动绑定为新工作区以支持多任务并行会话。',
  worktreeMainRepoLabel: '主仓库',
  worktreeCurrentBranchLabel: '当前分支',
  worktreeBranchModeLabel: '分支方式',
  worktreeModeNewBranch: '新建分支',
  worktreeModeExistingBranch: '已有分支',
  worktreeBranchNameLabel: '新分支名',
  worktreeExistingBranchLabel: '本地分支',
  worktreeBranchPlaceholder: '例如 feat/my-task',
  worktreeBaseRefLabel: '基准引用',
  worktreeBaseRefPlaceholder: 'HEAD 或分支名',
  worktreeDisplayNameLabel: '工作区显示名（可选）',
  worktreeTargetParentLabel: '目标授权根目录',
  worktreeTargetParentPlaceholder: '请选择已授权根目录…',
  worktreeTargetPathLabel: '目标路径预览',
  worktreeInspectLoading: '正在检查远程 Git 仓库…',
  worktreeInspectFailed: '检查远程仓库失败。',
  worktreeNotGitRepo: '此工作区不是 Git 仓库，无法创建隔离 Worktree。',
  worktreeUnsupported:
    '当前远程 Worker 版本不支持 Worktree 操作。请升级 Worker 并重新连接。',
  worktreeParentOutsideRootsTitle: '父目录不在允许的根目录范围内',
  worktreeParentNotEligibleTitle: '父目录不能承载 Worktree',
  worktreeParentNotEligibleBody:
    '该父目录位于某个 Git 仓库内或 Worktree 命名空间内。Worktree 必须创建在任何仓库之外。请在远程 Worker 上添加一个仓库之外的允许根目录（例如 “qwen worker roots add /srv/worktrees”），然后重新检查。',
  worktreeParentOutsideRootsBody: (parentDir) =>
    parentDir
      ? `为避免污染主仓 Git 状态，Worktree 需创建在主仓目录之外。请在远程 Worker 上将父目录 ${parentDir} 加入允许根目录后重试：`
      : '为避免污染主仓 Git 状态，Worktree 需创建在主仓目录之外。请在远程 Worker 上将主仓父目录加入允许根目录后重试：',
  worktreeCopyCommand: '复制命令',
  worktreeCommandCopied: '命令已复制',
  worktreeInvalidBranchName: '请输入有效的 Git 分支名。',
  worktreeInvalidBaseRef: '请输入有效的 Git 基准引用。',
  worktreeNoExistingBranches: '未找到其他可检出的本地分支。',
  worktreeBranchWord: '分支',
  worktreeCreateSubmit: '创建 Worktree',
  worktreeCreating: '正在创建 Worktree…',
  worktreeCreateFailed: '创建 Worktree 失败。',
  worktreeBranchConflict: '该分支已存在，或已在其他 Worktree 中检出。',
  worktreePathConflict: '远程 Worker 上目标 Worktree 目录已存在。',
  worktreeInvalidRef: '分支名或基准引用无效。',
  worktreeBusy: '该仓库已有另一项 Worktree 操作正在执行，请稍后重试。',
  worktreeWorkerOffline: '远程 Worker 节点已离线。',
  worktreeRequestTimedOut:
    'Worker 请求超时。请刷新工作区列表，确认当前状态后再重试。',
  worktreeRequestFailed: 'Worker Gateway 请求失败。请检查 Worker 连接后重试。',
  workspaceChanged: '工作区在加载后已发生变化。请刷新工作区列表后重试。',
  worktreeOperationInProgress:
    '此工作区已有另一项 Worktree 操作正在执行，请稍后重试。',
  worktreeRegistrationRollbackCleaned:
    '工作区注册失败，已自动清理刚创建的 Worktree 目录。',
  worktreeRegistrationRollbackFailed:
    '工作区注册失败，且自动回滚清理未完全成功。请在重试前检查远端 Worktree 目录。',
  removeWorktreeTitle: '删除 Worktree 并解绑工作区',
  removeWorktreeDescription:
    '解绑此工作区并删除远程 Worker 上的 Git linked worktree 目录。',
  removeWorktreePreflightLoading: '正在检查 Worktree 状态…',
  removeWorktreePreflightFailed: '删除前检查 Worktree 状态失败。',
  removeWorktreePathLabel: 'Worktree 路径',
  removeWorktreeBranchLabel: '当前分支',
  removeWorktreeCleanNotice:
    '当前 Worktree 工作树干净，可安全删除。默认保留主仓中的本地分支。',
  removeWorktreeAlreadyRemovedNotice:
    '远端 Worktree 目录已不存在。确认后将解绑此工作区，并可能清理过期的 Git 元数据。',
  removeWorktreeBlockedTitle: '无法删除此 Worktree',
  removeWorktreeForceWarningTitle: '强制删除可能导致数据丢失',
  removeWorktreeCountsSummary: (dirty, untracked, unpushed, ignored) =>
    [
      `${dirty ?? '?'} 个已修改文件`,
      `${untracked ?? '?'} 个未跟踪文件`,
      `${unpushed ?? '?'} 个未推送提交`,
      `${ignored ?? '?'} 个已忽略文件`,
    ].join(' · '),
  removeWorktreeForceConfirm:
    '我了解此操作可能永久丢弃未提交的修改、未跟踪或已忽略的文件及未推送的提交。',
  removeWorktreeDeleteBranchLabel: (branch) =>
    `同时删除本地分支 “${branch}”（仅当已合并）`,
  removeWorktreeForceDeleteBranchLabel: (branch) =>
    `即使未合并也强制删除本地分支 “${branch}”`,
  removeWorktreeSubmit: '删除 Worktree 并解绑',
  removeWorktreePruneSubmit: '清理元数据并解绑',
  removeWorktreeForceSubmit: '强制删除 Worktree 并解绑',
  removeWorktreeRemoving: '正在删除 Worktree…',
  removeWorktreeUnbindOnly: '仅解绑（保留远端文件）',
  worktreeRegistrationRetained:
    '绑定可能已经开始，已保留该检出。请刷新工作区列表确认后再创建。',
  worktreeWorkspaceBound: '工作区已绑定。请刷新工作区列表，不要重复创建。',
  removeWorktreeScanIncomplete: '扫描未完成，计数可能不全。',
  removeWorktreeScanUnknown: '扫描完整性未知。',
  removeWorktreeAbsent: '无法确认目录是否已删除。',
  removeWorktreeUnbound: '工作区已解绑。',
  removeWorktreeChanged: 'Worktree 状态已变化，请核对分支并重新确认。',
  branchDeleteUnavailable: '当前不支持删除分支。清理 Worktree 时将保留分支。',
  removeWorktreeRecheck: '重新检查 Worktree',
  removeWorktreeClose: '关闭',
  removeWorktreeBranchKeptTitle: 'Worktree 已删除，本地分支已保留',
  removeWorktreeBranchNotMerged: (branch) =>
    `本地分支 “${branch}” 包含未合并提交，已安全保留在主仓库中。`,
  removeWorktreeBranchDefault: (branch) =>
    `Worktree 目录已删除，但本地分支 “${branch}” 是仓库默认分支，已保留。`,
  removeWorktreeBranchRetentionUnknown: (branch) =>
    `Worktree 目录已删除，但无法确认其他引用仍保留 “${branch}” 的提交，已保留该分支。`,
  removeWorktreeBranchDeleteFailed: (branch) =>
    `Worktree 目录已删除，但无法删除本地分支 “${branch}”。`,
  removeWorktreeFailed: '删除 Worktree 失败。',
  worktreeBlockerMessage: (code, fallback) => {
    switch (code) {
      case 'worktree_not_linked':
        return '主仓库不可在此删除，仅支持删除独立的 Git linked worktree。';
      case 'worktree_scope_invalid':
        return 'Worktree 路径或 Git 元数据未通过安全边界校验。';
      case 'worktree_active_lease':
        return '此工作区当前存在活跃运行态租约，请先停止运行中的任务后再删除。';
      case 'workspace_conflict':
        return '此工作区存在活跃会话、运行中的工具或定时任务，请先停止后再删除。';
      case 'worktree_git_busy':
        return '此 Worktree 正在执行 Git 操作（合并、变基、拣选或存在锁文件）。';
      case 'worktree_nested_repository':
        return '检测到此 Worktree 内包含嵌套的 Git 仓库。';
      case 'worktree_submodule_unsupported':
        return '此 Worktree 包含 Git 子模块，暂不支持自动删除。';
      case 'workspace_git_unavailable':
        return '无法完成 Worktree 安全检查，不能自动删除。';
      case 'worktree_dirty':
        return '删除前，请检查本地修改以及未跟踪或已忽略的文件。';
      case 'worktree_unpushed_commits':
        return '当前分支存在尚未推送到上游的提交。';
      case 'worktree_unretained_commit':
        return '当前 HEAD 存在未被其他分支、标签或远端引用的提交。';
      default:
        return fallback;
    }
  },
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
  createWorktreeAction: '建立隔離 Worktree…',
  removeWorktreeAction: '刪除 Worktree 並解除繫結…',
  createWorktreeTitle: '建立隔離 Worktree',
  createWorktreeDescription:
    '在遠端 Worker 上建立獨立的 Git linked worktree，並自動繫結為新工作區以支援多工平行工作階段。',
  worktreeMainRepoLabel: '主儲存庫',
  worktreeCurrentBranchLabel: '目前分支',
  worktreeBranchModeLabel: '分支方式',
  worktreeModeNewBranch: '新建分支',
  worktreeModeExistingBranch: '現有分支',
  worktreeBranchNameLabel: '新分支名稱',
  worktreeExistingBranchLabel: '本機分支',
  worktreeBranchPlaceholder: '例如 feat/my-task',
  worktreeBaseRefLabel: '基準參照',
  worktreeBaseRefPlaceholder: 'HEAD 或分支名稱',
  worktreeDisplayNameLabel: '工作區顯示名稱（選填）',
  worktreeTargetParentLabel: '目標授權根目錄',
  worktreeTargetParentPlaceholder: '請選擇已授權根目錄…',
  worktreeTargetPathLabel: '目標路徑預覽',
  worktreeInspectLoading: '正在檢查遠端 Git 儲存庫…',
  worktreeInspectFailed: '檢查遠端儲存庫失敗。',
  worktreeNotGitRepo: '此工作區不是 Git 儲存庫，無法建立隔離 Worktree。',
  worktreeUnsupported:
    '目前遠端 Worker 版本不支援 Worktree 操作。請升級 Worker 並重新連線。',
  worktreeParentOutsideRootsTitle: '上層目錄不在允許的根目錄範圍內',
  worktreeParentNotEligibleTitle: '上層目錄無法承載 Worktree',
  worktreeParentNotEligibleBody:
    '此上層目錄位於某個 Git 儲存庫內或 Worktree 命名空間內。Worktree 必須建立於任何儲存庫之外。請在遠端 Worker 上加入一個儲存庫之外的允許根目錄（例如「qwen worker roots add /srv/worktrees」），然後重新檢查。',
  worktreeParentOutsideRootsBody: (parentDir) =>
    parentDir
      ? `為避免污染主儲存庫 Git 狀態，Worktree 需建立在主儲存庫目錄之外。請在遠端 Worker 上將上層目錄 ${parentDir} 加入允許根目錄後重試：`
      : '為避免污染主儲存庫 Git 狀態，Worktree 需建立在主儲存庫目錄之外。請在遠端 Worker 上將主儲存庫上層目錄加入允許根目錄後重試：',
  worktreeCopyCommand: '複製指令',
  worktreeCommandCopied: '指令已複製',
  worktreeInvalidBranchName: '請輸入有效的 Git 分支名稱。',
  worktreeInvalidBaseRef: '請輸入有效的 Git 基準參照。',
  worktreeNoExistingBranches: '找不到其他可檢出的本機分支。',
  worktreeBranchWord: '分支',
  worktreeCreateSubmit: '建立 Worktree',
  worktreeCreating: '正在建立 Worktree…',
  worktreeCreateFailed: '建立 Worktree 失敗。',
  worktreeBranchConflict: '該分支已存在，或已在其他 Worktree 中檢出。',
  worktreePathConflict: '遠端 Worker 上目標 Worktree 目錄已存在。',
  worktreeInvalidRef: '分支名稱或基準參照無效。',
  worktreeBusy: '該儲存庫已有另一項 Worktree 操作正在執行，請稍後重試。',
  worktreeWorkerOffline: '遠端 Worker 節點已離線。',
  worktreeRequestTimedOut:
    'Worker 請求逾時。請重新整理工作區清單，確認目前狀態後再重試。',
  worktreeRequestFailed: 'Worker Gateway 請求失敗。請檢查 Worker 連線後重試。',
  workspaceChanged: '工作區在載入後已變更。請重新整理工作區清單後重試。',
  worktreeOperationInProgress:
    '此工作區已有另一項 Worktree 操作正在執行，請稍後重試。',
  worktreeRegistrationRollbackCleaned:
    '工作區註冊失敗，已自動清理剛建立的 Worktree 目錄。',
  worktreeRegistrationRollbackFailed:
    '工作區註冊失敗，且自動回滾清理未完全成功。請在重試前檢查遠端 Worktree 目錄。',
  removeWorktreeTitle: '刪除 Worktree 並解除工作區繫結',
  removeWorktreeDescription:
    '解除此工作區繫結並刪除遠端 Worker 上的 Git linked worktree 目錄。',
  removeWorktreePreflightLoading: '正在檢查 Worktree 狀態…',
  removeWorktreePreflightFailed: '刪除前檢查 Worktree 狀態失敗。',
  removeWorktreePathLabel: 'Worktree 路徑',
  removeWorktreeBranchLabel: '目前分支',
  removeWorktreeCleanNotice:
    '目前 Worktree 工作樹乾淨，可安全刪除。預設會保留主儲存庫中的本機分支。',
  removeWorktreeAlreadyRemovedNotice:
    '遠端 Worktree 目錄已不存在。確認後將解除此工作區的繫結，並可能清理過期的 Git 中繼資料。',
  removeWorktreeBlockedTitle: '無法刪除此 Worktree',
  removeWorktreeForceWarningTitle: '強制刪除可能導致資料遺失',
  removeWorktreeCountsSummary: (dirty, untracked, unpushed, ignored) =>
    [
      `${dirty ?? '?'} 個已修改檔案`,
      `${untracked ?? '?'} 個未追蹤檔案`,
      `${unpushed ?? '?'} 個未推送提交`,
      `${ignored ?? '?'} 個已忽略檔案`,
    ].join(' · '),
  removeWorktreeForceConfirm:
    '我了解此操作可能永久捨棄未提交的變更、未追蹤或已忽略的檔案及未推送的提交。',
  removeWorktreeDeleteBranchLabel: (branch) =>
    `同時刪除本機分支「${branch}」（僅限已合併）`,
  removeWorktreeForceDeleteBranchLabel: (branch) =>
    `即使未合併也強制刪除本機分支「${branch}」`,
  removeWorktreeSubmit: '刪除 Worktree 並解除繫結',
  removeWorktreePruneSubmit: '清理中繼資料並解除繫結',
  removeWorktreeForceSubmit: '強制刪除 Worktree 並解除繫結',
  removeWorktreeRemoving: '正在刪除 Worktree…',
  removeWorktreeUnbindOnly: '僅解除繫結（保留遠端檔案）',
  worktreeRegistrationRetained:
    '繫結可能已經開始，已保留此檢出。請重新整理工作區清單確認後再建立。',
  worktreeWorkspaceBound: '工作區已繫結。請重新整理工作區清單，不要重複建立。',
  removeWorktreeScanIncomplete: '掃描未完成，計數可能不完整。',
  removeWorktreeScanUnknown: '掃描完整性未知。',
  removeWorktreeAbsent: '無法確認目錄是否已刪除。',
  removeWorktreeUnbound: '工作區已解除繫結。',
  removeWorktreeChanged: 'Worktree 狀態已變更，請核對分支並重新確認。',
  branchDeleteUnavailable: '目前不支援刪除分支。清理 Worktree 時將保留分支。',
  removeWorktreeRecheck: '重新檢查 Worktree',
  removeWorktreeClose: '關閉',
  removeWorktreeBranchKeptTitle: 'Worktree 已刪除，本機分支已保留',
  removeWorktreeBranchNotMerged: (branch) =>
    `本機分支「${branch}」包含未合併提交，已安全保留在主儲存庫中。`,
  removeWorktreeBranchDefault: (branch) =>
    `Worktree 目錄已刪除，但本機分支「${branch}」是儲存庫預設分支，已保留。`,
  removeWorktreeBranchRetentionUnknown: (branch) =>
    `Worktree 目錄已刪除，但無法確認其他參照仍保留「${branch}」的提交，已保留該分支。`,
  removeWorktreeBranchDeleteFailed: (branch) =>
    `Worktree 目錄已刪除，但無法刪除本機分支「${branch}」。`,
  removeWorktreeFailed: '刪除 Worktree 失敗。',
  worktreeBlockerMessage: (code, fallback) => {
    switch (code) {
      case 'worktree_not_linked':
        return '主儲存庫不可在此刪除，僅支援刪除獨立的 Git linked worktree。';
      case 'worktree_scope_invalid':
        return 'Worktree 路徑或 Git 中繼資料未通過安全邊界驗證。';
      case 'worktree_active_lease':
        return '此工作區目前存在活躍執行期租約，請先停止執行中的工作後再刪除。';
      case 'workspace_conflict':
        return '此工作區存在活躍工作階段、執行中的工具或排程，請先停止後再刪除。';
      case 'worktree_git_busy':
        return '此 Worktree 正在執行 Git 操作（合併、變基、揀選或存在鎖定檔案）。';
      case 'worktree_nested_repository':
        return '偵測到此 Worktree 內包含巢狀 Git 儲存庫。';
      case 'worktree_submodule_unsupported':
        return '此 Worktree 包含 Git 子模組，暫不支援自動刪除。';
      case 'workspace_git_unavailable':
        return '無法完成 Worktree 安全檢查，不能自動刪除。';
      case 'worktree_dirty':
        return '刪除前，請檢查本機變更以及未追蹤或已忽略的檔案。';
      case 'worktree_unpushed_commits':
        return '目前分支存在尚未推送到上游的提交。';
      case 'worktree_unretained_commit':
        return '目前 HEAD 存在未被其他分支、標籤或遠端參照的提交。';
      default:
        return fallback;
    }
  },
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
  createWorktreeAction: '分離ワークツリーを作成…',
  removeWorktreeAction: 'ワークツリーを削除して紐付け解除…',
  createWorktreeTitle: '分離ワークツリーを作成',
  createWorktreeDescription:
    'リモート Worker 上に独立した Git linked worktree を作成し、並列セッション用の別ワークスペースとして紐付けます。',
  worktreeMainRepoLabel: 'メインリポジトリ',
  worktreeCurrentBranchLabel: '現在のブランチ',
  worktreeBranchModeLabel: 'ブランチ方式',
  worktreeModeNewBranch: '新規ブランチ',
  worktreeModeExistingBranch: '既存ブランチ',
  worktreeBranchNameLabel: '新しいブランチ名',
  worktreeExistingBranchLabel: 'ローカルブランチ',
  worktreeBranchPlaceholder: '例: feat/my-task',
  worktreeBaseRefLabel: 'ベース ref',
  worktreeBaseRefPlaceholder: 'HEAD またはブランチ名',
  worktreeDisplayNameLabel: 'ワークスペース表示名（任意）',
  worktreeTargetParentLabel: '許可された作成先ルート',
  worktreeTargetParentPlaceholder: '許可されたルートを選択…',
  worktreeTargetPathLabel: '作成先パスプレビュー',
  worktreeInspectLoading: 'リモート Git リポジトリを確認中…',
  worktreeInspectFailed: 'リモートリポジトリの確認に失敗しました。',
  worktreeNotGitRepo:
    'このワークスペースは Git リポジトリではないため、分離ワークツリーを作成できません。',
  worktreeUnsupported:
    'このリモート Worker はワークツリー操作に未対応です。Worker を更新して再接続してください。',
  worktreeParentOutsideRootsTitle: '親ディレクトリが許可ルート外です',
  worktreeParentNotEligibleTitle:
    '親ディレクトリにワークツリーを作成できません',
  worktreeParentNotEligibleBody:
    '親ディレクトリが Git リポジトリまたはワークツリー名前空間の内側にあります。ワークツリーはリポジトリの外側に作成する必要があります。リポジトリ外のディレクトリを許可ルートに追加し（例: "qwen worker roots add /srv/worktrees"）、再確認してください。',
  worktreeParentOutsideRootsBody: (parentDir) =>
    parentDir
      ? `メインリポジトリの Git 状態を汚さないため、ワークツリーはリポジトリ外に作成されます。リモート Worker で親ディレクトリ ${parentDir} を許可ルートに追加して再試行してください:`
      : 'メインリポジトリの Git 状態を汚さないため、ワークツリーはリポジトリ外に作成されます。リモート Worker で親ディレクトリを許可ルートに追加して再試行してください:',
  worktreeCopyCommand: 'コマンドをコピー',
  worktreeCommandCopied: 'コマンドをコピーしました',
  worktreeInvalidBranchName: '有効な Git ブランチ名を入力してください。',
  worktreeInvalidBaseRef: '有効な Git ベース ref を入力してください。',
  worktreeNoExistingBranches:
    '他にチェックアウトできるローカルブランチがありません。',
  worktreeBranchWord: 'ブランチ',
  worktreeCreateSubmit: 'ワークツリーを作成',
  worktreeCreating: 'ワークツリーを作成中…',
  worktreeCreateFailed: 'ワークツリーの作成に失敗しました。',
  worktreeBranchConflict:
    'そのブランチは既に存在するか、別のワークツリーでチェックアウトされています。',
  worktreePathConflict:
    'リモート Worker 上に同じワークツリーディレクトリが既に存在します。',
  worktreeInvalidRef: 'ブランチ名またはベース ref が無効です。',
  worktreeBusy:
    'このリポジトリで別のワークツリー操作が実行中です。しばらくしてから再試行してください。',
  worktreeWorkerOffline: 'リモート Worker ノードがオフラインです。',
  worktreeRequestTimedOut:
    'Worker へのリクエストがタイムアウトしました。ワークスペース一覧を更新して現在の状態を確認してから再試行してください。',
  worktreeRequestFailed:
    'Worker Gateway へのリクエストに失敗しました。Worker の接続を確認して再試行してください。',
  workspaceChanged:
    '読み込み後にワークスペースが変更されました。ワークスペース一覧を更新して再試行してください。',
  worktreeOperationInProgress:
    'このワークスペースでは別のワークツリー操作が実行中です。しばらくしてから再試行してください。',
  worktreeRegistrationRollbackCleaned:
    'ワークスペース登録に失敗したため、新しく作成したワークツリーディレクトリを自動的にロールバックしました。',
  worktreeRegistrationRollbackFailed:
    'ワークスペース登録に失敗し、自動ロールバックも完了しませんでした。再試行前にリモートディレクトリを確認してください。',
  removeWorktreeTitle: 'ワークツリーを削除して紐付け解除',
  removeWorktreeDescription:
    'このワークスペースの紐付けを解除し、リモート Worker 上の Git linked worktree ディレクトリを削除します。',
  removeWorktreePreflightLoading: 'ワークツリーの状態を確認中…',
  removeWorktreePreflightFailed: '削除前のワークツリー状態確認に失敗しました。',
  removeWorktreePathLabel: 'ワークツリーパス',
  removeWorktreeBranchLabel: 'ブランチ',
  removeWorktreeCleanNotice:
    'ワークツリーはクリーンな状態のため安全に削除できます。メインリポジトリのローカルブランチは既定で保持されます。',
  removeWorktreeAlreadyRemovedNotice:
    'リモートのワークツリーディレクトリは既に存在しません。確認するとこのワークスペースをバインド解除し、古い Git メタデータを整理する場合があります。',
  removeWorktreeBlockedTitle: 'このワークツリーは削除できません',
  removeWorktreeForceWarningTitle: '強制削除するとデータを失う可能性があります',
  removeWorktreeCountsSummary: (dirty, untracked, unpushed, ignored) =>
    [
      `変更ファイル ${dirty ?? '?'} 件`,
      `未追跡ファイル ${untracked ?? '?'} 件`,
      `未プッシュコミット ${unpushed ?? '?'} 件`,
      `無視対象のファイル ${ignored ?? '?'} 件`,
    ].join(' · '),
  removeWorktreeForceConfirm:
    '未コミットの変更、未追跡または無視対象のファイル、未プッシュのコミットが完全に失われる可能性を理解しました。',
  removeWorktreeDeleteBranchLabel: (branch) =>
    `ローカルブランチ「${branch}」も削除する（マージ済みのみ）`,
  removeWorktreeForceDeleteBranchLabel: (branch) =>
    `未マージでもローカルブランチ「${branch}」を強制削除する`,
  removeWorktreeSubmit: 'ワークツリーを削除して紐付け解除',
  removeWorktreePruneSubmit: 'メタデータを整理してバインド解除',
  removeWorktreeForceSubmit: 'ワークツリーを強制削除して紐付け解除',
  removeWorktreeRemoving: 'ワークツリーを削除中…',
  removeWorktreeUnbindOnly: '紐付けのみ解除（ファイルを保持）',
  worktreeRegistrationRetained:
    'バインディングが開始された可能性があるため、チェックアウトを保持しました。ワークスペース一覧を更新して確認してから再作成してください。',
  worktreeWorkspaceBound:
    'ワークスペースは既に紐付けられています。再作成せずにワークスペース一覧を更新してください。',
  removeWorktreeScanIncomplete:
    'スキャン未完了のため、件数は一部のみの可能性があります。',
  removeWorktreeScanUnknown: 'スキャンが完了したかどうかは不明です。',
  removeWorktreeAbsent: 'ディレクトリが削除されたかどうかは確認できません。',
  removeWorktreeUnbound: 'ワークスペースの紐付けを解除しました。',
  removeWorktreeChanged:
    'ワークツリーの状態が変わりました。ブランチを確認し、再度承認してください。',
  branchDeleteUnavailable:
    'ブランチの削除は利用できません。ワークツリーを削除してもブランチは残ります。',
  removeWorktreeRecheck: 'ワークツリーを再確認',
  removeWorktreeClose: '閉じる',
  removeWorktreeBranchKeptTitle:
    'ワークツリーを削除しました（ローカルブランチは保持）',
  removeWorktreeBranchNotMerged: (branch) =>
    `ローカルブランチ「${branch}」には未マージのコミットがあるため、メインリポジトリに安全に保持されました。`,
  removeWorktreeBranchDefault: (branch) =>
    `ワークツリーは削除されましたが、ローカルブランチ「${branch}」はリポジトリの既定ブランチのため保持されました。`,
  removeWorktreeBranchRetentionUnknown: (branch) =>
    `ワークツリーは削除されましたが、コミットを保持する別の参照を確認できなかったため、ローカルブランチ「${branch}」は保持されました。`,
  removeWorktreeBranchDeleteFailed: (branch) =>
    `ワークツリーは削除されましたが、ローカルブランチ「${branch}」を削除できませんでした。`,
  removeWorktreeFailed: 'ワークツリーの削除に失敗しました。',
  worktreeBlockerMessage: (code, fallback) => {
    switch (code) {
      case 'worktree_not_linked':
        return 'メインリポジトリはここでは削除できません。独立した Git linked worktree のみ削除できます。';
      case 'worktree_scope_invalid':
        return 'ワークツリーパスまたは Git メタデータが許可ルート安全検証に失敗しました。';
      case 'worktree_active_lease':
        return 'このワークスペースには実行中のランタイムリースがあります。停止してから削除してください。';
      case 'workspace_conflict':
        return 'このワークスペースにはアクティブなセッション、実行中のツール、またはスケジュールがあります。停止してから削除してください。';
      case 'worktree_git_busy':
        return 'このワークツリーでは Git 操作（マージ、リベース、チェリーピック、またはロック）が進行中です。';
      case 'worktree_nested_repository':
        return 'このワークツリー内にネストされた Git リポジトリが見つかりました。';
      case 'worktree_submodule_unsupported':
        return 'このワークツリーには Git サブモジュールが含まれているため自動削除できません。';
      case 'workspace_git_unavailable':
        return 'ワークツリーの安全確認を完了できないため、自動削除できません。';
      case 'worktree_dirty':
        return '削除前にローカルの変更や未追跡・無視対象のファイルを確認してください。';
      case 'worktree_unpushed_commits':
        return '現在のブランチにはアップストリームへ未プッシュのコミットがあります。';
      case 'worktree_unretained_commit':
        return '現在の HEAD には他のブランチ・タグ・リモートから参照されないコミットがあります。';
      default:
        return fallback;
    }
  },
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
  createWorktreeAction: 'Создать изолированный worktree…',
  removeWorktreeAction: 'Удалить worktree и отвязать…',
  createWorktreeTitle: 'Создать изолированный worktree',
  createWorktreeDescription:
    'Создать связанный Git worktree на удалённом узле Worker и привязать его как отдельную рабочую область для параллельных сеансов.',
  worktreeMainRepoLabel: 'Основной репозиторий',
  worktreeCurrentBranchLabel: 'Текущая ветка',
  worktreeBranchModeLabel: 'Режим ветки',
  worktreeModeNewBranch: 'Новая ветка',
  worktreeModeExistingBranch: 'Существующая ветка',
  worktreeBranchNameLabel: 'Имя новой ветки',
  worktreeExistingBranchLabel: 'Локальная ветка',
  worktreeBranchPlaceholder: 'например, feat/my-task',
  worktreeBaseRefLabel: 'Базовая ссылка',
  worktreeBaseRefPlaceholder: 'HEAD или имя ветки',
  worktreeDisplayNameLabel: 'Отображаемое имя рабочей области (необязательно)',
  worktreeTargetParentLabel: 'Разрешённый корневой каталог',
  worktreeTargetParentPlaceholder: 'Выберите разрешённый каталог…',
  worktreeTargetPathLabel: 'Предпросмотр целевого пути',
  worktreeInspectLoading: 'Проверка удалённого репозитория Git…',
  worktreeInspectFailed: 'Не удалось проверить удалённый репозиторий.',
  worktreeNotGitRepo:
    'Эта рабочая область не является репозиторием Git, поэтому создать изолированный worktree нельзя.',
  worktreeUnsupported:
    'Эта версия удалённого Worker ещё не поддерживает операции worktree. Обновите Worker и переподключитесь.',
  worktreeParentOutsideRootsTitle:
    'Родительский каталог вне разрешённых корней',
  worktreeParentNotEligibleTitle:
    'Родительский каталог не может содержать worktree',
  worktreeParentNotEligibleBody:
    'Родительский каталог находится внутри репозитория Git или пространства имён worktree. Worktree нужно создавать вне любого репозитория. Добавьте каталог вне репозитория в разрешённые корни Worker (например, "qwen worker roots add /srv/worktrees") и повторите проверку.',
  worktreeParentOutsideRootsBody: (parentDir) =>
    parentDir
      ? `Worktree создаются вне основного репозитория, чтобы не засорять его статус Git. Добавьте ${parentDir} в разрешённые корни Worker и повторите попытку:`
      : 'Worktree создаются вне основного репозитория, чтобы не засорять его статус Git. Добавьте родительский каталог репозитория в разрешённые корни Worker и повторите попытку:',
  worktreeCopyCommand: 'Копировать команду',
  worktreeCommandCopied: 'Команда скопирована',
  worktreeInvalidBranchName: 'Введите корректное имя ветки Git.',
  worktreeInvalidBaseRef: 'Введите корректную базовую ссылку Git.',
  worktreeNoExistingBranches:
    'Не найдено других локальных веток для переключения.',
  worktreeBranchWord: 'ветка',
  worktreeCreateSubmit: 'Создать worktree',
  worktreeCreating: 'Создание worktree…',
  worktreeCreateFailed: 'Не удалось создать worktree.',
  worktreeBranchConflict:
    'Эта ветка уже существует или уже открыта в другом worktree.',
  worktreePathConflict:
    'Целевой каталог worktree уже существует на удалённом Worker.',
  worktreeInvalidRef: 'Недопустимое имя ветки или базовая ссылка.',
  worktreeBusy:
    'В этом репозитории уже выполняется другая операция worktree. Повторите попытку позже.',
  worktreeWorkerOffline: 'Удалённый узел Worker не в сети.',
  worktreeRequestTimedOut:
    'Запрос к Worker истёк по времени. Обновите список рабочих областей и проверьте состояние перед повтором.',
  worktreeRequestFailed:
    'Запрос к Worker Gateway не выполнен. Проверьте подключение Worker и повторите попытку.',
  workspaceChanged:
    'Рабочая область изменилась после загрузки. Обновите список рабочих областей и повторите попытку.',
  worktreeOperationInProgress:
    'Для этой рабочей области уже выполняется другая операция с worktree. Повторите попытку позже.',
  worktreeRegistrationRollbackCleaned:
    'Регистрация рабочей области не удалась; новый каталог worktree автоматически удалён.',
  worktreeRegistrationRollbackFailed:
    'Регистрация рабочей области не удалась, и автоматический откат не завершился. Проверьте удалённый каталог worktree перед повтором.',
  removeWorktreeTitle: 'Удалить worktree и отвязать рабочую область',
  removeWorktreeDescription:
    'Отвязать эту рабочую область и удалить каталог связанного Git worktree на удалённом Worker.',
  removeWorktreePreflightLoading: 'Проверка состояния worktree…',
  removeWorktreePreflightFailed:
    'Не удалось проверить состояние worktree перед удалением.',
  removeWorktreePathLabel: 'Путь worktree',
  removeWorktreeBranchLabel: 'Ветка',
  removeWorktreeCleanNotice:
    'Worktree чист и безопасен для удаления. Локальная ветка в основном репозитории сохраняется по умолчанию.',
  removeWorktreeAlreadyRemovedNotice:
    'Каталог worktree на удалённом узле уже отсутствует. Подтверждение отвяжет рабочую область и может очистить устаревшие метаданные Git.',
  removeWorktreeBlockedTitle: 'Невозможно удалить этот worktree',
  removeWorktreeForceWarningTitle:
    'Принудительное удаление может привести к потере данных',
  removeWorktreeCountsSummary: (dirty, untracked, unpushed, ignored) =>
    [
      `изменённых файлов: ${dirty ?? '?'}`,
      `неотслеживаемых файлов: ${untracked ?? '?'}`,
      `неотправленных коммитов: ${unpushed ?? '?'}`,
      `игнорируемых файлов: ${ignored ?? '?'}`,
    ].join(' · '),
  removeWorktreeForceConfirm:
    'Я понимаю, что могу безвозвратно потерять незафиксированные изменения, неотслеживаемые и игнорируемые файлы, а также неотправленные коммиты.',
  removeWorktreeDeleteBranchLabel: (branch) =>
    `Также удалить локальную ветку «${branch}» (только если слита)`,
  removeWorktreeForceDeleteBranchLabel: (branch) =>
    `Принудительно удалить локальную ветку «${branch}», даже если не слита`,
  removeWorktreeSubmit: 'Удалить worktree и отвязать',
  removeWorktreePruneSubmit: 'Очистить метаданные и отвязать',
  removeWorktreeForceSubmit: 'Принудительно удалить worktree и отвязать',
  removeWorktreeRemoving: 'Удаление worktree…',
  removeWorktreeUnbindOnly: 'Только отвязать (сохранить файлы)',
  worktreeRegistrationRetained:
    'Checkout сохранён, так как привязка могла начаться. Обновите список рабочих областей и проверьте его перед повторным созданием.',
  worktreeWorkspaceBound:
    'Рабочая область уже привязана. Обновите список рабочих областей, не создавайте её заново.',
  removeWorktreeScanIncomplete:
    'Сканирование не завершено. Данные могут быть неполными.',
  removeWorktreeScanUnknown: 'Неизвестно, завершено ли сканирование.',
  removeWorktreeAbsent: 'Удаление каталога не подтверждено.',
  removeWorktreeUnbound: 'Рабочая область отвязана.',
  removeWorktreeChanged:
    'Состояние worktree изменилось. Проверьте ветку и подтвердите ещё раз.',
  branchDeleteUnavailable:
    'Удаление ветки недоступно. При удалении worktree ветка сохранится.',
  removeWorktreeRecheck: 'Проверить worktree ещё раз',
  removeWorktreeClose: 'Закрыть',
  removeWorktreeBranchKeptTitle: 'Worktree удалён; локальная ветка сохранена',
  removeWorktreeBranchNotMerged: (branch) =>
    `Локальная ветка «${branch}» содержит неслитые коммиты и была сохранена в основном репозитории.`,
  removeWorktreeBranchDefault: (branch) =>
    `Worktree удалён, но локальная ветка «${branch}» сохранена, так как является веткой по умолчанию этого репозитория.`,
  removeWorktreeBranchRetentionUnknown: (branch) =>
    `Worktree удалён, но локальная ветка «${branch}» сохранена, так как не удалось найти другую ссылку, сохраняющую её коммиты.`,
  removeWorktreeBranchDeleteFailed: (branch) =>
    `Worktree удалён, но локальную ветку «${branch}» удалить не удалось.`,
  removeWorktreeFailed: 'Не удалось удалить worktree.',
  worktreeBlockerMessage: (code, fallback) => {
    switch (code) {
      case 'worktree_not_linked':
        return 'Основной репозиторий нельзя удалить здесь; удаляются только связанные Git worktree.';
      case 'worktree_scope_invalid':
        return 'Путь worktree или метаданные Git не прошли проверку разрешённых корней.';
      case 'worktree_active_lease':
        return 'У этой рабочей области есть активная аренда выполнения. Остановите активные задачи перед удалением.';
      case 'workspace_conflict':
        return 'У этой рабочей области есть активный сеанс, выполняемый инструмент или расписание. Остановите их перед удалением.';
      case 'worktree_git_busy':
        return 'В этом worktree выполняется операция Git (merge, rebase, cherry-pick или блокировка).';
      case 'worktree_nested_repository':
        return 'Внутри этого worktree обнаружен вложенный репозиторий Git.';
      case 'worktree_submodule_unsupported':
        return 'Этот worktree содержит подмодули Git и не может быть удалён автоматически.';
      case 'workspace_git_unavailable':
        return 'Проверка безопасности worktree не завершена, поэтому его нельзя удалить автоматически.';
      case 'worktree_dirty':
        return 'Перед удалением проверьте локальные изменения, неотслеживаемые и игнорируемые файлы.';
      case 'worktree_unpushed_commits':
        return 'В текущей ветке есть коммиты, не отправленные в upstream.';
      case 'worktree_unretained_commit':
        return 'HEAD содержит коммиты, недостижимые из других веток, тегов или удалённых ссылок.';
      default:
        return fallback;
    }
  },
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
  createWorktreeAction: 'إنشاء worktree معزول…',
  removeWorktreeAction: 'حذف worktree وفك الربط…',
  createWorktreeTitle: 'إنشاء worktree معزول',
  createWorktreeDescription:
    'إنشاء Git linked worktree مستقل على Worker البعيد وربطه كمساحة عمل منفصلة للجلسات المتوازية.',
  worktreeMainRepoLabel: 'المستودع الرئيسي',
  worktreeCurrentBranchLabel: 'الفرع الحالي',
  worktreeBranchModeLabel: 'وضع الفرع',
  worktreeModeNewBranch: 'فرع جديد',
  worktreeModeExistingBranch: 'فرع موجود',
  worktreeBranchNameLabel: 'اسم الفرع الجديد',
  worktreeExistingBranchLabel: 'الفرع المحلي',
  worktreeBranchPlaceholder: 'مثال: \u2066feat/my-task\u2069',
  worktreeBaseRefLabel: 'المرجع الأساسي',
  worktreeBaseRefPlaceholder: '\u2066HEAD\u2069 أو اسم الفرع',
  worktreeDisplayNameLabel: 'اسم عرض مساحة العمل (اختياري)',
  worktreeTargetParentLabel: 'الجذر المسموح المستهدف',
  worktreeTargetParentPlaceholder: 'اختر جذرًا مسموحًا…',
  worktreeTargetPathLabel: 'معاينة المسار المستهدف',
  worktreeInspectLoading: 'جارٍ فحص مستودع Git البعيد…',
  worktreeInspectFailed: 'تعذر فحص المستودع البعيد.',
  worktreeNotGitRepo:
    'مساحة العمل هذه ليست مستودع Git، لذا لا يمكن إنشاء worktree معزول.',
  worktreeUnsupported:
    'إصدار Worker البعيد هذا لا يدعم عمليات worktree بعد. حدّث Worker وأعد الاتصال.',
  worktreeParentOutsideRootsTitle: 'المجلد الأب خارج الجذور المسموح بها',
  worktreeParentNotEligibleTitle: 'لا يمكن إنشاء شجرة العمل في المجلد الأب',
  worktreeParentNotEligibleBody:
    'يقع المجلد الأب داخل مستودع Git أو داخل نطاق أشجار العمل. يجب إنشاء أشجار العمل خارج أي مستودع. أضف مجلدًا خارج المستودع إلى الجذور المسموح بها على Worker (مثل "\u2066qwen worker roots add /srv/worktrees\u2069") ثم أعد الفحص.',
  worktreeParentOutsideRootsBody: (parentDir) =>
    parentDir
      ? `يُنشأ worktree خارج المستودع الرئيسي لتجنّب تلويث حالة Git. أضف \u2066${parentDir}\u2069 إلى الجذور المسموح بها على Worker ثم أعد المحاولة:`
      : 'يُنشأ worktree خارج المستودع الرئيسي لتجنّب تلويث حالة Git. أضف المجلد الأب للمستودع إلى الجذور المسموح بها على Worker ثم أعد المحاولة:',
  worktreeCopyCommand: 'نسخ الأمر',
  worktreeCommandCopied: 'تم نسخ الأمر',
  worktreeInvalidBranchName: 'أدخل اسم فرع Git صالحًا.',
  worktreeInvalidBaseRef: 'أدخل مرجع Git أساسيًا صالحًا.',
  worktreeNoExistingBranches: 'لم يُعثر على فروع محلية أخرى للاختيار.',
  worktreeBranchWord: 'فرع',
  worktreeCreateSubmit: 'إنشاء worktree',
  worktreeCreating: 'جارٍ إنشاء worktree…',
  worktreeCreateFailed: 'فشل إنشاء worktree.',
  worktreeBranchConflict:
    'هذا الفرع موجود بالفعل أو مسحوب بالفعل في worktree آخر.',
  worktreePathConflict:
    'مجلد worktree المستهدف موجود بالفعل على Worker البعيد.',
  worktreeInvalidRef: 'اسم الفرع أو المرجع الأساسي غير صالح.',
  worktreeBusy:
    'توجد عملية worktree أخرى قيد التشغيل على هذا المستودع. أعد المحاولة قريبًا.',
  worktreeWorkerOffline: 'عقدة Worker البعيدة غير متصلة.',
  worktreeRequestTimedOut:
    'انتهت مهلة طلب Worker. حدّث قائمة مساحات العمل وتحقق من الحالة قبل إعادة المحاولة.',
  worktreeRequestFailed:
    'فشل طلب Worker Gateway. تحقق من اتصال Worker ثم أعد المحاولة.',
  workspaceChanged:
    'تغيّرت مساحة العمل بعد تحميلها. حدّث قائمة مساحات العمل ثم أعد المحاولة.',
  worktreeOperationInProgress:
    'هناك عملية worktree أخرى قيد التنفيذ لهذه المساحة. أعد المحاولة بعد قليل.',
  worktreeRegistrationRollbackCleaned:
    'فشل تسجيل مساحة العمل، وتمت إزالة مجلد worktree المُنشأ تلقائيًا.',
  worktreeRegistrationRollbackFailed:
    'فشل تسجيل مساحة العمل ولم يكتمل التراجع التلقائي. تحقّق من مجلد worktree البعيد قبل إعادة المحاولة.',
  removeWorktreeTitle: 'حذف worktree وفك ربط مساحة العمل',
  removeWorktreeDescription:
    'فك ربط مساحة العمل هذه وحذف مجلد Git linked worktree على Worker البعيد.',
  removeWorktreePreflightLoading: 'جارٍ فحص حالة worktree…',
  removeWorktreePreflightFailed: 'فشل فحص حالة worktree قبل الحذف.',
  removeWorktreePathLabel: 'مسار worktree',
  removeWorktreeBranchLabel: 'الفرع',
  removeWorktreeCleanNotice:
    'هذا الـ worktree نظيف وآمن للحذف. يُحتفظ بالفرع المحلي في المستودع الرئيسي افتراضيًا.',
  removeWorktreeAlreadyRemovedNotice:
    'مجلد worktree البعيد غير موجود بالفعل. سيؤدي التأكيد إلى إلغاء ربط مساحة العمل وقد ينظّف بيانات Git الوصفية القديمة.',
  removeWorktreeBlockedTitle: 'لا يمكن حذف هذا الـ worktree',
  removeWorktreeForceWarningTitle: 'قد يؤدي الحذف القسري إلى فقدان البيانات',
  removeWorktreeCountsSummary: (dirty, untracked, unpushed, ignored) =>
    [
      `ملفات معدّلة: ${dirty ?? '?'}`,
      `ملفات غير متتبعة: ${untracked ?? '?'}`,
      `إيداعات لم تُرفع: ${unpushed ?? '?'}`,
      `ملفات متجاهلة: ${ignored ?? '?'}`,
    ].join(' · '),
  removeWorktreeForceConfirm:
    'أفهم أنني قد أفقد نهائيًا التغييرات غير المودعة والملفات غير المتتبعة أو المتجاهلة والإيداعات التي لم تُرفع.',
  removeWorktreeDeleteBranchLabel: (branch) =>
    `حذف الفرع المحلي «\u2066${branch}\u2069» أيضًا (إن كان مدمجًا فقط)`,
  removeWorktreeForceDeleteBranchLabel: (branch) =>
    `فرض حذف الفرع المحلي «\u2066${branch}\u2069» حتى لو لم يكن مدمجًا`,
  removeWorktreeSubmit: 'حذف worktree وفك الربط',
  removeWorktreePruneSubmit: 'تنظيف البيانات الوصفية وإلغاء الربط',
  removeWorktreeForceSubmit: 'فرض حذف worktree وفك الربط',
  removeWorktreeRemoving: 'جارٍ حذف worktree…',
  removeWorktreeUnbindOnly: 'فك الربط فقط (الاحتفاظ بالملفات)',
  worktreeRegistrationRetained:
    'أُبقي الـ checkout لأن الربط قد يكون بدأ. حدّث قائمة مساحات العمل وتحقق قبل الإنشاء مجددًا.',
  worktreeWorkspaceBound:
    'مساحة العمل مرتبطة بالفعل. حدّث قائمة مساحات العمل بدلًا من إنشائها مرة أخرى.',
  removeWorktreeScanIncomplete: 'الفحص غير مكتمل. قد تكون الأعداد ناقصة.',
  removeWorktreeScanUnknown: 'لا يُعرف ما إذا كان الفحص قد اكتمل.',
  removeWorktreeAbsent: 'لم يتأكد حذف المجلد.',
  removeWorktreeUnbound: 'تم فك ربط مساحة العمل.',
  removeWorktreeChanged: 'تغيّرت حالة شجرة العمل. راجع الفرع وأكّد مجددًا.',
  branchDeleteUnavailable:
    'حذف الفرع غير متاح. سيُحتفظ بالفرع عند إزالة شجرة العمل.',
  removeWorktreeRecheck: 'إعادة فحص worktree',
  removeWorktreeClose: 'إغلاق',
  removeWorktreeBranchKeptTitle: 'تم حذف worktree والاحتفاظ بالفرع المحلي',
  removeWorktreeBranchNotMerged: (branch) =>
    `يحتوي الفرع المحلي «\u2066${branch}\u2069» على إيداعات غير مدمجة، فتم الاحتفاظ به بأمان في المستودع الرئيسي.`,
  removeWorktreeBranchDefault: (branch) =>
    `تم حذف worktree، لكن أُبقي الفرع المحلي «\u2066${branch}\u2069» لأنه الفرع الافتراضي للمستودع.`,
  removeWorktreeBranchRetentionUnknown: (branch) =>
    `تم حذف worktree، لكن أُبقي الفرع المحلي «\u2066${branch}\u2069» لتعذّر العثور على مرجع آخر يحتفظ بإيداعاته.`,
  removeWorktreeBranchDeleteFailed: (branch) =>
    `تم حذف worktree، لكن تعذر حذف الفرع المحلي «\u2066${branch}\u2069».`,
  removeWorktreeFailed: 'فشل حذف worktree.',
  worktreeBlockerMessage: (code, fallback) => {
    switch (code) {
      case 'worktree_not_linked':
        return 'لا يمكن حذف المستودع الرئيسي من هنا؛ يمكن حذف Git linked worktree فقط.';
      case 'worktree_scope_invalid':
        return 'فشل مسار worktree أو بيانات Git في التحقق من أمان الجذور المسموح بها.';
      case 'worktree_active_lease':
        return 'لدى مساحة العمل هذه عقد تشغيل نشط حاليًا. أوقف المهام النشطة قبل الحذف.';
      case 'workspace_conflict':
        return 'لدى مساحة العمل هذه جلسة نشطة أو أداة قيد التشغيل أو مهمة مجدولة. أوقفها قبل الحذف.';
      case 'worktree_git_busy':
        return 'توجد عملية Git قيد التنفيذ (دمج أو إعادة أساس أو انتقاء أو قفل) في هذا الـ worktree.';
      case 'worktree_nested_repository':
        return 'تم العثور على مستودع Git متداخل داخل هذا الـ worktree.';
      case 'worktree_submodule_unsupported':
        return 'يحتوي هذا الـ worktree على وحدات فرعية لـ Git ولا يمكن حذفه تلقائيًا.';
      case 'workspace_git_unavailable':
        return 'تعذّر إكمال فحص أمان worktree، لذلك لا يمكن حذفه تلقائيًا.';
      case 'worktree_dirty':
        return 'تحقّق من التغييرات المحلية والملفات غير المتتبعة أو المتجاهلة قبل الحذف.';
      case 'worktree_unpushed_commits':
        return 'يحتوي هذا الفرع على إيداعات لم تُدفع إلى المصدر البعيد.';
      case 'worktree_unretained_commit':
        return 'يحتوي \u2066HEAD\u2069 على إيداعات لا يمكن الوصول إليها من أي فرع أو وسم أو مستودع بعيد آخر.';
      default:
        return fallback;
    }
  },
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

export function worktreeFailureMessage(
  copy: WorkerWorkspaceMessages,
  code: string | undefined,
  fallback: string,
): string {
  switch (code) {
    case 'personal_worker_offline':
      return copy.worktreeWorkerOffline;
    case 'worker_gateway_timeout':
      return copy.worktreeRequestTimedOut;
    case 'worker_gateway_request_failed':
      return copy.worktreeRequestFailed;
    case 'workspace_changed':
      return copy.workspaceChanged;
    case 'worktree_operation_in_progress':
      return copy.worktreeOperationInProgress;
    default:
      return copy.worktreeBlockerMessage(code ?? '', fallback);
  }
}

export function useWorkerWorkspaceMessages(): WorkerWorkspaceMessages {
  const { language } = useI18n();
  return getWorkerWorkspaceMessages(language);
}
