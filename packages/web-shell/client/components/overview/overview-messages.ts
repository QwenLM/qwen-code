/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { arPlural, plural, ruPlural } from '../../utils/plural.js';
import {
  OVERVIEW_PR_BATCH_MESSAGES_AR,
  OVERVIEW_PR_BATCH_MESSAGES_EN,
  OVERVIEW_PR_BATCH_MESSAGES_JA,
  OVERVIEW_PR_BATCH_MESSAGES_RU,
  OVERVIEW_PR_BATCH_MESSAGES_ZH,
  OVERVIEW_PR_BATCH_MESSAGES_ZH_TW,
} from './overview-pr-batch-messages.js';

type MessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const OVERVIEW_MESSAGES_EN: Record<string, MessageEntry> = {
  ...OVERVIEW_PR_BATCH_MESSAGES_EN,
  'sessionsOverview.modelColumn': 'Model',
  'sessionsOverview.selectGroup': 'Select group',
  'sessionsOverview.model.all': 'All models',
  'sessionsOverview.model.channels': 'All channels',
  'sessionsOverview.model.refresh': 'Refresh models',
  'sessionsOverview.model.loading': 'Loading models…',
  'sessionsOverview.model.switch': 'Switch model',
  'sessionsOverview.model.hint':
    'Only ready sessions will switch. Your default model stays the same. No prompts will be sent.',
  'sessionsOverview.model.target': 'Target model and channel',
  'sessionsOverview.model.choose': 'Choose a target',
  'sessionsOverview.model.unknown': 'Unknown',
  'sessionsOverview.model.apply': 'Apply',
  'sessionsOverview.model.retry': 'Retry failed',
  'sessionsOverview.model.running': 'Switching…',
  'sessionsOverview.model.ready': 'Ready',
  'sessionsOverview.model.busy': 'Skipped: busy',
  'sessionsOverview.model.offline': 'Skipped: offline',
  'sessionsOverview.model.unsupported': 'Skipped: unsupported',
  'sessionsOverview.model.unavailable': 'Skipped: unavailable',
  'sessionsOverview.model.unchanged': 'Already selected',
  'sessionsOverview.model.failed': 'Failed',
  'sessionsOverview.model.pending': 'Not yet confirmed',
  'sessionsOverview.model.applied': 'Applied',
  'sessionsOverview.model.changed': 'Skipped: session busy or changed',
  'sessionsOverview.status.error': 'Error',
  'sessionsOverview.status.retrying': 'Retrying',
  'sessionsOverview.filter.error': 'Errors',
  'sessionsOverview.filter.background': 'Background',
  'sessionsOverview.filter.prAttention': 'PR needs action',
  'sessionsOverview.filter.prMerged': 'PR merged',
  'sessionsOverview.filter.waiting': 'Waiting for input',
  'sessionsOverview.view.sessions': 'Sessions',
  'sessionsOverview.view.subSessions': 'SubSessions',
  'sessionsOverview.view.supervisor': 'AI triage',
  'sessionsOverview.view.runningTasks': 'Running tasks',
  'runningTasks.types': 'All task types',
  'runningTasks.type': 'Task type',
  'runningTasks.openFailed':
    'Cannot open session. The session owner changed or is unavailable.',
  'runningTasks.unsupported': 'Running tasks are unavailable on this daemon.',
  'runningTasks.scheduled': 'Scheduled session',
  'runningTasks.scope':
    'Snapshot of trusted local workspaces. Scheduled sessions show prompt activity, not a confirmed fire. — means duration unavailable.',
  'runningTasks.partial': 'Task data unavailable or incomplete',
  'runningTasks.changed':
    'Task or permissions changed. No stop request was sent.',
  'supervisor.workspace': 'Choose a trusted workspace',
  'supervisor.unavailable':
    'No trusted sessions available. Check filters or refresh.',
  'supervisor.model': 'Choose a model',
  'supervisor.modelUnavailable': 'Saved model unavailable. Choose again.',
  'supervisor.noModels':
    'No models available. Check the workspace and try again.',
  'supervisor.loading': 'Loading…',
  'supervisor.notice':
    'Select up to 100 sessions in batches of 24. Triage sends identifiers, PR signals and bounded excerpts of goals and last replies to the selected model. Triage cannot use tools.',
  'supervisor.coverage':
    'Eligible sessions in loaded results only (other pages excluded)',
  'supervisor.recent': 'Last 24 hours',
  'supervisor.idle': 'Idle',
  'supervisor.openPr': 'Open PR',
  'supervisor.clear': 'Clear selection',
  'supervisor.progress': 'Processed successfully',
  'supervisor.cancelled': 'Cancelled · Unfinished',
  'supervisor.cancel': 'Cancel triage',
  'supervisor.retry': 'Retry failed only',
  'supervisor.incompatible':
    'Round mismatch. Update the SDK and daemon or select up to 24 sessions.',
  'supervisor.run': 'Run triage',
  'supervisor.failure':
    'Triage failed. Check model and daemon support, then retry.',
  'supervisor.decision': 'Needs your decision',
  'supervisor.followup': 'Suggested follow-up',
  'supervisor.waiting': 'Waiting',
  'supervisor.running': 'Running',
  'supervisor.completed': 'Completed',
  'supervisor.unknown': 'Unknown',
  'supervisor.excerpted': 'Based on excerpts · View original session',
  'supervisor.diagnostic.insufficient': 'Insufficient evidence',
  'supervisor.diagnostic.uncertain': 'Model uncertain',
  'supervisor.diagnostic.rateLimited': 'Rate limited. Retry later.',
  'supervisor.diagnostic.timeout': 'Request timed out',
  'supervisor.diagnostic.unavailable': 'Service unavailable',
  'supervisor.diagnostic.invalid': 'Invalid model response',
  'supervisor.stale': 'Stale evidence',
  'supervisor.uncovered': 'Not covered',
  'supervisor.identityId': 'ID',
  'supervisor.followUp.pending': 'Checking…',
  'supervisor.followUp.sent': 'Sent',
  'supervisor.followUp.stale': 'Out of date',
  'supervisor.followUp.busy': 'Busy',
  'supervisor.followUp.watched': 'Already watched',
  'supervisor.followUp.unavailable': 'Recheck unavailable',
  'supervisor.followUp.failed': 'Failed',
  'supervisor.followUp.unknown': 'Delivery unknown',
  'supervisor.followUp.blocker':
    'Describe the current blocker and what input you need. Do not make changes.',
  'supervisor.followUp.delivery':
    'List what was delivered and what remains against the original goal. Do not make changes.',
  'supervisor.followUp.warning':
    'Follow-up uses the original session’s tool permissions and is not read-only.',
  'supervisor.followUp.suggestion': 'Suggestion: ',
  'supervisor.followUp.useSuggestion': 'Use suggestion',
  'supervisor.followUp.instruction': 'Instruction for the sessions above',
  'supervisor.followUp.cancel': 'Cancel',
  'supervisor.followUp.confirm': 'Confirm recheck and follow-up',
  'supervisor.followUp.preview': 'Preview follow-up for selected sessions',
  'sessionsOverview.view.switchLabel': 'Session view',
  'sessionsOverview.subSessions.listLabel':
    'Sub-sessions grouped by workspace and parent',
  'sessionsOverview.subSessions.parentUnknown': 'Unknown parent session',
  'sessionsOverview.subSessions.parentAmbiguous':
    'Parent matches sessions in multiple workspaces',
  'sessionsOverview.subSessions.parentMissing':
    'Parent session is not in the loaded catalog',
  'sessionsOverview.subSessions.parentWorkspaceNote': (v) =>
    `parent in ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.sessionLabel': 'Session',
  'sessionsOverview.subSessions.taskLabel': 'Task',
  'sessionsOverview.subSessions.unknown': 'Unknown',
  'sessionsOverview.subSessions.taskUnknownWithReason': (v) =>
    `Unknown (${v?.['details'] ?? ''})`,
  'sessionsOverview.subSessions.reason.unsupported':
    'not reported by this daemon',
  'sessionsOverview.subSessions.reason.loading': 'requesting task status',
  'sessionsOverview.subSessions.reason.budget': 'outside task-check budget',
  'sessionsOverview.subSessions.reason.unavailable': 'task lookup unavailable',
  'sessionsOverview.subSessions.reason.notRecorded': 'no task record',
  'sessionsOverview.subSessions.reason.ambiguousParent':
    'parent workspace ambiguous',
  'sessionsOverview.subSessions.reason.contactLost': 'contact lost',
  'sessionsOverview.subSessions.tracking.noProgress': 'no progress yet',
  'sessionsOverview.subSessions.tracking.lostContact':
    'reconnecting to task stream',
  'sessionsOverview.subSessions.unsupportedNotice':
    'This daemon does not report sub-session task status. Session activity is shown, but task delivery is unknown.',
  'sessionsOverview.subSessions.unavailableNotice': (v) =>
    `Task lookup failed for ${v?.['count'] ?? 0} parent sessions; their task delivery is shown as unknown.`,
  'sessionsOverview.subSessions.budgetNotice': (v) =>
    `${v?.['count'] ?? 0} parent sessions were outside the task-check budget; their task delivery is shown as unknown.`,
  'sessionsOverview.subSessions.scanBudgetNotice': (v) =>
    `${v?.['count'] ?? 0} active parent sessions were not scanned for sub-session tasks.`,
  'sessionsOverview.subSessions.loading': 'Loading sub-sessions…',
  'sessionsOverview.subSessions.empty':
    'No sub-sessions found in the current workspace scope.',
  'sessionsOverview.subSessions.noMatches':
    'No sub-sessions match the current filter.',
  'sessionsOverview.subSessions.resetFilter': 'Reset filter',
  'sessionsOverview.subSessions.openInPanel': 'Open in side panel',
  'sessionsOverview.subSessions.restoreAndSwitch':
    'Restore snapshot and switch to this session',
  'sessionsOverview.subSessions.openUnavailable':
    'This session cannot be opened from here.',
  'sessionsOverview.subSessions.selectRow': (v) =>
    `Select ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.selectAll': 'Select all visible sub-sessions',
  'sessionsOverview.subSessions.clearAll': (v) =>
    `Clear all selections (${v?.['count']} hidden)`,
  'sessionsOverview.subSessions.clearAllAction': 'Clear all selections',
  'sessionsOverview.subSessions.selectedCount': (v) =>
    `${v?.['count'] ?? 0} selected`,
  'sessionsOverview.subSessions.selectedCountHidden': (v) =>
    `${v?.['count'] ?? 0} selected (${v?.['hidden'] ?? 0} hidden)`,
  'sessionsOverview.subSessions.batchBarLabel': 'Sub-session batch actions',
  'sessionsOverview.subSessions.followUp': 'Follow up',
  'sessionsOverview.subSessions.followUpCount': (v) =>
    `Follow up (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.followUpHint':
    'Send a follow-up to the selected sub-sessions',
  'sessionsOverview.subSessions.followUpDialogTitle': 'Send a follow-up?',
  'sessionsOverview.subSessions.followUpDialogDescription': (v) =>
    `The same message is sent to ${v?.['count'] ?? 0} sub-sessions. Each target runs its own turn and reports its own result.`,
  'sessionsOverview.subSessions.followUpPromptLabel': 'Follow-up message',
  'sessionsOverview.subSessions.followUpPromptPlaceholder':
    'Write a follow-up message…',
  'sessionsOverview.subSessions.followUpConfirm': (v) =>
    `Send (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.cancel': 'Cancel',
  'sessionsOverview.subSessions.followUpBlockedSelected': (v) =>
    `${v?.['count'] ?? 0} selected rows cannot receive a follow-up and will be skipped.`,
  'sessionsOverview.subSessions.stop': 'Stop',
  'sessionsOverview.subSessions.stopCount': (v) =>
    `Stop (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.stopHint':
    'Cancel active turns for the selected sub-sessions',
  'sessionsOverview.subSessions.stopDialogTitle': 'Stop selected sub-sessions?',
  'sessionsOverview.subSessions.stopDialogDescription': (v) =>
    `Cancel active turns in ${v?.['count'] ?? 0} selected sub-sessions? Their sessions and history will be kept.`,
  'sessionsOverview.subSessions.followUpSucceeded': 'Sent',
  'sessionsOverview.subSessions.stopSucceeded': 'Stopped',
  'sessionsOverview.subSessions.resultFailed': (v) =>
    `Failed: ${v?.['details'] ?? ''}`,
  'sessionsOverview.subSessions.progress': (v) =>
    `${v?.['sending']} sending · ${v?.['queued']} queued · ${v?.['succeeded']} of ${v?.['total']} sent`,
  'sessionsOverview.subSessions.stopQueued': 'Stop queued sends',
  'sessionsOverview.subSessions.delivery.queued': 'Queued',
  'sessionsOverview.subSessions.delivery.sending': 'Sending',
  'sessionsOverview.subSessions.delivery.unsent': 'Not sent',
  'sessionsOverview.subSessions.delivery.unknown':
    'Delivery unknown. Check the session before resending.',
  'sessionsOverview.subSessions.batchResultsTitle': 'Batch results',
  'sessionsOverview.subSessions.batchResultsSummary': (v) =>
    `${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} succeeded`,
  'sessionsOverview.subSessions.batchResultsMore': (v) =>
    `and ${v?.['count'] ?? 0} more`,
  'sessionsOverview.subSessions.batchResultsUnsent': (v) =>
    `${v?.['count'] ?? 0} not sent`,
  'sessionsOverview.subSessions.batchResultsDismiss': 'Dismiss',
  'sessionsOverview.subSessions.blocked.capabilityMissing':
    'This daemon does not support sub-session follow-ups.',
  'sessionsOverview.subSessions.blocked.linkedCapabilityMissing':
    'Linked-daemon follow-ups are unavailable on this connection.',
  'sessionsOverview.subSessions.blocked.noCallerSession':
    'Open a session first to send follow-ups.',
  'sessionsOverview.subSessions.blocked.workspaceLocked':
    'This view can only follow up sub-sessions in its workspace.',
  'sessionsOverview.subSessions.blocked.selfTarget':
    'The current session cannot follow up itself.',
  'sessionsOverview.subSessions.blocked.remoteUnavailable':
    'This linked sub-session cannot receive a follow-up.',
  'sessionsOverview.subSessions.blocked.sessionUnavailable':
    'This sub-session cannot receive a follow-up.',
  'sessionsOverview.subSessions.blocked.stopRemote':
    'Linked-daemon sub-sessions cannot be stopped from here.',
  'sessionsOverview.subSessions.blocked.stopUnavailable':
    'This sub-session cannot be stopped from here.',
  'sessionsOverview.groupByParent': 'Group sub-sessions',
  'sessionsOverview.groupByParentHint':
    'Fold sub-sessions under their parent session within each workspace',
  'sessionsOverview.groupByStack': 'Group by stack',
  'sessionsOverview.groupByStackHint':
    'Fold the sessions of each stack under its bottom session within each workspace',
  'sessionsOverview.groupMergedCount': (v) =>
    `${v?.['merged'] ?? 0}/${v?.['count'] ?? 0} merged`,
  'sessionsOverview.groupMergeReadyCount': (v) => `${v?.['count'] ?? 0} ready`,
  'sessionsOverview.groupBlockedCount': (v) => `${v?.['count'] ?? 0} blocked`,
  'sessionsOverview.stackUpstream': 'Upstream',
  'sessionsOverview.stackDownstream': 'Downstream',
  'sessionsOverview.waitingUpstream': 'Waiting upstream',
  'sessionsOverview.downstreamImpactCount': (v) =>
    `${v?.['count'] ?? 0} downstream`,
  'sessionsOverview.stackOnly': 'Stack only',
  'sessionsOverview.stackOnlyHint': 'Show only sessions in a stack',
  'sessionsOverview.stackPosition': (v) =>
    `Stack ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sessionsOverview.stackMember': (v) =>
    `Open stacked session: ${v?.['name'] ?? ''}`,
  'sessionsOverview.openStackPr': (v) => `Open PR ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackCurrent': 'current',
  'sessionsOverview.expandGroup': (v) =>
    `Expand sub-sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `Collapse sub-sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.expandStackGroup': (v) =>
    `Expand stacked sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseStackGroup': (v) =>
    `Collapse stacked sessions for ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackGroupCount': (v) =>
    plural(v?.['count'], 'stacked session'),
  'sessionsOverview.childCount': (v) => plural(v?.['count'], 'sub-session'),
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} waiting`,
  'sessionsOverview.childErrorCount': (v) => plural(v?.['count'], 'error'),
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} running`,
  'sessionsOverview.childBackgroundCount': (v) =>
    `${v?.['count'] ?? 0} background`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR alert`,
  'sessionsOverview.subsessionBadge': 'Sub-session',
  'sessionsOverview.progress.queued': (v) => `+${v?.['count'] ?? 0} queued`,
  'sessionsOverview.progress.background': 'Background',
  'sessionsOverview.progress.prConflict': 'PR conflict',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1
      ? `CI failing (${v?.['count']})`
      : 'CI failing',
  'sessionsOverview.progress.prChangesRequested': 'Changes requested',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} unresolved`,
  'sessionsOverview.progress.prBehind': 'Branch behind',
  'sessionsOverview.progress.prBlocked': 'Merge blocked',
  'sessionsOverview.progress.prReady': 'Ready to merge',
  'sessionsOverview.progress.prPendingCi': 'CI running',
  'sessionsOverview.progress.prMerged': 'PR merged',
  'sessionsOverview.stopTurn': 'Stop turn',
  'sessionsOverview.stopTurnHint': 'Cancel the active turn for this session',
  'sessionsOverview.bulkStop': 'Stop turn',
  'sessionsOverview.bulkStopCount': (v) => `Stop (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `Cancel active turns for ${plural(v?.['count'], 'selected session')}`,
  'sessionsOverview.confirmStopTitle': 'Stop active turn?',
  'sessionsOverview.confirmStop': (v) =>
    `Cancel the active turn in "${v?.['name'] ?? ''}"? The session and its history will be kept.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `Stop ${plural(v?.['count'], 'active session')}?`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `Cancel active turns in ${plural(v?.['count'], 'selected session')}? Their sessions and history will be kept.`,
  'sessionsOverview.stopFailed': 'Failed to stop turn',
  'sessionsOverview.stopPartialFailure': (v) =>
    `Stopped ${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} sessions; ${v?.['failed'] ?? 0} failed (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `Failed to stop ${plural(v?.['failed'], 'session')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'Release session',
  'sessionsOverview.releaseSessionHint':
    'Unload this idle session from daemon memory and free its ACP slot (history stays on disk)',
  'sessionsOverview.bulkRelease': 'Release',
  'sessionsOverview.bulkReleaseCount': (v) => `Release (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `Unload ${plural(v?.['count'], 'idle live session')} from daemon memory to free ACP slots`,
  'sessionsOverview.confirmReleaseTitle': 'Release idle session?',
  'sessionsOverview.confirmRelease': (v) =>
    `Unload "${v?.['name'] ?? ''}" from daemon memory and free its ACP slot? Persisted history stays on disk and can be reopened later.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `Release ${plural(v?.['count'], 'idle session')}?`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `Unload ${plural(v?.['count'], 'selected idle session')} from daemon memory and free their ACP slots? Persisted history stays on disk.`,
  'sessionsOverview.releaseFailed': 'Failed to release session',
  'sessionsOverview.releasePartialFailure': (v) =>
    `Released ${v?.['succeeded'] ?? 0} of ${v?.['total'] ?? 0} sessions; ${v?.['failed'] ?? 0} failed (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `Failed to release ${plural(v?.['failed'], 'session')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'Unavailable while another workspace has a live session with the same ID.',
  'sessionsOverview.sidePanelToggle': 'Side panel',
  'sessionsOverview.sidePanelToggleHint':
    'Open clicked sessions in a side panel without leaving the overview',
  'sessionsOverview.viewMode': 'Session view mode',
  'sessionsOverview.viewList': 'List',
  'sessionsOverview.viewCards': 'Monitor cards',
  'sessionsOverview.viewCardsManagedHint':
    'Monitor cards show local sessions only and are unavailable in Managed-only view.',
  'sessionsOverview.sidePaneRegion': 'Session side panel',
  'sessionsOverview.sidePaneBack': 'Back to overview',
  'sessionsOverview.sidePaneClose': 'Close side panel',
  'sessionsOverview.sidePaneOpenFull': 'Open full screen',
  'sessionsOverview.sidePaneOpenNewTab': 'Open in new tab',
  'sessionsOverview.sidePaneMoreActions': 'More actions',
  'sessionsOverview.sidePanePrevious': 'Previous session (Alt+↑)',
  'sessionsOverview.sidePaneNext': 'Next session (Alt+↓)',
  'sessionsOverview.sidePaneResize': 'Resize session overview and side panel',
  'sessionsOverview.sidePaneError': 'Failed to render session',
  'sessionsOverview.sidePaneArchivedNotice': 'This session was archived.',
  'sessionsOverview.sidePaneQueueDone': 'Current queue is clear.',
  'sessionsOverview.staleRetainedNotice':
    'Showing last loaded sessions; data may be out of date.',
  'sessionsOverview.fleet.providerFilterLabel': 'Filter by session source',
  'sessionsOverview.fleet.provider.all': 'All',
  'sessionsOverview.fleet.provider.local': 'Local',
  'sessionsOverview.fleet.provider.managed': 'Managed',
  'sessionsOverview.fleet.attentionCountLabel': (v) =>
    `${v?.['count'] ?? 0} needing attention`,
  'sessionsOverview.fleet.localSectionTitle': 'Local Daemon sessions',
  'sessionsOverview.fleet.managedSectionTitle': 'Managed Agent sessions',
  'sessionsOverview.fleet.providerBadge.local': 'Local',
  'sessionsOverview.fleet.providerBadge.managed': 'Managed',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `Managed approvals & questions (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.inbox': 'Approvals & questions',
  'sessionsOverview.fleet.inboxUnavailable':
    'The request you opened is unavailable.',
  'sessionsOverview.fleet.inboxScope': (v) =>
    `Across workspaces, checks up to ${v?.['count'] ?? 0} of the most recently created unarchived sessions you can access.`,
  'sessionsOverview.fleet.inboxMore': 'Older sessions are not included.',
  'sessionsOverview.fleet.inboxPartial':
    'Results may be incomplete. Some data could not be loaded or access is restricted.',
  'sessionsOverview.fleet.inboxEmpty':
    'No pending requests found in the sessions checked.',
  'sessionsOverview.fleet.pendingApprovalBadge': 'Approval needed',
  'sessionsOverview.fleet.pendingQuestionBadge': 'Question',
  'sessionsOverview.fleet.childSessionBadge': 'Sub-task',
  'sessionsOverview.fleet.respondAction': 'Respond',
  'sessionsOverview.fleet.openAction': 'Open',
  'sessionsOverview.fleet.noWorkspace': 'No managed workspace',
  'sessionsOverview.fleet.worktreeLabel': 'Worktree',
  'sessionsOverview.fleet.worktreeState.preparing': 'Preparing',
  'sessionsOverview.fleet.worktreeState.failed': 'Failed',
  'sessionsOverview.fleet.worktreeState.blocked': 'Blocked',
  'sessionsOverview.fleet.worktreeState.removing': 'Removing',
  'sessionsOverview.fleet.worktreeState.removed': 'Removed',
  'sessionsOverview.fleet.sharedGitBadge': 'Shared local git (read-only)',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0} uncommitted`,
  'sessionsOverview.fleet.sharedGitAhead': (v) => `+${v?.['count'] ?? 0} ahead`,
  'sessionsOverview.fleet.sharedGitBehind': (v) =>
    `-${v?.['count'] ?? 0} behind`,
  'sessionsOverview.fleet.readOnlyPrHint':
    'Read-only PR matched from shared local branch',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    plural(v?.['count'], 'Child Agent'),
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    plural(v?.['count'], 'Background Shell'),
  'sessionsOverview.fleet.tasks.monitors': (v) =>
    plural(v?.['count'], 'Monitor'),
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    plural(v?.['count'], 'Workflow'),
  'sessionsOverview.fleet.tasks.delegations': (v) =>
    plural(v?.['count'], 'Delegation'),
  'sessionsOverview.fleet.tasks.automationRuns': (v) =>
    plural(v?.['count'], 'Automation run'),
  'sessionsOverview.fleet.tasks.channelDeliveries': (v) =>
    plural(v?.['count'], 'Channel delivery'),
  'sessionsOverview.fleet.tasks.other': (v) => plural(v?.['count'], 'Task'),
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} failed`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `Show tasks (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': 'Hide tasks',
  'sessionsOverview.fleet.tasks.stopRequested': 'Stopping',
  'sessionsOverview.fleet.tasks.openChild': 'View child',
  'sessionsOverview.fleet.tasks.openTarget': 'View delegated',
  'sessionsOverview.fleet.tasks.more': (v) =>
    `+${plural(v?.['count'], 'more task')}`,
  'sessionsOverview.fleet.tasksUnknown': 'Tasks not checked',
  'sessionsOverview.fleet.tasksTruncated': 'More tasks not loaded',
  'sessionsOverview.fleet.enrichmentNotice': (v) =>
    `${v?.['count'] ?? 0} Managed sessions were outside the task-check budget; their task status is unknown.`,
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `Running: ${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': 'Loading Managed sessions…',
  'sessionsOverview.fleet.empty': 'No active Managed sessions.',
  'sessionsOverview.fleet.noMatches':
    'No Managed sessions match the current filter.',
  'sessionsOverview.fleet.loadFailed': 'Failed to load Managed sessions',
  'sessionsOverview.fleet.retry': 'Retry',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `Some Managed fleet signals are unavailable (${v?.['details'] ?? ''}).`,
  'sessionsOverview.fleet.partialSignal.workspaces': 'workspace list',
  'sessionsOverview.fleet.partialSignal.worktrees': 'worktree status',
  'sessionsOverview.fleet.partialSignal.actions': 'pending actions',
  'sessionsOverview.fleet.partialSignal.tasks': 'task list',
  'sessionsOverview.fleet.partialSignal.activity': 'tool activity',
  'sessionsOverview.fleet.partialSignal.localGit': 'shared local git',
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `Showing the first ${v?.['count'] ?? 0} active Managed sessions.`,
  'sessionsOverview.mobile.filters': 'Filters',
  'sessionsOverview.mobile.filtersWithCount': (v) =>
    `Filters (${v?.['count'] ?? 0} active)`,
  'sessionsOverview.mobile.clearSearch': 'Clear search',
  'sessionsOverview.mobile.moreStatuses': 'More',
  'sessionsOverview.mobile.resetFilters': 'Reset',
  'sessionsOverview.mobile.sectionStatus': 'Status',
  'sessionsOverview.mobile.sectionModel': 'Model & channel',
  'sessionsOverview.mobile.sectionGrouping': 'Grouping',
  'sessionsOverview.mobile.groupFlat': 'Flat',
  'sessionsOverview.mobile.groupParent': 'Parent & sub-sessions',
  'sessionsOverview.mobile.sectionSorting': 'Sort',
  'sessionsOverview.mobile.sortPriority': 'Priority (default)',
  'sessionsOverview.mobile.sortNewest': 'Recently updated',
  'sessionsOverview.mobile.sortOldest': 'Oldest updated',
  'sessionsOverview.mobile.showSessions': (v) =>
    `Show ${plural(v?.['count'], 'session')}`,
  'sessionsOverview.triage.label': 'Session triage',
  'sessionsOverview.triage.actionable': (v) =>
    `Actionable ${v?.['count'] ?? 0}`,
  'sessionsOverview.triage.question': 'Questions',
  'sessionsOverview.triage.approval': 'Approvals',
  'sessionsOverview.triage.error': 'Errors',
  'sessionsOverview.triage.prAttention': 'PR needs action',
  'sessionsOverview.mobile.selectMode': 'Select sessions',
  'sessionsOverview.mobile.cancelSelection': 'Cancel selection',
  'sessionsOverview.mobile.selectedCount': (v) =>
    `Selected ${v?.['count'] ?? 0}`,
  'sessionsOverview.mobile.selectedHiddenCollapsed': (v) =>
    `${v?.['count'] ?? 0} collapsed`,
  'sessionsOverview.mobile.selectAll': 'Select all',
  'sessionsOverview.mobile.clearSelection': 'Clear selection',
  'sessionsOverview.mobile.moreBatchActions': 'More batch actions',
  'sessionsOverview.mobile.selectionBar': 'Batch selection',
  'sessionsOverview.mobile.sectionPageSize': 'Per page',
  'sessionsOverview.mobile.loadMore': (v) =>
    `Load more (${v?.['count'] ?? 0} remaining)`,
  'sessionsOverview.mobile.loadedProgress': (v) =>
    `Showing ${v?.['count'] ?? 0} of ${v?.['total'] ?? 0}`,
};
export const OVERVIEW_MESSAGES_JA: Record<string, MessageEntry> = {
  ...OVERVIEW_PR_BATCH_MESSAGES_JA,
  'sessionsOverview.modelColumn': 'モデル',
  'sessionsOverview.selectGroup': 'グループを選択',
  'sessionsOverview.model.all': 'すべてのモデル',
  'sessionsOverview.model.channels': 'すべてのチャンネル',
  'sessionsOverview.model.refresh': 'モデルを更新',
  'sessionsOverview.model.loading': 'モデルを読み込み中…',
  'sessionsOverview.model.switch': 'モデルを切り替え',
  'sessionsOverview.model.hint':
    '準備完了のセッションのみ切り替わります。デフォルトモデルは変更されません。プロンプトは送信されません。',
  'sessionsOverview.model.target': '対象のモデルとチャネル',
  'sessionsOverview.model.choose': 'ターゲットを選択',
  'sessionsOverview.model.unknown': '不明',
  'sessionsOverview.model.apply': '適用',
  'sessionsOverview.model.retry': '再試行に失敗しました',
  'sessionsOverview.model.running': '切り替え中…',
  'sessionsOverview.model.ready': '準備完了',
  'sessionsOverview.model.busy': 'スキップ: 使用中',
  'sessionsOverview.model.offline': 'スキップ: オフライン',
  'sessionsOverview.model.unsupported': 'スキップ: 非対応',
  'sessionsOverview.model.unavailable': 'スキップ: 利用不可',
  'sessionsOverview.model.unchanged': '選択済み',
  'sessionsOverview.model.failed': '失敗',
  'sessionsOverview.model.pending': '未確認',
  'sessionsOverview.model.applied': '適用済み',
  'sessionsOverview.model.changed':
    'スキップ: セッションが使用中または変更済み',
  'sessionsOverview.status.error': 'エラー',
  'sessionsOverview.status.retrying': '再試行中',
  'sessionsOverview.filter.error': 'エラー',
  'sessionsOverview.filter.background': 'バックグラウンド',
  'sessionsOverview.filter.prAttention': 'PR に対応が必要です',
  'sessionsOverview.filter.prMerged': 'PR マージ済み',
  'sessionsOverview.filter.waiting': '入力を待機中',
  'sessionsOverview.view.sessions': 'セッション',
  'sessionsOverview.view.subSessions': 'サブセッション',
  'sessionsOverview.view.supervisor': 'AI トリアージ',
  'sessionsOverview.view.runningTasks': '実行中のタスク',
  'runningTasks.types': 'すべてのタスク種別',
  'runningTasks.type': 'タスク種別',
  'runningTasks.openFailed':
    'セッションの所有者が変更されたか、利用できないため開けません。',
  'runningTasks.unsupported':
    'このデーモンでは実行中のタスクを表示できません。',
  'runningTasks.scheduled': '定期タスクのセッション',
  'runningTasks.scope':
    '信頼済みローカルワークスペースのスナップショット。定期セッションはプロンプトの実行を示し、特定の起動を保証しません。— は時間不明です。',
  'runningTasks.partial': 'タスク情報が取得できないか不完全です',
  'runningTasks.changed':
    'タスクまたは権限が変更されたため、停止要求は送信されませんでした。',
  'supervisor.workspace': '信頼済みワークスペースを選択',
  'supervisor.unavailable':
    '利用可能な信頼済みセッションがありません。フィルターを確認するか、更新してください。',
  'supervisor.model': 'モデルを選択',
  'supervisor.modelUnavailable':
    '保存されたモデルは利用できません。再度選択してください。',
  'supervisor.noModels':
    '利用可能なモデルがありません。ワークスペースを確認して再試行してください。',
  'supervisor.loading': '読み込み中…',
  'supervisor.notice':
    '24 件ずつのバッチで最大 100 件のセッションを選択します。トリアージでは、識別子、PR シグナル、目標と最後の返信の抜粋 (制限付き) を選択したモデルに送信します。トリアージはツールを使用できません。',
  'supervisor.coverage':
    '読み込み済みの結果内の対象セッションのみ（他のページは除外）',
  'supervisor.recent': '過去 24 時間',
  'supervisor.idle': 'アイドル',
  'supervisor.openPr': 'PR を開く',
  'supervisor.clear': '選択をクリア',
  'supervisor.progress': '正常に処理されました',
  'supervisor.cancelled': 'キャンセル済み · 未完了',
  'supervisor.cancel': 'トリアージをキャンセル',
  'supervisor.retry': '失敗のみ再試行',
  'supervisor.incompatible':
    'ラウンドが一致しません。SDK とデーモンを更新するか、最大 24 件のセッションを選択してください。',
  'supervisor.run': 'トリアージを実行',
  'supervisor.failure':
    'トリアージに失敗しました。モデルとデーモンの対応状況を確認して、再試行してください。',
  'supervisor.decision': 'あなたの判断が必要',
  'supervisor.followup': 'フォローアップの提案',
  'supervisor.waiting': '待機中',
  'supervisor.running': '実行中',
  'supervisor.completed': '完了済み',
  'supervisor.unknown': '不明',
  'supervisor.excerpted': '抜粋に基づく · 元のセッションを表示',
  'supervisor.diagnostic.insufficient': '証拠が不十分',
  'supervisor.diagnostic.uncertain': 'モデル不明',
  'supervisor.diagnostic.rateLimited':
    'レート制限中です。後で再試行してください。',
  'supervisor.diagnostic.timeout': 'リクエストがタイムアウトしました',
  'supervisor.diagnostic.unavailable': 'サービスを利用できません',
  'supervisor.diagnostic.invalid': 'モデルの応答が不正です',
  'supervisor.stale': '古いエビデンス',
  'supervisor.uncovered': '対象外',
  'supervisor.identityId': '識別子',
  'supervisor.followUp.pending': '確認中…',
  'supervisor.followUp.sent': '送信済み',
  'supervisor.followUp.stale': '最新ではありません',
  'supervisor.followUp.busy': 'ビジー',
  'supervisor.followUp.watched': 'ウォッチ済み',
  'supervisor.followUp.unavailable': '再チェック不可',
  'supervisor.followUp.failed': '失敗',
  'supervisor.followUp.unknown': '配信不明',
  'supervisor.followUp.blocker':
    '現在のブロッカーと必要な入力を説明してください。変更は行わないでください。',
  'supervisor.followUp.delivery':
    '元の目標に対して、完了した項目と残っている項目を列挙してください。変更は行わないでください。',
  'supervisor.followUp.warning':
    'フォローアップは元のセッションのツール権限を使用するため、読み取り専用ではありません。',
  'supervisor.followUp.suggestion': '提案: ',
  'supervisor.followUp.useSuggestion': '提案を使用',
  'supervisor.followUp.instruction': '上記のセッションへの指示',
  'supervisor.followUp.cancel': 'キャンセル',
  'supervisor.followUp.confirm': '再チェックとフォローアップの確認',
  'supervisor.followUp.preview':
    '選択したセッションのフォローアップをプレビュー',
  'sessionsOverview.view.switchLabel': 'セッションビュー',
  'sessionsOverview.subSessions.listLabel':
    'ワークスペースと親ごとにグループ化したサブセッション',
  'sessionsOverview.subSessions.parentUnknown': '不明な親セッション',
  'sessionsOverview.subSessions.parentAmbiguous':
    '親が複数のワークスペースのセッションに一致します',
  'sessionsOverview.subSessions.parentMissing':
    '親セッションが読み込み済みのカタログにありません',
  'sessionsOverview.subSessions.parentWorkspaceNote': (v) =>
    `親の場所: ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.sessionLabel': 'セッション',
  'sessionsOverview.subSessions.taskLabel': 'タスク',
  'sessionsOverview.subSessions.unknown': '不明',
  'sessionsOverview.subSessions.taskUnknownWithReason': (v) =>
    `不明 (${v?.['details'] ?? ''})`,
  'sessionsOverview.subSessions.reason.unsupported':
    'このデーモンでは報告されません',
  'sessionsOverview.subSessions.reason.loading': 'タスクステータスを要求中',
  'sessionsOverview.subSessions.reason.budget': 'タスクチェックの予算外',
  'sessionsOverview.subSessions.reason.unavailable':
    'タスクの参照は利用できません',
  'sessionsOverview.subSessions.reason.notRecorded': 'タスク記録なし',
  'sessionsOverview.subSessions.reason.ambiguousParent':
    '親ワークスペースが曖昧です',
  'sessionsOverview.subSessions.reason.contactLost': '通信が途切れました',
  'sessionsOverview.subSessions.tracking.noProgress': '進捗はまだありません',
  'sessionsOverview.subSessions.tracking.lostContact':
    'タスクストリームに再接続中',
  'sessionsOverview.subSessions.unsupportedNotice':
    'このデーモンはサブセッションのタスクステータスを報告しません。セッションのアクティビティは表示されますが、タスクの配信状況は不明です。',
  'sessionsOverview.subSessions.unavailableNotice': (v) =>
    `タスクの取得に失敗しました: ${v?.['count'] ?? 0} 件の親セッション。これらのタスクの配信状況は不明として表示されます。`,
  'sessionsOverview.subSessions.budgetNotice': (v) =>
    `${v?.['count'] ?? 0} 件の親セッションはタスク確認の予算外でした。これらのタスクの配信状況は不明として表示されます。`,
  'sessionsOverview.subSessions.scanBudgetNotice': (v) =>
    `${v?.['count'] ?? 0} 件のアクティブな親セッションは、サブセッションのタスクについてスキャンされませんでした。`,
  'sessionsOverview.subSessions.loading': 'サブセッションを読み込み中…',
  'sessionsOverview.subSessions.empty':
    '現在のワークスペーススコープにサブセッションは見つかりません。',
  'sessionsOverview.subSessions.noMatches':
    '現在のフィルターに一致するサブセッションはありません。',
  'sessionsOverview.subSessions.resetFilter': 'フィルターをリセット',
  'sessionsOverview.subSessions.openInPanel': 'サイドパネルで開く',
  'sessionsOverview.subSessions.restoreAndSwitch':
    'スナップショットを復元してこのセッションに切り替える',
  'sessionsOverview.subSessions.openUnavailable':
    'このセッションはここから開くことができません。',
  'sessionsOverview.subSessions.selectRow': (v) => `選択 ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.selectAll':
    '表示中のサブセッションをすべて選択',
  'sessionsOverview.subSessions.clearAll': (v) =>
    `すべての選択を解除（非表示の ${v?.['count']} 件を含む）`,
  'sessionsOverview.subSessions.clearAllAction': 'すべての選択を解除',
  'sessionsOverview.subSessions.selectedCount': (v) =>
    `${v?.['count'] ?? 0} 選択中`,
  'sessionsOverview.subSessions.selectedCountHidden': (v) =>
    `選択中 ${v?.['count'] ?? 0} 件（非表示 ${v?.['hidden'] ?? 0} 件）`,
  'sessionsOverview.subSessions.batchBarLabel': 'サブセッションの一括操作',
  'sessionsOverview.subSessions.followUp': 'フォローアップ',
  'sessionsOverview.subSessions.followUpCount': (v) =>
    `フォローアップ (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.followUpHint':
    '選択したサブセッションにフォローアップを送信',
  'sessionsOverview.subSessions.followUpDialogTitle':
    'フォローアップを送信しますか?',
  'sessionsOverview.subSessions.followUpDialogDescription': (v) =>
    `同じメッセージの送信先: ${v?.['count'] ?? 0} 件のサブセッション。各ターゲットはそれぞれ自分のターンを実行し、自分の結果を報告します。`,
  'sessionsOverview.subSessions.followUpPromptLabel':
    'フォローアップメッセージ',
  'sessionsOverview.subSessions.followUpPromptPlaceholder':
    '追加のメッセージを入力…',
  'sessionsOverview.subSessions.followUpConfirm': (v) =>
    `送信 (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.cancel': 'キャンセル',
  'sessionsOverview.subSessions.followUpBlockedSelected': (v) =>
    `${v?.['count'] ?? 0} 件の選択行はフォローアップを送信できないため、スキップされます。`,
  'sessionsOverview.subSessions.stop': '停止',
  'sessionsOverview.subSessions.stopCount': (v) =>
    `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.stopHint':
    '選択したサブセッションの実行中のターンをキャンセル',
  'sessionsOverview.subSessions.stopDialogTitle':
    '選択したサブセッションを停止しますか?',
  'sessionsOverview.subSessions.stopDialogDescription': (v) =>
    `実行中のターンをキャンセル ${v?.['count'] ?? 0} 件の選択したサブセッション? セッションと履歴は保持されます。`,
  'sessionsOverview.subSessions.followUpSucceeded': '送信済み',
  'sessionsOverview.subSessions.stopSucceeded': '停止済み',
  'sessionsOverview.subSessions.resultFailed': (v) =>
    `失敗: ${v?.['details'] ?? ''}`,
  'sessionsOverview.subSessions.progress': (v) =>
    `送信中 ${v?.['sending']} · 待機中 ${v?.['queued']} · 送信済み ${v?.['succeeded']}/${v?.['total']}`,
  'sessionsOverview.subSessions.stopQueued': '待機中の送信を停止',
  'sessionsOverview.subSessions.delivery.queued': '待機中',
  'sessionsOverview.subSessions.delivery.sending': '送信中',
  'sessionsOverview.subSessions.delivery.unsent': '未送信',
  'sessionsOverview.subSessions.delivery.unknown':
    '送信結果が不明です。再送前にセッションを確認してください。',
  'sessionsOverview.subSessions.batchResultsTitle': '一括処理の結果',
  'sessionsOverview.subSessions.batchResultsSummary': (v) =>
    `${v?.['succeeded'] ?? 0} / ${v?.['total'] ?? 0} 成功`,
  'sessionsOverview.subSessions.batchResultsMore': (v) =>
    `ほか ${v?.['count'] ?? 0} 件`,
  'sessionsOverview.subSessions.batchResultsUnsent': (v) =>
    `${v?.['count'] ?? 0} 件未送信`,
  'sessionsOverview.subSessions.batchResultsDismiss': '閉じる',
  'sessionsOverview.subSessions.blocked.capabilityMissing':
    'このデーモンはサブセッションでのフォローアップに対応していません。',
  'sessionsOverview.subSessions.blocked.linkedCapabilityMissing':
    'この接続では、リンクされたデーモンのフォローアップは利用できません。',
  'sessionsOverview.subSessions.blocked.noCallerSession':
    'フォローアップを送信するには、まずセッションを開いてください。',
  'sessionsOverview.subSessions.blocked.workspaceLocked':
    'このビューでは、そのワークスペース内のサブセッションにのみフォローアップできます。',
  'sessionsOverview.subSessions.blocked.selfTarget':
    '現在のセッションは自分自身をフォローアップできません。',
  'sessionsOverview.subSessions.blocked.remoteUnavailable':
    'このリンクされたサブセッションにはフォローアップを送信できません。',
  'sessionsOverview.subSessions.blocked.sessionUnavailable':
    'このサブセッションにはフォローアップを送信できません。',
  'sessionsOverview.subSessions.blocked.stopRemote':
    'リンクされたデーモンのサブセッションはここから停止できません。',
  'sessionsOverview.subSessions.blocked.stopUnavailable':
    'このサブセッションはここから停止できません。',
  'sessionsOverview.groupByParent': 'サブセッションをグループ化',
  'sessionsOverview.groupByParentHint':
    '各ワークスペース内でサブセッションを親セッションの下に折りたたむ',
  'sessionsOverview.groupByStack': 'スタックでグループ化',
  'sessionsOverview.groupByStackHint':
    '各ワークスペース内で、スタックごとのセッションをその最下段のセッションの下に折りたたむ',
  'sessionsOverview.groupMergedCount': (v) =>
    `${v?.['merged'] ?? 0}/${v?.['count'] ?? 0} マージ済み`,
  'sessionsOverview.groupMergeReadyCount': (v) =>
    `${v?.['count'] ?? 0} 準備完了`,
  'sessionsOverview.groupBlockedCount': (v) =>
    `${v?.['count'] ?? 0} ブロック中`,
  'sessionsOverview.stackUpstream': '上流',
  'sessionsOverview.stackDownstream': '下流',
  'sessionsOverview.waitingUpstream': 'アップストリーム待機中',
  'sessionsOverview.downstreamImpactCount': (v) =>
    `${v?.['count'] ?? 0} ダウンストリーム`,
  'sessionsOverview.stackOnly': 'スタックのみ',
  'sessionsOverview.stackOnlyHint': 'スタック内のセッションのみ表示',
  'sessionsOverview.stackPosition': (v) =>
    `スタック ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sessionsOverview.stackMember': (v) =>
    `スタックされたセッションを開く: ${v?.['name'] ?? ''}`,
  'sessionsOverview.openStackPr': (v) => `PR ${v?.['name'] ?? ''} を開く`,
  'sessionsOverview.stackCurrent': '現在',
  'sessionsOverview.expandGroup': (v) =>
    `サブセッションを展開 ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `サブセッションを折りたたむ: ${v?.['name'] ?? ''}`,
  'sessionsOverview.expandStackGroup': (v) =>
    `スタックされたセッションを展開 ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseStackGroup': (v) =>
    `スタックされたセッションを折りたたむ: ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackGroupCount': (v) =>
    `${v?.['count'] ?? 0} スタックされたセッション`,
  'sessionsOverview.childCount': (v) => `${v?.['count'] ?? 0} サブセッション`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} 待機中`,
  'sessionsOverview.childErrorCount': (v) => `${v?.['count'] ?? 0} エラー`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} 実行中`,
  'sessionsOverview.childBackgroundCount': (v) =>
    `${v?.['count'] ?? 0} バックグラウンド`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR アラート`,
  'sessionsOverview.subsessionBadge': 'サブセッション',
  'sessionsOverview.progress.queued': (v) => `+${v?.['count'] ?? 0} 件待機中`,
  'sessionsOverview.progress.background': 'バックグラウンド',
  'sessionsOverview.progress.prConflict': 'PR の競合',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `CI 失敗中 (${v?.['count']})` : 'CI 失敗中',
  'sessionsOverview.progress.prChangesRequested': '変更要求あり',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0}未解決`,
  'sessionsOverview.progress.prBehind': 'ブランチが遅れています',
  'sessionsOverview.progress.prBlocked': 'マージがブロック中',
  'sessionsOverview.progress.prReady': 'マージ可能',
  'sessionsOverview.progress.prPendingCi': 'CI 実行中',
  'sessionsOverview.progress.prMerged': 'PR マージ済み',
  'sessionsOverview.stopTurn': 'ターンを停止',
  'sessionsOverview.stopTurnHint': 'このセッションの実行中のターンをキャンセル',
  'sessionsOverview.bulkStop': 'ターンを停止',
  'sessionsOverview.bulkStopCount': (v) => `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `実行中のターンをキャンセル ${`${v?.['count'] ?? 0} 選択したセッション`}`,
  'sessionsOverview.confirmStopTitle': '実行中のターンを停止しますか?',
  'sessionsOverview.confirmStop': (v) =>
    `実行中のターンをキャンセル "${v?.['name'] ?? ''}"? セッションとその履歴は保持されます。`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `停止: ${`${v?.['count'] ?? 0} アクティブなセッション`}?`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `実行中のターンをキャンセル ${`${v?.['count'] ?? 0} 選択したセッション`}? セッションと履歴は保持されます。`,
  'sessionsOverview.stopFailed': 'ターンを停止できませんでした',
  'sessionsOverview.stopPartialFailure': (v) =>
    `停止済み ${v?.['succeeded'] ?? 0} / ${v?.['total'] ?? 0} 件のセッション; ${v?.['failed'] ?? 0} 失敗 (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `停止できませんでした ${`${v?.['failed'] ?? 0} セッション`} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'セッションを解放',
  'sessionsOverview.releaseSessionHint':
    'このアイドル状態のセッションをデーモンのメモリからアンロードし、ACP スロットを解放します（履歴はディスクに残ります）',
  'sessionsOverview.bulkRelease': 'リリース',
  'sessionsOverview.bulkReleaseCount': (v) => `解放 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `アンロード ${`${v?.['count'] ?? 0} アイドル中のライブセッション`} をデーモンのメモリから削除して ACP スロットを解放`,
  'sessionsOverview.confirmReleaseTitle':
    'アイドル状態のセッションを解放しますか？',
  'sessionsOverview.confirmRelease': (v) =>
    `アンロード "${v?.['name'] ?? ''}" をデーモンのメモリから削除し、その ACP スロットを解放しますか? 保存された履歴はディスクに残り、後で再度開くことができます。`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `解放 ${`${v?.['count'] ?? 0} アイドルセッション`}?`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `アンロード ${`${v?.['count'] ?? 0} 選択したアイドルセッション`} をデーモンのメモリから削除し、ACP スロットを解放しますか?保存された履歴はディスク上に残ります。`,
  'sessionsOverview.releaseFailed': 'セッションを解放できませんでした',
  'sessionsOverview.releasePartialFailure': (v) =>
    `解放済み ${v?.['succeeded'] ?? 0} / ${v?.['total'] ?? 0} 件のセッション; ${v?.['failed'] ?? 0} 失敗 (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `解放できませんでした ${`${v?.['failed'] ?? 0} セッション`} (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    '別のワークスペースに同じ ID のアクティブなセッションがある間は利用できません。',
  'sessionsOverview.sidePanelToggle': 'サイドパネル',
  'sessionsOverview.sidePanelToggleHint':
    '概要画面から移動せず、クリックしたセッションをサイドパネルで開きます',
  'sessionsOverview.viewMode': 'セッション表示モード',
  'sessionsOverview.viewList': 'リスト',
  'sessionsOverview.viewCards': 'モニターカード',
  'sessionsOverview.viewCardsManagedHint':
    'モニターカードにはローカルセッションのみが表示され、マネージドのみ表示では利用できません。',
  'sessionsOverview.sidePaneRegion': 'セッションサイドパネル',
  'sessionsOverview.sidePaneBack': '概要に戻る',
  'sessionsOverview.sidePaneClose': 'サイドパネルを閉じる',
  'sessionsOverview.sidePaneOpenFull': 'フルスクリーンで開く',
  'sessionsOverview.sidePaneOpenNewTab': '新しいタブで開く',
  'sessionsOverview.sidePaneMoreActions': 'その他の操作',
  'sessionsOverview.sidePanePrevious': '前のセッション (Alt+↑)',
  'sessionsOverview.sidePaneNext': '次のセッション (Alt+↓)',
  'sessionsOverview.sidePaneResize': 'セッション概要とサイドパネルのサイズ変更',
  'sessionsOverview.sidePaneError': 'セッションを表示できませんでした',
  'sessionsOverview.sidePaneArchivedNotice':
    'このセッションはアーカイブされました。',
  'sessionsOverview.sidePaneQueueDone': '現在のキューは空です。',
  'sessionsOverview.staleRetainedNotice':
    '最後に読み込んだセッションを表示しています。データが古い可能性があります。',
  'sessionsOverview.fleet.providerFilterLabel':
    'セッションのソースでフィルター',
  'sessionsOverview.fleet.provider.all': 'すべて',
  'sessionsOverview.fleet.provider.local': 'ローカル',
  'sessionsOverview.fleet.provider.managed': '管理対象',
  'sessionsOverview.fleet.attentionCountLabel': (v) =>
    `${v?.['count'] ?? 0} 件が対応必要`,
  'sessionsOverview.fleet.localSectionTitle': 'ローカルデーモンのセッション',
  'sessionsOverview.fleet.managedSectionTitle': 'Managed Agent セッション',
  'sessionsOverview.fleet.providerBadge.local': 'ローカル',
  'sessionsOverview.fleet.providerBadge.managed': '管理対象',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `マネージドの承認と質問 (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.inbox': '承認と質問',
  'sessionsOverview.fleet.inboxUnavailable':
    '開いたリクエストは利用できません。',
  'sessionsOverview.fleet.inboxScope': (v) =>
    `ワークスペースを横断し、閲覧可能な未アーカイブのセッションを作成日時の新しい順に最大 ${v?.['count'] ?? 0} 件確認します。`,
  'sessionsOverview.fleet.inboxMore': 'これより古いセッションは含まれません。',
  'sessionsOverview.fleet.inboxPartial':
    '読み込みエラーまたは権限不足のため、一部の結果が表示されていない可能性があります。',
  'sessionsOverview.fleet.inboxEmpty':
    '確認したセッションに承認待ちや質問はありません。',
  'sessionsOverview.fleet.pendingApprovalBadge': '承認が必要です',
  'sessionsOverview.fleet.pendingQuestionBadge': '質問',
  'sessionsOverview.fleet.childSessionBadge': 'サブタスク',
  'sessionsOverview.fleet.respondAction': '返信',
  'sessionsOverview.fleet.openAction': '開く',
  'sessionsOverview.fleet.noWorkspace': '管理ワークスペースなし',
  'sessionsOverview.fleet.worktreeLabel': 'ワークツリー',
  'sessionsOverview.fleet.worktreeState.preparing': '準備中',
  'sessionsOverview.fleet.worktreeState.failed': '失敗',
  'sessionsOverview.fleet.worktreeState.blocked': 'ブロック済み',
  'sessionsOverview.fleet.worktreeState.removing': '削除中',
  'sessionsOverview.fleet.worktreeState.removed': '削除済み',
  'sessionsOverview.fleet.sharedGitBadge': '共有ローカル git (読み取り専用)',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0}未コミット`,
  'sessionsOverview.fleet.sharedGitAhead': (v) => `+${v?.['count'] ?? 0} 先行`,
  'sessionsOverview.fleet.sharedGitBehind': (v) => `-${v?.['count'] ?? 0} 遅れ`,
  'sessionsOverview.fleet.readOnlyPrHint':
    '共有ローカルブランチから一致した読み取り専用 PR',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} 子エージェント`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} バックグラウンドシェル`,
  'sessionsOverview.fleet.tasks.monitors': (v) =>
    `${v?.['count'] ?? 0} モニター`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} ワークフロー`,
  'sessionsOverview.fleet.tasks.delegations': (v) =>
    `${v?.['count'] ?? 0} 件の委任`,
  'sessionsOverview.fleet.tasks.automationRuns': (v) =>
    `${v?.['count'] ?? 0} 自動化の実行`,
  'sessionsOverview.fleet.tasks.channelDeliveries': (v) =>
    `${v?.['count'] ?? 0} チャンネル配信`,
  'sessionsOverview.fleet.tasks.other': (v) => `${v?.['count'] ?? 0} タスク`,
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} 失敗`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `タスクを表示 (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': 'タスクを非表示',
  'sessionsOverview.fleet.tasks.stopRequested': '停止中',
  'sessionsOverview.fleet.tasks.openChild': '子を表示',
  'sessionsOverview.fleet.tasks.openTarget': '委任先を表示',
  'sessionsOverview.fleet.tasks.more': (v) =>
    `+${`${v?.['count'] ?? 0} 件の追加タスク`}`,
  'sessionsOverview.fleet.tasksUnknown': 'タスクは未確認です',
  'sessionsOverview.fleet.tasksTruncated': '未読み込みのタスクあり',
  'sessionsOverview.fleet.enrichmentNotice': (v) =>
    `${v?.['count'] ?? 0} 管理セッションはタスク確認の予算外だったため、タスクの状態は不明です。`,
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `実行中: ${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': 'Managed セッションを読み込み中…',
  'sessionsOverview.fleet.empty':
    'アクティブな Managed セッションはありません。',
  'sessionsOverview.fleet.noMatches':
    '現在のフィルターに一致する管理セッションはありません。',
  'sessionsOverview.fleet.loadFailed':
    'Managed セッションの読み込みに失敗しました',
  'sessionsOverview.fleet.retry': '再試行',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `一部の Managed フリートシグナルを利用できません (${v?.['details'] ?? ''}).`,
  'sessionsOverview.fleet.partialSignal.workspaces': 'ワークスペース一覧',
  'sessionsOverview.fleet.partialSignal.worktrees': 'ワークツリーの状態',
  'sessionsOverview.fleet.partialSignal.actions': '保留中のアクション',
  'sessionsOverview.fleet.partialSignal.tasks': 'タスクリスト',
  'sessionsOverview.fleet.partialSignal.activity': 'ツールアクティビティ',
  'sessionsOverview.fleet.partialSignal.localGit': '共有ローカル git',
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `最初の ${v?.['count'] ?? 0} 件のアクティブなマネージドセッション。`,
  'sessionsOverview.mobile.filters': 'フィルター',
  'sessionsOverview.mobile.filtersWithCount': (v) =>
    `フィルター (${v?.['count'] ?? 0} アクティブ)`,
  'sessionsOverview.mobile.clearSearch': '検索をクリア',
  'sessionsOverview.mobile.moreStatuses': 'その他',
  'sessionsOverview.mobile.resetFilters': 'リセット',
  'sessionsOverview.mobile.sectionStatus': 'ステータス',
  'sessionsOverview.mobile.sectionModel': 'モデルとチャンネル',
  'sessionsOverview.mobile.sectionGrouping': 'グループ化',
  'sessionsOverview.mobile.groupFlat': 'フラット',
  'sessionsOverview.mobile.groupParent': '親セッションとサブセッション',
  'sessionsOverview.mobile.sectionSorting': '並べ替え',
  'sessionsOverview.mobile.sortPriority': '優先度 (デフォルト)',
  'sessionsOverview.mobile.sortNewest': '最近更新',
  'sessionsOverview.mobile.sortOldest': '更新日時が古い順',
  'sessionsOverview.mobile.showSessions': (v) =>
    `表示 ${`${v?.['count'] ?? 0} セッション`}`,
  'sessionsOverview.triage.label': 'セッションのトリアージ',
  'sessionsOverview.triage.actionable': (v) => `対応可能 ${v?.['count'] ?? 0}`,
  'sessionsOverview.triage.question': '質問',
  'sessionsOverview.triage.approval': '承認',
  'sessionsOverview.triage.error': 'エラー',
  'sessionsOverview.triage.prAttention': 'PR に対応が必要です',
  'sessionsOverview.mobile.selectMode': 'セッションを選択',
  'sessionsOverview.mobile.cancelSelection': '選択をキャンセル',
  'sessionsOverview.mobile.selectedCount': (v) =>
    `選択済み ${v?.['count'] ?? 0}`,
  'sessionsOverview.mobile.selectedHiddenCollapsed': (v) =>
    `${v?.['count'] ?? 0} 件折りたたみ済み`,
  'sessionsOverview.mobile.selectAll': 'すべて選択',
  'sessionsOverview.mobile.clearSelection': '選択をクリア',
  'sessionsOverview.mobile.moreBatchActions': 'その他の一括操作',
  'sessionsOverview.mobile.selectionBar': '一括選択',
  'sessionsOverview.mobile.sectionPageSize': 'ページごと',
  'sessionsOverview.mobile.loadMore': (v) =>
    `さらに読み込む (${v?.['count'] ?? 0} 残り)`,
  'sessionsOverview.mobile.loadedProgress': (v) =>
    `表示中 ${v?.['count'] ?? 0} / ${v?.['total'] ?? 0}`,
};

export const OVERVIEW_MESSAGES_ZH: Record<string, MessageEntry> = {
  ...OVERVIEW_PR_BATCH_MESSAGES_ZH,
  'sessionsOverview.modelColumn': '模型',
  'sessionsOverview.selectGroup': '选择整组',
  'sessionsOverview.model.all': '全部模型',
  'sessionsOverview.model.channels': '全部渠道',
  'sessionsOverview.model.refresh': '刷新模型',
  'sessionsOverview.model.loading': '正在加载模型…',
  'sessionsOverview.model.switch': '切换模型',
  'sessionsOverview.model.hint':
    '仅切换就绪的会话，不修改默认模型，也不发送提示词。',
  'sessionsOverview.model.target': '目标模型和渠道',
  'sessionsOverview.model.choose': '选择目标',
  'sessionsOverview.model.unknown': '未知',
  'sessionsOverview.model.apply': '应用',
  'sessionsOverview.model.retry': '重试失败项',
  'sessionsOverview.model.running': '正在切换…',
  'sessionsOverview.model.ready': '就绪',
  'sessionsOverview.model.busy': '已跳过：忙碌',
  'sessionsOverview.model.offline': '已跳过：离线',
  'sessionsOverview.model.unsupported': '已跳过：不支持',
  'sessionsOverview.model.unavailable': '已跳过：不可用',
  'sessionsOverview.model.unchanged': '已使用该模型和渠道',
  'sessionsOverview.model.failed': '失败',
  'sessionsOverview.model.pending': '尚未确认',
  'sessionsOverview.model.applied': '已应用',
  'sessionsOverview.model.changed': '已跳过：会话忙或已变更',
  'sessionsOverview.status.error': '报错',
  'sessionsOverview.status.retrying': '重试中',
  'sessionsOverview.filter.error': '报错',
  'sessionsOverview.filter.background': '后台任务',
  'sessionsOverview.filter.prAttention': 'PR 需处理',
  'sessionsOverview.filter.prMerged': 'PR 已合并待收尾',
  'sessionsOverview.filter.waiting': '待交互',
  'sessionsOverview.view.sessions': '会话',
  'sessionsOverview.view.subSessions': '子会话',
  'sessionsOverview.view.supervisor': 'AI 分诊',
  'sessionsOverview.view.runningTasks': '运行任务',
  'runningTasks.types': '全部任务类型',
  'runningTasks.type': '任务类型',
  'runningTasks.openFailed': '无法打开会话，所属工作区已变更或会话不可用。',
  'runningTasks.unsupported': '此 Daemon 不支持查看运行任务。',
  'runningTasks.scheduled': '定时任务会话',
  'runningTasks.scope':
    '受信任的本地工作区快照。定时会话仅表示有提示正在执行，不能确认是哪次触发。— 表示时长未知。',
  'runningTasks.partial': '任务数据不可用或不完整',
  'runningTasks.changed': '任务或权限已变化，未发送停止请求。',
  'supervisor.workspace': '选择可信工作区',
  'supervisor.unavailable': '没有可用的可信会话，请检查筛选条件或刷新。',
  'supervisor.model': '选择模型',
  'supervisor.modelUnavailable': '已保存的模型不可用，请重新选择。',
  'supervisor.noModels': '没有可用模型，请检查工作区后重试。',
  'supervisor.loading': '加载中…',
  'supervisor.coverage': '仅限已加载结果中的可选会话（不含未加载分页）',
  'supervisor.recent': '最近 24 小时',
  'supervisor.idle': '空闲',
  'supervisor.openPr': '绑定开放的 PR',
  'supervisor.clear': '清空选择',
  'supervisor.progress': '已成功处理',
  'supervisor.cancelled': '已取消 · 未完成',
  'supervisor.cancel': '取消分诊',
  'supervisor.retry': '仅重试失败项',
  'supervisor.incompatible':
    '轮次不匹配，请升级 SDK 和 daemon，或选择不超过 24 个会话。',
  'supervisor.notice':
    '最多选择 100 个会话，每批最多 24 个。分诊会将标识、PR 状态、目标和末次答复的限长摘录发给所选模型。分诊不能使用工具。',
  'supervisor.run': '开始分诊',
  'supervisor.failure': '分诊失败，请检查模型和 daemon 是否支持后重试。',
  'supervisor.decision': '需你决策',
  'supervisor.followup': '建议跟进',
  'supervisor.waiting': '等待中',
  'supervisor.running': '进行中',
  'supervisor.completed': '已完成',
  'supervisor.unknown': '未知',
  'supervisor.excerpted': '基于摘录 · 查看原会话',
  'supervisor.diagnostic.insufficient': '证据不足',
  'supervisor.diagnostic.uncertain': '模型无法确定',
  'supervisor.diagnostic.rateLimited': '请求受限，请稍后重试',
  'supervisor.diagnostic.timeout': '请求超时',
  'supervisor.diagnostic.unavailable': '服务不可用',
  'supervisor.diagnostic.invalid': '模型回答无效',
  'supervisor.stale': '证据已过期',
  'supervisor.uncovered': '未覆盖',
  'supervisor.identityId': '标识',
  'supervisor.followUp.pending': '复核中…',
  'supervisor.followUp.sent': '已发送',
  'supervisor.followUp.stale': '已过期',
  'supervisor.followUp.busy': '忙碌中',
  'supervisor.followUp.watched': '已监视',
  'supervisor.followUp.unavailable': '无法复核',
  'supervisor.followUp.failed': '失败',
  'supervisor.followUp.unknown': '投递结果未知',
  'supervisor.followUp.blocker':
    '请说明当前阻碍和需要我补充的信息，不要做任何更改。',
  'supervisor.followUp.delivery':
    '请对照原目标列出已交付和未完成的事项，不要做任何更改。',
  'supervisor.followUp.warning': '跟进使用原会话的工具权限，并非只读。',
  'supervisor.followUp.suggestion': '建议：',
  'supervisor.followUp.useSuggestion': '采用建议',
  'supervisor.followUp.instruction': '发送给以上会话的指令',
  'supervisor.followUp.cancel': '取消',
  'supervisor.followUp.confirm': '确认复核并跟进',
  'supervisor.followUp.preview': '预览勾选会话的跟进指令',
  'sessionsOverview.view.switchLabel': '会话视图',
  'sessionsOverview.subSessions.listLabel': '按工作区和父会话分组的子会话',
  'sessionsOverview.subSessions.parentUnknown': '未知父会话',
  'sessionsOverview.subSessions.parentAmbiguous':
    '父会话同时匹配多个工作区中的会话',
  'sessionsOverview.subSessions.parentMissing': '已加载目录中没有该父会话',
  'sessionsOverview.subSessions.parentWorkspaceNote': (v) =>
    `父会话在 ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.sessionLabel': '会话',
  'sessionsOverview.subSessions.taskLabel': '任务',
  'sessionsOverview.subSessions.unknown': '未知',
  'sessionsOverview.subSessions.taskUnknownWithReason': (v) =>
    `未知（${v?.['details'] ?? ''}）`,
  'sessionsOverview.subSessions.reason.unsupported': '该 daemon 未上报',
  'sessionsOverview.subSessions.reason.loading': '正在查询任务状态',
  'sessionsOverview.subSessions.reason.budget': '超出任务检查预算',
  'sessionsOverview.subSessions.reason.unavailable': '无法查询任务',
  'sessionsOverview.subSessions.reason.notRecorded': '无任务记录',
  'sessionsOverview.subSessions.reason.ambiguousParent':
    '父会话所属工作区不明确',
  'sessionsOverview.subSessions.reason.contactLost': '已失联',
  'sessionsOverview.subSessions.tracking.noProgress': '暂无进展',
  'sessionsOverview.subSessions.tracking.lostContact': '正在重连任务流',
  'sessionsOverview.subSessions.unsupportedNotice':
    '该 daemon 不上报子会话任务状态。此处显示会话活跃情况，但任务交付结果未知。',
  'sessionsOverview.subSessions.unavailableNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 个父会话查询任务失败，其任务交付结果显示为未知。`,
  'sessionsOverview.subSessions.budgetNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 个父会话超出任务检查预算，其任务交付结果显示为未知。`,
  'sessionsOverview.subSessions.scanBudgetNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 个活跃父会话未扫描子会话任务。`,
  'sessionsOverview.subSessions.loading': '正在加载子会话…',
  'sessionsOverview.subSessions.empty': '当前工作区范围内没有子会话。',
  'sessionsOverview.subSessions.noMatches': '没有符合当前筛选条件的子会话。',
  'sessionsOverview.subSessions.resetFilter': '重置筛选',
  'sessionsOverview.subSessions.openInPanel': '在右侧打开',
  'sessionsOverview.subSessions.restoreAndSwitch': '恢复快照并切换到此会话',
  'sessionsOverview.subSessions.openUnavailable': '无法从这里打开该会话。',
  'sessionsOverview.subSessions.selectRow': (v) => `选择 ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.selectAll': '全选当前可见子会话',
  'sessionsOverview.subSessions.clearAll': (v) =>
    `取消全部勾选（含隐藏的 ${v?.['count']} 项）`,
  'sessionsOverview.subSessions.clearAllAction': '清除全部选择',
  'sessionsOverview.subSessions.selectedCount': (v) =>
    `已选 ${v?.['count'] ?? 0} 项`,
  'sessionsOverview.subSessions.selectedCountHidden': (v) =>
    `已选 ${v?.['count'] ?? 0} 项（另有 ${v?.['hidden'] ?? 0} 项隐藏）`,
  'sessionsOverview.subSessions.batchBarLabel': '子会话批量操作',
  'sessionsOverview.subSessions.followUp': '追派',
  'sessionsOverview.subSessions.followUpCount': (v) =>
    `追派（${v?.['count'] ?? 0}）`,
  'sessionsOverview.subSessions.followUpHint': '向选中的子会话发送追派消息',
  'sessionsOverview.subSessions.followUpDialogTitle': '发送追派消息？',
  'sessionsOverview.subSessions.followUpDialogDescription': (v) =>
    `同一条消息将发送给 ${v?.['count'] ?? 0} 个子会话，每个目标各自执行并返回结果。`,
  'sessionsOverview.subSessions.followUpPromptLabel': '追派消息',
  'sessionsOverview.subSessions.followUpPromptPlaceholder': '输入追派消息…',
  'sessionsOverview.subSessions.followUpConfirm': (v) =>
    `发送（${v?.['count'] ?? 0}）`,
  'sessionsOverview.subSessions.cancel': '取消',
  'sessionsOverview.subSessions.followUpBlockedSelected': (v) =>
    `已选的 ${v?.['count'] ?? 0} 项不能追派，将被跳过。`,
  'sessionsOverview.subSessions.stop': '停止',
  'sessionsOverview.subSessions.stopCount': (v) =>
    `停止（${v?.['count'] ?? 0}）`,
  'sessionsOverview.subSessions.stopHint': '取消选中子会话的活跃回合',
  'sessionsOverview.subSessions.stopDialogTitle': '停止选中的子会话？',
  'sessionsOverview.subSessions.stopDialogDescription': (v) =>
    `取消已选 ${v?.['count'] ?? 0} 个子会话的活跃回合？会话及其历史会保留。`,
  'sessionsOverview.subSessions.followUpSucceeded': '已发送',
  'sessionsOverview.subSessions.stopSucceeded': '已停止',
  'sessionsOverview.subSessions.resultFailed': (v) =>
    `失败：${v?.['details'] ?? ''}`,
  'sessionsOverview.subSessions.progress': (v) =>
    `发送中 ${v?.['sending']} · 排队 ${v?.['queued']} · 已发送 ${v?.['succeeded']}/${v?.['total']}`,
  'sessionsOverview.subSessions.stopQueued': '停止发送排队项',
  'sessionsOverview.subSessions.delivery.queued': '排队中',
  'sessionsOverview.subSessions.delivery.sending': '发送中',
  'sessionsOverview.subSessions.delivery.unsent': '未发送',
  'sessionsOverview.subSessions.delivery.unknown':
    '送达结果未知，重发前请先检查会话。',
  'sessionsOverview.subSessions.batchResultsTitle': '批量结果',
  'sessionsOverview.subSessions.batchResultsSummary': (v) =>
    `${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 个成功`,
  'sessionsOverview.subSessions.batchResultsMore': (v) =>
    `另有 ${v?.['count'] ?? 0} 项`,
  'sessionsOverview.subSessions.batchResultsUnsent': (v) =>
    `${v?.['count'] ?? 0} 项未发送`,
  'sessionsOverview.subSessions.batchResultsDismiss': '关闭',
  'sessionsOverview.subSessions.blocked.capabilityMissing':
    '该 daemon 不支持子会话追派。',
  'sessionsOverview.subSessions.blocked.linkedCapabilityMissing':
    '当前连接不支持向关联 daemon 追派。',
  'sessionsOverview.subSessions.blocked.noCallerSession':
    '请先打开一个会话再追派。',
  'sessionsOverview.subSessions.blocked.workspaceLocked':
    '此视图只能追派当前工作区内的子会话。',
  'sessionsOverview.subSessions.blocked.selfTarget':
    '当前会话不能追派给它自己。',
  'sessionsOverview.subSessions.blocked.remoteUnavailable':
    '该关联子会话无法追派。',
  'sessionsOverview.subSessions.blocked.sessionUnavailable':
    '该子会话无法追派。',
  'sessionsOverview.subSessions.blocked.stopRemote':
    '无法从这里停止关联 daemon 上的子会话。',
  'sessionsOverview.subSessions.blocked.stopUnavailable':
    '无法从这里停止该子会话。',
  'sessionsOverview.groupByParent': '父子归组',
  'sessionsOverview.groupByParentHint':
    '在同一工作区内将子会话折叠归组到父会话下',
  'sessionsOverview.groupByStack': 'Stack 归组',
  'sessionsOverview.groupByStackHint':
    '在同一工作区内将每个 Stack 的会话折叠到最底层会话下',
  'sessionsOverview.groupMergedCount': (v) =>
    `${v?.['merged'] ?? 0}/${v?.['count'] ?? 0} 已合并`,
  'sessionsOverview.groupMergeReadyCount': (v) => `${v?.['count'] ?? 0} 可合并`,
  'sessionsOverview.groupBlockedCount': (v) => `${v?.['count'] ?? 0} 阻塞`,
  'sessionsOverview.stackUpstream': '上游',
  'sessionsOverview.stackDownstream': '下游',
  'sessionsOverview.waitingUpstream': '等待上游',
  'sessionsOverview.downstreamImpactCount': (v) =>
    `影响 ${v?.['count'] ?? 0} 下游`,
  'sessionsOverview.stackOnly': '仅堆叠',
  'sessionsOverview.stackOnlyHint': '仅显示属于堆叠的会话',
  'sessionsOverview.stackPosition': (v) =>
    `堆叠 ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sessionsOverview.stackMember': (v) => `打开堆叠会话：${v?.['name'] ?? ''}`,
  'sessionsOverview.openStackPr': (v) => `打开 PR ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackCurrent': '当前',
  'sessionsOverview.expandGroup': (v) => `展开「${v?.['name'] ?? ''}」的子会话`,
  'sessionsOverview.collapseGroup': (v) =>
    `折叠「${v?.['name'] ?? ''}」的子会话`,
  'sessionsOverview.expandStackGroup': (v) =>
    `展开「${v?.['name'] ?? ''}」的堆叠会话`,
  'sessionsOverview.collapseStackGroup': (v) =>
    `折叠「${v?.['name'] ?? ''}」的堆叠会话`,
  'sessionsOverview.stackGroupCount': (v) => `${v?.['count'] ?? 0} 个堆叠会话`,
  'sessionsOverview.childCount': (v) => `${v?.['count'] ?? 0} 个子会话`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} 待处理`,
  'sessionsOverview.childErrorCount': (v) => `${v?.['count'] ?? 0} 报错`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} 运行中`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} 后台`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR 告警`,
  'sessionsOverview.subsessionBadge': '子会话',
  'sessionsOverview.progress.queued': (v) => `排队 +${v?.['count'] ?? 0}`,
  'sessionsOverview.progress.background': '后台任务',
  'sessionsOverview.progress.prConflict': 'PR 冲突',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `CI 失败 (${v?.['count']})` : 'CI 失败',
  'sessionsOverview.progress.prChangesRequested': '需修改',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 条未解评论`,
  'sessionsOverview.progress.prBehind': '分支落后',
  'sessionsOverview.progress.prBlocked': '合并受阻',
  'sessionsOverview.progress.prReady': '可合并',
  'sessionsOverview.progress.prPendingCi': 'CI 运行中',
  'sessionsOverview.progress.prMerged': 'PR 已合并',
  'sessionsOverview.stopTurn': '停止回合',
  'sessionsOverview.stopTurnHint': '取消该会话当前正在执行的回合',
  'sessionsOverview.bulkStop': '停止回合',
  'sessionsOverview.bulkStopCount': (v) => `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `取消已选中 ${v?.['count'] ?? 0} 个活跃会话的当前回合`,
  'sessionsOverview.confirmStopTitle': '停止当前回合？',
  'sessionsOverview.confirmStop': (v) =>
    `确认取消「${v?.['name'] ?? ''}」当前正在运行的回合？会话与历史记录将保留。`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `停止 ${v?.['count'] ?? 0} 个活跃会话？`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `确认取消已选中 ${v?.['count'] ?? 0} 个会话的当前回合？会话与历史记录均会保留。`,
  'sessionsOverview.stopFailed': '停止回合失败',
  'sessionsOverview.stopPartialFailure': (v) =>
    `已停止 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 个会话，${v?.['failed'] ?? 0} 个失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `停止 ${v?.['failed'] ?? 0} 个会话失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseSession': '释放空闲会话',
  'sessionsOverview.releaseSessionHint':
    '从 Daemon 内存中卸载此空闲会话并释放 ACP 槽位（历史仍保留在磁盘）',
  'sessionsOverview.bulkRelease': '释放空闲会话',
  'sessionsOverview.bulkReleaseCount': (v) => `释放 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `从 Daemon 内存中释放已选中 ${v?.['count'] ?? 0} 个空闲常驻会话并回收 ACP 槽位`,
  'sessionsOverview.confirmReleaseTitle': '释放空闲会话？',
  'sessionsOverview.confirmRelease': (v) =>
    `确认从 Daemon 内存中卸载「${v?.['name'] ?? ''}」以释放内存与 ACP 槽位？持久化历史将保留在磁盘上，后续可重新打开。`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `释放 ${v?.['count'] ?? 0} 个空闲会话？`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `确认从 Daemon 内存中卸载已选中 ${v?.['count'] ?? 0} 个空闲会话并回收 ACP 槽位？持久化历史将保留在磁盘上。`,
  'sessionsOverview.releaseFailed': '释放会话失败',
  'sessionsOverview.releasePartialFailure': (v) =>
    `已释放 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 个会话，${v?.['failed'] ?? 0} 个失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `释放 ${v?.['failed'] ?? 0} 个会话失败（${v?.['details'] ?? ''}）`,
  'sessionsOverview.ambiguousSessionUnavailable':
    '其他工作区存在同 ID 的活跃会话，无法在总览中直接操作。',
  'sessionsOverview.sidePanelToggle': '右侧打开',
  'sessionsOverview.sidePanelToggleHint':
    '点击会话时在右侧分栏直接打开，不离开总览',
  'sessionsOverview.viewMode': '视图模式',
  'sessionsOverview.viewList': '列表',
  'sessionsOverview.viewCards': '监控卡片',
  'sessionsOverview.viewCardsManagedHint':
    '监控卡片仅显示本地会话，在仅托管视图下不可用。',
  'sessionsOverview.sidePaneRegion': '右侧会话面板',
  'sessionsOverview.sidePaneBack': '返回总览',
  'sessionsOverview.sidePaneClose': '关闭右侧会话',
  'sessionsOverview.sidePaneOpenFull': '全屏打开',
  'sessionsOverview.sidePaneOpenNewTab': '新标签页打开',
  'sessionsOverview.sidePaneMoreActions': '更多操作',
  'sessionsOverview.sidePanePrevious': '上一条会话 (Alt+↑)',
  'sessionsOverview.sidePaneNext': '下一条会话 (Alt+↓)',
  'sessionsOverview.sidePaneResize': '调整总览与右侧会话宽度比例',
  'sessionsOverview.sidePaneError': '会话渲染失败',
  'sessionsOverview.sidePaneArchivedNotice': '该会话已归档。',
  'sessionsOverview.sidePaneQueueDone': '当前队列已处理完',
  'sessionsOverview.staleRetainedNotice':
    '当前显示的是上次加载的会话，数据可能已过期。',
  'sessionsOverview.fleet.providerFilterLabel': '按会话来源筛选',
  'sessionsOverview.fleet.provider.all': '全部',
  'sessionsOverview.fleet.provider.local': '本地',
  'sessionsOverview.fleet.provider.managed': '托管',
  'sessionsOverview.fleet.attentionCountLabel': (v) =>
    `${v?.['count'] ?? 0} 项待处理`,
  'sessionsOverview.fleet.localSectionTitle': '本地 Daemon 会话',
  'sessionsOverview.fleet.managedSectionTitle': '托管 Agent 会话',
  'sessionsOverview.fleet.providerBadge.local': '本地',
  'sessionsOverview.fleet.providerBadge.managed': '托管',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `托管待审批与待回答 (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.inbox': '人工待办',
  'sessionsOverview.fleet.inboxUnavailable': '你打开的待办已不可用。',
  'sessionsOverview.fleet.inboxScope': (v) =>
    `跨工作区查看你有权访问的未归档会话，按创建时间取最新的最多 ${v?.['count'] ?? 0} 个。`,
  'sessionsOverview.fleet.inboxMore': '还有更早创建的会话未纳入。',
  'sessionsOverview.fleet.inboxPartial':
    '部分数据加载失败或无权访问，结果可能不完整。',
  'sessionsOverview.fleet.inboxEmpty':
    '已检查的会话中未发现待审批或待回答事项。',
  'sessionsOverview.fleet.pendingApprovalBadge': '需审批',
  'sessionsOverview.fleet.pendingQuestionBadge': '需回答',
  'sessionsOverview.fleet.childSessionBadge': '子任务',
  'sessionsOverview.fleet.respondAction': '前往处理',
  'sessionsOverview.fleet.openAction': '打开',
  'sessionsOverview.fleet.noWorkspace': '未绑定托管工作区',
  'sessionsOverview.fleet.worktreeLabel': '工作树',
  'sessionsOverview.fleet.worktreeState.preparing': '准备中',
  'sessionsOverview.fleet.worktreeState.failed': '失败',
  'sessionsOverview.fleet.worktreeState.blocked': '受阻',
  'sessionsOverview.fleet.worktreeState.removing': '清理中',
  'sessionsOverview.fleet.worktreeState.removed': '已移除',
  'sessionsOverview.fleet.sharedGitBadge': '共享本地 Git（只读）',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0} 处未提交`,
  'sessionsOverview.fleet.sharedGitAhead': (v) => `领先 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitBehind': (v) => `落后 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.readOnlyPrHint': '复用共享本地分支的只读 PR 状态',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} 个子 Agent`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} 个后台 Shell`,
  'sessionsOverview.fleet.tasks.monitors': (v) => `${v?.['count'] ?? 0} 个监视`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} 个工作流`,
  'sessionsOverview.fleet.tasks.delegations': (v) =>
    `${v?.['count'] ?? 0} 个委派`,
  'sessionsOverview.fleet.tasks.automationRuns': (v) =>
    `${v?.['count'] ?? 0} 个自动化运行`,
  'sessionsOverview.fleet.tasks.channelDeliveries': (v) =>
    `${v?.['count'] ?? 0} 个 channel 投递`,
  'sessionsOverview.fleet.tasks.other': (v) => `${v?.['count'] ?? 0} 个任务`,
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} 个失败`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `展开任务 (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': '收起任务',
  'sessionsOverview.fleet.tasks.stopRequested': '停止中',
  'sessionsOverview.fleet.tasks.openChild': '查看子会话',
  'sessionsOverview.fleet.tasks.openTarget': '查看受委派会话',
  'sessionsOverview.fleet.tasks.more': (v) => `另有 ${v?.['count'] ?? 0} 个`,
  'sessionsOverview.fleet.tasksUnknown': '任务未检查',
  'sessionsOverview.fleet.tasksTruncated': '还有更多任务未加载',
  'sessionsOverview.fleet.enrichmentNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 个托管会话未在任务检查范围内，任务状态未知。`,
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `运行中：${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': '正在加载托管会话…',
  'sessionsOverview.fleet.empty': '暂无活跃的托管会话。',
  'sessionsOverview.fleet.noMatches': '没有符合当前筛选条件的托管会话。',
  'sessionsOverview.fleet.loadFailed': '加载托管会话失败',
  'sessionsOverview.fleet.retry': '重试',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `部分托管机群信号不可用（${v?.['details'] ?? ''}）。`,
  'sessionsOverview.fleet.partialSignal.workspaces': '工作区列表',
  'sessionsOverview.fleet.partialSignal.worktrees': '工作树状态',
  'sessionsOverview.fleet.partialSignal.actions': '待处理操作',
  'sessionsOverview.fleet.partialSignal.tasks': '任务列表',
  'sessionsOverview.fleet.partialSignal.activity': '工具活动',
  'sessionsOverview.fleet.partialSignal.localGit': '共享本地 Git',
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `仅显示前 ${v?.['count'] ?? 0} 个活跃托管会话。`,
  'sessionsOverview.mobile.filters': '筛选',
  'sessionsOverview.mobile.filtersWithCount': (v) =>
    `筛选（已启用 ${v?.['count'] ?? 0} 项）`,
  'sessionsOverview.mobile.clearSearch': '清除搜索',
  'sessionsOverview.mobile.moreStatuses': '更多状态',
  'sessionsOverview.mobile.resetFilters': '重置',
  'sessionsOverview.mobile.sectionStatus': '状态',
  'sessionsOverview.mobile.sectionModel': '模型与渠道',
  'sessionsOverview.mobile.sectionGrouping': '分组',
  'sessionsOverview.mobile.groupFlat': '平铺',
  'sessionsOverview.mobile.groupParent': '父子会话',
  'sessionsOverview.mobile.sectionSorting': '排序',
  'sessionsOverview.mobile.sortPriority': '优先级（默认）',
  'sessionsOverview.mobile.sortNewest': '最近更新',
  'sessionsOverview.mobile.sortOldest': '最久未更新',
  'sessionsOverview.mobile.showSessions': (v) =>
    `显示 ${v?.['count'] ?? 0} 个会话`,
  'sessionsOverview.triage.label': '待处理汇总',
  'sessionsOverview.triage.actionable': (v) => `待处理 ${v?.['count'] ?? 0}`,
  'sessionsOverview.triage.question': '待回答',
  'sessionsOverview.triage.approval': '待审批',
  'sessionsOverview.triage.error': '报错',
  'sessionsOverview.triage.prAttention': 'PR 需处理',
  'sessionsOverview.mobile.selectMode': '选择会话',
  'sessionsOverview.mobile.cancelSelection': '取消选择',
  'sessionsOverview.mobile.selectedCount': (v) => `已选 ${v?.['count'] ?? 0}`,
  'sessionsOverview.mobile.selectedHiddenCollapsed': (v) =>
    `含 ${v?.['count'] ?? 0} 个折叠项`,
  'sessionsOverview.mobile.selectAll': '全选',
  'sessionsOverview.mobile.clearSelection': '清空',
  'sessionsOverview.mobile.moreBatchActions': '更多批量操作',
  'sessionsOverview.mobile.selectionBar': '批量选择',
  'sessionsOverview.mobile.sectionPageSize': '每页数量',
  'sessionsOverview.mobile.loadMore': (v) =>
    `加载更多（剩余 ${v?.['count'] ?? 0}）`,
  'sessionsOverview.mobile.loadedProgress': (v) =>
    `已显示 ${v?.['count'] ?? 0} / ${v?.['total'] ?? 0}`,
};

export const OVERVIEW_MESSAGES_ZH_TW: Record<string, MessageEntry> = {
  ...OVERVIEW_PR_BATCH_MESSAGES_ZH_TW,
  'sessionsOverview.modelColumn': '模型',
  'sessionsOverview.selectGroup': '選取整組',
  'sessionsOverview.model.all': '全部模型',
  'sessionsOverview.model.channels': '全部通道',
  'sessionsOverview.model.refresh': '重新整理模型',
  'sessionsOverview.model.loading': '正在載入模型…',
  'sessionsOverview.model.switch': '切換模型',
  'sessionsOverview.model.hint':
    '僅切換就緒的工作階段，不修改預設模型，也不傳送提示詞。',
  'sessionsOverview.model.target': '目標模型和通道',
  'sessionsOverview.model.choose': '選取目標',
  'sessionsOverview.model.unknown': '未知',
  'sessionsOverview.model.apply': '套用',
  'sessionsOverview.model.retry': '重試失敗項目',
  'sessionsOverview.model.running': '正在切換…',
  'sessionsOverview.model.ready': '就緒',
  'sessionsOverview.model.busy': '已略過：忙碌',
  'sessionsOverview.model.offline': '已略過：離線',
  'sessionsOverview.model.unsupported': '已略過：不支援',
  'sessionsOverview.model.unavailable': '已略過：無法使用',
  'sessionsOverview.model.unchanged': '已使用此模型和通道',
  'sessionsOverview.model.failed': '失敗',
  'sessionsOverview.model.pending': '尚未確認',
  'sessionsOverview.model.applied': '已套用',
  'sessionsOverview.model.changed': '已略過：工作階段忙碌或已變更',
  'sessionsOverview.status.error': '錯誤',
  'sessionsOverview.status.retrying': '重試中',
  'sessionsOverview.filter.error': '錯誤',
  'sessionsOverview.filter.background': '背景工作',
  'sessionsOverview.filter.prAttention': 'PR 待處理',
  'sessionsOverview.filter.prMerged': 'PR 已合併待收尾',
  'sessionsOverview.filter.waiting': '待互動',
  'sessionsOverview.view.sessions': '工作階段',
  'sessionsOverview.view.subSessions': '子工作階段',
  'sessionsOverview.view.supervisor': 'AI 分診',
  'sessionsOverview.view.runningTasks': '執行中任務',
  'runningTasks.types': '全部任務類型',
  'runningTasks.type': '任務類型',
  'runningTasks.openFailed':
    '無法開啟工作階段，所屬工作區已變更或工作階段無法使用。',
  'runningTasks.unsupported': '此 Daemon 不支援檢視執行中的任務。',
  'runningTasks.scheduled': '排程任務工作階段',
  'runningTasks.scope':
    '受信任的本機工作區快照。排程工作階段僅表示有提示正在執行，無法確認是哪次觸發。— 表示時長未知。',
  'runningTasks.partial': '任務資料無法取得或不完整',
  'runningTasks.changed': '任務或權限已變更，未傳送停止請求。',
  'supervisor.workspace': '選擇信任的工作區',
  'supervisor.unavailable':
    '沒有可用的信任工作階段，請檢查篩選條件或重新整理。',
  'supervisor.model': '選擇模型',
  'supervisor.modelUnavailable': '已儲存的模型無法使用，請重新選擇。',
  'supervisor.noModels': '沒有可用模型，請檢查工作區後重試。',
  'supervisor.loading': '載入中…',
  'supervisor.coverage': '僅限已載入結果中的可選工作階段（不含未載入分頁）',
  'supervisor.recent': '最近 24 小時',
  'supervisor.idle': '閒置',
  'supervisor.openPr': '繫結開放的 PR',
  'supervisor.clear': '清除選取',
  'supervisor.progress': '已成功處理',
  'supervisor.cancelled': '已取消 · 未完成',
  'supervisor.cancel': '取消分診',
  'supervisor.retry': '僅重試失敗項目',
  'supervisor.incompatible':
    '輪次不符，請升級 SDK 和 daemon，或選擇不超過 24 個工作階段。',
  'supervisor.notice':
    '最多選擇 100 個工作階段，每批最多 24 個。分診會將識別碼、PR 狀態、目標與最後回覆的限長摘錄傳送給所選模型。分診不能使用工具。',
  'supervisor.run': '開始分診',
  'supervisor.failure': '分診失敗，請檢查模型和 daemon 是否支援後重試。',
  'supervisor.decision': '需要您決策',
  'supervisor.followup': '建議跟進',
  'supervisor.waiting': '等待中',
  'supervisor.running': '進行中',
  'supervisor.completed': '已完成',
  'supervisor.unknown': '未知',
  'supervisor.excerpted': '基於摘錄 · 查看原工作階段',
  'supervisor.diagnostic.insufficient': '證據不足',
  'supervisor.diagnostic.uncertain': '模型無法確定',
  'supervisor.diagnostic.rateLimited': '請求受限，請稍後重試',
  'supervisor.diagnostic.timeout': '請求逾時',
  'supervisor.diagnostic.unavailable': '服務無法使用',
  'supervisor.diagnostic.invalid': '模型回答無效',
  'supervisor.stale': '證據已過期',
  'supervisor.uncovered': '未涵蓋',
  'supervisor.identityId': '識別碼',
  'supervisor.followUp.pending': '複核中…',
  'supervisor.followUp.sent': '已傳送',
  'supervisor.followUp.stale': '已過期',
  'supervisor.followUp.busy': '忙碌中',
  'supervisor.followUp.watched': '已監視',
  'supervisor.followUp.unavailable': '無法複核',
  'supervisor.followUp.failed': '失敗',
  'supervisor.followUp.unknown': '投遞結果未知',
  'supervisor.followUp.blocker':
    '請說明目前阻礙和需要我補充的資訊，不要做任何變更。',
  'supervisor.followUp.delivery':
    '請對照原目標列出已交付和未完成的事項，不要做任何變更。',
  'supervisor.followUp.warning': '跟進使用原工作階段的工具權限，並非唯讀。',
  'supervisor.followUp.suggestion': '建議：',
  'supervisor.followUp.useSuggestion': '採用建議',
  'supervisor.followUp.instruction': '傳送給以上工作階段的指令',
  'supervisor.followUp.cancel': '取消',
  'supervisor.followUp.confirm': '確認複核並跟進',
  'supervisor.followUp.preview': '預覽勾選工作階段的跟進指令',
  'sessionsOverview.view.switchLabel': '工作階段檢視',
  'sessionsOverview.subSessions.listLabel':
    '依工作區與父工作階段分組的子工作階段',
  'sessionsOverview.subSessions.parentUnknown': '未知父工作階段',
  'sessionsOverview.subSessions.parentAmbiguous':
    '父工作階段同時符合多個工作區中的工作階段',
  'sessionsOverview.subSessions.parentMissing': '已載入目錄中沒有該父工作階段',
  'sessionsOverview.subSessions.parentWorkspaceNote': (v) =>
    `父工作階段在 ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.sessionLabel': '工作階段',
  'sessionsOverview.subSessions.taskLabel': '任務',
  'sessionsOverview.subSessions.unknown': '未知',
  'sessionsOverview.subSessions.taskUnknownWithReason': (v) =>
    `未知（${v?.['details'] ?? ''}）`,
  'sessionsOverview.subSessions.reason.unsupported': '該 daemon 未上報',
  'sessionsOverview.subSessions.reason.loading': '正在查詢任務狀態',
  'sessionsOverview.subSessions.reason.budget': '超出任務檢查預算',
  'sessionsOverview.subSessions.reason.unavailable': '無法查詢任務',
  'sessionsOverview.subSessions.reason.notRecorded': '無任務記錄',
  'sessionsOverview.subSessions.reason.ambiguousParent':
    '父工作階段所屬工作區不明確',
  'sessionsOverview.subSessions.reason.contactLost': '已失聯',
  'sessionsOverview.subSessions.tracking.noProgress': '尚無進展',
  'sessionsOverview.subSessions.tracking.lostContact': '正在重新連線任務串流',
  'sessionsOverview.subSessions.unsupportedNotice':
    '該 daemon 不上報子工作階段任務狀態。此處顯示工作階段活躍情況，但任務交付結果未知。',
  'sessionsOverview.subSessions.unavailableNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 個父工作階段查詢任務失敗，其任務交付結果顯示為未知。`,
  'sessionsOverview.subSessions.budgetNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 個父工作階段超出任務檢查預算，其任務交付結果顯示為未知。`,
  'sessionsOverview.subSessions.scanBudgetNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 個活躍父工作階段未掃描子工作階段任務。`,
  'sessionsOverview.subSessions.loading': '正在載入子工作階段…',
  'sessionsOverview.subSessions.empty': '目前工作區範圍內沒有子工作階段。',
  'sessionsOverview.subSessions.noMatches':
    '沒有符合目前篩選條件的子工作階段。',
  'sessionsOverview.subSessions.resetFilter': '重設篩選',
  'sessionsOverview.subSessions.openInPanel': '在右側開啟',
  'sessionsOverview.subSessions.restoreAndSwitch': '還原快照並切換至此工作階段',
  'sessionsOverview.subSessions.openUnavailable': '無法從這裡開啟該工作階段。',
  'sessionsOverview.subSessions.selectRow': (v) => `選擇 ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.selectAll': '全選目前可見子工作階段',
  'sessionsOverview.subSessions.clearAll': (v) =>
    `取消全部勾選（含隱藏的 ${v?.['count']} 項）`,
  'sessionsOverview.subSessions.clearAllAction': '清除全部選擇',
  'sessionsOverview.subSessions.selectedCount': (v) =>
    `已選 ${v?.['count'] ?? 0} 項`,
  'sessionsOverview.subSessions.selectedCountHidden': (v) =>
    `已選 ${v?.['count'] ?? 0} 項（另有 ${v?.['hidden'] ?? 0} 項隱藏）`,
  'sessionsOverview.subSessions.batchBarLabel': '子工作階段批次操作',
  'sessionsOverview.subSessions.followUp': '追派',
  'sessionsOverview.subSessions.followUpCount': (v) =>
    `追派（${v?.['count'] ?? 0}）`,
  'sessionsOverview.subSessions.followUpHint': '向選中的子工作階段傳送追派訊息',
  'sessionsOverview.subSessions.followUpDialogTitle': '傳送追派訊息？',
  'sessionsOverview.subSessions.followUpDialogDescription': (v) =>
    `同一則訊息將傳送給 ${v?.['count'] ?? 0} 個子工作階段，每個目標各自執行並回報結果。`,
  'sessionsOverview.subSessions.followUpPromptLabel': '追派訊息',
  'sessionsOverview.subSessions.followUpPromptPlaceholder': '輸入追派訊息…',
  'sessionsOverview.subSessions.followUpConfirm': (v) =>
    `傳送（${v?.['count'] ?? 0}）`,
  'sessionsOverview.subSessions.cancel': '取消',
  'sessionsOverview.subSessions.followUpBlockedSelected': (v) =>
    `已選的 ${v?.['count'] ?? 0} 項不能追派，將被略過。`,
  'sessionsOverview.subSessions.stop': '停止',
  'sessionsOverview.subSessions.stopCount': (v) =>
    `停止（${v?.['count'] ?? 0}）`,
  'sessionsOverview.subSessions.stopHint': '取消選中子工作階段的活躍回合',
  'sessionsOverview.subSessions.stopDialogTitle': '停止選中的子工作階段？',
  'sessionsOverview.subSessions.stopDialogDescription': (v) =>
    `取消已選 ${v?.['count'] ?? 0} 個子工作階段的活躍回合？工作階段及其歷史會保留。`,
  'sessionsOverview.subSessions.followUpSucceeded': '已傳送',
  'sessionsOverview.subSessions.stopSucceeded': '已停止',
  'sessionsOverview.subSessions.resultFailed': (v) =>
    `失敗：${v?.['details'] ?? ''}`,
  'sessionsOverview.subSessions.progress': (v) =>
    `傳送中 ${v?.['sending']} · 排隊 ${v?.['queued']} · 已傳送 ${v?.['succeeded']}/${v?.['total']}`,
  'sessionsOverview.subSessions.stopQueued': '停止傳送排隊項目',
  'sessionsOverview.subSessions.delivery.queued': '排隊中',
  'sessionsOverview.subSessions.delivery.sending': '傳送中',
  'sessionsOverview.subSessions.delivery.unsent': '未傳送',
  'sessionsOverview.subSessions.delivery.unknown':
    '送達結果未知，重傳前請先檢查工作階段。',
  'sessionsOverview.subSessions.batchResultsTitle': '批次結果',
  'sessionsOverview.subSessions.batchResultsSummary': (v) =>
    `${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 個成功`,
  'sessionsOverview.subSessions.batchResultsMore': (v) =>
    `另有 ${v?.['count'] ?? 0} 項`,
  'sessionsOverview.subSessions.batchResultsUnsent': (v) =>
    `${v?.['count'] ?? 0} 項未傳送`,
  'sessionsOverview.subSessions.batchResultsDismiss': '關閉',
  'sessionsOverview.subSessions.blocked.capabilityMissing':
    '該 daemon 不支援子工作階段追派。',
  'sessionsOverview.subSessions.blocked.linkedCapabilityMissing':
    '目前連線不支援向關聯 daemon 追派。',
  'sessionsOverview.subSessions.blocked.noCallerSession':
    '請先開啟一個工作階段再追派。',
  'sessionsOverview.subSessions.blocked.workspaceLocked':
    '此檢視只能追派目前工作區內的子工作階段。',
  'sessionsOverview.subSessions.blocked.selfTarget':
    '目前工作階段不能追派給自己。',
  'sessionsOverview.subSessions.blocked.remoteUnavailable':
    '該關聯子工作階段無法追派。',
  'sessionsOverview.subSessions.blocked.sessionUnavailable':
    '該子工作階段無法追派。',
  'sessionsOverview.subSessions.blocked.stopRemote':
    '無法從這裡停止關聯 daemon 上的子工作階段。',
  'sessionsOverview.subSessions.blocked.stopUnavailable':
    '無法從這裡停止該子工作階段。',
  'sessionsOverview.groupByParent': '父子分組',
  'sessionsOverview.groupByParentHint':
    '在同一工作區內將子工作階段摺疊分組到父工作階段下',
  'sessionsOverview.groupByStack': 'Stack 分組',
  'sessionsOverview.groupByStackHint':
    '在同一工作區內將每個 Stack 的工作階段摺疊到最底層工作階段下',
  'sessionsOverview.groupMergedCount': (v) =>
    `${v?.['merged'] ?? 0}/${v?.['count'] ?? 0} 已合併`,
  'sessionsOverview.groupMergeReadyCount': (v) => `${v?.['count'] ?? 0} 可合併`,
  'sessionsOverview.groupBlockedCount': (v) => `${v?.['count'] ?? 0} 阻塞`,
  'sessionsOverview.stackUpstream': '上游',
  'sessionsOverview.stackDownstream': '下游',
  'sessionsOverview.waitingUpstream': '等待上游',
  'sessionsOverview.downstreamImpactCount': (v) =>
    `影響 ${v?.['count'] ?? 0} 下游`,
  'sessionsOverview.stackOnly': '僅堆疊',
  'sessionsOverview.stackOnlyHint': '僅顯示屬於堆疊的工作階段',
  'sessionsOverview.stackPosition': (v) =>
    `堆疊 ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sessionsOverview.stackMember': (v) =>
    `開啟堆疊工作階段：${v?.['name'] ?? ''}`,
  'sessionsOverview.openStackPr': (v) => `開啟 PR ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackCurrent': '目前',
  'sessionsOverview.expandGroup': (v) =>
    `展開「${v?.['name'] ?? ''}」的子工作階段`,
  'sessionsOverview.collapseGroup': (v) =>
    `摺疊「${v?.['name'] ?? ''}」的子工作階段`,
  'sessionsOverview.expandStackGroup': (v) =>
    `展開「${v?.['name'] ?? ''}」的堆疊工作階段`,
  'sessionsOverview.collapseStackGroup': (v) =>
    `摺疊「${v?.['name'] ?? ''}」的堆疊工作階段`,
  'sessionsOverview.stackGroupCount': (v) =>
    `${v?.['count'] ?? 0} 個堆疊工作階段`,
  'sessionsOverview.childCount': (v) => `${v?.['count'] ?? 0} 個子工作階段`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} 待處理`,
  'sessionsOverview.childErrorCount': (v) => `${v?.['count'] ?? 0} 錯誤`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} 執行中`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} 背景`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} PR 警示`,
  'sessionsOverview.subsessionBadge': '子工作階段',
  'sessionsOverview.progress.queued': (v) => `佇列 +${v?.['count'] ?? 0}`,
  'sessionsOverview.progress.background': '背景工作',
  'sessionsOverview.progress.prConflict': 'PR 衝突',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `CI 失敗 (${v?.['count']})` : 'CI 失敗',
  'sessionsOverview.progress.prChangesRequested': '需修改',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} 則未解決討論`,
  'sessionsOverview.progress.prBehind': '分支落後',
  'sessionsOverview.progress.prBlocked': '合併受阻',
  'sessionsOverview.progress.prReady': '可合併',
  'sessionsOverview.progress.prPendingCi': 'CI 執行中',
  'sessionsOverview.progress.prMerged': 'PR 已合併',
  'sessionsOverview.stopTurn': '停止回合',
  'sessionsOverview.stopTurnHint': '取消此工作階段目前執行中的回合',
  'sessionsOverview.bulkStop': '停止回合',
  'sessionsOverview.bulkStopCount': (v) => `停止 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `取消已選取 ${v?.['count'] ?? 0} 個作用中工作階段的目前回合`,
  'sessionsOverview.confirmStopTitle': '停止目前回合？',
  'sessionsOverview.confirmStop': (v) =>
    `確定要取消「${v?.['name'] ?? ''}」目前執行中的回合？工作階段與歷史紀錄將會保留。`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `停止 ${v?.['count'] ?? 0} 個作用中工作階段？`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `確定要取消已選取 ${v?.['count'] ?? 0} 個工作階段的目前回合？工作階段與歷史紀錄皆會保留。`,
  'sessionsOverview.stopFailed': '停止回合失敗',
  'sessionsOverview.stopPartialFailure': (v) =>
    `已停止 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 個工作階段，${v?.['failed'] ?? 0} 個失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `停止 ${v?.['failed'] ?? 0} 個工作階段失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseSession': '釋放閒置工作階段',
  'sessionsOverview.releaseSessionHint':
    '從 Daemon 記憶體卸載此閒置工作階段並釋放 ACP 插槽（歷史紀錄仍保留於磁碟）',
  'sessionsOverview.bulkRelease': '釋放閒置工作階段',
  'sessionsOverview.bulkReleaseCount': (v) => `釋放 (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `從 Daemon 記憶體釋放已選取 ${v?.['count'] ?? 0} 個閒置常駐工作階段並回收 ACP 插槽`,
  'sessionsOverview.confirmReleaseTitle': '釋放閒置工作階段？',
  'sessionsOverview.confirmRelease': (v) =>
    `確定要從 Daemon 記憶體卸載「${v?.['name'] ?? ''}」以釋放記憶體與 ACP 插槽？持久化歷史紀錄仍保留在磁碟上，之後可重新開啟。`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `釋放 ${v?.['count'] ?? 0} 個閒置工作階段？`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `確定要從 Daemon 記憶體卸載已選取 ${v?.['count'] ?? 0} 個閒置工作階段並回收 ACP 插槽？持久化歷史紀錄仍保留在磁碟上。`,
  'sessionsOverview.releaseFailed': '釋放工作階段失敗',
  'sessionsOverview.releasePartialFailure': (v) =>
    `已釋放 ${v?.['succeeded'] ?? 0}/${v?.['total'] ?? 0} 個工作階段，${v?.['failed'] ?? 0} 個失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `釋放 ${v?.['failed'] ?? 0} 個工作階段失敗（${v?.['details'] ?? ''}）`,
  'sessionsOverview.ambiguousSessionUnavailable':
    '其他工作區存在相同 ID 的作用中工作階段，無法於總覽直接操作。',
  'sessionsOverview.sidePanelToggle': '右側開啟',
  'sessionsOverview.sidePanelToggleHint':
    '點擊工作階段時於右側分欄直接開啟，無需離開總覽',
  'sessionsOverview.viewMode': '檢視模式',
  'sessionsOverview.viewList': '清單',
  'sessionsOverview.viewCards': '監控卡片',
  'sessionsOverview.viewCardsManagedHint':
    '監控卡片僅顯示本機工作階段，在僅託管檢視下無法使用。',
  'sessionsOverview.sidePaneRegion': '右側工作階段面板',
  'sessionsOverview.sidePaneBack': '返回總覽',
  'sessionsOverview.sidePaneClose': '關閉右側工作階段',
  'sessionsOverview.sidePaneOpenFull': '全螢幕開啟',
  'sessionsOverview.sidePaneOpenNewTab': '在新分頁開啟',
  'sessionsOverview.sidePaneMoreActions': '更多操作',
  'sessionsOverview.sidePanePrevious': '上一筆工作階段 (Alt+↑)',
  'sessionsOverview.sidePaneNext': '下一筆工作階段 (Alt+↓)',
  'sessionsOverview.sidePaneResize': '調整總覽與右側工作階段寬度比例',
  'sessionsOverview.sidePaneError': '工作階段算繪失敗',
  'sessionsOverview.sidePaneArchivedNotice': '此工作階段已封存。',
  'sessionsOverview.sidePaneQueueDone': '目前佇列已處理完成',
  'sessionsOverview.staleRetainedNotice':
    '目前顯示的是上次載入的工作階段，資料可能已過期。',
  'sessionsOverview.fleet.providerFilterLabel': '依工作階段來源篩選',
  'sessionsOverview.fleet.provider.all': '全部',
  'sessionsOverview.fleet.provider.local': '本機',
  'sessionsOverview.fleet.provider.managed': '託管',
  'sessionsOverview.fleet.attentionCountLabel': (v) =>
    `${v?.['count'] ?? 0} 項待處理`,
  'sessionsOverview.fleet.localSectionTitle': '本機 Daemon 工作階段',
  'sessionsOverview.fleet.managedSectionTitle': '託管 Agent 工作階段',
  'sessionsOverview.fleet.providerBadge.local': '本機',
  'sessionsOverview.fleet.providerBadge.managed': '託管',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `託管待審批與待回答 (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.inbox': '人工待辦',
  'sessionsOverview.fleet.inboxUnavailable': '你開啟的待辦已無法使用。',
  'sessionsOverview.fleet.inboxScope': (v) =>
    `跨工作區查看你有權存取的未封存工作階段，依建立時間取最新的最多 ${v?.['count'] ?? 0} 個。`,
  'sessionsOverview.fleet.inboxMore': '還有更早建立的工作階段未納入。',
  'sessionsOverview.fleet.inboxPartial':
    '部分資料載入失敗或無權存取，結果可能不完整。',
  'sessionsOverview.fleet.inboxEmpty':
    '已檢查的工作階段中未發現待審批或待回答事項。',
  'sessionsOverview.fleet.pendingApprovalBadge': '待審批',
  'sessionsOverview.fleet.pendingQuestionBadge': '待回答',
  'sessionsOverview.fleet.childSessionBadge': '子任務',
  'sessionsOverview.fleet.respondAction': '前往處理',
  'sessionsOverview.fleet.openAction': '開啟',
  'sessionsOverview.fleet.noWorkspace': '未繫結託管工作區',
  'sessionsOverview.fleet.worktreeLabel': '工作樹',
  'sessionsOverview.fleet.worktreeState.preparing': '準備中',
  'sessionsOverview.fleet.worktreeState.failed': '失敗',
  'sessionsOverview.fleet.worktreeState.blocked': '受阻',
  'sessionsOverview.fleet.worktreeState.removing': '清理中',
  'sessionsOverview.fleet.worktreeState.removed': '已移除',
  'sessionsOverview.fleet.sharedGitBadge': '共用本機 Git（唯讀）',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `${v?.['count'] ?? 0} 處未提交`,
  'sessionsOverview.fleet.sharedGitAhead': (v) => `領先 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitBehind': (v) => `落後 ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.readOnlyPrHint': '重用共用本機分支的唯讀 PR 狀態',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} 個子 Agent`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} 個後臺 Shell`,
  'sessionsOverview.fleet.tasks.monitors': (v) => `${v?.['count'] ?? 0} 個監視`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} 個工作流`,
  'sessionsOverview.fleet.tasks.delegations': (v) =>
    `${v?.['count'] ?? 0} 個委派`,
  'sessionsOverview.fleet.tasks.automationRuns': (v) =>
    `${v?.['count'] ?? 0} 個自動化執行`,
  'sessionsOverview.fleet.tasks.channelDeliveries': (v) =>
    `${v?.['count'] ?? 0} 個 channel 投遞`,
  'sessionsOverview.fleet.tasks.other': (v) => `${v?.['count'] ?? 0} 個任務`,
  'sessionsOverview.fleet.tasks.failed': (v) => `${v?.['count'] ?? 0} 個失敗`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `展開任務 (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': '收合任務',
  'sessionsOverview.fleet.tasks.stopRequested': '停止中',
  'sessionsOverview.fleet.tasks.openChild': '檢視子會話',
  'sessionsOverview.fleet.tasks.openTarget': '檢視受委派會話',
  'sessionsOverview.fleet.tasks.more': (v) => `另有 ${v?.['count'] ?? 0} 個`,
  'sessionsOverview.fleet.tasksUnknown': '任務未檢查',
  'sessionsOverview.fleet.tasksTruncated': '還有更多任務未載入',
  'sessionsOverview.fleet.enrichmentNotice': (v) =>
    `有 ${v?.['count'] ?? 0} 個託管工作階段未在任務檢查範圍內，任務狀態未知。`,
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `執行中：${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': '正在載入託管工作階段…',
  'sessionsOverview.fleet.empty': '暫無活躍的託管工作階段。',
  'sessionsOverview.fleet.noMatches': '沒有符合目前篩選條件的託管工作階段。',
  'sessionsOverview.fleet.loadFailed': '載入託管工作階段失敗',
  'sessionsOverview.fleet.retry': '重試',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `部分託管機群訊號不可用（${v?.['details'] ?? ''}）。`,
  'sessionsOverview.fleet.partialSignal.workspaces': '工作區清單',
  'sessionsOverview.fleet.partialSignal.worktrees': '工作樹狀態',
  'sessionsOverview.fleet.partialSignal.actions': '待處理操作',
  'sessionsOverview.fleet.partialSignal.tasks': '任務清單',
  'sessionsOverview.fleet.partialSignal.activity': '工具活動',
  'sessionsOverview.fleet.partialSignal.localGit': '共用本機 Git',
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `僅顯示前 ${v?.['count'] ?? 0} 個活躍託管工作階段。`,
  'sessionsOverview.mobile.filters': '篩選',
  'sessionsOverview.mobile.filtersWithCount': (v) =>
    `篩選（已啟用 ${v?.['count'] ?? 0} 項）`,
  'sessionsOverview.mobile.clearSearch': '清除搜尋',
  'sessionsOverview.mobile.moreStatuses': '更多狀態',
  'sessionsOverview.mobile.resetFilters': '重設',
  'sessionsOverview.mobile.sectionStatus': '狀態',
  'sessionsOverview.mobile.sectionModel': '模型與通道',
  'sessionsOverview.mobile.sectionGrouping': '分組',
  'sessionsOverview.mobile.groupFlat': '平鋪',
  'sessionsOverview.mobile.groupParent': '父子工作階段',
  'sessionsOverview.mobile.sectionSorting': '排序',
  'sessionsOverview.mobile.sortPriority': '優先順序（預設）',
  'sessionsOverview.mobile.sortNewest': '最近更新',
  'sessionsOverview.mobile.sortOldest': '最久未更新',
  'sessionsOverview.mobile.showSessions': (v) =>
    `顯示 ${v?.['count'] ?? 0} 個工作階段`,
  'sessionsOverview.triage.label': '待處理總覽',
  'sessionsOverview.triage.actionable': (v) => `待處理 ${v?.['count'] ?? 0}`,
  'sessionsOverview.triage.question': '待回答',
  'sessionsOverview.triage.approval': '待審批',
  'sessionsOverview.triage.error': '錯誤',
  'sessionsOverview.triage.prAttention': 'PR 待處理',
  'sessionsOverview.mobile.selectMode': '選取工作階段',
  'sessionsOverview.mobile.cancelSelection': '取消選取',
  'sessionsOverview.mobile.selectedCount': (v) => `已選取 ${v?.['count'] ?? 0}`,
  'sessionsOverview.mobile.selectedHiddenCollapsed': (v) =>
    `含 ${v?.['count'] ?? 0} 個摺疊項`,
  'sessionsOverview.mobile.selectAll': '全選',
  'sessionsOverview.mobile.clearSelection': '清除選取',
  'sessionsOverview.mobile.moreBatchActions': '更多批次操作',
  'sessionsOverview.mobile.selectionBar': '批次選取',
  'sessionsOverview.mobile.sectionPageSize': '每頁數量',
  'sessionsOverview.mobile.loadMore': (v) =>
    `載入更多（剩餘 ${v?.['count'] ?? 0}）`,
  'sessionsOverview.mobile.loadedProgress': (v) =>
    `已顯示 ${v?.['count'] ?? 0} / ${v?.['total'] ?? 0}`,
};

export const OVERVIEW_MESSAGES_RU: Record<string, MessageEntry> = {
  ...OVERVIEW_PR_BATCH_MESSAGES_RU,
  'sessionsOverview.modelColumn': 'Модель',
  'sessionsOverview.selectGroup': 'Выбрать группу',
  'sessionsOverview.model.all': 'Все модели',
  'sessionsOverview.model.channels': 'Все каналы',
  'sessionsOverview.model.refresh': 'Обновить модели',
  'sessionsOverview.model.loading': 'Загрузка моделей…',
  'sessionsOverview.model.switch': 'Сменить модель',
  'sessionsOverview.model.hint':
    'Модель сменится только в готовых сеансах. Модель по умолчанию не изменится. Запросы не будут отправлены.',
  'sessionsOverview.model.target': 'Целевая модель и канал',
  'sessionsOverview.model.choose': 'Выберите модель и канал',
  'sessionsOverview.model.unknown': 'Неизвестно',
  'sessionsOverview.model.apply': 'Применить',
  'sessionsOverview.model.retry': 'Повторить для сеансов с ошибками',
  'sessionsOverview.model.running': 'Переключение…',
  'sessionsOverview.model.ready': 'Готово к смене',
  'sessionsOverview.model.busy': 'Пропущено: сеанс занят',
  'sessionsOverview.model.offline': 'Пропущено: нет подключения',
  'sessionsOverview.model.unsupported': 'Пропущено: не поддерживается',
  'sessionsOverview.model.unavailable': 'Пропущено: недоступно',
  'sessionsOverview.model.unchanged': 'Уже выбрано',
  'sessionsOverview.model.failed': 'Ошибка',
  'sessionsOverview.model.pending': 'Пока не подтверждено',
  'sessionsOverview.model.applied': 'Применено',
  'sessionsOverview.model.changed': 'Пропущено: сеанс занят или изменился',
  'sessionsOverview.status.error': 'Ошибка',
  'sessionsOverview.status.retrying': 'Повтор',
  'sessionsOverview.filter.error': 'Ошибки',
  'sessionsOverview.filter.background': 'Фоновые',
  'sessionsOverview.filter.prAttention': 'PR требует действий',
  'sessionsOverview.filter.prMerged': 'PR влиты',
  'sessionsOverview.filter.waiting': 'Ожидают ввода',
  'sessionsOverview.view.sessions': 'Сеансы',
  'sessionsOverview.view.subSessions': 'Подсессии',
  'sessionsOverview.view.supervisor': 'ИИ-разбор',
  'sessionsOverview.view.runningTasks': 'Активные задачи',
  'runningTasks.types': 'Все типы задач',
  'runningTasks.type': 'Тип задачи',
  'runningTasks.openFailed':
    'Не удалось открыть сеанс: владелец изменился или недоступен.',
  'runningTasks.unsupported':
    'Этот демон не поддерживает просмотр активных задач.',
  'runningTasks.scheduled': 'Сеанс по расписанию',
  'runningTasks.scope':
    'Снимок доверенных локальных рабочих областей. Активность сеанса не подтверждает запуск по расписанию. — означает неизвестную длительность.',
  'runningTasks.partial': 'Данные задач недоступны или неполны',
  'runningTasks.changed':
    'Задача или права доступа изменились. Запрос на остановку не отправлен.',
  'supervisor.workspace': 'Выберите доверенную рабочую область',
  'supervisor.unavailable':
    'Нет доступных доверенных сессий. Проверьте фильтры или обновите список.',
  'supervisor.model': 'Выберите модель',
  'supervisor.modelUnavailable':
    'Сохранённая модель недоступна. Выберите другую.',
  'supervisor.noModels':
    'Нет доступных моделей. Проверьте рабочую область и повторите попытку.',
  'supervisor.loading': 'Загрузка…',
  'supervisor.coverage': 'Доступные сессии только на загруженных страницах',
  'supervisor.recent': 'За 24 часа',
  'supervisor.idle': 'Без активности',
  'supervisor.openPr': 'Открытый PR',
  'supervisor.clear': 'Снять выбор',
  'supervisor.progress': 'Обработано успешно',
  'supervisor.cancelled': 'Отменено · Не завершено',
  'supervisor.cancel': 'Отменить разбор',
  'supervisor.retry': 'Повторить только ошибки',
  'supervisor.incompatible':
    'Раунд не совпадает. Обновите SDK и демон или выберите до 24 сессий.',
  'supervisor.notice':
    'Выберите до 100 сессий, по 24 за раз. Разбор отправит выбранной модели идентификаторы, статусы PR и короткие фрагменты целей и последних ответов. Инструменты недоступны при разборе.',
  'supervisor.run': 'Начать разбор',
  'supervisor.failure':
    'Ошибка разбора. Проверьте поддержку модели и демона и повторите попытку.',
  'supervisor.decision': 'Нужно ваше решение',
  'supervisor.followup': 'Рекомендуется продолжить',
  'supervisor.waiting': 'Ожидание',
  'supervisor.running': 'В работе',
  'supervisor.completed': 'Завершено',
  'supervisor.unknown': 'Неизвестно',
  'supervisor.excerpted': 'По фрагментам · Открыть исходный сеанс',
  'supervisor.diagnostic.insufficient': 'Недостаточно данных',
  'supervisor.diagnostic.uncertain': 'Модель не уверена',
  'supervisor.diagnostic.rateLimited': 'Лимит запросов. Повторите позже.',
  'supervisor.diagnostic.timeout': 'Время ожидания истекло',
  'supervisor.diagnostic.unavailable': 'Сервис недоступен',
  'supervisor.diagnostic.invalid': 'Некорректный ответ модели',
  'supervisor.stale': 'Данные устарели',
  'supervisor.uncovered': 'Без результата',
  'supervisor.identityId': 'Идентификатор',
  'supervisor.followUp.pending': 'Проверка…',
  'supervisor.followUp.sent': 'Отправлено',
  'supervisor.followUp.stale': 'Устарело',
  'supervisor.followUp.busy': 'Занято',
  'supervisor.followUp.watched': 'Уже отслеживается',
  'supervisor.followUp.unavailable': 'Проверка недоступна',
  'supervisor.followUp.failed': 'Ошибка',
  'supervisor.followUp.unknown': 'Результат доставки неизвестен',
  'supervisor.followUp.blocker':
    'Опишите текущую проблему и какие данные вам нужны. Не вносите изменений.',
  'supervisor.followUp.delivery':
    'Перечислите, что выполнено и что осталось по исходной цели. Не вносите изменений.',
  'supervisor.followUp.warning':
    'Продолжение использует разрешения инструментов исходной сессии и не является только чтением.',
  'supervisor.followUp.suggestion': 'Предложение: ',
  'supervisor.followUp.useSuggestion': 'Использовать предложение',
  'supervisor.followUp.instruction': 'Инструкция для сессий выше',
  'supervisor.followUp.cancel': 'Отмена',
  'supervisor.followUp.confirm': 'Подтвердить проверку и продолжение',
  'supervisor.followUp.preview':
    'Предпросмотр продолжения для выбранных сессий',
  'sessionsOverview.view.switchLabel': 'Режим сеансов',
  'sessionsOverview.subSessions.listLabel':
    'Подсессии по рабочим областям и родительским сеансам',
  'sessionsOverview.subSessions.parentUnknown':
    'Неизвестный родительский сеанс',
  'sessionsOverview.subSessions.parentAmbiguous':
    'Родитель совпадает с сеансами в нескольких рабочих областях',
  'sessionsOverview.subSessions.parentMissing':
    'Родительского сеанса нет в загруженном каталоге',
  'sessionsOverview.subSessions.parentWorkspaceNote': (v) =>
    `родитель в ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.sessionLabel': 'Сеанс',
  'sessionsOverview.subSessions.taskLabel': 'Задача',
  'sessionsOverview.subSessions.unknown': 'Неизвестно',
  'sessionsOverview.subSessions.taskUnknownWithReason': (v) =>
    `Неизвестно (${v?.['details'] ?? ''})`,
  'sessionsOverview.subSessions.reason.unsupported': 'демон не сообщает',
  'sessionsOverview.subSessions.reason.loading': 'запрашивается статус задачи',
  'sessionsOverview.subSessions.reason.budget': 'вне лимита проверки задач',
  'sessionsOverview.subSessions.reason.unavailable':
    'проверка задач недоступна',
  'sessionsOverview.subSessions.reason.notRecorded': 'нет записи задачи',
  'sessionsOverview.subSessions.reason.ambiguousParent':
    'рабочая область родителя неоднозначна',
  'sessionsOverview.subSessions.reason.contactLost': 'связь потеряна',
  'sessionsOverview.subSessions.tracking.noProgress': 'пока нет прогресса',
  'sessionsOverview.subSessions.tracking.lostContact':
    'переподключение к потоку задачи',
  'sessionsOverview.subSessions.unsupportedNotice':
    'Этот демон не сообщает статус задач подсессий. Активность сеансов показана, но результат задачи неизвестен.',
  'sessionsOverview.subSessions.unavailableNotice': (v) =>
    `Не удалось проверить задачи для ${v?.['count'] ?? 0} родительских сеансов; результат показан как неизвестный.`,
  'sessionsOverview.subSessions.budgetNotice': (v) =>
    `${v?.['count'] ?? 0} родительских сеансов не вошли в лимит проверки задач; результат показан как неизвестный.`,
  'sessionsOverview.subSessions.scanBudgetNotice': (v) =>
    `${v?.['count'] ?? 0} активных родительских сеансов не проверены на задачи подсессий.`,
  'sessionsOverview.subSessions.loading': 'Загрузка подсессий…',
  'sessionsOverview.subSessions.empty':
    'В текущей области рабочих областей подсессии не найдены.',
  'sessionsOverview.subSessions.noMatches':
    'Нет подсессий, подходящих под текущий фильтр.',
  'sessionsOverview.subSessions.resetFilter': 'Сбросить фильтр',
  'sessionsOverview.subSessions.openInPanel': 'Открыть на боковой панели',
  'sessionsOverview.subSessions.restoreAndSwitch':
    'Восстановить снимок и перейти в этот сеанс',
  'sessionsOverview.subSessions.openUnavailable':
    'Этот сеанс нельзя открыть отсюда.',
  'sessionsOverview.subSessions.selectRow': (v) =>
    `Выбрать ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.selectAll': 'Выбрать все видимые подсессии',
  'sessionsOverview.subSessions.clearAll': (v) =>
    `Снять всё выделение (скрыто ${v?.['count']})`,
  'sessionsOverview.subSessions.clearAllAction': 'Снять всё выделение',
  'sessionsOverview.subSessions.selectedCount': (v) =>
    `Выбрано: ${v?.['count'] ?? 0}`,
  'sessionsOverview.subSessions.selectedCountHidden': (v) =>
    `Выбрано: ${v?.['count'] ?? 0} (скрыто: ${v?.['hidden'] ?? 0})`,
  'sessionsOverview.subSessions.batchBarLabel':
    'Пакетные действия с подсессиями',
  'sessionsOverview.subSessions.followUp': 'Дослать',
  'sessionsOverview.subSessions.followUpCount': (v) =>
    `Дослать (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.followUpHint':
    'Отправить сообщение выбранным подсессиям',
  'sessionsOverview.subSessions.followUpDialogTitle': 'Отправить сообщение?',
  'sessionsOverview.subSessions.followUpDialogDescription': (v) =>
    `Одно сообщение будет отправлено ${v?.['count'] ?? 0} подсессиям. Каждая выполнит свой ход и вернёт свой результат.`,
  'sessionsOverview.subSessions.followUpPromptLabel': 'Сообщение для подсессии',
  'sessionsOverview.subSessions.followUpPromptPlaceholder':
    'Напишите сообщение…',
  'sessionsOverview.subSessions.followUpConfirm': (v) =>
    `Отправить (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.cancel': 'Отмена',
  'sessionsOverview.subSessions.followUpBlockedSelected': (v) =>
    `${v?.['count'] ?? 0} выбранных строк нельзя дослать; они будут пропущены.`,
  'sessionsOverview.subSessions.stop': 'Остановить',
  'sessionsOverview.subSessions.stopCount': (v) =>
    `Остановить (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.stopHint':
    'Отменить активные ходы выбранных подсессий',
  'sessionsOverview.subSessions.stopDialogTitle':
    'Остановить выбранные подсессии?',
  'sessionsOverview.subSessions.stopDialogDescription': (v) =>
    `Отменить активные ходы в ${v?.['count'] ?? 0} выбранных подсессиях? Сеансы и история сохранятся.`,
  'sessionsOverview.subSessions.followUpSucceeded': 'Отправлено',
  'sessionsOverview.subSessions.stopSucceeded': 'Остановлено',
  'sessionsOverview.subSessions.resultFailed': (v) =>
    `Ошибка: ${v?.['details'] ?? ''}`,
  'sessionsOverview.subSessions.progress': (v) =>
    `Отправляется: ${v?.['sending']} · В очереди: ${v?.['queued']} · Отправлено: ${v?.['succeeded']} из ${v?.['total']}`,
  'sessionsOverview.subSessions.stopQueued': 'Остановить очередь',
  'sessionsOverview.subSessions.delivery.queued': 'В очереди',
  'sessionsOverview.subSessions.delivery.sending': 'Отправляется',
  'sessionsOverview.subSessions.delivery.unsent': 'Не отправлено',
  'sessionsOverview.subSessions.delivery.unknown':
    'Доставка не подтверждена. Проверьте сеанс перед повторной отправкой.',
  'sessionsOverview.subSessions.batchResultsTitle': 'Результаты пакета',
  'sessionsOverview.subSessions.batchResultsSummary': (v) =>
    `Успешно: ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0}`,
  'sessionsOverview.subSessions.batchResultsMore': (v) =>
    `и ещё ${v?.['count'] ?? 0}`,
  'sessionsOverview.subSessions.batchResultsUnsent': (v) =>
    `Не отправлено: ${v?.['count'] ?? 0}`,
  'sessionsOverview.subSessions.batchResultsDismiss': 'Скрыть',
  'sessionsOverview.subSessions.blocked.capabilityMissing':
    'Этот демон не поддерживает сообщения подсессиям.',
  'sessionsOverview.subSessions.blocked.linkedCapabilityMissing':
    'Сообщения подсессиям на связанных демонах недоступны в этом подключении.',
  'sessionsOverview.subSessions.blocked.noCallerSession':
    'Сначала откройте сеанс, чтобы отправить сообщение.',
  'sessionsOverview.subSessions.blocked.workspaceLocked':
    'В этом режиме можно писать только подсессиям своей рабочей области.',
  'sessionsOverview.subSessions.blocked.selfTarget':
    'Текущий сеанс не может отправить сообщение самому себе.',
  'sessionsOverview.subSessions.blocked.remoteUnavailable':
    'Этой связанной подсессии нельзя отправить сообщение.',
  'sessionsOverview.subSessions.blocked.sessionUnavailable':
    'Этой подсессии нельзя отправить сообщение.',
  'sessionsOverview.subSessions.blocked.stopRemote':
    'Подсессии на связанном демоне нельзя остановить отсюда.',
  'sessionsOverview.subSessions.blocked.stopUnavailable':
    'Эту подсессию нельзя остановить отсюда.',
  'sessionsOverview.groupByParent': 'Группировать подсессии',
  'sessionsOverview.groupByParentHint':
    'Сворачивать дочерние сессии под родительской в пределах рабочей области',
  'sessionsOverview.groupByStack': 'Группировать по стеку',
  'sessionsOverview.groupByStackHint':
    'Сворачивать сессии каждого стека под его нижней сессией в пределах рабочей области',
  'sessionsOverview.groupMergedCount': (v) =>
    `${v?.['merged'] ?? 0}/${v?.['count'] ?? 0} влито`,
  'sessionsOverview.groupMergeReadyCount': (v) =>
    `${v?.['count'] ?? 0} готово к слиянию`,
  'sessionsOverview.groupBlockedCount': (v) =>
    `${v?.['count'] ?? 0} заблокировано`,
  'sessionsOverview.stackUpstream': 'Зависит от',
  'sessionsOverview.stackDownstream': 'Зависимые сессии',
  'sessionsOverview.waitingUpstream': 'Ждёт вышестоящую',
  'sessionsOverview.downstreamImpactCount': (v) => `${v?.['count'] ?? 0} ниже`,
  'sessionsOverview.stackOnly': 'Только стек',
  'sessionsOverview.stackOnlyHint': 'Показывать только сессии в стеке',
  'sessionsOverview.stackPosition': (v) =>
    `Стек ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sessionsOverview.stackMember': (v) =>
    `Открыть сессию стека: ${v?.['name'] ?? ''}`,
  'sessionsOverview.openStackPr': (v) => `Открыть PR ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackCurrent': 'текущая',
  'sessionsOverview.expandGroup': (v) =>
    `Развернуть подсессии для ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `Свернуть подсессии для ${v?.['name'] ?? ''}`,
  'sessionsOverview.expandStackGroup': (v) =>
    `Развернуть сессии стека для ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseStackGroup': (v) =>
    `Свернуть сессии стека для ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackGroupCount': (v) => `${v?.['count'] ?? 0} в стеке`,
  'sessionsOverview.childCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'подсессия', 'подсессии', 'подсессий')}`,
  'sessionsOverview.childAttentionCount': (v) => `${v?.['count'] ?? 0} ожидают`,
  'sessionsOverview.childErrorCount': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'ошибка', 'ошибки', 'ошибок')}`,
  'sessionsOverview.childRunningCount': (v) => `${v?.['count'] ?? 0} в работе`,
  'sessionsOverview.childBackgroundCount': (v) => `${v?.['count'] ?? 0} в фоне`,
  'sessionsOverview.childPrAttentionCount': (v) => `${v?.['count'] ?? 0} PR`,
  'sessionsOverview.subsessionBadge': 'Подсессия',
  'sessionsOverview.progress.queued': (v) => `+${v?.['count'] ?? 0} в очереди`,
  'sessionsOverview.progress.background': 'Фон',
  'sessionsOverview.progress.prConflict': 'Конфликт PR',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `Сбой CI (${v?.['count']})` : 'Сбой CI',
  'sessionsOverview.progress.prChangesRequested': 'Нужны правки',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} нереш.`,
  'sessionsOverview.progress.prBehind': 'Отстаёт',
  'sessionsOverview.progress.prBlocked': 'Заблокирован',
  'sessionsOverview.progress.prReady': 'Готов к слиянию',
  'sessionsOverview.progress.prPendingCi': 'CI идёт',
  'sessionsOverview.progress.prMerged': 'PR влит',
  'sessionsOverview.stopTurn': 'Остановить ход',
  'sessionsOverview.stopTurnHint': 'Отменить активный ход в этой сессии',
  'sessionsOverview.bulkStop': 'Остановить ход',
  'sessionsOverview.bulkStopCount': (v) => `Остановить (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `Отменить активные ходы для ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранной сессии', 'выбранных сессий', 'выбранных сессий')}`,
  'sessionsOverview.confirmStopTitle': 'Остановить активный ход?',
  'sessionsOverview.confirmStop': (v) =>
    `Отменить активный ход в «${v?.['name'] ?? ''}»? Сессия и её история сохранятся.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `Остановить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'активную сессию', 'активные сессии', 'активных сессий')}?`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `Отменить активные ходы в ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранной сессии', 'выбранных сессиях', 'выбранных сессиях')}? Сессии и история сохранятся.`,
  'sessionsOverview.stopFailed': 'Не удалось остановить ход',
  'sessionsOverview.stopPartialFailure': (v) =>
    `Остановлено ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0} сессий; ошибок: ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `Не удалось остановить ${v?.['failed'] ?? 0} ${ruPlural(v?.['failed'], 'сессию', 'сессии', 'сессий')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'Освободить сессию',
  'sessionsOverview.releaseSessionHint':
    'Выгрузить простаивающую сессию из памяти демона и освободить слот ACP (история останется на диске)',
  'sessionsOverview.bulkRelease': 'Освободить',
  'sessionsOverview.bulkReleaseCount': (v) =>
    `Освободить (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `Выгрузить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'простаивающую сессию', 'простаивающие сессии', 'простаивающих сессий')} из памяти демона`,
  'sessionsOverview.confirmReleaseTitle': 'Освободить простаивающую сессию?',
  'sessionsOverview.confirmRelease': (v) =>
    `Выгрузить «${v?.['name'] ?? ''}» из памяти демона и освободить слот ACP? История на диске сохранится.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `Освободить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'простаивающую сессию', 'простаивающие сессии', 'простаивающих сессий')}?`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `Выгрузить ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'выбранную простаивающую сессию', 'выбранные простаивающие сессии', 'выбранных простаивающих сессий')} из памяти демона и освободить слоты ACP? История на диске сохранится.`,
  'sessionsOverview.releaseFailed': 'Не удалось освободить сессию',
  'sessionsOverview.releasePartialFailure': (v) =>
    `Освобождено ${v?.['succeeded'] ?? 0} из ${v?.['total'] ?? 0} сессий; ошибок: ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `Не удалось освободить ${v?.['failed'] ?? 0} ${ruPlural(v?.['failed'], 'сессию', 'сессии', 'сессий')} (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'Недоступно, пока в другой рабочей области есть активная сессия с тем же ID.',
  'sessionsOverview.sidePanelToggle': 'Боковая панель',
  'sessionsOverview.sidePanelToggleHint':
    'Открывать выбранные сессии в боковой панели, не покидая обзор',
  'sessionsOverview.viewMode': 'Режим отображения сессий',
  'sessionsOverview.viewList': 'Список',
  'sessionsOverview.viewCards': 'Карточки монитора',
  'sessionsOverview.viewCardsManagedHint':
    'Карточки монитора показывают только локальные сессии и недоступны в режиме только управляемых.',
  'sessionsOverview.sidePaneRegion': 'Боковая панель сессии',
  'sessionsOverview.sidePaneBack': 'Назад к обзору',
  'sessionsOverview.sidePaneClose': 'Закрыть боковую панель',
  'sessionsOverview.sidePaneOpenFull': 'Открыть на весь экран',
  'sessionsOverview.sidePaneOpenNewTab': 'Открыть в новой вкладке',
  'sessionsOverview.sidePaneMoreActions': 'Ещё действия',
  'sessionsOverview.sidePanePrevious': 'Предыдущая сессия (Alt+↑)',
  'sessionsOverview.sidePaneNext': 'Следующая сессия (Alt+↓)',
  'sessionsOverview.sidePaneResize': 'Изменить ширину обзора и боковой панели',
  'sessionsOverview.sidePaneError': 'Не удалось отобразить сессию',
  'sessionsOverview.sidePaneArchivedNotice': 'Эта сессия архивирована.',
  'sessionsOverview.sidePaneQueueDone': 'Текущая очередь обработана.',
  'sessionsOverview.staleRetainedNotice':
    'Показаны последние загруженные сессии; данные могут быть устаревшими.',
  'sessionsOverview.fleet.providerFilterLabel': 'Фильтр по источнику сессий',
  'sessionsOverview.fleet.provider.all': 'Все',
  'sessionsOverview.fleet.provider.local': 'Локальные',
  'sessionsOverview.fleet.provider.managed': 'Управляемые',
  'sessionsOverview.fleet.attentionCountLabel': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'требует', 'требуют', 'требуют')} внимания`,
  'sessionsOverview.fleet.localSectionTitle': 'Локальные сессии демона',
  'sessionsOverview.fleet.managedSectionTitle': 'Управляемые сессии агента',
  'sessionsOverview.fleet.providerBadge.local': 'Локально',
  'sessionsOverview.fleet.providerBadge.managed': 'Управляемо',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `Управляемые одобрения и вопросы (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.inbox': 'Одобрения и вопросы',
  'sessionsOverview.fleet.inboxUnavailable': 'Открытый запрос недоступен.',
  'sessionsOverview.fleet.inboxScope': (v) =>
    `Проверяется до ${v?.['count'] ?? 0} доступных вам неархивных сессий во всех рабочих пространствах, начиная с последних созданных.`,
  'sessionsOverview.fleet.inboxMore': 'Более ранние сессии не включены.',
  'sessionsOverview.fleet.inboxPartial':
    'Результаты могут быть неполными из-за ошибки загрузки или ограничения доступа.',
  'sessionsOverview.fleet.inboxEmpty':
    'В проверенных сессиях нет ожидающих запросов.',
  'sessionsOverview.fleet.pendingApprovalBadge': 'Нужно одобрение',
  'sessionsOverview.fleet.pendingQuestionBadge': 'Вопрос',
  'sessionsOverview.fleet.childSessionBadge': 'Подзадача',
  'sessionsOverview.fleet.respondAction': 'Ответить',
  'sessionsOverview.fleet.openAction': 'Открыть',
  'sessionsOverview.fleet.noWorkspace': 'Без управляемой области',
  'sessionsOverview.fleet.worktreeLabel': 'Рабочее дерево',
  'sessionsOverview.fleet.worktreeState.preparing': 'Подготовка',
  'sessionsOverview.fleet.worktreeState.failed': 'Сбой',
  'sessionsOverview.fleet.worktreeState.blocked': 'Заблокировано',
  'sessionsOverview.fleet.worktreeState.removing': 'Удаление',
  'sessionsOverview.fleet.worktreeState.removed': 'Удалено',
  'sessionsOverview.fleet.sharedGitBadge':
    'Общий локальный Git (только чтение)',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    `незафиксир.: ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitAhead': (v) =>
    `впереди на ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.sharedGitBehind': (v) =>
    `позади на ${v?.['count'] ?? 0}`,
  'sessionsOverview.fleet.readOnlyPrHint':
    'PR только для чтения по совпадению общей локальной ветки',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Дочерний Agent', 'Дочерних Agent', 'Дочерних Agent')}`,
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Фоновый Shell', 'Фоновых Shell', 'Фоновых Shell')}`,
  'sessionsOverview.fleet.tasks.monitors': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Монитор', 'Монитора', 'Мониторов')}`,
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Workflow', 'Workflow', 'Workflow')}`,
  'sessionsOverview.fleet.tasks.delegations': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Делегирование', 'Делегирования', 'Делегирований')}`,
  'sessionsOverview.fleet.tasks.automationRuns': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Запуск автоматизации', 'Запуска автоматизации', 'Запусков автоматизации')}`,
  'sessionsOverview.fleet.tasks.channelDeliveries': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Доставка Channel', 'Доставки Channel', 'Доставок Channel')}`,
  'sessionsOverview.fleet.tasks.other': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'Задача', 'Задачи', 'Задач')}`,
  'sessionsOverview.fleet.tasks.failed': (v) =>
    `${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'ошибка', 'ошибки', 'ошибок')}`,
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `Показать задачи (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': 'Скрыть задачи',
  'sessionsOverview.fleet.tasks.stopRequested': 'Остановка',
  'sessionsOverview.fleet.tasks.openChild': 'Открыть дочернюю',
  'sessionsOverview.fleet.tasks.openTarget': 'Открыть делегированную',
  'sessionsOverview.fleet.tasks.more': (v) =>
    `ещё ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'задача', 'задачи', 'задач')}`,
  'sessionsOverview.fleet.tasksUnknown': 'Задачи не проверены',
  'sessionsOverview.fleet.tasksTruncated': 'Часть задач не загружена',
  'sessionsOverview.fleet.enrichmentNotice': (v) =>
    `Проверка задач пропущена для ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'управляемой сессии', 'управляемых сессий', 'управляемых сессий')}; статус задач неизвестен.`,
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `Инструмент: ${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': 'Загрузка управляемых сессий…',
  'sessionsOverview.fleet.empty': 'Нет активных управляемых сессий.',
  'sessionsOverview.fleet.noMatches':
    'Нет управляемых сессий, подходящих под фильтр.',
  'sessionsOverview.fleet.loadFailed':
    'Не удалось загрузить управляемые сессии',
  'sessionsOverview.fleet.retry': 'Повторить',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `Часть сигналов управляемого парка недоступна (${v?.['details'] ?? ''}).`,
  'sessionsOverview.fleet.partialSignal.workspaces': 'список областей',
  'sessionsOverview.fleet.partialSignal.worktrees': 'статус рабочих деревьев',
  'sessionsOverview.fleet.partialSignal.actions': 'ожидающие действия',
  'sessionsOverview.fleet.partialSignal.tasks': 'список задач',
  'sessionsOverview.fleet.partialSignal.activity': 'активность инструментов',
  'sessionsOverview.fleet.partialSignal.localGit': 'общий локальный Git',
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    `Показаны первые ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'активная управляемая сессия', 'активные управляемые сессии', 'активных управляемых сессий')}.`,
  'sessionsOverview.mobile.filters': 'Фильтры',
  'sessionsOverview.mobile.filtersWithCount': (v) =>
    `Фильтры (активно: ${v?.['count'] ?? 0})`,
  'sessionsOverview.mobile.clearSearch': 'Очистить поиск',
  'sessionsOverview.mobile.moreStatuses': 'Ещё',
  'sessionsOverview.mobile.resetFilters': 'Сбросить',
  'sessionsOverview.mobile.sectionStatus': 'Статус',
  'sessionsOverview.mobile.sectionModel': 'Модель и канал',
  'sessionsOverview.mobile.sectionGrouping': 'Группировка',
  'sessionsOverview.mobile.groupFlat': 'Списком',
  'sessionsOverview.mobile.groupParent': 'Родитель и подсессии',
  'sessionsOverview.mobile.sectionSorting': 'Сортировка',
  'sessionsOverview.mobile.sortPriority': 'Приоритет (по умолчанию)',
  'sessionsOverview.mobile.sortNewest': 'Недавно обновлённые',
  'sessionsOverview.mobile.sortOldest': 'Давно не обновлялись',
  'sessionsOverview.mobile.showSessions': (v) =>
    `Показать ${v?.['count'] ?? 0} ${ruPlural(v?.['count'], 'сессию', 'сессии', 'сессий')}`,
  'sessionsOverview.triage.label': 'Требующие внимания',
  'sessionsOverview.triage.actionable': (v) =>
    `Требуют действия: ${v?.['count'] ?? 0}`,
  'sessionsOverview.triage.question': 'Вопросы',
  'sessionsOverview.triage.approval': 'Одобрения',
  'sessionsOverview.triage.error': 'Ошибки',
  'sessionsOverview.triage.prAttention': 'PR требует действий',
  'sessionsOverview.mobile.selectMode': 'Выбрать сеансы',
  'sessionsOverview.mobile.cancelSelection': 'Отмена выбора',
  'sessionsOverview.mobile.selectedCount': (v) =>
    `Выбрано: ${v?.['count'] ?? 0}`,
  'sessionsOverview.mobile.selectedHiddenCollapsed': (v) =>
    `В свёрнутых: ${v?.['count'] ?? 0}`,
  'sessionsOverview.mobile.selectAll': 'Выбрать все',
  'sessionsOverview.mobile.clearSelection': 'Очистить выбор',
  'sessionsOverview.mobile.moreBatchActions': 'Другие массовые действия',
  'sessionsOverview.mobile.selectionBar': 'Массовый выбор',
  'sessionsOverview.mobile.sectionPageSize': 'На странице',
  'sessionsOverview.mobile.loadMore': (v) =>
    `Показать ещё (осталось ${v?.['count'] ?? 0})`,
  'sessionsOverview.mobile.loadedProgress': (v) =>
    `Показано ${v?.['count'] ?? 0} из ${v?.['total'] ?? 0}`,
};

export const OVERVIEW_MESSAGES_AR: Record<string, MessageEntry> = {
  ...OVERVIEW_PR_BATCH_MESSAGES_AR,
  'sessionsOverview.modelColumn': 'النموذج',
  'sessionsOverview.selectGroup': 'تحديد المجموعة',
  'sessionsOverview.model.all': 'كل النماذج',
  'sessionsOverview.model.channels': 'كل القنوات',
  'sessionsOverview.model.refresh': 'تحديث النماذج',
  'sessionsOverview.model.loading': 'جارٍ تحميل النماذج…',
  'sessionsOverview.model.switch': 'تبديل النموذج',
  'sessionsOverview.model.hint':
    'سيتم التبديل في الجلسات الجاهزة فقط. لن يتغير النموذج الافتراضي ولن تُرسل أي مطالبات.',
  'sessionsOverview.model.target': 'النموذج والقناة المستهدفان',
  'sessionsOverview.model.choose': 'اختر الهدف',
  'sessionsOverview.model.unknown': 'غير معروف',
  'sessionsOverview.model.apply': 'تطبيق',
  'sessionsOverview.model.retry': 'إعادة محاولة ما فشل فقط',
  'sessionsOverview.model.running': 'جارٍ التبديل…',
  'sessionsOverview.model.ready': 'جاهزة',
  'sessionsOverview.model.busy': 'تم التخطي: مشغولة',
  'sessionsOverview.model.offline': 'تم التخطي: غير متصلة',
  'sessionsOverview.model.unsupported': 'تم التخطي: غير مدعومة',
  'sessionsOverview.model.unavailable': 'تم التخطي: غير متاحة',
  'sessionsOverview.model.unchanged': 'محدد بالفعل',
  'sessionsOverview.model.failed': 'فشل التبديل',
  'sessionsOverview.model.pending': 'لم يتم التأكيد بعد',
  'sessionsOverview.model.applied': 'تم التطبيق',
  'sessionsOverview.model.changed': 'تم التخطي: الجلسة مشغولة أو تغيرت',
  'sessionsOverview.status.error': 'خطأ',
  'sessionsOverview.status.retrying': 'إعادة المحاولة',
  'sessionsOverview.filter.error': 'الأخطاء',
  'sessionsOverview.filter.background': 'في الخلفية',
  'sessionsOverview.filter.prAttention': 'طلبات سحب تحتاج إجراء',
  'sessionsOverview.filter.prMerged': 'طلبات سحب مدمجة',
  'sessionsOverview.filter.waiting': 'بانتظار الإدخال',
  'sessionsOverview.view.sessions': 'الجلسات',
  'sessionsOverview.view.subSessions': 'الجلسات الفرعية',
  'sessionsOverview.view.supervisor': 'فرز ذكي',
  'sessionsOverview.view.runningTasks': 'المهام الجارية',
  'runningTasks.types': 'كل أنواع المهام',
  'runningTasks.type': 'نوع المهمة',
  'runningTasks.openFailed':
    'تعذر فتح الجلسة لأن مالكها تغير أو لم يعد متاحًا.',
  'runningTasks.unsupported': 'لا تدعم هذه الخدمة عرض المهام الجارية.',
  'runningTasks.scheduled': 'جلسة مجدولة',
  'runningTasks.scope':
    'لقطة لمساحات العمل المحلية الموثوقة. نشاط الجلسة لا يؤكد تنفيذًا مجدولًا بعينه. — تعني أن المدة غير معروفة.',
  'runningTasks.partial': 'بيانات المهام غير متوفرة أو غير مكتملة',
  'runningTasks.changed': 'تغيرت المهمة أو الأذونات. لم يُرسل طلب الإيقاف.',
  'supervisor.workspace': 'اختر مساحة عمل موثوقة',
  'supervisor.unavailable':
    'لا توجد جلسات موثوقة متاحة. تحقق من عوامل التصفية أو حدّث القائمة.',
  'supervisor.model': 'اختر نموذجًا',
  'supervisor.modelUnavailable': 'النموذج المحفوظ غير متاح. اختر من جديد.',
  'supervisor.noModels':
    'لا توجد نماذج متاحة. تحقق من مساحة العمل وأعد المحاولة.',
  'supervisor.loading': 'جارٍ التحميل…',
  'supervisor.coverage': 'الجلسات المتاحة في الصفحات المحمّلة فقط',
  'supervisor.recent': 'آخر 24 ساعة',
  'supervisor.idle': 'خاملة',
  'supervisor.openPr': 'طلب سحب مفتوح',
  'supervisor.clear': 'مسح التحديد',
  'supervisor.progress': 'تمت المعالجة بنجاح',
  'supervisor.cancelled': 'ألغي · غير مكتمل',
  'supervisor.cancel': 'إلغاء الفرز',
  'supervisor.retry': 'إعادة محاولة الفاشلة فقط',
  'supervisor.incompatible':
    'الجولة غير متطابقة. حدّث SDK والخدمة أو اختر حتى 24 جلسة.',
  'supervisor.notice':
    'اختر حتى 100 جلسة، بحد أقصى 24 لكل دفعة. يرسل الفرز المعرّفات وحالات طلبات السحب ومقتطفات قصيرة من الأهداف وآخر الردود إلى النموذج المختار. لا يمكن للفرز استخدام الأدوات.',
  'supervisor.run': 'بدء الفرز',
  'supervisor.failure': 'فشل الفرز. تحقق من دعم النموذج والخدمة وأعد المحاولة.',
  'supervisor.decision': 'تحتاج إلى قرارك',
  'supervisor.followup': 'متابعة مقترحة',
  'supervisor.waiting': 'قيد الانتظار',
  'supervisor.running': 'قيد التنفيذ',
  'supervisor.completed': 'مكتملة',
  'supervisor.unknown': 'غير معروفة',
  'supervisor.excerpted': 'استنادًا إلى مقتطفات · عرض الجلسة الأصلية',
  'supervisor.diagnostic.insufficient': 'أدلة غير كافية',
  'supervisor.diagnostic.uncertain': 'النموذج غير متأكد',
  'supervisor.diagnostic.rateLimited': 'تجاوز حد الطلبات. أعد المحاولة لاحقًا.',
  'supervisor.diagnostic.timeout': 'انتهت مهلة الطلب',
  'supervisor.diagnostic.unavailable': 'الخدمة غير متاحة',
  'supervisor.diagnostic.invalid': 'استجابة النموذج غير صالحة',
  'supervisor.stale': 'الأدلة قديمة',
  'supervisor.uncovered': 'غير مشمولة',
  'supervisor.identityId': 'المعرّف',
  'supervisor.followUp.pending': 'جارٍ التحقق…',
  'supervisor.followUp.sent': 'تم الإرسال',
  'supervisor.followUp.stale': 'منتهي الصلاحية',
  'supervisor.followUp.busy': 'مشغول',
  'supervisor.followUp.watched': 'تتم مراقبته بالفعل',
  'supervisor.followUp.unavailable': 'إعادة التحقق غير متاحة',
  'supervisor.followUp.failed': 'فشل',
  'supervisor.followUp.unknown': 'حالة التسليم غير معروفة',
  'supervisor.followUp.blocker':
    'صف العائق الحالي وما تحتاجه من معلومات. لا تُجرِ أي تغييرات.',
  'supervisor.followUp.delivery':
    'اذكر ما تم تسليمه وما تبقى مقابل الهدف الأصلي. لا تُجرِ أي تغييرات.',
  'supervisor.followUp.warning':
    'تستخدم المتابعة أذونات أدوات الجلسة الأصلية وليست للقراءة فقط.',
  'supervisor.followUp.suggestion': 'اقتراح: ',
  'supervisor.followUp.useSuggestion': 'استخدام الاقتراح',
  'supervisor.followUp.instruction': 'التعليمات للجلسات أعلاه',
  'supervisor.followUp.cancel': 'إلغاء',
  'supervisor.followUp.confirm': 'تأكيد إعادة التحقق والمتابعة',
  'supervisor.followUp.preview': 'معاينة المتابعة للجلسات المحددة',
  'sessionsOverview.view.switchLabel': 'عرض الجلسات',
  'sessionsOverview.subSessions.listLabel':
    'الجلسات الفرعية مجمعة حسب مساحة العمل والجلسة الأصلية',
  'sessionsOverview.subSessions.parentUnknown': 'جلسة أصل غير معروفة',
  'sessionsOverview.subSessions.parentAmbiguous':
    'الأصل يطابق جلسات في عدة مساحات عمل',
  'sessionsOverview.subSessions.parentMissing':
    'جلسة الأصل غير موجودة في الدليل المحمّل',
  'sessionsOverview.subSessions.parentWorkspaceNote': (v) =>
    `الأصل في ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.sessionLabel': 'الجلسة',
  'sessionsOverview.subSessions.taskLabel': 'المهمة',
  'sessionsOverview.subSessions.unknown': 'غير معروفة',
  'sessionsOverview.subSessions.taskUnknownWithReason': (v) =>
    `غير معروفة (${v?.['details'] ?? ''})`,
  'sessionsOverview.subSessions.reason.unsupported': 'لا يوفره هذا الخادم',
  'sessionsOverview.subSessions.reason.loading': 'جارٍ طلب حالة المهمة',
  'sessionsOverview.subSessions.reason.budget': 'خارج حد فحص المهام',
  'sessionsOverview.subSessions.reason.unavailable': 'تعذر فحص المهام',
  'sessionsOverview.subSessions.reason.notRecorded': 'لا يوجد سجل مهمة',
  'sessionsOverview.subSessions.reason.ambiguousParent':
    'مساحة عمل الأصل غير محددة',
  'sessionsOverview.subSessions.reason.contactLost': 'فُقد الاتصال',
  'sessionsOverview.subSessions.tracking.noProgress': 'لا تقدم بعد',
  'sessionsOverview.subSessions.tracking.lostContact':
    'إعادة الاتصال بتدفق المهمة',
  'sessionsOverview.subSessions.unsupportedNotice':
    'لا يوفّر هذا الخادم حالة مهام الجلسات الفرعية. يُعرض نشاط الجلسة، لكن نتيجة المهمة غير معروفة.',
  'sessionsOverview.subSessions.unavailableNotice': (v) =>
    `تعذّر فحص المهام لـ ${v?.['count'] ?? 0} جلسات أصل؛ حالة المهمة معروضة كغير معروفة.`,
  'sessionsOverview.subSessions.budgetNotice': (v) =>
    `خرجت ${v?.['count'] ?? 0} جلسات أصل عن حد فحص المهام؛ حالة المهمة معروضة كغير معروفة.`,
  'sessionsOverview.subSessions.scanBudgetNotice': (v) =>
    `لم يتم فحص ${v?.['count'] ?? 0} جلسات أصل نشطة بحثًا عن مهام الجلسات الفرعية.`,
  'sessionsOverview.subSessions.loading': 'جارٍ تحميل الجلسات الفرعية…',
  'sessionsOverview.subSessions.empty':
    'لم يتم العثور على جلسات فرعية في نطاق مساحات العمل الحالية.',
  'sessionsOverview.subSessions.noMatches':
    'لا توجد جلسات فرعية تطابق التصفية الحالية.',
  'sessionsOverview.subSessions.resetFilter': 'إعادة تعيين التصفية',
  'sessionsOverview.subSessions.openInPanel': 'فتح في اللوحة الجانبية',
  'sessionsOverview.subSessions.restoreAndSwitch':
    'استعادة اللقطة والانتقال إلى هذه الجلسة',
  'sessionsOverview.subSessions.openUnavailable':
    'لا يمكن فتح هذه الجلسة من هنا.',
  'sessionsOverview.subSessions.selectRow': (v) => `تحديد ${v?.['name'] ?? ''}`,
  'sessionsOverview.subSessions.selectAll': 'تحديد كل الجلسات الفرعية الظاهرة',
  'sessionsOverview.subSessions.clearAll': (v) =>
    `إلغاء تحديد الكل (بما في ذلك ${v?.['count']} مخفية)`,
  'sessionsOverview.subSessions.clearAllAction': 'إلغاء تحديد الكل',
  'sessionsOverview.subSessions.selectedCount': (v) =>
    `تم تحديد ${v?.['count'] ?? 0}`,
  'sessionsOverview.subSessions.selectedCountHidden': (v) =>
    `تم تحديد ${v?.['count'] ?? 0} (مخفي ${v?.['hidden'] ?? 0})`,
  'sessionsOverview.subSessions.batchBarLabel':
    'إجراءات جماعية للجلسات الفرعية',
  'sessionsOverview.subSessions.followUp': 'متابعة',
  'sessionsOverview.subSessions.followUpCount': (v) =>
    `متابعة (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.followUpHint':
    'إرسال متابعة إلى الجلسات الفرعية المحددة',
  'sessionsOverview.subSessions.followUpDialogTitle': 'إرسال متابعة؟',
  'sessionsOverview.subSessions.followUpDialogDescription': (v) =>
    `ستُرسل الرسالة نفسها إلى ${v?.['count'] ?? 0} جلسات فرعية؛ كل هدف ينفذ دوره ويعيد نتيجته.`,
  'sessionsOverview.subSessions.followUpPromptLabel': 'رسالة المتابعة',
  'sessionsOverview.subSessions.followUpPromptPlaceholder':
    'اكتب رسالة المتابعة…',
  'sessionsOverview.subSessions.followUpConfirm': (v) =>
    `إرسال (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.cancel': 'إلغاء',
  'sessionsOverview.subSessions.followUpBlockedSelected': (v) =>
    `لا يمكن متابعة ${v?.['count'] ?? 0} صفوف محددة وسيتم تخطيها.`,
  'sessionsOverview.subSessions.stop': 'إيقاف',
  'sessionsOverview.subSessions.stopCount': (v) =>
    `إيقاف (${v?.['count'] ?? 0})`,
  'sessionsOverview.subSessions.stopHint':
    'إلغاء الأدوار النشطة للجلسات الفرعية المحددة',
  'sessionsOverview.subSessions.stopDialogTitle':
    'إيقاف الجلسات الفرعية المحددة؟',
  'sessionsOverview.subSessions.stopDialogDescription': (v) =>
    `إلغاء الأدوار النشطة في ${v?.['count'] ?? 0} جلسات فرعية محددة؟ ستبقى الجلسات وسجلها.`,
  'sessionsOverview.subSessions.followUpSucceeded': 'تم الإرسال',
  'sessionsOverview.subSessions.stopSucceeded': 'تم الإيقاف',
  'sessionsOverview.subSessions.resultFailed': (v) =>
    `فشل: ${v?.['details'] ?? ''}`,
  'sessionsOverview.subSessions.progress': (v) =>
    `قيد الإرسال: ${v?.['sending']} · في الانتظار: ${v?.['queued']} · تم إرسال ${v?.['succeeded']} من ${v?.['total']}`,
  'sessionsOverview.subSessions.stopQueued': 'إيقاف الرسائل المنتظرة',
  'sessionsOverview.subSessions.delivery.queued': 'في الانتظار',
  'sessionsOverview.subSessions.delivery.sending': 'قيد الإرسال',
  'sessionsOverview.subSessions.delivery.unsent': 'لم يتم الإرسال',
  'sessionsOverview.subSessions.delivery.unknown':
    'التسليم غير مؤكد. تحقق من الجلسة قبل إعادة الإرسال.',
  'sessionsOverview.subSessions.batchResultsTitle': 'نتائج الدفعة',
  'sessionsOverview.subSessions.batchResultsSummary': (v) =>
    `نجح ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0}`,
  'sessionsOverview.subSessions.batchResultsMore': (v) =>
    `و${v?.['count'] ?? 0} أخرى`,
  'sessionsOverview.subSessions.batchResultsUnsent': (v) =>
    `لم يتم إرسال ${v?.['count'] ?? 0}`,
  'sessionsOverview.subSessions.batchResultsDismiss': 'إخفاء',
  'sessionsOverview.subSessions.blocked.capabilityMissing':
    'لا يدعم هذا الخادم متابعة الجلسات الفرعية.',
  'sessionsOverview.subSessions.blocked.linkedCapabilityMissing':
    'متابعة الجلسات الفرعية على الخوادم المرتبطة غير متاحة في هذا الاتصال.',
  'sessionsOverview.subSessions.blocked.noCallerSession':
    'افتح جلسة أولًا لإرسال المتابعات.',
  'sessionsOverview.subSessions.blocked.workspaceLocked':
    'يمكن لهذا العرض متابعة الجلسات الفرعية في مساحة العمل الحالية فقط.',
  'sessionsOverview.subSessions.blocked.selfTarget':
    'لا يمكن للجلسة الحالية متابعة نفسها.',
  'sessionsOverview.subSessions.blocked.remoteUnavailable':
    'لا يمكن متابعة هذه الجلسة الفرعية المرتبطة.',
  'sessionsOverview.subSessions.blocked.sessionUnavailable':
    'لا يمكن متابعة هذه الجلسة الفرعية.',
  'sessionsOverview.subSessions.blocked.stopRemote':
    'لا يمكن إيقاف الجلسات الفرعية على الخادم المرتبط من هنا.',
  'sessionsOverview.subSessions.blocked.stopUnavailable':
    'لا يمكن إيقاف هذه الجلسة الفرعية من هنا.',
  'sessionsOverview.groupByParent': 'تجميع الجلسات الفرعية',
  'sessionsOverview.groupByParentHint':
    'طيّ الجلسات الفرعية تحت الجلسة الأصلية داخل كل مساحة عمل',
  'sessionsOverview.groupByStack': 'تجميع حسب المكدس',
  'sessionsOverview.groupByStackHint':
    'طيّ جلسات كل مكدس تحت جلسته السفلية داخل كل مساحة عمل',
  'sessionsOverview.groupMergedCount': (v) =>
    `${v?.['merged'] ?? 0}/${v?.['count'] ?? 0} مدمج`,
  'sessionsOverview.groupMergeReadyCount': (v) =>
    `${v?.['count'] ?? 0} جاهز للدمج`,
  'sessionsOverview.groupBlockedCount': (v) => `${v?.['count'] ?? 0} محظور`,
  'sessionsOverview.stackUpstream': 'يعتمد على',
  'sessionsOverview.stackDownstream': 'الجلسات التابعة',
  'sessionsOverview.waitingUpstream': 'بانتظار الأعلى',
  'sessionsOverview.downstreamImpactCount': (v) => `${v?.['count'] ?? 0} لاحق`,
  'sessionsOverview.stackOnly': 'المكدس فقط',
  'sessionsOverview.stackOnlyHint': 'إظهار جلسات المكدس فقط',
  'sessionsOverview.stackPosition': (v) =>
    `المكدس ${v?.['position'] ?? 0}/${v?.['count'] ?? 0}`,
  'sessionsOverview.stackMember': (v) =>
    `فتح جلسة المكدس: ${v?.['name'] ?? ''}`,
  'sessionsOverview.openStackPr': (v) => `فتح طلب السحب ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackCurrent': 'الحالية',
  'sessionsOverview.expandGroup': (v) =>
    `توسيع الجلسات الفرعية لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseGroup': (v) =>
    `طيّ الجلسات الفرعية لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.expandStackGroup': (v) =>
    `توسيع جلسات المكدس لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.collapseStackGroup': (v) =>
    `طيّ جلسات المكدس لـ ${v?.['name'] ?? ''}`,
  'sessionsOverview.stackGroupCount': (v) => `${v?.['count'] ?? 0} في المكدس`,
  'sessionsOverview.childCount': (v) =>
    arPlural(
      v?.['count'],
      '0 جلسات فرعية',
      'جلسة فرعية واحدة',
      'جلستان فرعيتان',
      `${v?.['count'] ?? 0} جلسات فرعية`,
      `${v?.['count'] ?? 0} جلسة فرعية`,
      `${v?.['count'] ?? 0} جلسة فرعية`,
    ),
  'sessionsOverview.childAttentionCount': (v) =>
    `${v?.['count'] ?? 0} بانتظار إجراء`,
  'sessionsOverview.childErrorCount': (v) =>
    arPlural(
      v?.['count'],
      '0 أخطاء',
      'خطأ واحد',
      'خطآن',
      `${v?.['count'] ?? 0} أخطاء`,
      `${v?.['count'] ?? 0} خطأ`,
      `${v?.['count'] ?? 0} خطأ`,
    ),
  'sessionsOverview.childRunningCount': (v) =>
    `${v?.['count'] ?? 0} قيد التشغيل`,
  'sessionsOverview.childBackgroundCount': (v) =>
    `${v?.['count'] ?? 0} في الخلفية`,
  'sessionsOverview.childPrAttentionCount': (v) =>
    `${v?.['count'] ?? 0} تنبيه PR`,
  'sessionsOverview.subsessionBadge': 'جلسة فرعية',
  'sessionsOverview.progress.queued': (v) =>
    `+${v?.['count'] ?? 0} في الانتظار`,
  'sessionsOverview.progress.background': 'خلفية',
  'sessionsOverview.progress.prConflict': 'تعارض PR',
  'sessionsOverview.progress.prFailingCi': (v) =>
    Number(v?.['count'] ?? 0) > 1 ? `فشل CI (${v?.['count']})` : 'فشل CI',
  'sessionsOverview.progress.prChangesRequested': 'تعديلات مطلوبة',
  'sessionsOverview.progress.prUnresolvedThreads': (v) =>
    `${v?.['count'] ?? 0} غير محلولة`,
  'sessionsOverview.progress.prBehind': 'الفرع متأخر',
  'sessionsOverview.progress.prBlocked': 'الدمج محظور',
  'sessionsOverview.progress.prReady': 'جاهز للدمج',
  'sessionsOverview.progress.prPendingCi': 'CI قيد التشغيل',
  'sessionsOverview.progress.prMerged': 'PR مدمج',
  'sessionsOverview.stopTurn': 'إيقاف الجولة',
  'sessionsOverview.stopTurnHint': 'إلغاء الجولة النشطة لهذه الجلسة',
  'sessionsOverview.bulkStop': 'إيقاف الجولة',
  'sessionsOverview.bulkStopCount': (v) => `إيقاف (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkStopHint': (v) =>
    `إلغاء الجولات النشطة لعدد ${v?.['count'] ?? 0} من الجلسات المحددة`,
  'sessionsOverview.confirmStopTitle': 'إيقاف الجولة النشطة؟',
  'sessionsOverview.confirmStop': (v) =>
    `هل تريد إلغاء الجولة النشطة في «${v?.['name'] ?? ''}»؟ سيتم الاحتفاظ بالجلسة وسجلها.`,
  'sessionsOverview.confirmStopBulkTitle': (v) =>
    `إيقاف ${v?.['count'] ?? 0} جلسات نشطة؟`,
  'sessionsOverview.confirmStopBulk': (v) =>
    `هل تريد إلغاء الجولات النشطة في ${v?.['count'] ?? 0} جلسات محددة؟ سيتم الاحتفاظ بالجلسات وسجلاتها.`,
  'sessionsOverview.stopFailed': 'فشل إيقاف الجولة',
  'sessionsOverview.stopPartialFailure': (v) =>
    `تم إيقاف ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0} جلسات؛ فشل ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.stopBatchFailed': (v) =>
    `فشل إيقاف ${v?.['failed'] ?? 0} جلسات (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseSession': 'تحرير الجلسة',
  'sessionsOverview.releaseSessionHint':
    'تفريغ هذه الجلسة الخاملة من ذاكرة الخدمة وتحرير منفذ ACP مع بقاء السجل على القرص',
  'sessionsOverview.bulkRelease': 'تحرير',
  'sessionsOverview.bulkReleaseCount': (v) => `تحرير (${v?.['count'] ?? 0})`,
  'sessionsOverview.bulkReleaseHint': (v) =>
    `تفريغ ${v?.['count'] ?? 0} جلسات خاملة نشطة من ذاكرة الخدمة لتحرير منافذ ACP`,
  'sessionsOverview.confirmReleaseTitle': 'تحرير الجلسة الخاملة؟',
  'sessionsOverview.confirmRelease': (v) =>
    `هل تريد تفريغ «${v?.['name'] ?? ''}» من ذاكرة الخدمة وتحرير منفذ ACP؟ سيبقى السجل المحفوظ على القرص ويمكن إعادة فتحه لاحقًا.`,
  'sessionsOverview.confirmReleaseBulkTitle': (v) =>
    `تحرير ${v?.['count'] ?? 0} جلسات خاملة؟`,
  'sessionsOverview.confirmReleaseBulk': (v) =>
    `هل تريد تفريغ ${v?.['count'] ?? 0} جلسات خاملة محددة من ذاكرة الخدمة وتحرير منافذ ACP؟ سيبقى السجل المحفوظ على القرص.`,
  'sessionsOverview.releaseFailed': 'فشل تحرير الجلسة',
  'sessionsOverview.releasePartialFailure': (v) =>
    `تم تحرير ${v?.['succeeded'] ?? 0} من ${v?.['total'] ?? 0} جلسات؛ فشل ${v?.['failed'] ?? 0} (${v?.['details'] ?? ''})`,
  'sessionsOverview.releaseBatchFailed': (v) =>
    `فشل تحرير ${v?.['failed'] ?? 0} جلسات (${v?.['details'] ?? ''})`,
  'sessionsOverview.ambiguousSessionUnavailable':
    'غير متاح طالما توجد جلسة نشطة بالمعرّف نفسه في مساحة عمل أخرى.',
  'sessionsOverview.sidePanelToggle': 'لوحة جانبية',
  'sessionsOverview.sidePanelToggleHint':
    'فتح الجلسات المحددة في لوحة جانبية دون مغادرة النظرة العامة',
  'sessionsOverview.viewMode': 'وضع عرض الجلسات',
  'sessionsOverview.viewList': 'قائمة',
  'sessionsOverview.viewCards': 'بطاقات المراقبة',
  'sessionsOverview.viewCardsManagedHint':
    'تعرض بطاقات المراقبة الجلسات المحلية فقط وهي غير متاحة في عرض الجلسات المُدارة فقط.',
  'sessionsOverview.sidePaneRegion': 'لوحة الجلسة الجانبية',
  'sessionsOverview.sidePaneBack': 'العودة إلى النظرة العامة',
  'sessionsOverview.sidePaneClose': 'إغلاق اللوحة الجانبية',
  'sessionsOverview.sidePaneOpenFull': 'فتح بملء الشاشة',
  'sessionsOverview.sidePaneOpenNewTab': 'فتح في علامة تبويب جديدة',
  'sessionsOverview.sidePaneMoreActions': 'المزيد من الإجراءات',
  'sessionsOverview.sidePanePrevious': 'الجلسة السابقة (Alt+↑)',
  'sessionsOverview.sidePaneNext': 'الجلسة التالية (Alt+↓)',
  'sessionsOverview.sidePaneResize': 'تغيير حجم النظرة العامة واللوحة الجانبية',
  'sessionsOverview.sidePaneError': 'تعذر عرض الجلسة',
  'sessionsOverview.sidePaneArchivedNotice': 'تمت أرشفة هذه الجلسة.',
  'sessionsOverview.sidePaneQueueDone': 'تمت معالجة القائمة الحالية بالكامل.',
  'sessionsOverview.staleRetainedNotice':
    'تُعرض الجلسات المحمّلة آخر مرة؛ قد تكون البيانات قديمة.',
  'sessionsOverview.fleet.providerFilterLabel': 'تصفية حسب مصدر الجلسة',
  'sessionsOverview.fleet.provider.all': 'الكل',
  'sessionsOverview.fleet.provider.local': 'محلي',
  'sessionsOverview.fleet.provider.managed': 'مُدار',
  'sessionsOverview.fleet.attentionCountLabel': (v) =>
    arPlural(
      v?.['count'],
      '0 عناصر تحتاج إلى انتباه',
      'عنصر واحد يحتاج إلى انتباه',
      'عنصران يحتاجان إلى انتباه',
      `${v?.['count'] ?? 0} عناصر تحتاج إلى انتباه`,
      `${v?.['count'] ?? 0} عنصراً يحتاج إلى انتباه`,
      `${v?.['count'] ?? 0} عنصر يحتاج إلى انتباه`,
    ),
  'sessionsOverview.fleet.localSectionTitle': 'جلسات الخدمة المحلية',
  'sessionsOverview.fleet.managedSectionTitle': 'جلسات الوكيل المُدار',
  'sessionsOverview.fleet.providerBadge.local': 'محلي',
  'sessionsOverview.fleet.providerBadge.managed': 'مُدار',
  'sessionsOverview.fleet.pendingQueueTitle': (v) =>
    `موافقات وأسئلة الجلسات المُدارة (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.inbox': 'الموافقات والأسئلة',
  'sessionsOverview.fleet.inboxUnavailable': 'الطلب الذي فتحته غير متاح.',
  'sessionsOverview.fleet.inboxScope': (v) =>
    `يتم فحص أحدث ${v?.['count'] ?? 0} جلسة غير مؤرشفة كحد أقصى حسب وقت الإنشاء عبر مساحات العمل المتاحة لك.`,
  'sessionsOverview.fleet.inboxMore': 'لم يتم تضمين الجلسات الأقدم.',
  'sessionsOverview.fleet.inboxPartial':
    'قد تكون النتائج غير مكتملة بسبب خطأ في التحميل أو قيود الوصول.',
  'sessionsOverview.fleet.inboxEmpty':
    'لا توجد طلبات معلقة في الجلسات التي تم فحصها.',
  'sessionsOverview.fleet.pendingApprovalBadge': 'موافقة مطلوبة',
  'sessionsOverview.fleet.pendingQuestionBadge': 'سؤال',
  'sessionsOverview.fleet.childSessionBadge': 'مهمة فرعية',
  'sessionsOverview.fleet.respondAction': 'الرد الآن',
  'sessionsOverview.fleet.openAction': 'فتح',
  'sessionsOverview.fleet.noWorkspace': 'بدون مساحة عمل مُدارة',
  'sessionsOverview.fleet.worktreeLabel': 'شجرة العمل',
  'sessionsOverview.fleet.worktreeState.preparing': 'جارٍ التحضير',
  'sessionsOverview.fleet.worktreeState.failed': 'فشل',
  'sessionsOverview.fleet.worktreeState.blocked': 'محظور',
  'sessionsOverview.fleet.worktreeState.removing': 'جارٍ الإزالة',
  'sessionsOverview.fleet.worktreeState.removed': 'تمت الإزالة',
  'sessionsOverview.fleet.sharedGitBadge': 'Git محلي مشترك (للقراءة فقط)',
  'sessionsOverview.fleet.sharedGitDirty': (v) =>
    arPlural(
      v?.['count'],
      '0 تغييرات غير مودَعة',
      'تغيير واحد غير مودَع',
      'تغييران غير مودَعين',
      `${v?.['count'] ?? 0} تغييرات غير مودَعة`,
      `${v?.['count'] ?? 0} تغييراً غير مودَع`,
      `${v?.['count'] ?? 0} تغيير غير مودَع`,
    ),
  'sessionsOverview.fleet.sharedGitAhead': (v) =>
    arPlural(
      v?.['count'],
      '0 خطوة متقدمة',
      'خطوة واحدة متقدمة',
      'خطوتان متقدمتان',
      `${v?.['count'] ?? 0} خطوات متقدمة`,
      `${v?.['count'] ?? 0} خطوة متقدمة`,
      `${v?.['count'] ?? 0} خطوة متقدمة`,
    ),
  'sessionsOverview.fleet.sharedGitBehind': (v) =>
    arPlural(
      v?.['count'],
      '0 خطوة متأخرة',
      'خطوة واحدة متأخرة',
      'خطوتان متأخرتان',
      `${v?.['count'] ?? 0} خطوات متأخرة`,
      `${v?.['count'] ?? 0} خطوة متأخرة`,
      `${v?.['count'] ?? 0} خطوة متأخرة`,
    ),
  'sessionsOverview.fleet.readOnlyPrHint':
    'طلب سحب للقراءة فقط مطابق للفرع المحلي المشترك',
  'sessionsOverview.fleet.tasks.childAgents': (v) =>
    arPlural(
      v?.['count'],
      '0 وكلاء فرعيون',
      'وكيل فرعي واحد',
      'وكيلان فرعيان',
      `${v?.['count'] ?? 0} وكلاء فرعيون`,
      `${v?.['count'] ?? 0} وكيلاً فرعياً`,
      `${v?.['count'] ?? 0} وكيل فرعي`,
    ),
  'sessionsOverview.fleet.tasks.backgroundShells': (v) =>
    arPlural(
      v?.['count'],
      '0 صدفات في الخلفية',
      'صدفة واحدة في الخلفية',
      'صدفتان في الخلفية',
      `${v?.['count'] ?? 0} صدفات في الخلفية`,
      `${v?.['count'] ?? 0} صدفة في الخلفية`,
      `${v?.['count'] ?? 0} صدفة في الخلفية`,
    ),
  'sessionsOverview.fleet.tasks.monitors': (v) =>
    arPlural(
      v?.['count'],
      '0 مراقبات',
      'مراقب واحد',
      'مراقبان',
      `${v?.['count'] ?? 0} مراقبات`,
      `${v?.['count'] ?? 0} مراقباً`,
      `${v?.['count'] ?? 0} مراقب`,
    ),
  'sessionsOverview.fleet.tasks.workflows': (v) =>
    arPlural(
      v?.['count'],
      '0 مسارات عمل',
      'سير عمل واحد',
      'سيرا عمل',
      `${v?.['count'] ?? 0} مسارات عمل`,
      `${v?.['count'] ?? 0} سير عمل`,
      `${v?.['count'] ?? 0} سير عمل`,
    ),
  'sessionsOverview.fleet.tasks.delegations': (v) =>
    arPlural(
      v?.['count'],
      '0 تفويضات',
      'تفويض واحد',
      'تفويضان',
      `${v?.['count'] ?? 0} تفويضات`,
      `${v?.['count'] ?? 0} تفويضًا`,
      `${v?.['count'] ?? 0} تفويض`,
    ),
  'sessionsOverview.fleet.tasks.automationRuns': (v) =>
    arPlural(
      v?.['count'],
      '0 عمليات تشغيل أتمتة',
      'عملية تشغيل أتمتة واحدة',
      'عمليتا تشغيل أتمتة',
      `${v?.['count'] ?? 0} عمليات تشغيل أتمتة`,
      `${v?.['count'] ?? 0} عملية تشغيل أتمتة`,
      `${v?.['count'] ?? 0} عملية تشغيل أتمتة`,
    ),
  'sessionsOverview.fleet.tasks.channelDeliveries': (v) =>
    arPlural(
      v?.['count'],
      '0 عمليات تسليم قناة',
      'عملية تسليم قناة واحدة',
      'عمليتا تسليم قناة',
      `${v?.['count'] ?? 0} عمليات تسليم قناة`,
      `${v?.['count'] ?? 0} عملية تسليم قناة`,
      `${v?.['count'] ?? 0} عملية تسليم قناة`,
    ),
  'sessionsOverview.fleet.tasks.other': (v) =>
    arPlural(
      v?.['count'],
      '0 مهام',
      'مهمة واحدة',
      'مهمتان',
      `${v?.['count'] ?? 0} مهام`,
      `${v?.['count'] ?? 0} مهمة`,
      `${v?.['count'] ?? 0} مهمة`,
    ),
  'sessionsOverview.fleet.tasks.failed': (v) =>
    arPlural(
      v?.['count'],
      '0 إخفاقات',
      'فشل واحد',
      'فشلان',
      `${v?.['count'] ?? 0} إخفاقات`,
      `${v?.['count'] ?? 0} فشلاً`,
      `${v?.['count'] ?? 0} فشل`,
    ),
  'sessionsOverview.fleet.tasks.expand': (v) =>
    `عرض المهام (${v?.['count'] ?? 0})`,
  'sessionsOverview.fleet.tasks.collapse': 'إخفاء المهام',
  'sessionsOverview.fleet.tasks.stopRequested': 'جارٍ الإيقاف',
  'sessionsOverview.fleet.tasks.openChild': 'فتح الجلسة الفرعية',
  'sessionsOverview.fleet.tasks.openTarget': 'فتح الجلسة المفوَّضة',
  'sessionsOverview.fleet.tasks.more': (v) =>
    arPlural(
      v?.['count'],
      '0 مهام إضافية',
      'مهمة إضافية واحدة',
      'مهمتان إضافيتان',
      `${v?.['count'] ?? 0} مهام إضافية`,
      `${v?.['count'] ?? 0} مهمة إضافية`,
      `${v?.['count'] ?? 0} مهمة إضافية`,
    ),
  'sessionsOverview.fleet.tasksUnknown': 'لم يتم فحص المهام',
  'sessionsOverview.fleet.tasksTruncated': 'لم يتم تحميل بعض المهام',
  'sessionsOverview.fleet.enrichmentNotice': (v) =>
    arPlural(
      v?.['count'],
      'لم تُفحص مهام أي جلسة مُدارة.',
      'تم تخطي فحص المهام لجلسة مُدارة واحدة.',
      'تم تخطي فحص المهام لجلستين مُدارتين.',
      `تم تخطي فحص المهام لـ ${v?.['count'] ?? 0} جلسات مُدارة؛ حالة المهام غير معروفة.`,
      `تم تخطي فحص المهام لـ ${v?.['count'] ?? 0} جلسة مُدارة؛ حالة المهام غير معروفة.`,
      `تم تخطي فحص المهام لـ ${v?.['count'] ?? 0} جلسة مُدارة؛ حالة المهام غير معروفة.`,
    ),
  'sessionsOverview.fleet.activity.runningTool': (v) =>
    `أداة قيد التشغيل: ${v?.['name'] ?? ''}`,
  'sessionsOverview.fleet.loading': 'جارٍ تحميل الجلسات المُدارة…',
  'sessionsOverview.fleet.empty': 'لا توجد جلسات مُدارة نشطة.',
  'sessionsOverview.fleet.noMatches':
    'لا توجد جلسات مُدارة تطابق التصفية الحالية.',
  'sessionsOverview.fleet.loadFailed': 'فشل تحميل الجلسات المُدارة',
  'sessionsOverview.fleet.retry': 'إعادة المحاولة',
  'sessionsOverview.fleet.partialWarning': (v) =>
    `بعض إشارات الأسطول المُدار غير متاحة (${v?.['details'] ?? ''}).`,
  'sessionsOverview.fleet.partialSignal.workspaces': 'قائمة مساحات العمل',
  'sessionsOverview.fleet.partialSignal.worktrees': 'حالة أشجار العمل',
  'sessionsOverview.fleet.partialSignal.actions': 'الإجراءات المعلقة',
  'sessionsOverview.fleet.partialSignal.tasks': 'قائمة المهام',
  'sessionsOverview.fleet.partialSignal.activity': 'نشاط الأدوات',
  'sessionsOverview.fleet.partialSignal.localGit': 'Git المحلي المشترك',
  'sessionsOverview.fleet.truncatedNotice': (v) =>
    arPlural(
      v?.['count'],
      'عرض 0 جلسات مُدارة نشطة.',
      'عرض الجلسة المُدارة النشطة الأولى.',
      'عرض الجلستين المُدارتين النشطتين الأولى والثانية.',
      `عرض أول ${v?.['count'] ?? 0} جلسات مُدارة نشطة.`,
      `عرض أول ${v?.['count'] ?? 0} جلسة مُدارة نشطة.`,
      `عرض أول ${v?.['count'] ?? 0} جلسة مُدارة نشطة.`,
    ),
  'sessionsOverview.mobile.filters': 'التصفية',
  'sessionsOverview.mobile.filtersWithCount': (v) =>
    `التصفية (${v?.['count'] ?? 0} نشطة)`,
  'sessionsOverview.mobile.clearSearch': 'مسح البحث',
  'sessionsOverview.mobile.moreStatuses': 'المزيد',
  'sessionsOverview.mobile.resetFilters': 'إعادة تعيين',
  'sessionsOverview.mobile.sectionStatus': 'الحالة',
  'sessionsOverview.mobile.sectionModel': 'النموذج والقناة',
  'sessionsOverview.mobile.sectionGrouping': 'التجميع',
  'sessionsOverview.mobile.groupFlat': 'مسطح',
  'sessionsOverview.mobile.groupParent': 'الأصل والجلسات الفرعية',
  'sessionsOverview.mobile.sectionSorting': 'الترتيب',
  'sessionsOverview.mobile.sortPriority': 'الأولوية (افتراضي)',
  'sessionsOverview.mobile.sortNewest': 'الأحدث تحديثًا',
  'sessionsOverview.mobile.sortOldest': 'الأقدم تحديثًا',
  'sessionsOverview.mobile.showSessions': (v) =>
    arPlural(
      v?.['count'],
      'عرض 0 جلسات',
      'عرض جلسة واحدة',
      'عرض جلستين',
      `عرض ${v?.['count'] ?? 0} جلسات`,
      `عرض ${v?.['count'] ?? 0} جلسة`,
      `عرض ${v?.['count'] ?? 0} جلسة`,
    ),
  'sessionsOverview.triage.label': 'الجلسات التي تحتاج إلى إجراء',
  'sessionsOverview.triage.actionable': (v) =>
    `بحاجة إلى إجراء ${v?.['count'] ?? 0}`,
  'sessionsOverview.triage.question': 'أسئلة',
  'sessionsOverview.triage.approval': 'موافقات',
  'sessionsOverview.triage.error': 'أخطاء',
  'sessionsOverview.triage.prAttention': 'PR يحتاج إلى إجراء',
  'sessionsOverview.mobile.selectMode': 'تحديد الجلسات',
  'sessionsOverview.mobile.cancelSelection': 'إلغاء التحديد',
  'sessionsOverview.mobile.selectedCount': (v) =>
    `تم تحديد ${v?.['count'] ?? 0}`,
  'sessionsOverview.mobile.selectedHiddenCollapsed': (v) =>
    `يتضمن ${v?.['count'] ?? 0} مطوية`,
  'sessionsOverview.mobile.selectAll': 'تحديد الكل',
  'sessionsOverview.mobile.clearSelection': 'مسح التحديد',
  'sessionsOverview.mobile.moreBatchActions': 'المزيد من الإجراءات الجماعية',
  'sessionsOverview.mobile.selectionBar': 'شريط التحديد الجماعي',
  'sessionsOverview.mobile.sectionPageSize': 'في كل صفحة',
  'sessionsOverview.mobile.loadMore': (v) =>
    `تحميل المزيد (المتبقي ${v?.['count'] ?? 0})`,
  'sessionsOverview.mobile.loadedProgress': (v) =>
    `عرض ${v?.['count'] ?? 0} من ${v?.['total'] ?? 0}`,
};
