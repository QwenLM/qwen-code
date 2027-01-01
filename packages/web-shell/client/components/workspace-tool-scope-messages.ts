/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Messages } from '../i18n.js';

export const WORKSPACE_TOOL_SCOPE_MESSAGES_EN: Messages = {
  'scheduledTasks.session.currentManagedUnsupported':
    'Not available for Managed conversations. Scheduled tasks only run in local daemon conversations.',
  'scheduledTasks.scope.managedNotice': (v) =>
    `Scheduled tasks run on the local daemon, not in Managed workspace ${v?.workspace ?? ''}. Choose a local daemon workspace before creating a task.`,
  'scheduledTasks.scope.managedSessionNotice':
    'Scheduled tasks run on the local daemon, not in the active Managed conversation. Choose a local daemon workspace before creating a task.',
  'scheduledTasks.workspace.chooseLocal': 'Select a local daemon workspace…',
  'scheduledTasks.workspace.notSelected':
    'Not selected (choose a local daemon workspace)',
  'scheduledTasks.workspace.localDaemonHint':
    'Runs on the local daemon, not in your active Managed workspace.',
  'scheduledTasks.error.workspaceRequired':
    'Choose a local daemon workspace before creating a scheduled task.',
  'workspaceTools.service.localDaemon': 'Local daemon',
  'workspaceTools.service.managed': 'Managed',
  'workspaceTools.scope.localDaemonOnly': 'Local daemon only',
  'workspaceTools.scope.service': 'Service',
  'autofixPrWatches.scope.managedNotice': (v) =>
    `PR watches inspect and run on the local daemon (${v?.targets ?? ''}), not in Managed workspace ${v?.workspace ?? ''}.`,
  'autofixPrWatches.scope.managedSessionNotice': (v) =>
    `PR watches inspect and run on the local daemon (${v?.targets ?? ''}), not in the active Managed conversation.`,
  'autofixPr.dialog.chooseLocalWorkspace': 'Select a local daemon workspace…',
  'autofixPr.dialog.workspaceRequired':
    'Choose a local daemon workspace before starting a PR watch.',
  'autofixPr.dialog.localDaemonNotice':
    'PR watches run on the local daemon, not in your active Managed workspace. Choose which local workspace to target.',
};

export const WORKSPACE_TOOL_SCOPE_MESSAGES_ZH: Messages = {
  'scheduledTasks.session.currentManagedUnsupported':
    '不适用于 Managed 会话。定时任务仅在本地 daemon 会话中运行。',
  'scheduledTasks.scope.managedNotice': (v) =>
    `定时任务在本地 daemon 运行，不会在 Managed 工作区 ${v?.workspace ?? ''} 中运行。创建任务前请选择本地 daemon 工作区。`,
  'scheduledTasks.scope.managedSessionNotice':
    '定时任务在本地 daemon 运行，不会在当前 Managed 会话中运行。创建任务前请选择本地 daemon 工作区。',
  'scheduledTasks.workspace.chooseLocal': '请选择本地 daemon 工作区…',
  'scheduledTasks.workspace.notSelected': '未选择（请选择本地 daemon 工作区）',
  'scheduledTasks.workspace.localDaemonHint':
    '将在本地 daemon 中运行，而非当前 Managed 工作区。',
  'scheduledTasks.error.workspaceRequired':
    '创建定时任务前请先选择一个本地 daemon 工作区。',
  'workspaceTools.service.localDaemon': '本地 daemon',
  'workspaceTools.service.managed': 'Managed',
  'workspaceTools.scope.localDaemonOnly': '仅本地 daemon',
  'workspaceTools.scope.service': '服务',
  'autofixPrWatches.scope.managedNotice': (v) =>
    `PR 监视在本地 daemon（${v?.targets ?? ''}）中检查和运行，不针对 Managed 工作区 ${v?.workspace ?? ''}。`,
  'autofixPrWatches.scope.managedSessionNotice': (v) =>
    `PR 监视在本地 daemon（${v?.targets ?? ''}）中检查和运行，不针对当前 Managed 会话。`,
  'autofixPr.dialog.chooseLocalWorkspace': '请选择本地 daemon 工作区…',
  'autofixPr.dialog.workspaceRequired':
    '启动 PR 监视前请先选择一个本地 daemon 工作区。',
  'autofixPr.dialog.localDaemonNotice':
    'PR 监视将在本地 daemon 运行，而非当前 Managed 工作区。请选择目标本地工作区。',
};
