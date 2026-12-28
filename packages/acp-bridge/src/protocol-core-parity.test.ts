/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as turnControl from '@qwen-code/acp-protocol/child/families/turn-control.js';
import type {
  TurnResultCode,
  TurnResultErrorPayload,
  TurnResultRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { VideoArtifact } from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import type { BackgroundNotificationTurn } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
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

  // The comparison notices a field that one of the two lacks.
  expectTypeOf<
    Omit<TurnResultRecordPayload, 'cancelReason'>
  >().not.toEqualTypeOf<turnControl.TurnResultRecordPayload>();
});
