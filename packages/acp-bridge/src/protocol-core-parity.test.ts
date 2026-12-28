/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as contextStatus from '@qwen-code/acp-protocol/child/families/context-status.js';
import type * as history from '@qwen-code/acp-protocol/child/families/history.js';
import type * as modeModel from '@qwen-code/acp-protocol/child/families/mode-model.js';
import type * as turnControl from '@qwen-code/acp-protocol/child/families/turn-control.js';
import type { ApprovalMode } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  TurnResultCode,
  TurnResultErrorPayload,
  TurnResultRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { SessionTranscriptTurnIndexPage } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { VideoArtifact } from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import type { ModelFailureReason } from '@qwen-code/qwen-code-core/telemetry/constants.js';
import type { ModelRouteHealthEvent } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import type { UsageHistory } from '@qwen-code/qwen-code-core/telemetry/usage-history.js';
import type { BackgroundNotificationTurn } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
import type {
  DeleteMessageGroupsRequest,
  DeleteMessageGroupsResult,
  MessageGroupsSnapshot,
} from '@qwen-code/qwen-code-core/utils/message-group-deletion.js';
import type { SubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { expectTypeOf, it } from 'vitest';

// The protocol package and core each define these shapes and neither depends
// on the other. This package sees both. A mismatch is a type error here.
it('describes what core puts on the wire as the protocol does', () => {
  expectTypeOf<BackgroundNotificationTurn>().toEqualTypeOf<turnControl.BackgroundNotificationTurn>();
  expectTypeOf<SubscriptionQuotaDisplay>().toEqualTypeOf<turnControl.SubscriptionQuotaDisplay>();
  expectTypeOf<TurnResultCode>().toEqualTypeOf<turnControl.TurnResultCode>();
  expectTypeOf<TurnResultErrorPayload>().toEqualTypeOf<turnControl.TurnResultErrorPayload>();
  expectTypeOf<TurnResultRecordPayload>().toEqualTypeOf<turnControl.TurnResultRecordPayload>();
  expectTypeOf<VideoArtifact>().toEqualTypeOf<turnControl.PublishVideoArtifactParams>();
  expectTypeOf<`${ApprovalMode}`>().toEqualTypeOf<modeModel.ApprovalModeValue>();
  expectTypeOf<ModelFailureReason>().toEqualTypeOf<modeModel.ModelFailureReason>();
  expectTypeOf<ModelRouteHealthEvent>().toEqualTypeOf<modeModel.ModelRouteHealthEvent>();
  expectTypeOf<ReturnType<UsageHistory['snapshot']>>().toEqualTypeOf<
    Required<
      Pick<
        contextStatus.ServeSessionStatsStatus,
        'usageHistory' | 'executionSpans' | 'executionSpansTruncated'
      >
    >
  >();
  // The child does not ask the reader for chapters or bookmarks.
  expectTypeOf<
    Omit<SessionTranscriptTurnIndexPage, 'chapters' | 'bookmarks'>
  >().toEqualTypeOf<history.BridgeSessionTurnIndexPage>();
  expectTypeOf<MessageGroupsSnapshot>().toEqualTypeOf<history.MessageGroupsSnapshot>();
  expectTypeOf<DeleteMessageGroupsRequest>().toEqualTypeOf<history.DeleteMessageGroupsRequest>();
  expectTypeOf<
    Omit<DeleteMessageGroupsResult, 'removedApiPromptIds'>
  >().toEqualTypeOf<history.DeleteMessageGroupsResponse>();

  // The comparison notices a field that one of the two lacks.
  expectTypeOf<
    Omit<TurnResultRecordPayload, 'cancelReason'>
  >().not.toEqualTypeOf<turnControl.TurnResultRecordPayload>();
});
