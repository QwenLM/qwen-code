/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AdmissibleNotification } from '@qwen-code/qwen-code-core/agents/background-notification-queue.js';
import type { TeamManager } from '@qwen-code/qwen-code-core/agents/team/TeamManager.js';
import type { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { BackgroundNotificationTurn } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
import type { ChannelWorkflowOrigin } from '@qwen-code/channel-base';
import type { PeerQueuedDelivery } from '../../peerMessaging/peer-messaging.js';

export interface BackgroundNotificationQueueItem {
  sourceTurnId?: string;
  displayText: string;
  modelText: string;
  /** Full send receipt, also stored separately as an external record. */
  sentMessageContext?: string;
  taskId: string;
  status: string;
  kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer' | 'teammate';
  toolUseId?: string;
  todoWorkChainId?: string;
  label?: string;
  /** Structured fields for i18n rendering on the frontend. */
  structured?: {
    description?: string;
    commandLabel?: string;
    eventCount?: number;
    droppedLines?: number;
    fromSession?: { sessionId: string; workspaceCwd: string };
  };
}

export interface TeamInboxBinding {
  manager: TeamManager;
  sessionId: string;
}

export interface QueuedBackgroundNotification
  extends BackgroundNotificationQueueItem {
  channelWorkflowOrigin?: ChannelWorkflowOrigin;
  continuesTodoStopGuardWorkChain: boolean;
  recordedBy?: ChatRecordingService;
  turn?: BackgroundNotificationTurn;
  admissionRetries?: number;
  peer?: { sessionId: string; delivery: PeerQueuedDelivery };
  team?: TeamInboxBinding;
  onExpired?: () => void;
}

/**
 * Projects a queued notification onto the slice the shared admission rule
 * reads. `interim` marks a monitor pulse, which the rule evicts before a
 * terminal result. ACP drops pulses before they are ever queued (see the
 * monitor callback in `#registerBackgroundNotificationCallbacks`), so today it
 * is always false and eviction is plain oldest-unprotected-first. Both the
 * admission decision and the dropped tally run on this projection, so pulse
 * priority takes effect on its own if that filter is ever relaxed.
 */
export function toAdmissibleNotification(
  item: QueuedBackgroundNotification,
): AdmissibleNotification {
  return {
    kind: item.kind,
    taskId: item.taskId,
    interim: item.kind === 'monitor' && item.status === 'running',
    persisted: item.recordedBy !== undefined,
  };
}
